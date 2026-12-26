import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { afterEach } from "vitest";
import { fingerprint, pairingProofs } from "../src/index.ts";
import { makeIdentity } from "../src/models/host.ts";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))); });

export interface HostModel {
  displayName?: string;
  ablate?: boolean;
  id: string; kind?: "chat" | "embedding" | "rerank" | "transcribe" | "speak"; contextLength?: number; tools?: boolean; reasoning?: string[] | null; opensThinking?: boolean; efforts?: Record<string, string>; loras?: { file: string; strength: number }[]; sha256?: string | null;
  downloaded?: boolean; folder?: string; identity?: Record<string, unknown> | null;
  /** The sampling its file recommends. */
  sampling?: Record<string, number>;
  /** What the host runs it on in llama.cpp's place, and the requests it serves at once (1). */
  engine?: "maya" | "strata"; parallel?: number;
  /** A speak model's voices. */
  voices?: { id: string; language: string }[];
}
export interface Recipe { id: string; name: string; state: "proposed" | "confirmed" | "ignored"; does: string[]; parts: { role: string; file: string | null; missing?: { source: string; repo: string; path: string } }[] }

/**
 * A model host as host/PAIRING.md and host/API.md describe it, on 127.0.0.1:
 * TLS 1.3 asking for any client certificate, POST /pair/v1 with the pairing
 * proofs, pinned clients only everywhere else, /v1 (models and streaming
 * chat), /host/v1/models, status, pause and resume.
 */
export async function fakeHost(opts: { name?: string; models?: HostModel[]; /** How long a transcription takes, as on a busy GPU. */ transcribeMs?: number; port?: number; identity?: ReturnType<typeof makeIdentity> } = {}) {
  let identity = opts.identity ?? makeIdentity(opts.name ?? "fake-host");
  let code: string | undefined;
  let tries = 0;
  let paused = false;
  /** What requests to a path are refused with, and how many were. */
  const refusals = new Map<string, { status: number; code: string; message: string }>();
  let refused = 0;
  const updates: string[] = [];
  let badProof = false;
  let lieAboutKey = false;
  const pinned = new Map<string, string>();
  const chats: { model: string; ablate?: boolean; id_slot?: number; reasoning_effort?: unknown; chat_template_kwargs?: unknown; client: string }[] = [];
  const recipes: Recipe[] = [];
  const served = new Map<string, unknown>();
  const parts: { file: string; role: string; downloaded: boolean }[] = [];
  const tokens: (string | undefined)[] = [];
  /** The Civitai token each starter install carried, apart from the other hubs' one. */
  const civitaiTokens: (string | undefined)[] = [];
  /** The starter recipes it ships, as host/API.md lists them. */
  const starters: { id: string; name: string; template: string; parts: { role: string; source: string; repo: string; path: string; sha256: string; size?: number; present: boolean }[]; loras: []; defaults: Record<string, number> }[] = [];
  const lookups: { model: string; repo?: string; hub?: string; token?: string }[] = [];
  const downloads: { id: string; path: string; state: string }[] = [];
  /** Upload pieces as they arrived: the upload, its offset, the bytes (as text) and their content type. */
  const pieces: { id: string; offset: number; text: string; type?: string }[] = [];
  /** Copying a model: what the source exports by recipe, what the target was sent and answers, and the parts' bytes as text. */
  const exports = new Map<string, unknown>();
  const imports: { body: Record<string, unknown>; token?: string }[] = [];
  let importAnswer: unknown = { placed: [], copies: [] };
  const contents = new Map<string, string>();
  let uploadRefusal: string | undefined;
  /** More files in the download record (a split model's other shards), and files a running request holds. */
  const record: string[] = [];
  const busy = new Set<string>();
  const models: HostModel[] = opts.models ?? [{ id: "lyrica/huggingface/Qwen/Qwen3.8-27B-GGUF/Qwen3.8-27B-Q4_K_M.gguf", kind: "chat", contextLength: 32768, tools: true, reasoning: ["off", "on"], opensThinking: true, sha256: "ab".repeat(32), sampling: { temperature: 0.7, topP: 0.8, topK: 20 } }];
  let requests = 0;
  /** Each /v1 request's X-Lyrica-Job, in order. */
  const jobTags: (string | undefined)[] = [];
  /** Speech requests, by path; while `speechDown`, the speech server is off and they answer with that code. */
  const speech: string[] = [];
  let speechDown: string | false = false;
  /** Image jobs as they arrived: the action, the form's json part and its files' bytes; each answers with `jobAnswer`. */
  const jobs: { action: string; fields: Record<string, unknown>; files: Record<string, Buffer[]> }[] = [];
  let jobAnswer: Buffer = Buffer.alloc(0);

  const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    requests++;
    if (req.method === "POST" && req.url?.startsWith("/v1/")) jobTags.push(req.headers["x-lyrica-job"] as string | undefined);
    let raw = "";
    const bytes: Buffer[] = [];
    req.on("data", (c: Buffer) => { raw += c; bytes.push(c); });
    req.on("end", async () => {
      const peer = (req.socket as TLSSocket).getPeerX509Certificate?.();
      const clientFp = peer ? fingerprint(peer) : undefined;
      const url = new URL(req.url ?? "/", "https://host");
      if (req.method === "POST" && url.pathname === "/pair/v1") {
        if (!clientFp) return json(res, 400, { error: { code: "client_certificate_required", message: "A client certificate is required." } });
        if (!code) return json(res, 403, { error: { code: "no_code", message: "There is no pairing code." } });
        const body = JSON.parse(raw) as { name: string; clientNonce: string; proof: string };
        const proofs = pairingProofs(code, identity.fingerprint, clientFp, body.clientNonce);
        const a = Buffer.from(proofs.client);
        const b = Buffer.from(String(body.proof));
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          if (++tries >= 5) code = undefined;
          return json(res, 403, { error: { code: "pairing_failed", message: "Pairing failed." } });
        }
        pinned.set(clientFp, body.name);
        code = undefined;
        return json(res, 200, { host: { name: opts.name ?? "fake-host", fingerprint: lieAboutKey ? "0".repeat(64) : identity.fingerprint }, proof: badProof ? proofs.client : proofs.host });
      }
      if (!clientFp || !pinned.has(clientFp)) return json(res, 401, { error: { code: "unpaired", message: "This Lyrica server isn't paired with this host." } });
      const refusal = refusals.get(url.pathname);
      if (refusal) { refused++; return json(res, refusal.status, { error: { code: refusal.code, message: refusal.message } }); }
      if (req.method === "DELETE" && url.pathname === "/pair/v1") { pinned.delete(clientFp); return json(res, 200, {}); }
      if (req.method === "GET" && url.pathname === "/v1/models") return json(res, 200, { object: "list", data: models.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "lyrica-host" })) });
      // Lists come wrapped, as the real host sends them (host/src/runtime.ts, images.ts).
      if (req.method === "PUT" && url.pathname === "/host/v1/models/display-name") {
        const { model, displayName } = JSON.parse(raw);
        const m = models.find((m) => m.id === model)!;
        if (displayName) m.displayName = displayName;
        else delete m.displayName;
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/host/v1/models") {
        return json(res, 200, { models: models.map((m) => ({
          id: m.id, displayName: m.displayName, kind: m.kind ?? "chat", server: "llamacpp", ...(m.engine ? { engine: m.engine } : {}), format: "gguf", size: 1, sha256: m.sha256 ?? null, downloaded: m.downloaded ?? false, identity: m.identity ?? null,
          capabilities: {
            ...(m.ablate ? { ablate: true } : {}), tools: m.tools ?? false, vision: false, embedding: m.kind === "embedding", reasoning: m.reasoning ?? null, ...(m.opensThinking ? { opensThinking: true } : {}), ...(m.efforts ? { efforts: m.efforts } : {}),
            ...(m.kind === "transcribe" ? { transcribe: true } : {}), ...(m.kind === "speak" ? { speak: { voices: m.voices ?? [] } } : {}),
          },
          ...(m.loras ? { loras: m.loras } : {}),
          contextLength: m.contextLength ?? null, parallel: m.kind === "chat" || !m.kind ? m.parallel ?? 1 : null, sampling: m.sampling ?? null, state: "unloaded", gpu: null, pinned: false, vram: null,
        })) });
      }
      const status = () => ({
        name: opts.name ?? "fake-host", version: "0.1.0", fingerprint: identity.fingerprint, state: paused ? "paused" : "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 1 },
        update: { available: true, state: updates.length ? "requested" : "idle" },
      });
      if (req.method === "POST" && url.pathname === "/host/v1/update") { const b = JSON.parse(raw) as { tag?: string; commit?: string };
        // An older host-api took the tag alone and refused other fields.
        updates.push([b.tag, b.commit].filter(Boolean).join(" ")); return json(res, 202, { update: status().update }); }
      if (req.method === "POST" && url.pathname === "/host/v1/models-folder") { updates.push(`models ${JSON.parse(raw).path}`); return json(res, 202, { update: status().update }); }
      if (req.method === "GET" && url.pathname === "/host/v1/status") return json(res, 200, status());
      if (req.method === "POST" && url.pathname === "/host/v1/pause") { paused = true; return json(res, 200, status()); }
      if (req.method === "POST" && url.pathname === "/host/v1/resume") { paused = false; return json(res, 200, status()); }
      // The download record: files the host downloaded.
      if (req.method === "GET" && url.pathname === "/host/v1/files") return json(res, 200, [...models.filter((m) => m.downloaded).map((m) => m.id), ...record].map((path) => ({ path, size: 1, sha256: "00", verified: true })));
      // A model's files, downloaded or not: the model's own, then the other shards of a split GGUF in the record.
      if (req.method === "GET" && url.pathname === "/host/v1/models/files") {
        const m = models.find((x) => x.id === url.searchParams.get("model"));
        if (!m) return json(res, 404, { error: { code: "not_found", message: "No such model." } });
        return json(res, 200, { ...(m.folder ? { folder: m.folder, preview: m.folder + "/" + m.id } : {}), files: [{ path: m.id, size: 1, downloaded: !!m.downloaded }] });
      }
      if (req.method === "DELETE" && url.pathname === "/host/v1/models/files") {
        const id = url.searchParams.get("model")!;
        const i = models.findIndex((m) => m.id === id);
        if (i < 0) return json(res, 404, { error: { code: "not_found", message: "No such model." } });
        const folder = models[i]!.folder;
        if (folder && url.searchParams.get("preview") !== folder + "/" + id) return json(res, 403, { error: { code: "refused", message: "Check the files again." } });
        const split = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(id);
        const files = [id, ...record.filter((p) => !!split && p !== id && p.startsWith(split[1]!) && p.endsWith(`-of-${split[2]}.gguf`))];
        const deleted: string[] = [];
        for (const [n, path] of files.entries()) {
          if (busy.has(path)) {
            if (!deleted.length) return json(res, 409, { error: { code: "in_use", message: "A request is running on this file." } });
            return json(res, 200, { deleted, unloaded: [], left: { files: files.slice(n), reason: "A request is running on this file." } });
          }
          if (path === id) models.splice(models.findIndex((m) => m.id === id), 1); else record.splice(record.indexOf(path), 1);
          deleted.push(path);
        }
        void i;
        return json(res, 200, { deleted, unloaded: [] });
      }
      if (req.method === "GET" && url.pathname === "/host/v1/hub/files") {
        tokens.push(req.headers["x-hub-token"] as string | undefined);
        return json(res, 200, { source: url.searchParams.get("source"), repo: url.searchParams.get("repo"), revision: "abc", gated: false, card: null, free: 100, files: [{ path: "m-Q4_K_M.gguf", size: 10, sha256: null, allowed: true, reason: null, present: false, fits: true }] });
      }
      if (req.method === "POST" && url.pathname === "/host/v1/downloads") {
        tokens.push(req.headers["x-hub-token"] as string | undefined);
        const body = JSON.parse(raw) as { repo: string; files: string[]; folder?: string };
        const made = body.files.map((f) => ({ id: randomBytes(4).toString("hex"), path: `lyrica/huggingface/${body.repo}/${f}`, state: "downloading", ...(body.folder ? { folder: body.folder } : {}) }));
        downloads.push(...made);
        return json(res, 202, { downloads: made });
      }
      if (req.method === "GET" && url.pathname === "/host/v1/downloads") return json(res, 200, downloads);
      if (req.method === "POST" && url.pathname === "/host/v1/uploads") {
        if (uploadRefusal) return json(res, 409, { error: { code: "no_space", message: uploadRefusal } });
        const body = JSON.parse(raw) as { name: string; size: number };
        const d = { id: randomUUID(), source: "upload", path: `lyrica/upload/${body.name}`, size: body.size, received: 0, state: "uploading" };
        downloads.push(d);
        return json(res, 201, d);
      }
      const piece = /^\/host\/v1\/uploads\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (req.method === "PUT" && piece) {
        const d = downloads.find((x) => x.id === piece[1]) as { received: number; size: number; state: string } | undefined;
        if (!d) return json(res, 404, { error: { code: "not_found", message: "No such upload." } });
        const offset = Number(url.searchParams.get("offset"));
        if (offset !== d.received) return json(res, 409, { error: { code: "in_use", message: `The upload has ${d.received} bytes; send from there.` } });
        pieces.push({ id: piece[1]!, offset, text: raw, type: req.headers["content-type"] });
        d.received += Buffer.byteLength(raw);
        if (d.received === d.size) d.state = "done";
        return json(res, 200, d);
      }
      // Headless Koharu's letter: the picture, and each line's fit in a header, as host/API.md has it.
      if (req.method === "POST" && url.pathname === "/host/v1/koharu/letter") {
        const { lines } = JSON.parse(raw) as { lines: { line: number }[] };
        res.writeHead(200, { "content-type": "image/png", "koharu-lettered": JSON.stringify(lines.map(({ line }) => ({ line, size: 14.123456, fit: "shrink", overflows: false, small: false }))) });
        return res.end(jobAnswer);
      }
      // An image job, as host/src/http.ts readJob takes it: a form, or else JSON, so anything else is "not valid JSON".
      const make = /^\/host\/v1\/images\/(create|edit|upscale)$/.exec(url.pathname);
      if (make && req.method === "POST") {
        const type = String(req.headers["content-type"] ?? "");
        if (!/^multipart\/form-data\s*;/i.test(type)) return json(res, 400, { error: { code: "invalid", message: "The body isn't valid JSON." } });
        const form = await new Response(Buffer.concat(bytes), { headers: { "content-type": type } }).formData();
        const files: Record<string, Buffer[]> = {};
        for (const [name, v] of form.entries()) if (typeof v !== "string") (files[name] ??= []).push(Buffer.from(await v.arrayBuffer()));
        jobs.push({ action: make[1]!, fields: JSON.parse(String(form.get("json"))), files });
        const out = new FormData();
        out.set("json", JSON.stringify({ images: [{ seed: 7 }] }));
        out.append("images", new Blob([jobAnswer], { type: "image/png" }), "images");
        const answer = new Response(out);
        res.writeHead(200, { "content-type": answer.headers.get("content-type")! });
        return res.end(Buffer.from(await answer.arrayBuffer()));
      }
      if (req.method === "GET" && url.pathname === "/host/v1/starters") return json(res, 200, { starters });
      const install = /^\/host\/v1\/starters\/([\w.-]+)\/install$/.exec(url.pathname);
      if (install && req.method === "POST") {
        const st = starters.find((x) => x.id === install[1]);
        if (!st) return json(res, 404, { error: { code: "not_found", message: "No such starter." } });
        tokens.push(req.headers["x-hub-token"] as string | undefined);
        civitaiTokens.push(req.headers["x-civitai-token"] as string | undefined);
        const made = st.parts.filter((p) => !p.present).map((p) => ({ id: randomBytes(4).toString("hex"), path: `lyrica/${p.source}/${p.repo}/${p.path}`, state: "downloading" }));
        downloads.push(...made);
        const recipe = { id: `starter-${st.id}`, name: st.name, state: "confirmed", does: ["create"], parts: [] } as unknown as Recipe;
        if (!recipes.some((r) => r.id === recipe.id)) recipes.push(recipe);
        return json(res, 200, { recipe, downloads: made });
      }
      if (req.method === "GET" && url.pathname === "/host/v1/recipes") {
        const state = url.searchParams.get("state");
        return json(res, 200, { recipes: recipes.filter((r) => !state || r.state === state) });
      }
      if (req.method === "GET" && url.pathname === "/host/v1/parts") return json(res, 200, { parts: parts.map((p) => ({ ...p, usedBy: recipes.filter((r) => r.parts.some((x) => x.file === p.file)).map((r) => r.id) })) });
      // Copying a model to another host: the source's export, the target's import, and a part's bytes.
      const exp = /^\/host\/v1\/recipes\/([^/]+)\/export$/.exec(url.pathname);
      if (exp && req.method === "GET") return exports.has(exp[1]!) ? json(res, 200, exports.get(exp[1]!)) : json(res, 404, { error: { code: "not_found", message: "No such recipe." } });
      if (req.method === "POST" && url.pathname === "/host/v1/recipes/import") {
        imports.push({ body: JSON.parse(raw), token: req.headers["x-hub-token"] as string | undefined });
        return json(res, 200, importAnswer);
      }
      if (req.method === "GET" && url.pathname === "/host/v1/parts/content") {
        const text = contents.get(url.searchParams.get("file") ?? "");
        if (text === undefined) return json(res, 404, { error: { code: "not_found", message: "No such part on this host." } });
        const offset = Number(url.searchParams.get("offset")), length = Number(url.searchParams.get("length"));
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(text.slice(offset, offset + length));
      }
      const recipe = /^\/host\/v1\/recipes\/([^/]+)(?:\/(confirm|ignore|download-parts))?$/.exec(url.pathname);
      if (recipe) {
        const r = recipes.find((x) => x.id === recipe[1]);
        if (!r) return json(res, 404, { error: { code: "not_found", message: "No such recipe." } });
        if (req.method === "GET" && !recipe[2]) return json(res, 200, r);
        if (req.method === "POST" && recipe[2] === "download-parts") {
          tokens.push(req.headers["x-hub-token"] as string | undefined);
          return json(res, 202, { downloads: [] });
        }
        if (req.method === "POST" && recipe[2]) { r.state = recipe[2] === "confirm" ? "confirmed" : "ignored"; return json(res, 200, r); }
        if (req.method === "DELETE") {
          recipes.splice(recipes.indexOf(r), 1);
          const deleted: string[] = [];
          const kept: { file: string; reason: string }[] = [];
          for (const p of r.parts) {
            if (!p.file) continue;
            const other = recipes.find((x) => x.parts.some((y) => y.file === p.file));
            if (other) kept.push({ file: p.file, reason: `Used by ${other.name}.` });
            else { deleted.push(p.file); parts.splice(parts.findIndex((x) => x.file === p.file), 1); }
          }
          return json(res, 200, { deleted, kept });
        }
      }
      if (req.method === "POST" && url.pathname === "/host/v1/models/lookup") {
        const { model, repo } = JSON.parse(raw) as { model: string; repo?: string };
        lookups.push({ model, repo, hub: req.headers["x-hub"] as string | undefined, token: req.headers["x-hub-token"] as string | undefined });
        if (!repo && model.startsWith("shared/")) return json(res, 400, { error: { code: "need_repo", message: "Name the repository." } });
        return json(res, 200, { model, settings: { placement: { mode: "auto" } }, contextLength: 32768, recommended: { native: 32768, factor: 4, originalContext: 32768, stretched: 131072, source: { hub: "huggingface", repo: repo ?? "Qwen/Qwen3-8B", revision: "r1", at: "2026-10-12T00:00:00Z" } } });
      }
      if (url.pathname === "/host/v1/models/settings") {
        const id = req.method === "GET" ? url.searchParams.get("model") : (JSON.parse(raw) as { model: string }).model;
        const m = models.find((x) => x.id === id);
        if (!m) return json(res, 404, { error: { code: "not_found", message: "No such model." } });
        if (req.method === "GET") return json(res, 200, { model: m.id, settings: served.get(m.id) ?? { placement: { mode: "auto" } }, contextLength: m.contextLength ?? 32768 });
        const { settings, anyway } = JSON.parse(raw) as { settings: { contextLength?: number; placement?: { gpus?: number[] }; stretch?: { factor: number } }; anyway?: boolean };
        if ((settings.stretch?.factor ?? 0) > 4 && !anyway) return json(res, 409, { error: { code: "above_recommended", message: "Qwen documents 4." } });
        if (settings.placement?.gpus?.includes(2)) return json(res, 400, { error: { code: "invalid", message: "GPU 2 doesn't allow vLLM." } });
        served.set(m.id, settings);
        if (settings.contextLength) m.contextLength = settings.contextLength;
        return json(res, 200, { id: m.id, contextLength: m.contextLength });
      }
      if (req.method === "POST" && /^\/host\/v1\/models\/(load|unload|pin|reload)$/.test(url.pathname)) return json(res, 200, { ok: true, body: JSON.parse(raw || "{}") });
      if (req.method === "POST" && (url.pathname === "/v1/audio/speech" || url.pathname === "/v1/audio/transcriptions")) {
        speech.push(url.pathname);
        if (paused) return json(res, 503, { error: { code: "paused", message: "The host is paused." } });
        if (speechDown) return json(res, 503, { error: { code: speechDown, message: "The speech server isn't running." } });
        if (url.pathname === "/v1/audio/transcriptions") {
          if (opts.transcribeMs) await new Promise((r) => setTimeout(r, opts.transcribeMs));
          return json(res, 200, { text: "heard on the host" });
        }
        res.writeHead(200, { "content-type": "audio/pcm" });
        return res.end(Buffer.alloc(4800));
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        if (paused) return json(res, 503, { error: { code: "paused", message: "The model host is paused." } });
        const chat = JSON.parse(raw) as { model: string; ablate?: boolean; id_slot?: number; reasoning_effort?: unknown; chat_template_kwargs?: unknown };
        chats.push({ model: chat.model, ...(chat.ablate === undefined ? {} : { ablate: chat.ablate }), ...(chat.id_slot === undefined ? {} : { id_slot: chat.id_slot }), reasoning_effort: chat.reasoning_effort, chat_template_kwargs: chat.chat_template_kwargs, client: clientFp });
        const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: chat.model };
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: `ok from ${opts.name ?? "fake-host"}` }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
        return res.end("data: [DONE]\n\n");
      }
      json(res, 404, { error: { code: "not_found", message: "Not found." } });
    });
  };

  let server!: Server;
  const listen = async (port: number) => {
    server = createServer({ key: identity.key, cert: identity.cert, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false }, handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    return (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  let port = await listen(opts.port ?? 0);

  return {
    get address() { return `127.0.0.1:${port}`; },
    get fingerprint() { return identity.fingerprint; },
    get identity() { return identity; },
    /** Names another key in its pairing answer: Lyrica pins the key it saw, not the one it is told. */
    lieAboutKey() { lieAboutKey = true; },
    get requests() { return requests; },
    jobTags,
    chats,
    /** Refuses every request to a path from here on. */
    refuse(path: string, r: { status: number; code: string; message: string }) { refusals.set(path, r); },
    get refused() { return refused; },
    pinned,
    models,
    recipes,
    parts,
    tokens,
    civitaiTokens,
    starters,
    lookups,
    downloads,
    pieces,
    exports,
    imports,
    contents,
    answerImport(a: unknown) { importAnswer = a; },
    /** Refuses each new upload with this sentence, until called without one. */
    refuseUploads(why?: string) { uploadRefusal = why; },
    record,
    busy,
    jobs,
    /** The PNG an image job answers with. */
    answerJobs(png: Buffer) { jobAnswer = png; },
    /** Shows a new pairing code on the "dashboard", as typed by a person. */
    newCode(): string {
      const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
      code = [...randomBytes(16)].map((b) => alphabet[b % 32]).join("");
      tries = 0;
      return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}-${code.slice(12)}`.toLowerCase();
    },
    pause(on = true) { paused = on; },
    /** The updates Lyrica asked for: "tag commit", the tag or the commit alone. */
    updates,
    speech,
    /** The speech server is off: requests answer `code` (model_unavailable, or unavailable for an older host). */
    speechOff(code: string | false = "model_unavailable") { speechDown = code; },
    /** Answers pairing with the wrong proof, as a machine in the middle would. */
    lie() { badProof = true; },
    /** The same host on another port (it moved). */
    async move(): Promise<void> { await stop(); port = await listen(0); },
    /** Another machine, with another key, at the same address. */
    async replaceKey(): Promise<void> { await stop(); identity = makeIdentity("impostor"); port = await listen(port); },
    stop,
  };
}
