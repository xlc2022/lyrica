// API access: one model, served to the operator's other programs over the OpenAI API with a key
// (docs/briefs/host-openai-endpoint.md). Its own TLS listener exists only while it is on, and answers
// only GET /v1/models and the model's one route. The key is checked before anything else; the body is
// rebuilt from an allowlist; and unless the operator shares the prompt cache, nothing it sends can reuse,
// or learn about, what Lyrica's chats left in the model server's cache.
import { X509Certificate, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { HostError, invalid, notFound, sendError, sendJson } from "./http.ts";
import { StringDecoder } from "node:string_decoder";
import { ipBytes, makeIdentity } from "./identity.ts";
import { fingerprint } from "./pairing.ts";
import type { TextModel } from "./library.ts";
import type { Logger } from "./log.ts";
import type { Runtime } from "./runtime.ts";
import type { ApiAccessState, StateFile } from "./state.ts";

const KEY_PREFIX = "lyh-";
const plainAddress = (a: string | undefined) => (a ?? "").replace(/^::ffff:/, "");

/** A new key: 32 random bytes, base64url, with a prefix secret scanners can spot. */
export const newKey = () => KEY_PREFIX + randomBytes(32).toString("base64url");
export const hashKey = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

/** Whether an Authorization header carries the key whose hash is kept. Constant time in the key. */
export function keyMatches(header: string | undefined, keyHash: string): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = createHash("sha256").update(header.slice(7).trim(), "utf8").digest();
  const kept = Buffer.from(keyHash, "hex");
  return kept.length === 32 && timingSafeEqual(given, kept);
}

/**
 * Wrong keys, by the socket's address (never X-Forwarded-For): 10 in 15 minutes from one address, or 40 in
 * all, and further wrong keys are refused without being checked. A right key is checked first, so it always works.
 */
export class KeyLimit {
  static readonly WINDOW_MS = 15 * 60_000;
  private failures: { address: string; at: number }[] = [];
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private trim(): void {
    const since = this.now() - KeyLimit.WINDOW_MS;
    this.failures = this.failures.filter((f) => f.at > since);
  }

  limited(address: string): boolean {
    this.trim();
    return this.failures.length >= 40 || this.failures.filter((f) => f.address === address).length >= 10;
  }

  fail(address: string): void {
    this.failures.push({ address, at: this.now() });
  }

  clear(): void {
    this.failures = [];
  }
}

const CHAT_FIELDS = [
  "model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p", "top_k", "min_p",
  "presence_penalty", "frequency_penalty", "repetition_penalty", "stop", "seed", "tools", "tool_choice", "parallel_tool_calls",
  "response_format", "logprobs", "top_logprobs", "reasoning_effort", "n",
];
const EMBEDDING_FIELDS = ["model", "input", "encoding_format", "dimensions"];
export const MAX_MESSAGES = 256;
export const MAX_MEDIA = 16;
const MEDIA = new Set(["image_url", "video_url", "audio_url", "input_audio", "file"]);

/** Refuses a media part that isn't inline: vLLM fetches http(s) URLs itself, so one would make the host a proxy. */
function checkMessages(messages: unknown): void {
  if (!Array.isArray(messages) || !messages.length) throw invalid("messages is a list of messages.");
  if (messages.length > MAX_MESSAGES) throw invalid(`At most ${MAX_MESSAGES} messages.`);
  let media = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") throw invalid("Each message is an object.");
    const content = (m as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") throw invalid("Each content part is an object.");
      const type = (part as { type?: unknown }).type;
      if (type === "text") continue;
      if (typeof type !== "string" || !MEDIA.has(type)) throw invalid(`Content parts of type ${String(type)} aren't taken.`);
      media++;
      // Every string in a media part that could name a place must be inline data.
      const inner = (part as Record<string, unknown>)[type];
      const urls = typeof inner === "string" ? [inner] : inner && typeof inner === "object" ? Object.entries(inner).filter(([k]) => k === "url" || k === "file_url").map(([, v]) => v) : [];
      for (const u of urls) if (typeof u !== "string" || !u.startsWith("data:")) throw invalid("Images, video and audio must be sent inline, as data: URLs.");
      if (type === "file" && inner && typeof inner === "object" && "file_id" in inner) throw invalid("Files must be sent inline, as file_data.");
    }
  }
  if (media > MAX_MEDIA) throw invalid(`At most ${MAX_MEDIA} images, clips or sounds a request.`);
}

/**
 * Whether the host can keep this model's prompt cache apart from Lyrica's: a llama.cpp chat model, with cache_prompt
 * false, which a run against llama.cpp's real server (b12973) showed keeps both the slot and the RAM prompt cache apart.
 * Not vLLM until a run against its real server shows cache_salt does (the salt is made and set below, ready for it), not
 * Maya or Strata (whose engines hold one conversation and read no cache_prompt), and not an
 * embedding model: nothing yet shows cache_prompt or cache_salt reaches /v1/embeddings.
 */
export const keepsApart = (model: TextModel) => model.kind !== "embedding" && model.server === "llamacpp" && !model.engine;

/**
 * The body sent on: only the allowlisted fields, media inline, and while the cache isn't shared, the fields
 * that keep this request from reusing a cache Lyrica filled (llama.cpp's cache_prompt, vLLM's salt).
 */
export function rebuild(body: unknown, model: TextModel, o: { shareCache: boolean; salt: string }): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("The body must be a JSON object.");
  const b = body as Record<string, unknown>;
  if (b.model !== model.id) throw new HostError(404, "model_not_found", "No such model here.");
  const fields = model.kind === "chat" ? CHAT_FIELDS : EMBEDDING_FIELDS;
  const out: Record<string, unknown> = {};
  for (const k of fields) if (b[k] !== undefined) out[k] = b[k];
  if (model.kind === "chat") {
    checkMessages(out.messages);
    if (out.n !== undefined && out.n !== 1) throw invalid("n can only be 1.");
  } else if (out.input === undefined) throw invalid("input is missing.");
  if (!o.shareCache) {
    if (!keepsApart(model)) throw new HostError(403, "refused", "This model's server can't keep its cache apart from Lyrica's.");
    if (model.server === "llamacpp") out.cache_prompt = false;
    else out.cache_salt = o.salt; // vLLM, once keepsApart lets it in
  }
  return out;
}

/** A standard usage object only: no cached-token counts, no timings. */
function plainUsage(u: unknown): Record<string, number> | undefined {
  if (!u || typeof u !== "object") return undefined;
  const x = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  return { prompt_tokens: n(x.prompt_tokens), completion_tokens: n(x.completion_tokens), total_tokens: n(x.total_tokens) };
}

/** Usage by llama.cpp's `timings`, which end every stream: its `usage` comes only when the request asks for it. */
function timedUsage(t: unknown): { prompt_tokens: number; completion_tokens: number } | null {
  if (!t || typeof t !== "object") return null;
  const x = t as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  return { prompt_tokens: n(x.prompt_n) + n(x.cache_n), completion_tokens: n(x.predicted_n) };
}

/** The fields `scrub` takes out or rewrites, and the usage read from an answer. */
const REWRITTEN = ['"usage"', '"timings"', '"kv_transfer_params"'];

function scrub(obj: Record<string, unknown>): Record<string, unknown> {
  delete obj.timings;
  delete obj.kv_transfer_params;
  if ("usage" in obj) {
    const u = plainUsage(obj.usage);
    if (u) obj.usage = u;
  }
  return obj;
}

/**
 * Rewrites an answer while the cache isn't shared: llama.cpp's `timings` (prompt_n, prompt_ms, cache_n, the draft
 * counts) would show a reused prefix, and so would cached-token counts. Streamed answers are rewritten per SSE line;
 * others whole. Usage is read as it passes.
 */
export class Scrubber {
  private partial = "";
  // A character split across two chunks stays whole.
  private readonly text = new StringDecoder("utf8");
  private whole: Buffer[] | null;
  usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;
  /** `usage` is the server's own, not read from `timings`. */
  private exact = false;

  private readonly scrubbing: boolean;

  constructor(streaming: boolean, scrubbing: boolean) {
    this.whole = streaming ? null : [];
    this.scrubbing = scrubbing;
  }

  feed(chunk: Buffer): Buffer {
    if (this.whole) {
      this.whole.push(chunk);
      return Buffer.alloc(0);
    }
    const lines = (this.partial + this.text.write(chunk)).split("\n");
    this.partial = lines.pop() ?? "";
    return Buffer.from(lines.map((l) => this.line(l) + "\n").join(""), "utf8");
  }

  end(): Buffer {
    if (this.whole) {
      const raw = Buffer.concat(this.whole);
      this.whole = null;
      try {
        const obj = JSON.parse(raw.toString("utf8"));
        this.usage = obj?.usage ?? null;
        return this.scrubbing && obj && typeof obj === "object" ? Buffer.from(JSON.stringify(scrub(obj))) : raw;
      } catch {
        return raw;
      }
    }
    const rest = this.partial + this.text.end();
    this.partial = "";
    return rest ? Buffer.from(this.line(rest), "utf8") : Buffer.alloc(0);
  }

  private line(line: string): string {
    if (!line.startsWith("data:")) return line;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) return line;
    // Most of a stream is tokens alone, with nothing here to read or take out.
    if (!REWRITTEN.some((field) => data.includes(field))) return line;
    try {
      const obj = JSON.parse(data);
      if (obj?.usage) { this.usage = obj.usage; this.exact = true; }
      // With `timings_per_token` every chunk has them: the last counts the whole answer.
      else if (!this.exact) this.usage = timedUsage(obj?.timings) ?? this.usage;
      return this.scrubbing ? `data: ${JSON.stringify(scrub(obj))}` : line;
    } catch {
      return line;
    }
  }
}

/** The LAN certificate's names: the host's addresses as IP SANs, its names as DNS SANs. */
export function certNames(names: string[]): { dns: string[]; ips: string[] } {
  const clean = [...new Set(names.map((n) => n.trim().replace(/^\[|\]$/g, "")).filter(Boolean))];
  return { ips: clean.filter((n) => isIP(n)), dns: clean.filter((n) => !isIP(n) && /^[a-z0-9.-]+$/i.test(n)) };
}

export interface ApiAccessOptions {
  dataDir: string;
  name: string;
  /** The host's names and LAN address, as HOST_NAMES gives them. */
  names: string[];
  /** The tailscale service's device name, when the host is on a tailnet. */
  tailnetName?: string;
  /** The port published on the LAN for the listener (compose.lan.yaml). */
  lanPort: number;
  state: StateFile;
  runtime: () => Runtime | null;
  log: Logger;
  now?: () => number;
}

/** The on state the dashboard shows: never the key or its hash. */
export interface ApiAccessView {
  model: string;
  shareCache: boolean;
  /** The model's server can't keep its cache apart (another engine took the model over), so requests are refused until Share prompt cache is on. */
  needsShare: boolean;
  since: string;
  requests: number;
  tokens: number;
  addresses: { lan: string | null; tailnet: string | null; tailnetName: string | null };
  certificate: { fingerprint: string; changedAt: string | null };
}

export class ApiAccess {
  private server: https.Server | null = null;
  private port = 0;
  private address = "0.0.0.0";
  private readonly limit: KeyLimit;
  private cert: { key: string; cert: string; fingerprint: string } | null = null;
  /** The host's tailnet name as a request through the tailnet last gave it. */
  tailnetHost: string | null = null;
  /** Why the last Turn on didn't load its model; the dashboard shows it until the next action. */
  lastError: string | null = null;
  private counted = { requests: 0, tokens: 0 };
  private readonly flusher: NodeJS.Timeout;

  private readonly o: ApiAccessOptions;

  constructor(o: ApiAccessOptions) {
    this.o = o;
    this.limit = new KeyLimit(o.now);
    this.flusher = setInterval(() => this.flush(), 60_000);
    this.flusher.unref();
  }

  get current(): ApiAccessState | null {
    return this.o.state.get().apiAccess ?? null;
  }

  /** The LAN certificate, made on first use and again when the host's names change. */
  certificate(): { key: string; cert: string; fingerprint: string } {
    if (this.cert) return this.cert;
    const keyPath = join(this.o.dataDir, "api-access.key");
    const certPath = join(this.o.dataDir, "api-access.crt");
    const want = certNames(this.o.names);
    if (existsSync(keyPath) && existsSync(certPath)) {
      const cert = readFileSync(certPath, "utf8");
      const san = new X509Certificate(cert).subjectAltName ?? "";
      // Node writes an IPv6 address out in full, in capitals: addresses are compared by their bytes.
      const same = (n: string) => (isIP(n) ? ipBytes(n).toString("hex") : n);
      const has = new Set(san.split(", ").map((s) => same(s.replace(/^(DNS|IP Address):/, ""))));
      if ([...want.dns, ...want.ips].every((n) => has.has(same(n))) && has.size === want.dns.length + want.ips.length) {
        this.cert = { key: readFileSync(keyPath, "utf8"), cert, fingerprint: fingerprint(cert) };
        return this.cert;
      }
    }
    const made = makeIdentity(this.o.name, want.dns, want.ips, true);
    writeFileSync(keyPath, made.key, { mode: 0o600 });
    writeFileSync(certPath, made.cert, { mode: 0o600 });
    // A remade certificate: clients that trusted the old one fail until they trust this one.
    if (this.current) this.o.state.update((s) => { if (s.apiAccess) s.apiAccess.certChangedAt = new Date(this.now()).toISOString(); });
    this.o.log("api access certificate made", { names: want.dns.length + want.ips.length });
    this.cert = made;
    return made;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** The port the listener is on, or 0 while it is closed. */
  get listening(): number {
    return this.server ? (this.server.address() as { port: number }).port : 0;
  }

  /** Opens the listener if API access is on; called at start and after Turn on. */
  async open(port: number, address = this.address): Promise<number> {
    this.port = port;
    this.address = address;
    if (!this.current || this.server) return this.server ? (this.server.address() as { port: number }).port : 0;
    const { key, cert } = this.certificate();
    // No client certificate is asked for: this listener knows only the key.
    const server = https.createServer({ key, cert, minVersion: "TLSv1.2" }, (req, res) => void this.handle(req, res));
    await new Promise<void>((r) => server.listen(port, address, r));
    this.server = server;
    const bound = (server.address() as { port: number }).port;
    this.o.log("api access listening", { port: bound });
    return bound;
  }

  async closeListener(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }

  async close(): Promise<void> {
    clearInterval(this.flusher);
    this.flush();
    await this.closeListener();
  }

  /** The model it may serve: a chat or embedding model here. */
  private servable(id: unknown): TextModel {
    const runtime = this.o.runtime();
    if (!runtime) throw new HostError(503, "unavailable", "The host is starting.");
    const model = runtime.find(id);
    if (model.kind !== "chat" && model.kind !== "embedding") throw invalid("API access serves a chat or embedding model.");
    return model;
  }

  /** Turns it on for a model, with a new key: the key is answered once, and only its hash is kept. */
  async turnOn(modelId: unknown, shareCache: unknown): Promise<string> {
    if (this.current) throw new HostError(409, "in_use", "API access is already on. Turn it off first.");
    const model = this.servable(modelId);
    const share = shareCache === true;
    if (!share && !keepsApart(model)) throw invalid("vLLM, Maya, Strata and embedding models need Share prompt cache.");
    const key = newKey();
    this.o.state.update((s) => {
      s.apiAccess = { model: model.id, keyHash: hashKey(key), salt: randomBytes(24).toString("base64url"), shareCache: share, since: new Date(this.now()).toISOString(), requests: 0, tokens: 0, certChangedAt: null };
    });
    this.counted = { requests: 0, tokens: 0 };
    this.limit.clear();
    this.lastError = null;
    await this.open(this.port);
    this.o.log("api access on", { model: model.id, shareCache: share });
    this.load(model);
    return key;
  }

  /** Loads and pins it in the background; one that can't load turns API access off again, with the reason kept. */
  load(model: TextModel): void {
    const runtime = this.o.runtime();
    if (!runtime || runtime.scheduler.runState !== "running") return;
    runtime.scheduler.loadNow(model).catch(async (e) => {
      if (this.current?.model !== model.id) return;
      if (e instanceof HostError && (e.code === "too_big" || e.code === "load_cancelled")) {
        this.lastError = e.message;
        await this.turnOff();
      }
      this.o.log("api access load failed", { model: model.id, code: e instanceof HostError ? e.code : "error" });
    });
  }

  async turnOff(): Promise<void> {
    if (!this.current) return;
    this.flush();
    this.o.state.update((s) => {
      s.apiAccess = null;
    });
    await this.closeListener();
    this.o.log("api access off", {});
  }

  regenerate(): string {
    if (!this.current) throw new HostError(409, "off", "API access is off.");
    const key = newKey();
    this.o.state.update((s) => {
      if (s.apiAccess) s.apiAccess.keyHash = hashKey(key);
    });
    this.limit.clear();
    this.o.log("api access key regenerated", {});
    return key;
  }

  setShare(share: unknown): void {
    const now = this.current;
    if (!now) throw new HostError(409, "off", "API access is off.");
    if (typeof share !== "boolean") throw invalid("shareCache is true or false.");
    const model = this.o.runtime()?.models.find((m) => m.id === now.model);
    if (!share && model && !keepsApart(model)) throw invalid("vLLM, Maya, Strata and embedding models need Share prompt cache.");
    this.o.state.update((s) => {
      if (s.apiAccess) s.apiAccess.shareCache = share;
    });
    this.o.log("api access cache", { shareCache: share });
  }

  view(): ApiAccessView | null {
    const a = this.current;
    if (!a) return null;
    const lan = certNames(this.o.names).ips[0] ?? null;
    const model = this.o.runtime()?.models.find((m) => m.id === a.model);
    return {
      model: a.model,
      shareCache: a.shareCache,
      needsShare: !a.shareCache && !!model && !keepsApart(model),
      since: a.since,
      requests: a.requests + this.counted.requests,
      tokens: a.tokens + this.counted.tokens,
      addresses: {
        lan: lan ? `https://${lan.includes(":") ? `[${lan}]` : lan}:${this.o.lanPort}/v1` : null,
        tailnet: this.tailnetHost ? `https://${this.tailnetHost}/v1` : null,
        tailnetName: this.o.tailnetName ?? null,
      },
      certificate: { fingerprint: this.certificate().fingerprint, changedAt: a.certChangedAt ?? null },
    };
  }

  /** Clears the remade-certificate warning once the operator has seen it. */
  seenCertificate(): void {
    if (this.current?.certChangedAt) this.o.state.update((s) => { if (s.apiAccess) s.apiAccess.certChangedAt = null; });
  }

  private flush(): void {
    const add = this.counted;
    if (!add.requests && !add.tokens) return;
    try {
      this.o.state.update((s) => {
        if (!s.apiAccess) return;
        s.apiAccess.requests += add.requests;
        s.apiAccess.tokens += add.tokens;
      });
      this.counted = { requests: 0, tokens: 0 };
    } catch (e) {
      // Kept for the next minute: the disk may be full.
      this.o.log("api access counts not saved", { error: (e as NodeJS.ErrnoException).code ?? "error" });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const address = plainAddress(req.socket.remoteAddress);
      const a = this.current;
      if (!a) throw notFound();
      // The key first: a right key always works, whatever others have guessed.
      if (!keyMatches(req.headers.authorization, a.keyHash)) {
        if (this.limit.limited(address)) throw new HostError(429, "too_many", "Too many wrong keys. Wait 15 minutes.");
        this.limit.fail(address);
        this.o.log("api access key refused", {});
        res.setHeader("www-authenticate", "Bearer");
        throw new HostError(401, "invalid_api_key", "Wrong or missing API key.");
      }
      // The tailnet name, as Tailscale serve's proxy gives it: shown on the dashboard as the tailnet address.
      const forwarded = req.headers["x-forwarded-host"];
      if (typeof forwarded === "string" && /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(forwarded) && this.o.tailnetName && forwarded.toLowerCase().startsWith(`${this.o.tailnetName.toLowerCase()}.`)) {
        this.tailnetHost = forwarded.toLowerCase();
      }
      const runtime = this.o.runtime();
      if (!runtime) throw new HostError(503, "unavailable", "The host is starting.");
      const model = runtime.models.find((m) => m.id === a.model);
      if (!model) throw new HostError(503, "model_unavailable", "The model isn't in the models folder any more.");
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const method = req.method ?? "GET";
      if (path === "/v1/models" && method === "GET") {
        return sendJson(res, 200, { object: "list", data: [{ id: model.id, object: "model", created: 0, owned_by: "lyrica-host" }] });
      }
      const route = model.kind === "chat" ? "/v1/chat/completions" : "/v1/embeddings";
      if (path !== route || method !== "POST") throw notFound();
      const tokens = await runtime.serveApiAccess(req, res, model, route, (body) => rebuild(body, model, { shareCache: a.shareCache, salt: a.salt }), !a.shareCache);
      this.counted.requests++;
      this.counted.tokens += tokens;
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HostError) sendError(res, err);
      else {
        this.o.log("error", { kind: err instanceof Error ? err.name : "unknown" });
        sendError(res, new HostError(500, "internal", "Something went wrong on the host."));
      }
    }
  }
}
