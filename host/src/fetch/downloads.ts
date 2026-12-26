// Downloads into the models folder's lyrica/ subfolder, the only place fetch
// can write. Each file arrives under a temporary name, is checked against
// the hub's checksum, and only then gets its real name and a line in the
// download record. Tokens are held in memory for one download, never written.
import { createHash, randomUUID, type Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  closeSync, ftruncateSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmdirSync, statSync, statfsSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import type { IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { VOICE_FILE, WHISPER_FILE, checkRepo, checkRepoPath, lowerEnding, verdict, type Card, type Hub, type HubFile, type Source } from "./hubs.ts";
import { DownloadError, NEEDS_TOKEN, plainError, type Net } from "./net.ts";
import { Folders, type Folder } from "../folders.ts";

export interface RecordEntry {
  path: string; // relative to its models folder: lyrica/...
  /** The models folder that holds it, as the host machine names it; the main folder when left out (folders.ts). */
  root?: string;
  size: number;
  sha256: string;
  verified: boolean;
  downloadedAt: string;
  source: Source;
  repo: string | null;
  revision: string | null;
  url: string | null;
  card: Card | null;
}

/** `uploading`: an upload waiting for, or receiving, its next piece; the browser sends them, nothing here fetches. */
export type DownloadState = "queued" | "downloading" | "uploading" | "verifying" | "done" | "failed" | "cancelled";

/** How far a piece may start ahead of what arrived (in the largest pieces, 256 MiB), and how long it waits for those before it. */
const AHEAD = 4;
const PIECE_WAIT = 60_000;
/** States in which a download or upload still owns its path and its share of the free space. */
const UNFINISHED: DownloadState[] = ["queued", "downloading", "uploading", "verifying"];

/** The most one upload request may carry. The browser sends 32 MiB pieces. */
export const UPLOAD_PIECE = 64 * 1024 * 1024;
/** What can be uploaded: model weights, never the small files of a folder. */
const UPLOADABLE = [".gguf", ".safetensors", ".bin"];

export interface Download {
  id: string;
  source: Source;
  repo: string | null;
  revision: string | null;
  url: string | null;
  path: string;
  size: number;
  received: number;
  state: DownloadState;
  verified: boolean | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The models folder it goes into, as the host machine names it; the main folder when left out (folders.ts). */
  root?: string;
  // Kept for the work itself, not shown:
  from: string;
  sha256: string | null;
  gitSha1: string | null;
  gated: boolean;
  card: Card | null;
  tokenHost: string | null;
  /** What the server said of the file whose first bytes are here, for one without a checksum: a changed file starts over. */
  version?: Version;
}

/** A file at an address, told from its replacement: its ETag, when it was last changed, and its size. */
interface Version { etag: string | null; modified: string | null; size: number }

export type DownloadRequest =
  | { source: "huggingface" | "modelscope" | "civitai"; repo: string; revision?: string; files: string[] }
  | { source: "url"; url: string; sha256?: string };

/** Which models folder a download goes into, by name: the one with the most free space when left out. */
export type FolderChoice = { folder?: string };

const MARGIN = 1024 ** 3;
/** A whole file read for its checksum: larger reads than the default 64 KiB are about 40% faster. */
const READ = { highWaterMark: 1024 ** 2 };
/** The files a lookup may read without saving them, and how large. */
const READABLE = ["config.json", "generation_config.json", "README.md"];
const READ_LIMIT = 1024 * 1024;
const PUBLIC_FIELDS = ["id", "source", "repo", "revision", "url", "path", "size", "received", "state", "verified", "error", "startedAt", "finishedAt"] as const;

export function shown(d: Download, link?: string) {
  // While a link downloads, its full form (query included) is shown, so what it carries is visible.
  return { ...Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, d[k]])), ...(link ? { url: link } : {}) };
}

const partName = (path: string) => join(dirname(path), `.${basename(path)}.lyrica-part`);

/** What tells one file from another at the same path. */
type FileOf = Pick<Download, "path" | "from" | "source" | "sha256" | "gitSha1" | "gated">;

/**
 * Whether two downloads to one path are of the same file, so one can carry on the other's partial file: by checksum,
 * or without one by address. A link's query isn't kept, so two links that had one can't be compared.
 */
function sameFile(a: FileOf, b: FileOf): boolean {
  const [x, y] = [a.sha256 ?? a.gitSha1, b.sha256 ?? b.gitSha1];
  return x && y ? x === y : a.from === b.from && !(a.source === "url" && (a.gated || b.gated));
}

export interface DownloaderOptions {
  /** The models folder; only its lyrica/ subfolder is written. */
  models: string;
  /** Every models folder, the main one first (folders.ts); only their lyrica/ subfolders are written. */
  folders?: Folders;
  /** Where the record and the download list are kept. */
  data: string;
  net: Net;
  hubs: { huggingface: Hub; modelscope: Hub; civitai: Hub };
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  free?: (dir: string) => number;
  /** The waits before each automatic retry after a temporary failure; tests shorten them. */
  retryDelays?: number[];
  /** How often a transfer's speed is looked at; tests shorten it. */
  slowWindow?: number;
}

/** A dropped connection or a busy server is retried from where it stopped, 5 times in a row without progress at most. */
const RETRY_DELAYS = [5_000, 15_000, 30_000, 60_000, 120_000];
/**
 * A CDN connection can sink to a trickle and stay there without ever going
 * quiet, so the 60 s idle timeout never ends it. Every SLOW_WINDOW the speed is
 * looked at, and a connection that has fallen below a tenth of its own best is
 * dropped and tried again from where it stopped; a new one usually runs fast.
 */
const SLOW_WINDOW = 30_000;
const SLOW_SHARE = 0.1;

export class Downloader {
  private readonly o: DownloaderOptions;
  private readonly folders: Folders;
  private downloads: Download[];
  private readonly tokens = new Map<string, string>();
  /** Full links with their query strings, in memory only. */
  private readonly links = new Map<string, string>();
  private current: { id: string; abort: AbortController } | null = null;
  /** Retries in a row without progress, and the bytes the last try had, per download; in memory only. */
  private readonly retries = new Map<string, { count: number; received: number }>();
  /** Downloads waiting before their next try, while others go on; in memory only. */
  private readonly waiting = new Set<string>();
  /**
   * The checksum so far of a download being retried, or of an upload between its pieces, and the bytes it covers, so
   * the partial file isn't read again; in memory only.
   */
  private readonly hashes = new Map<string, { sha256: Hash; bytes: number }>();
  private running = false;
  private lastSave = 0;
  private unsaved = false;

  constructor(o: DownloaderOptions) {
    this.o = o;
    this.folders = o.folders ?? new Folders([{ name: "Main", dir: o.models, hostPath: o.models }]);
    mkdirSync(join(this.folders.main.dir, "lyrica"), { recursive: true });
    mkdirSync(o.data, { recursive: true });
    this.downloads = this.readJson("downloads.json", []);
    // Interrupted downloads resume. An upload waits for its next piece from what is on disk, or is checked again.
    for (const d of this.downloads) {
      if (d.source === "upload") {
        if (d.state === "uploading" || d.state === "verifying") {
          // A stop between a piece's write and its trim can leave the part past the file's size.
          if (this.partSize(d) > d.size) trimPart(partName(this.full(d)), d.size);
          d.received = this.partSize(d);
          // A whole upload whose last piece arrived just before the stop is checked now.
          if (d.received === d.size) d.state = "verifying";
        }
      } else if (d.state === "downloading" || d.state === "verifying") d.state = "queued";
    }
    this.save();
    this.removeStrayParts();
    for (const d of this.downloads) if (d.source === "upload" && d.state === "verifying") void this.finishUpload(d);
  }

  /** The folder a download or record entry is in; a folder whose drive isn't mounted refuses. */
  private folderOf(x: { root?: string }): Folder {
    const f = x.root ? this.folders.list.find((f) => f.hostPath === x.root) : this.folders.main;
    if (!f || !this.folders.present(f)) throw new DownloadError(`The models folder ${f?.name ?? x.root} isn't mounted.`, 409);
    return f;
  }

  /** A download's file inside the container. */
  private full(d: Download): string {
    return join(this.folderOf(d).dir, d.path);
  }

  /** A folder's lyrica/, the only place written. */
  private lyrica(f: Folder): string {
    return join(f.dir, "lyrica");
  }

  /**
   * The folder a new download of `size` bytes goes into: the one named, or
   * the present folder with the most free space (docs/briefs/models-folders.md).
   */
  private pick(size: number, name: unknown, what: string): Folder {
    if (name !== undefined && typeof name !== "string") throw new DownloadError("folder must be a folder's name.");
    if (name !== undefined) {
      const f = this.folders.list.find((x) => x.name === name);
      if (!f) throw new DownloadError(`There's no models folder named ${name}.`, 404);
      if (!this.folders.present(f)) throw new DownloadError(`The models folder ${name} isn't mounted.`, 409);
      if (size + MARGIN > this.room(f)) throw new DownloadError(`There isn't enough free space in ${name} for this ${what}.`, 507);
      return f;
    }
    const best = this.folders.readable.map((f) => ({ f, room: this.room(f) })).sort((a, b) => b.room - a.room)[0]!;
    if (size + MARGIN > best.room) throw new DownloadError(`There isn't enough free space for this ${what}.`, 507);
    return best.f;
  }

  /** The present folder that already holds a path, if any. */
  private holder(path: string): Folder | undefined {
    return this.folders.readable.find((f) => existsSync(join(f.dir, path)));
  }

  private partSize(d: Download): number {
    try {
      return statSync(partName(this.full(d))).size;
    } catch {
      return 0;
    }
  }

  /** A partial file is kept while a listed download may still resume it: any under way there, or a failed one of the same file. */
  private ownsPart(d: Download): boolean {
    return this.downloads.some((x) => x.path === d.path && x.root === d.root && (UNFINISHED.includes(x.state) || (x.state === "failed" && sameFile(x, d))));
  }

  /** The failed download of the same file that a new one can carry on: its folder, and the bytes its partial file has. */
  private partial(d: FileOf): { folder: Folder; have: number } | undefined {
    for (const folder of this.folders.readable) {
      const last = this.failedAt(d.path, folder);
      const have = last && sameFile(last, d) ? this.partSize(last) : 0;
      if (have) return { folder, have };
    }
  }

  /** The last failed download to a path in a folder, whose partial file is there. */
  private failedAt(path: string, f: Folder): Download | undefined {
    return this.downloads.findLast((x) => x.state === "failed" && x.path === path && (x.root ?? this.folders.main.hostPath) === f.hostPath);
  }

  /** Deletes partial files under lyrica/ that no listed download can resume, such as one whose failed download was cleared. */
  private removeStrayParts(): void {
    const kept = new Set<string>();
    for (const d of this.downloads.filter((x) => this.ownsPart(x))) {
      try {
        kept.add(partName(this.full(d)));
      } catch {}
    }
    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && e.name.startsWith(".") && e.name.endsWith(".lyrica-part") && !kept.has(full)) {
          try {
            unlinkSync(full);
          } catch {}
        }
      }
    };
    for (const f of this.folders.readable) walk(this.lyrica(f));
  }

  private readJson<T>(name: string, fallback: T): T {
    const path = join(this.o.data, name);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
  }

  private writeJson(name: string, value: unknown): void {
    const path = join(this.o.data, name);
    writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  /** The list is also in memory: a disk too full to write it is logged, and the next change tries again. */
  private save(): void {
    this.lastSave = Date.now();
    try {
      this.writeJson("downloads.json", this.downloads);
      this.unsaved = false;
    } catch (e) {
      if (!this.unsaved) this.o.log("download list not saved", { reason: (e as { code?: string }).code ?? "unknown" });
      this.unsaved = true;
    }
  }

  record(): RecordEntry[] {
    return this.readJson("record.json", []);
  }

  /** Free bytes in a folder (the main one when left out). */
  free(f: Folder = this.folders.main): number {
    if (this.o.free) return this.o.free(f.dir);
    const s = statfsSync(this.lyrica(f));
    return s.bavail * s.bsize;
  }

  /** The most free bytes any present folder has: what one download can use at most. */
  mostFree(): number {
    return Math.max(...this.folders.readable.map((f) => this.room(f)));
  }

  list(): Download[] {
    return [...this.downloads].reverse();
  }

  /** A download as listed: a link in flight shows its full form, and a download into an extra folder names it. */
  shown(d: Download) {
    const folder = d.root ? (this.folders.list.find((f) => f.hostPath === d.root)?.name ?? null) : null;
    // One waiting for its next try is still on its way, though others go on meanwhile.
    const waits = d.state === "queued" && this.waiting.has(d.id);
    return { ...shown(d, this.links.get(d.id)), ...(waits ? { state: "downloading" } : {}), ...(folder ? { folder } : {}) };
  }

  get(id: string): Download | undefined {
    return this.downloads.find((d) => d.id === id);
  }

  start(): void {
    void this.work();
  }

  private hub(source: Source): Hub {
    if (source === "huggingface") return this.o.hubs.huggingface;
    if (source === "modelscope") return this.o.hubs.modelscope;
    if (source === "civitai") return this.o.hubs.civitai;
    throw new DownloadError("Unknown source.");
  }

  /** A repository's files, each marked allowed or not, present or not, fitting or not. */
  async listRepo(source: Source, repo: string, revision: string | undefined, token?: string) {
    const hub = this.hub(source);
    const listing = await hub.list(checkRepo(repo, hub), revision, token);
    const record = this.record();
    const free = this.mostFree();
    return {
      source,
      repo,
      revision: listing.revision,
      gated: listing.gated,
      card: listing.card,
      free,
      files: listing.files.map((f) => {
        const dest = this.destination(source, repo, f.path);
        const v = verdict(f.path);
        const part = this.partial({ path: dest, from: hub.fileUrl(repo, listing.revision, f.path), source, sha256: f.sha256, gitSha1: f.gitSha1, gated: listing.gated });
        return {
          path: f.path,
          size: f.size,
          sha256: f.sha256,
          allowed: v.allowed,
          reason: v.reason,
          present: record.some((r) => r.path === dest && (!f.sha256 || r.sha256 === f.sha256) && this.folders.recorded(r)),
          fits: f.size + MARGIN <= free || (!!part && f.size - part.have + MARGIN <= this.room(part.folder)),
        };
      }),
    };
  }

  /**
   * One small file of a repository, returned as text and never written:
   * config.json, generation_config.json or README.md, at most 1 MB, through
   * the same guard, redirects and token rule as a download. With the
   * revision it came from and the card's base model, for a lookup.
   */
  async readFile(source: Source, repo: string, revision: string | undefined, path: string, token?: string) {
    if (!READABLE.includes(path)) throw new DownloadError(`Only ${READABLE.join(", ")} can be read.`, 403);
    const hub = this.hub(source);
    const listing = await hub.list(checkRepo(repo, hub), revision, token);
    const file = listing.files.find((f) => f.path === path);
    if (!file) throw new DownloadError(`${path} isn't in that repository.`, 404);
    if (file.size > READ_LIMIT) throw new DownloadError(`${path} is larger than 1 MB.`, 403);
    const res = await this.o.net.get({ url: hub.fileUrl(repo, listing.revision, path), token, tokenHost: hub.host });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of res) {
      size += (c as Buffer).length;
      if (size > READ_LIMIT) {
        res.destroy();
        throw new DownloadError(`${path} is larger than 1 MB.`, 403);
      }
      chunks.push(c as Buffer);
    }
    return { source, repo, revision: listing.revision, card: listing.card, path, text: Buffer.concat(chunks).toString("utf8") };
  }

  private destination(source: Source, repo: string, path: string): string {
    return lowerEnding(posix.join("lyrica", source, repo, checkRepoPath(path)));
  }

  /** Queues downloads. Everything is checked first; one refused file refuses the request. */
  async request(req: DownloadRequest & FolderChoice, token?: string): Promise<Download[]> {
    const now = new Date().toISOString();
    const made: Download[] = [];
    let link: string | null = null;
    const base = { received: 0, state: "queued" as const, verified: null, error: null, startedAt: now, finishedAt: null };
    if (req.source === "url") {
      // A link could carry data out of the host in its path or query, so links
      // are kept short, one at a time, and shown in full in the downloads list.
      if (typeof req.url !== "string" || req.url.length > 1024) throw new DownloadError("A link may be at most 1024 characters.", 403);
      if (this.downloads.some((d) => d.source === "url" && ["queued", "downloading", "verifying"].includes(d.state))) {
        throw new DownloadError("A link is already downloading; start this one when it's done.", 409);
      }
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        throw new DownloadError("That isn't a link.");
      }
      if (url.protocol !== "https:") throw new DownloadError("Only https links are allowed.");
      if (url.username || url.password) throw new DownloadError("A link may not carry a user name or password.", 403);
      let name: string;
      try {
        name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      } catch {
        throw new DownloadError("The link's file name isn't valid.");
      }
      const v = verdict(name);
      if (!v.allowed) throw new DownloadError(v.reason!, 403);
      if (req.sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(req.sha256)) throw new DownloadError("sha256 must be 64 hex characters.");
      const path = lowerEnding(posix.join("lyrica", "url", url.hostname, checkRepoPath(name)));
      // A signed link's query (and any user and password in it) are credentials:
      // kept in memory for the transfer, never written down or shown.
      const shownUrl = `${url.protocol}//${url.host}${url.pathname}`;
      if (url.search) link = url.href;
      made.push({
        ...base, id: randomUUID(), source: "url", repo: null, revision: null, url: shownUrl, path, size: 0,
        from: shownUrl, sha256: req.sha256?.toLowerCase() ?? null, gitSha1: null, gated: !!url.search, card: null, tokenHost: null,
      });
    } else {
      const hub = this.hub(req.source);
      if (!Array.isArray(req.files) || !req.files.length) throw new DownloadError("Name at least one file.");
      for (const f of req.files) {
        const v = verdict(checkRepoPath(f));
        if (!v.allowed) throw new DownloadError(`${f}: ${v.reason}`, 403);
      }
      const listing = await hub.list(checkRepo(req.repo, hub), req.revision, token);
      if (listing.gated && !token) throw new DownloadError(NEEDS_TOKEN, 403);
      for (const want of req.files) {
        const f: HubFile | undefined = listing.files.find((x) => x.path === want);
        if (!f) throw new DownloadError(`${want} isn't in that repository.`);
        made.push({
          ...base, id: randomUUID(), source: req.source, repo: req.repo, revision: listing.revision, url: null,
          path: this.destination(req.source, req.repo, f.path), size: f.size,
          from: hub.fileUrl(req.repo, listing.revision, f.path), sha256: f.sha256, gitSha1: f.gitSha1,
          gated: listing.gated, card: listing.card, tokenHost: hub.host,
        });
      }
    }
    const record = this.record().filter((r) => this.folders.recorded(r));
    for (const d of made) {
      const there = this.holder(d.path);
      // A path another folder already holds would be a duplicate: the record's own file is downloaded again in place.
      const own = record.find((r) => r.path === d.path);
      if (there && (!own || (own.root ?? this.folders.main.hostPath) !== there.hostPath)) throw new DownloadError(`${d.path} is already there, and the host didn't download it.`);
      if (d.source === "url" && own && own.url !== d.url && own.sha256 !== d.sha256) {
        throw new DownloadError(`${basename(d.path)} is already on this host, from another link. Delete it first to download this one.`);
      }
      if (this.downloads.some((x) => x.path === d.path && UNFINISHED.includes(x.state))) {
        throw new DownloadError(`${d.path} is already downloading.`);
      }
    }
    // Every file of one request goes into one folder: a split model's parts must be side by side. A file already
    // recorded stays where it is, and one that failed part way carries on where its first bytes are, if the rest fits.
    const again = made.map((d) => record.find((r) => r.path === d.path)).find(Boolean);
    const wanted = (f: Folder) => made.reduce((n, d) => {
      const part = this.partial(d);
      return n + Math.max(d.size - (part?.folder === f ? part.have : 0), 0);
    }, 0);
    const started = made.map((d) => this.partial(d)?.folder).find((f) => f && (req.folder === undefined || req.folder === f.name) && wanted(f) + MARGIN <= this.room(f));
    const folder = again ? this.folderOf(again) : started ?? this.pick(made.reduce((n, d) => n + d.size, 0), req.folder, "download");
    if (again && req.folder !== undefined && req.folder !== folder.name) throw new DownloadError(`${again.path} is already in ${folder.name}.`, 409);
    if (again && wanted(folder) + MARGIN > this.room(folder)) throw new DownloadError("There isn't enough free space for this download.", 507);
    for (const d of made) if (folder !== this.folders.main) d.root = folder.hostPath;
    for (const d of made) {
      // A hub's token goes with that hub's downloads only, never with a link.
      if (token && d.tokenHost) this.tokens.set(d.id, token);
      if (link) this.links.set(d.id, link);
      // A partial file of another file at this path would end up as the start of this one.
      const last = this.failedAt(d.path, folder);
      if (last && sameFile(last, d)) {
        d.received = this.partSize(d);
        if (last.version) d.version = last.version;
      }
      else this.removePart(d);
      this.downloads.push(d);
    }
    this.save();
    this.start();
    return made;
  }

  /** A folder's free bytes, less those promised to the downloads under way. */
  private room(f: Folder): number {
    return this.free(f) - this.reserved(undefined, f);
  }

  /** Bytes still to come for the downloads queued or under way on a folder's drive, which another folder may share. */
  private reserved(except: Download | undefined, f: Folder): number {
    const drive = (x: Folder) => statSync(this.lyrica(x)).dev;
    const at = drive(f);
    const here = new Set(this.folders.readable.filter((x) => drive(x) === at).map((x) => x.hostPath));
    return this.downloads
      .filter((d) => d !== except && UNFINISHED.includes(d.state) && here.has(d.root ?? this.folders.main.hostPath))
      .reduce((n, d) => n + Math.max(d.size - d.received, 0), 0);
  }

  /** Cancels an unfinished download (deleting its partial file) or clears a finished one (deleting a failed one's). */
  cancel(id: string): void {
    const d = this.get(id);
    if (!d) throw new DownloadError("No such download.", 404);
    if (UNFINISHED.includes(d.state)) {
      if (this.current?.id === id) this.current.abort.abort();
      d.state = "cancelled";
      d.finishedAt = new Date().toISOString();
      this.tokens.delete(id);
      this.links.delete(id);
      this.hashes.delete(id);
      this.removePart(d);
    } else {
      this.downloads = this.downloads.filter((x) => x !== d);
      // A failed download kept its partial file to resume; once cleared, nothing will.
      if (d.state === "failed" && !this.ownsPart(d)) this.removePart(d);
    }
    this.save();
  }

  /**
   * Starts an upload of one file from the user's computer, to
   * lyrica/upload/<name>, or carries on an unfinished one with the same name
   * and size from what arrived. Free space is checked for the whole file.
   */
  startUpload(req: { name?: unknown; size?: unknown; folder?: unknown }): Download {
    const { name, size } = req;
    if (typeof name !== "string" || !name || name.length > 255 || /[/\\\0]/.test(name) || name.startsWith(".")) throw new DownloadError("That isn't a file name.");
    if (!UPLOADABLE.some((e) => name.toLowerCase().endsWith(e))) throw new DownloadError("Only GGUF, safetensors and .bin files can be uploaded.", 403);
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) throw new DownloadError("size must be the file's size in bytes.");
    const path = lowerEnding(posix.join("lyrica", "upload", name));
    const going = this.downloads.find((d) => d.path === path && UNFINISHED.includes(d.state));
    if (going) {
      if (going.source !== "upload" || going.state !== "uploading" || going.size !== size) throw new DownloadError(`${name} is already ${going.source === "upload" ? "uploading" : "downloading"}.`, 409);
      going.received = this.partSize(going);
      this.save();
      return going;
    }
    if (this.holder(path)) {
      throw new DownloadError(this.record().some((r) => r.path === path) ? `${name} is already on this host. Delete it first to upload it again.` : `${path} is already there, and the host didn't put it there.`);
    }
    const folder = this.pick(size, req.folder, "upload");
    const full = join(folder.dir, path);
    this.makeDirs(dirname(full), folder);
    const part = partName(full);
    // An empty partial file, replacing any stray one; O_NOFOLLOW so a planted symlink isn't followed.
    closeSync(openSync(part, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o644));
    const d: Download = {
      id: randomUUID(), source: "upload", repo: null, revision: null, url: null, path, size, received: 0,
      state: "uploading", verified: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
      from: "", sha256: null, gitSha1: null, gated: false, card: null, tokenHost: null,
      ...(folder !== this.folders.main ? { root: folder.hostPath } : {}),
    };
    this.downloads.push(d);
    this.save();
    this.o.log("upload started", { id: d.id });
    return d;
  }

  /** Uploads receiving a piece now, and when it is in: one piece at a time each, the next waiting its turn. */
  private readonly receiving = new Map<string, Promise<unknown>>();

  /**
   * Appends one piece of an upload, which must start where the partial file
   * ends (`offset`) and never run past the file's size or UPLOAD_PIECE. A
   * piece cut off part way keeps what arrived. The last piece starts the
   * check.
   */
  async receivePiece(id: string, offset: number, body: Readable | AsyncIterable<Buffer>): Promise<Download> {
    const d = this.get(id);
    if (!d || d.source !== "upload") throw new DownloadError("No such upload.", 404);
    if (d.state !== "uploading") throw new DownloadError("This upload isn't waiting for more.", 409);
    // A browser keeps the next pieces on their way while one is written, so the link never idles: a piece waits its
    // turn, a little while for those before it that haven't arrived yet.
    const part = partName(this.full(d));
    let have = 0;
    for (const until = Date.now() + PIECE_WAIT; ; ) {
      while (this.receiving.has(id)) await this.receiving.get(id)!.catch(() => {});
      if (d.state !== "uploading") throw new DownloadError("This upload isn't waiting for more.", 409);
      have = this.partSize(d);
      if (offset <= have || offset - have > AHEAD * UPLOAD_PIECE || Date.now() > until) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (offset !== have) {
      d.received = have;
      throw new DownloadError(`The upload has ${have} bytes; send from there.`, 409);
    }
    let release!: () => void;
    this.receiving.set(id, new Promise<void>((r) => { release = r; }));
    let got = 0;
    let sum = this.hashes.get(id);
    if (!have) this.hashes.set(id, (sum = { sha256: createHash("sha256"), bytes: 0 }));
    try {
      const count = new Transform({
        transform: (chunk: Buffer, _enc, done) => {
          got += chunk.length;
          if (got > UPLOAD_PIECE) return done(new DownloadError("A piece may be at most 64 MiB."));
          if (have + got > d.size) return done(new DownloadError("That is more than the file's size."));
          if (sum) sum.sha256.update(chunk), (sum.bytes += chunk.length);
          done(null, chunk);
        },
      });
      const fd = openSync(part, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW);
      await pipeline(body, count, createWriteStream(part, { fd }));
    } finally {
      if (d.state === "uploading") {
        // A refused or broken piece keeps only whole bytes up to the size; the next piece starts from there.
        const now = this.partSize(d);
        if (now > d.size) trimPart(part, d.size);
        d.received = Math.min(now, d.size);
        // A piece cut off may not all be in the file: the check then reads the file.
        if (sum?.bytes !== d.received) this.hashes.delete(id);
        this.save();
      }
      this.receiving.delete(id);
      release();
    }
    if (d.state === "uploading" && d.received === d.size) void this.finishUpload(d);
    return d;
  }

  /** The whole upload arrived: it must be what its name says, then it gets its real name and a line in the record, unverified. */
  private async finishUpload(d: Download): Promise<void> {
    d.state = "verifying";
    this.save();
    try {
      const final = this.full(d);
      const part = partName(final);
      checkFormat(part, d.path);
      let hash = this.hashes.get(d.id)?.sha256;
      if (!hash) await pipeline(createReadStream(part, READ), (hash = createHash("sha256")));
      if ((d.state as DownloadState) === "cancelled") return;
      const entry: RecordEntry = {
        path: d.path, size: d.size, sha256: hash.digest("hex"), verified: false, downloadedAt: new Date().toISOString(),
        source: "upload", repo: null, revision: null, url: null, card: null, ...(d.root ? { root: d.root } : {}),
      };
      // Recorded first: if that fails, the file stays partial, and a line without its file doesn't count.
      this.writeJson("record.json", [...this.record().filter((r) => r.path !== d.path), entry]);
      renameSync(part, final);
      d.state = "done";
      d.verified = false;
      this.o.log("uploaded", { id: d.id });
    } catch (e) {
      if ((d.state as DownloadState) === "cancelled") return;
      d.state = "failed";
      d.error = plainError(e).message;
      this.removePart(d);
      this.o.log("upload failed", { id: d.id });
    } finally {
      this.hashes.delete(d.id);
      d.finishedAt = d.finishedAt ?? new Date().toISOString();
      this.save();
    }
  }

  private removePart(d: Download): void {
    try {
      unlinkSync(partName(this.full(d)));
    } catch {}
  }

  private async work(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const d = this.downloads.find((x) => x.state === "queued" && !this.waiting.has(x.id));
        if (!d) break;
        await this.one(d);
      }
    } finally {
      this.running = false;
    }
  }

  private async one(d: Download): Promise<void> {
    const abort = new AbortController();
    this.current = { id: d.id, abort };
    const token = this.tokens.get(d.id);
    // The checksum, and how many bytes of the partial file it covers.
    let sum: { sha256: Hash; bytes: number } | null = null;
    try {
      const final = this.full(d);
      const part = partName(final);
      const link = this.links.get(d.id);
      if (d.gated && !token && !link) throw new DownloadError("Start this download again to give the token.");
      this.makeDirs(dirname(final), this.folderOf(d));
      d.state = "downloading";
      this.save();
      let have = existsSync(part) ? statSync(part).size : 0;
      // Whole, but stopped before its check: a server refuses a range that starts at the end (416), so the last byte
      // is asked for again.
      if (have && have === (d.size || d.version?.size)) truncateSync(part, --have);
      // A retry carries on the checksum it had, when the partial file is exactly what it covers; otherwise it is
      // read again from the file (after a restart, that is minutes for a large one).
      const kept = this.hashes.get(d.id);
      this.hashes.delete(d.id);
      const reuse = !!kept && have > 0 && kept.bytes === have;
      const sha256 = reuse ? kept!.sha256 : createHash("sha256");
      if (have && !reuse) for await (const c of createReadStream(part, READ)) sha256.update(c as Buffer);
      sum = { sha256, bytes: have };
      const res = await this.o.net.get({
        url: link ?? d.from, token, tokenHost: d.tokenHost ?? undefined, signal: abort.signal,
        headers: have ? { range: `bytes=${have}-`, ...ifSame(d.version) } : {},
      });
      if (have && (res.statusCode !== 206 || replaced(d.version, res))) {
        // The server ignored the range, or has another file at this address now: start again.
        res.destroy();
        truncateSync(part, 0);
        have = 0;
        return this.restartFresh(d);
      }
      // Only a file nothing else can tell is wrong: a hub's has a checksum, and its CDNs name one file differently.
      if (!have && !d.sha256 && !d.gitSha1) d.version = { etag: res.headers.etag ?? null, modified: res.headers["last-modified"] ?? null, size: Number(res.headers["content-length"]) || 0 };
      // Civitai gives sizes in kilobytes, as fractions: the transfer's own length is the exact one.
      const exact = Number(res.headers["content-length"]);
      if (d.source === "civitai" && !have && Number.isFinite(exact) && exact > 0) d.size = exact;
      if (!d.size) {
        // A link: its size is known only now. Refuse one that doesn't say, and check the space again.
        const length = Number(res.headers["content-length"]);
        if (!Number.isFinite(length) || length <= 0) {
          res.destroy();
          throw new DownloadError("The link doesn't say how big the file is, so it isn't downloaded.", 400);
        }
        d.size = length + have;
        if (length + MARGIN > this.free(this.folderOf(d)) - this.reserved(d, this.folderOf(d))) {
          res.destroy();
          throw new DownloadError("There isn't enough free space for this download.", 507);
        }
      }
      // The git blob hash starts with a header, so it can only be checked from the start.
      const sha1 = d.gitSha1 && !have ? createHash("sha1").update(`blob ${d.size}\0`) : null;
      d.received = have;
      const count = new Transform({
        transform: (chunk: Buffer, _enc, done) => {
          sha256.update(chunk);
          sha1?.update(chunk);
          sum!.bytes += chunk.length;
          d.received += chunk.length;
          // Never more than the file's size: a server sending more is cut off.
          if (d.received > d.size) return done(new DownloadError("The server sent more than the file's size.", 400));
          if (Date.now() - this.lastSave > 2000) this.save();
          done(null, chunk);
        },
      });
      // O_NOFOLLOW: a symlink planted at the partial file's name isn't followed.
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | (have ? fsConstants.O_APPEND : fsConstants.O_TRUNC);
      const window = this.o.slowWindow ?? SLOW_WINDOW;
      let best = 0;
      let mark = d.received;
      const watch = setInterval(() => {
        const rate = (d.received - mark) / window;
        mark = d.received;
        if (best > 0 && rate < best * SLOW_SHARE) res.destroy(new DownloadError("The connection slowed to a trickle.", 503));
        else best = Math.max(best, rate);
      }, window);
      const out = createWriteStream(part, { fd: openSync(part, flags, 0o644) });
      const closed = new Promise<void>((r) => out.once("close", r));
      try {
        await pipeline(res, count, out, { signal: abort.signal });
      } catch (e) {
        // What came but wasn't written yet is lost with the connection: the file, once closed, says what is here.
        await closed;
        d.received = this.partSize(d);
        throw e;
      } finally {
        clearInterval(watch);
      }
      if (d.size && d.received !== d.size) throw new DownloadError("The download ended early.", 503);
      d.state = "verifying";
      this.save();
      const got = sha256.digest("hex");
      let verified: boolean;
      if (d.sha256) verified = got === d.sha256.toLowerCase() || fail();
      else if (sha1) verified = sha1.digest("hex") === d.gitSha1 || fail();
      else verified = false;
      checkFormat(part, d.path);
      const entry: RecordEntry = {
        path: d.path, size: d.received, sha256: got, verified, downloadedAt: new Date().toISOString(),
        source: d.source, repo: d.repo, revision: d.revision, url: d.url, card: d.card, ...(d.root ? { root: d.root } : {}),
      };
      // Recorded first: if that fails, the file stays partial, and a line without its file doesn't count.
      this.writeJson("record.json", [...this.record().filter((r) => r.path !== d.path), entry]);
      renameSync(part, final);
      d.state = "done";
      d.verified = verified;
      this.retries.delete(d.id);
      this.o.log("downloaded", { id: d.id, verified });
    } catch (error) {
      const e = plainError(error);
      // A wrong or broken file leaves nothing behind; a broken connection, a
      // busy server, a timeout or a full disk keeps the partial file to resume.
      const temporary = !(e instanceof ChecksumMismatch) && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500);
      // Only the network or the server is tried again, not a refusal such as a missing token, nor the disk (507).
      const network = temporary && e.status !== 0 && e.status !== 507;
      // A checksum already finished (a failure while checking) can't be carried on.
      const resumable = d.state === "downloading" ? sum : null;
      if (d.state !== "cancelled" && network && this.retryLater(d)) {
        d.state = "queued";
        if (resumable) this.hashes.set(d.id, resumable);
      } else if (d.state === "cancelled") {
        this.removePart(d);
      } else {
        d.state = "failed";
        d.error = e.message;
        if (!temporary) this.removePart(d);
        this.o.log("download failed", { id: d.id });
      }
    } finally {
      if (d.state !== "queued") {
        d.finishedAt = d.finishedAt ?? new Date().toISOString();
        this.tokens.delete(d.id);
        this.links.delete(d.id);
        this.hashes.delete(d.id);
      }
      this.current = null;
      this.save();
    }
  }

  /** Creates the folders under a models folder's lyrica/, refusing a symlink anywhere on the way. */
  private makeDirs(dir: string, f: Folder): void {
    const root = this.lyrica(f);
    let at = root;
    for (const p of relative(root, dir).split(sep).filter(Boolean)) {
      at = join(at, p);
      try {
        if (lstatSync(at).isSymbolicLink()) throw new DownloadError("A symlink is in the way of this download.", 400);
      } catch (e) {
        if (e instanceof DownloadError) throw e;
        mkdirSync(at);
      }
    }
  }

  /**
   * Sets a temporary failure to be tried again after a wait, in which the
   * other downloads go on. False when it has failed this many times in a row
   * without receiving anything more, so it isn't tried again.
   */
  private retryLater(d: Download): boolean {
    const delays = this.o.retryDelays ?? RETRY_DELAYS;
    const last = this.retries.get(d.id);
    const count = last && d.received <= last.received ? last.count : 0;
    if (count >= delays.length) {
      this.retries.delete(d.id);
      return false;
    }
    this.retries.set(d.id, { count: count + 1, received: d.received });
    this.o.log("download retrying", { id: d.id, attempt: count + 1 });
    this.waiting.add(d.id);
    setTimeout(() => {
      this.waiting.delete(d.id);
      this.start();
    }, delays[count]);
    return true;
  }

  private restartFresh(d: Download): void {
    d.state = "queued";
    d.received = 0;
    // A link's size came from the file that was there.
    if (d.source === "url") d.size = 0;
    delete d.version;
  }

  /**
   * Deletes one file inside lyrica/, with no symlink on the way, and its
   * line in the record if it has one.
   */
  async remove(path: unknown, selectedRoot?: string | null): Promise<string> {
    const refuse = (m: string) => new DownloadError(m, 403);
    if (typeof path !== "string" || !path.startsWith("lyrica/") || path.includes("\\") || path.includes("\0")) throw refuse("That path is outside the host's downloads.");
    const parts = path.split("/").slice(1);
    if (parts.some((p) => p === ".." || p === "." || p === "")) throw refuse("That path is outside the host's downloads.");
    // null selects Main. Only older callers omit the choice and need a path lookup.
    const folder = selectedRoot === undefined ? this.holder(path) : selectedRoot === null ? this.folders.main : this.folderOf({ root: selectedRoot });
    if (!folder) throw new DownloadError("No such file.", 404);
    const root = this.lyrica(folder);
    const full = resolve(root, ...parts);
    if (!full.startsWith(root + sep)) throw refuse("That path is outside the host's downloads.");
    // No symlink anywhere between lyrica/ and the file.
    let at = root;
    for (const p of parts) {
      at = join(at, p);
      let st;
      try {
        st = lstatSync(at);
      } catch {
        throw new DownloadError("No such file.", 404);
      }
      if (st.isSymbolicLink()) throw refuse("That path is outside the host's downloads.");
    }
    // The person asked for this file to go: no checksum pass (it read whole models, minutes on large ones), no other check.
    if (!statSync(full).isFile()) throw refuse("Not a regular file.");
    // A download's partial file is fetch's own until it finishes or is cancelled.
    if (full.endsWith(".lyrica-part")) throw refuse("File still downloading.");
    unlinkSync(full);
    const kept = this.record().filter((r) => !(r.path === path && (r.root ?? this.folders.main.hostPath) === folder.hostPath));
    try {
      this.writeJson("record.json", kept);
    } catch (e) {
      // The file is gone, and its line doesn't count without it.
      this.o.log("download record not saved", { reason: (e as { code?: string }).code ?? "unknown" });
    }
    // Remove folders left empty, up to lyrica/.
    for (let dir = dirname(full); dir !== root && dir.startsWith(root); dir = dirname(dir)) {
      if (readdirSync(dir).length) break;
      rmdirSync(dir);
    }
    this.o.log("deleted", { path: relative(folder.dir, full) });
    return path;
  }
}

/** Asks for the rest only of the file the first bytes came from. A weak ETag can't be asked by; the answer's is compared instead (`replaced`). */
function ifSame(v?: Version): Record<string, string> {
  const by = v?.etag ? (v.etag.startsWith("W/") ? null : v.etag) : v?.modified;
  return by ? { "if-range": by } : {};
}

/** Whether a partial answer (206) is of another file than the first bytes came from. */
function replaced(v: Version | undefined, res: IncomingMessage): boolean {
  if (!v) return false;
  const total = Number(res.headers["content-range"]?.split("/")[1]);
  const { etag, "last-modified": modified } = res.headers;
  return (v.size > 0 && total > 0 && total !== v.size) || (v.etag && etag ? v.etag !== etag : !!v.modified && !!modified && v.modified !== modified);
}

class ChecksumMismatch extends DownloadError {}

/** Trims an upload's partial file to its size, through an O_NOFOLLOW descriptor like every other write to it. */
function trimPart(part: string, size: number): void {
  const fd = openSync(part, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW);
  try {
    ftruncateSync(fd, size);
  } finally {
    closeSync(fd);
  }
}

/** The file is what its name says: a GGUF header, a readable safetensors header, an ONNX file, a plain voice array or a whisper.cpp file. */
function checkFormat(path: string, name: string): void {
  const head = Buffer.alloc(8);
  const fd = openSync(path, "r");
  let header: Buffer | null = null;
  try {
    readSync(fd, head, 0, 8, 0);
    if (name.endsWith(".safetensors")) {
      const n = Number(head.readBigUInt64LE());
      if (n > 0 && n < 100 * 1024 * 1024) {
        header = Buffer.alloc(n);
        readSync(fd, header, 0, n, 8);
      }
    }
  } finally {
    closeSync(fd);
  }
  const bad = () => {
    throw new ChecksumMismatch("The file isn't a valid model file, so it was deleted.");
  };
  if (name.endsWith(".gguf") && head.toString("latin1", 0, 4) !== "GGUF") bad();
  // A voice is plain float32 numbers: not a pickle (opcode 0x80 and a
  // protocol), not a zip (PyTorch's format), and whole numbers of 4 bytes.
  if (VOICE_FILE.test(name.toLowerCase())) {
    const pickle = head[0] === 0x80 && head[1]! >= 2 && head[1]! <= 5;
    const zip = head.toString("latin1", 0, 4) === "PK\x03\x04";
    if (pickle || zip || statSync(path).size % 4 !== 0) {
      throw new ChecksumMismatch("The voice file isn't a plain array of numbers, so it was deleted.");
    }
  }
  // whisper.cpp's ggml format starts with its magic, 0x67676d6c little-endian.
  if (WHISPER_FILE.test(name.toLowerCase()) && head.toString("latin1", 0, 4) !== "lmgg") bad();
  // ONNX is a protocol buffer that starts with its IR version (field 1, a varint).
  if (name.endsWith(".onnx") && head[0] !== 0x08) bad();
  if (name.endsWith(".safetensors")) {
    try {
      if (!header || typeof JSON.parse(header.toString("utf8")) !== "object") bad();
    } catch {
      bad();
    }
  }
}

function fail(): never {
  throw new ChecksumMismatch("The file's checksum doesn't match the hub's, so it was deleted.");
}
