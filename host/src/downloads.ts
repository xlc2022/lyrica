// host-api's side of downloads: it asks the fetch service, which alone has
// a route out and write access to lyrica/. A hub token passes through, used
// for that request only, and is never logged or kept.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, posix } from "node:path";
import { HostError, invalid, onlyFields, readJson, refused, sendJson } from "./http.ts";
import type { Folder } from "./folders.ts";
import type { Logger } from "./log.ts";
import type { TextModel } from "./library.ts";
import { parseRecipe, parseRepo, repoOf, type HubName, type Recommended } from "./recommended.ts";
import type { Runtime } from "./runtime.ts";
import type { Updates } from "./updates.ts";

/** The most one upload request may carry (fetch holds the same limit). */
const UPLOAD_PIECE = 64 * 1024 * 1024;

export interface RecordEntry {
  root?: string;
  path: string;
  size: number;
  sha256: string;
  verified: boolean;
  downloadedAt: string;
  source: string;
  repo: string | null;
  revision: string | null;
  url: string | null;
  card: { baseModel: string[]; baseModelRelation: string | null } | null;
}

const SOURCES = ["huggingface", "modelscope", "civitai", "url"];

export class Downloads {
  private readonly url: string;
  private readonly runtime: Runtime;
  private readonly log: Logger;
  private readonly updates: Updates | undefined;
  private watching: NodeJS.Timeout | null = null;
  private closed = false;
  private polling = Promise.resolve();
  private queued?: Promise<void>;
  private scanPending = false;
  private done = new Set<string>();
  active = 0;
  /** The files on their way (queued, downloading, uploading or verifying) by path: the models folder each goes into, and its size. */
  inFlight = new Map<string, { folder: string; size: number }>();
  /** When each recorded file was downloaded, as last read; null before the first look. */
  private recorded: Map<string, string> | null = null;

  /** A shared starter file may already be queued for another variant. Keep its weights on the same drive. */
  destination(path: string): string | undefined {
    if (this.inFlight.has(path)) return this.inFlight.get(path)!.folder;
    const record = this.runtime.record.get(path);
    const folders = this.runtime.folders;
    return record && folders.recorded(record) ? folders.list.find((f) => f.hostPath === (record.root ?? folders.main.hostPath))?.name : undefined;
  }

  constructor(o: { url: string; runtime: Runtime; log: Logger; updates?: Updates }) {
    this.url = o.url;
    this.runtime = o.runtime;
    this.log = o.log;
    this.updates = o.updates;
  }

  /**
   * A model's files in the models folder that holds it, wherever they came from: its folder's files, a split GGUF's shards, or its
   * one file, each with its size and whether fetch downloaded it. Symlinks are left out. Projectors, drafts and
   * adapters beside it stay: other models may use them.
   */
  private modelFiles(id: string) {
    const m = this.runtime.models.find((x) => x.id === id);
    if (!m) throw new HostError(404, "not_found", "No such model.");
    const out: { path: string; size: number }[] = [];
    // A partial copy or an unrelated directory in an earlier folder can have the same relative path.
    // Keep the folder selected by the scan for the entire operation, even after the first shard disappears.
    const { folders } = this.runtime;
    const folder = folders.readable.find((f) => f.name === m.folder);
    if (!folder) throw refused("The model's folder is unavailable. Scan the host again.");
    const base = folder.dir;
    // Tie confirmation to this copy and its file metadata without reading the model weights.
    const stamp = createHash("sha256").update(JSON.stringify([folder.name, folder.hostPath, id]));
    const walk = (rel: string) => {
      let st;
      try {
        st = lstatSync(join(base, rel));
      } catch {
        return;
      }
      if (st.isSymbolicLink()) return;
      // A partial download stays fetch's until it finishes or is cancelled.
      if (st.isFile() && !rel.endsWith(".lyrica-part")) {
        out.push({ path: rel, size: st.size });
        stamp.update(JSON.stringify([rel, st.dev, st.ino, st.size, st.mtimeMs]));
      } else if (st.isDirectory()) for (const name of readdirSync(join(base, rel)).sort()) walk(posix.join(rel, name));
    };
    const split = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(m.id);
    if (split) {
      const dir = posix.dirname(m.id), stem = posix.basename(split[1]!);
      let names: string[] = [];
      try {
        names = readdirSync(join(base, dir));
      } catch {}
      for (const name of names.sort()) {
        const part = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/.exec(name);
        if (part && part[1] === stem && part[3] === split[2]) walk(dir === "." ? name : posix.join(dir, name));
      }
      // The first shard is the host's model ID: its in-use check runs before any other shard goes.
      out.sort((a, b) => (a.path === m.id ? -1 : b.path === m.id ? 1 : a.path.localeCompare(b.path)));
    } else walk(m.id);
    const files = out.map((f) => {
      const record = this.runtime.record.get(f.path);
      return { ...f, downloaded: !!record && (record.root ?? folders.main.hostPath) === folder.hostPath };
    });
    return { folder, files, preview: stamp.digest("hex") };
  }

  private async call(path: string, init: { method?: string; body?: unknown; stream?: IncomingMessage } = {}): Promise<any> {
    let res: Response;
    try {
      res = await fetch(this.url + path, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { "content-type": init.stream ? "application/octet-stream" : "application/json" },
        body: init.stream ? (init.stream as unknown as ReadableStream) : init.body === undefined ? undefined : JSON.stringify(init.body),
        ...(init.stream ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch {
      throw new HostError(503, "unavailable", "The download service isn't running.");
    }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new HostError(res.status, body?.error?.code ?? "unavailable", body?.error?.message ?? "The download service failed.");
    return body;
  }

  private watch(): void {
    if (this.watching || this.closed) return;
    this.watching = setInterval(() => void this.refresh().catch(() => {}), 3000);
    this.watching.unref();
  }

  /** Reads the record and the downloads, rescanning when one has finished. While fetch doesn't answer it is asked again. */
  refresh(): Promise<void> {
    // A poll that overlaps publication must see later completions without
    // scheduling the same finished download or its recommendations twice.
    if (this.queued) return this.queued;
    const before = this.polling;
    const next = before.catch(() => {}).then(async () => {
      this.queued = undefined;
      if (!this.closed) await this.poll();
    });
    this.polling = this.queued = next;
    return next;
  }

  /** Why the last scan failed, until one works. */
  private scanError: string | null = null;

  /**
   * A download as its caller sees it: `done` only once the scan has listed its model, since lyricad reads the model
   * list when it sees `done`. Until then it is still verifying, with the reason when the scan failed, and the scan starts now rather than at the next poll.
   */
  private asListed<D extends { id: string; state: string; error?: string | null }>(d: D): D {
    if (d.state !== "done" || this.done.has(d.id)) return d;
    void this.refresh().catch(() => {});
    return { ...d, state: "verifying", ...(this.scanError ? { error: this.scanError } : {}) };
  }

  private async poll(): Promise<void> {
    const [{ files }, { downloads }] = await Promise.all([this.call("/record"), this.call("/downloads")]).catch((e) => {
      this.watch();
      throw e;
    });
    if (this.closed) return;
    this.runtime.record = new Map((files as RecordEntry[]).map((r) => [r.path, r]));
    const paths = downloads as { state: string; path: string; size: number; folder?: string }[];
    const going = paths.filter((d) => ["queued", "downloading", "verifying"].includes(d.state));
    // An upload waiting for its next piece may wait for days: it holds its path, but isn't watched.
    this.active = going.length;
    this.inFlight = new Map([...going, ...paths.filter((d) => d.state === "uploading")].map((d) => [d.path, { folder: d.folder ?? this.runtime.folders.main.name, size: d.size }]));
    const finished = (downloads as { id: string; state: string }[]).filter((d) => d.state === "done" && !this.done.has(d.id));
    // One cleared from the list before this look is only in the record.
    const landed = (files as RecordEntry[]).some((r) => this.recorded && this.recorded.get(r.path) !== r.downloadedAt);
    this.recorded = new Map((files as RecordEntry[]).map((r) => [r.path, r.downloadedAt]));
    if (finished.length || landed || this.scanPending) {
      this.scanPending = false;
      this.runtime.changed();
      try {
        await this.runtime.scan();
        this.scanError = null;
      } catch (error) {
        this.scanError = error instanceof Error ? error.message : "The model scan failed.";
        this.scanPending = true;
        this.watch();
        throw error;
      }
    }
    if (finished.length || landed) {
      for (const d of finished) this.done.add(d.id);
      // A model just downloaded gets its card's recommendations, from the repository it came from.
      for (const m of this.runtime.models) {
        if (m.kind !== "chat" || this.runtime.state.get().recommended[m.id]) continue;
        const r = this.downloadedFrom(m);
        if (r) void this.lookup(m, r.hub, r.repo, r.revision).catch(() => this.log("lookup failed", {}));
      }
    }
    if (this.active) this.watch();
    else if (this.watching) {
      clearInterval(this.watching);
      this.watching = null;
    }
  }

  async start(): Promise<void> {
    await this.refresh().catch(() => this.log("fetch unavailable", {}));
  }

  close(): void {
    this.closed = true;
    if (this.watching) clearInterval(this.watching);
  }

  list(source: string, repo: string | null, revision: string | undefined, token: string | undefined): Promise<any> {
    return this.call("/list", { body: { source, repo, revision, token } });
  }

  async request(request: Record<string, unknown>, token: string | undefined): Promise<{ downloads: unknown[] }> {
    const made = await this.call("/downloads", { body: { ...request, token: request.source === "url" ? undefined : token } });
    await this.refresh().catch(() => {});
    return made;
  }

  /**
   * Deletes a model's files (`modelFiles`), the first shard first so a model in use refuses before any file goes. A
   * refusal after that stops it and names what is left.
   */
  async removeModel(id: string, preview: string | null): Promise<{ deleted: string[]; unloaded: string[]; left?: { files: string[]; reason: string } }> {
    return this.runtime.removingModel(id, () => this.removeModelFiles(id, preview));
  }

  private async removeModelFiles(id: string, preview: string | null) {
    const plan = this.modelFiles(id);
    // Older single-folder callers can still delete by ID. Multiple roots require an explicit preview.
    if ((preview !== null || this.runtime.folders.list.length > 1) && plan.preview !== preview) {
      throw refused("The model or its folder changed. Check the files again before deleting.");
    }
    const files = plan.files.map((f) => f.path);
    if (!files.length) throw new HostError(404, "not_found", "No files for this model.");
    const deleted: string[] = [], unloaded = new Set<string>();
    for (const [i, file] of files.entries()) {
      try {
        for (const u of (await this.remove(file, plan.folder)).unloaded) unloaded.add(u);
        deleted.push(file);
      } catch (e) {
        if (!deleted.length) throw e;
        await this.afterRemoval();
        return { deleted, unloaded: [...unloaded], left: { files: files.slice(i), reason: (e as Error).message } };
      }
    }
    await this.afterRemoval();
    return { deleted, unloaded: [...unloaded] };
  }

  /**
   * Deletes one file, unloading any model that uses it first: fetch in lyrica/, the updater, as root, anywhere else
   * in the models folder. Callers name only a model's own file (`removeModel`) or a part an image recipe frees.
   */
  async remove(file: string, folder: Folder = this.runtime.folders.folderOf(file)): Promise<{ deleted: string; unloaded: string[] }> {
    const unloaded: string[] = [];
    const served = this.runtime.state.get().apiAccess?.model;
    if (served && this.runtime.models.some((m) => m.id === served && (m.id === file || m.mmproj === file || file.startsWith(`${m.id}/`)))) {
      throw refused("API access serves this model. Turn it off first.");
    }
    for (const m of this.runtime.models) {
      if ((m.id === file || m.mmproj === file || file.startsWith(`${m.id}/`)) && this.runtime.scheduler.placement(m.id)) {
        await this.runtime.scheduler.unloadNow(m.id);
        unloaded.push(m.id);
      }
    }
    let deleted = file;
    if (!this.runtime.folders.present(folder)) throw refused("The model's folder is unavailable. Scan the host again.");
    // Fetch mounts Main at /models without knowing its path on the machine.
    const root = folder === this.runtime.folders.main ? null : folder.hostPath;
    if (file.startsWith("lyrica/")) ({ deleted } = await this.call("/delete", { body: { path: file, root } }));
    else if (this.updates) await this.updates.deleteFile(file, undefined, root ?? undefined);
    else throw refused("This host can't delete files outside lyrica/.");
    this.log("file deleted", { unloaded: unloaded.length });
    this.runtime.changed(file);
    return { deleted, unloaded };
  }

  /** Refresh once for the batch. A failed rescan cannot undo a successful delete. */
  async afterRemoval(): Promise<void> {
    this.scanPending = true;
    try {
      await this.refresh();
    } catch {
      // Local files can also be removed while the fetch service is offline.
      await this.runtime.scan().catch(() => this.log("scan pending after deletion"));
    }
  }

  /** The repository a downloaded model came from, by the download record. */
  private downloadedFrom(m: TextModel): { hub: HubName; repo: string; revision: string | undefined } | null {
    const entry = this.runtime.record.get(m.id) ?? [...this.runtime.record.values()].find((r) => r.path.startsWith(`${m.id}/`));
    if (!entry?.repo || (entry.source !== "huggingface" && entry.source !== "modelscope")) return null;
    return { hub: entry.source, repo: entry.repo, revision: entry.revision ?? undefined };
  }

  /** One small file through fetch, or null when the repository hasn't it. */
  private async read(hub: HubName, repo: string, revision: string | undefined, path: string, token?: string) {
    try {
      return (await this.call("/read", { body: { source: hub, repo, revision, path, token } })) as { revision: string; card: { baseModel: string[] } | null; text: string };
    } catch (e) {
      if (e instanceof HostError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Reads a repository's config.json and README.md for the model's
   * recommended context, following `base_model` one hop when the card says
   * nothing (a quantization's card), and keeps the result with the model.
   * Only a repository name and revision leave the host.
   */
  async lookup(m: TextModel, hub: HubName, repo: string, revision?: string, token?: string): Promise<Recommended> {
    const at = new Date().toISOString();
    const one = async (r: string, rev?: string) => {
      const [config, readme] = await Promise.all([this.read(hub, r, rev, "config.json", token), this.read(hub, r, rev, "README.md", token)]);
      let json: unknown = null;
      try {
        json = config ? JSON.parse(config.text) : null;
      } catch {}
      const listed = config ?? readme;
      if (!listed) throw new HostError(404, "not_found", `${repo} has no config.json or README.md to read.`);
      return { recipe: parseRecipe(json, readme?.text ?? null, m.server), revision: listed.revision, base: listed.card?.baseModel[0] };
    };
    const found = await one(repo, revision);
    let recipe = found.recipe;
    let source = { repo, revision: found.revision };
    const base = !recipe?.factor && found.base ? parseRepo(found.base) : null;
    if (base) {
      const b = await one(base.repo).catch(() => null);
      if (b?.recipe?.factor) {
        recipe = { ...b.recipe, native: recipe?.native ?? b.recipe.native };
        source = { repo: base.repo, revision: b.revision };
      }
    }
    const recommended: Recommended = { ...recipe, native: recipe?.native ?? m.contextLength, source: { hub, ...source, at } };
    this.runtime.state.update((s) => {
      s.recommended[m.id] = recommended;
    });
    this.log("looked up", { factor: recommended.factor ?? null });
    return recommended;
  }

  private token(req: IncomingMessage): string | undefined {
    const t = req.headers["x-hub-token"];
    return typeof t === "string" && t ? t : undefined;
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean> {
    const path = url.pathname;
    if (path === "/host/v1/hub/files" && method === "GET") {
      const source = url.searchParams.get("source");
      if (source !== "huggingface" && source !== "modelscope" && source !== "civitai") throw invalid("source must be huggingface, modelscope or civitai.");
      sendJson(res, 200, await this.list(source, url.searchParams.get("repo"), url.searchParams.get("revision") ?? undefined, this.token(req)));
      return true;
    }
    if (path === "/host/v1/models/lookup" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["model", "repo"]);
      const m = this.runtime.find(body.model);
      if (m.kind !== "chat") throw invalid("Only chat models have a recommended context.");
      if (body.repo !== undefined && (typeof body.repo !== "string" || !parseRepo(body.repo))) throw invalid("repo is owner/name, modelscope:owner/name, or a link to the repository.");
      const named = typeof body.repo === "string" ? parseRepo(body.repo) : null;
      const from = named ? { ...named, revision: undefined } : this.downloadedFrom(m) ?? (repoOf(m) ? { ...repoOf(m)!, revision: undefined } : null);
      if (!from) throw new HostError(400, "need_repo", "The host doesn't know which repository this model came from. Name it.");
      // A token goes only to the hub it is for, which the caller names.
      const token = req.headers["x-hub"] === from.hub ? this.token(req) : undefined;
      await this.lookup(m, from.hub, from.repo, from.revision, token);
      sendJson(res, 200, this.runtime.servingEntry(m));
      return true;
    }
    if (path === "/host/v1/downloads" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["source", "repo", "revision", "files", "url", "sha256", "folder"]);
      if (!SOURCES.includes(body.source as string)) throw invalid("source must be huggingface, modelscope, civitai or url.");
      // A hub token is for that hub: never sent along with a link.
      sendJson(res, 202, await this.request(body, body.source === "url" ? undefined : this.token(req)));
      return true;
    }
    if (path === "/host/v1/uploads" && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["name", "size", "folder"]);
      const made = await this.call("/uploads", { body });
      this.log("upload started", {});
      await this.refresh().catch(() => {});
      sendJson(res, 201, made);
      return true;
    }
    const piece = path.match(/^\/host\/v1\/uploads\/([0-9a-f-]{36})$/);
    if (piece && method === "PUT") {
      const offset = url.searchParams.get("offset") ?? "";
      if (!/^\d{1,16}$/.test(offset)) throw invalid("offset must be a byte count.");
      if (Number(req.headers["content-length"] ?? 0) > UPLOAD_PIECE) throw invalid("A piece may be at most 64 MiB.");
      // Streamed straight on to fetch, which alone writes the models folder and holds the size limits.
      const d = await this.call(`/uploads/${piece[1]}?offset=${offset}`, { method: "PUT", stream: req });
      if (d.state !== "uploading") await this.refresh().catch(() => {});
      sendJson(res, 200, d);
      return true;
    }
    if (path === "/host/v1/downloads" && method === "GET") {
      const answer = await this.call("/downloads");
      sendJson(res, 200, { ...answer, downloads: answer.downloads.map((d: { id: string; state: string }) => this.asListed(d)) });
      return true;
    }
    const one = path.match(/^\/host\/v1\/downloads\/([0-9a-f-]{36})$/);
    if (one && (method === "GET" || method === "DELETE")) {
      sendJson(res, 200, method === "GET" ? this.asListed(await this.call(`/downloads/${one[1]}`)) : await this.call(`/downloads/${one[1]}`, { method }));
      if (method === "DELETE") await this.refresh().catch(() => {});
      return true;
    }
    if (path === "/host/v1/files" && method === "GET") {
      sendJson(res, 200, await this.call("/record"));
      return true;
    }
    if (path === "/host/v1/models/files" && method === "GET") {
      const { files, folder, preview } = this.modelFiles(url.searchParams.get("model") ?? "");
      sendJson(res, 200, { files, folder: folder.name, preview });
      return true;
    }
    if (path === "/host/v1/models/files" && method === "DELETE") {
      // A request running on the model refuses the delete.
      sendJson(res, 200, await this.removeModel(url.searchParams.get("model") ?? "", url.searchParams.get("preview")));
      return true;
    }
    return false;
  }
}
