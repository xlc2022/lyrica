import { chmodSync, createReadStream, existsSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createSecureServer, type Http2Session } from "node:http2";
import type { Server as NetServer } from "node:net";
import type { Server as HttpServer } from "node:http";
import type { TLSSocket } from "node:tls";
import { extname, join, normalize, sep } from "node:path";
import type { Readable } from "node:stream";
import { AuthError, CloudModelForbidden, Forbidden, GitAccountProblem, HostRefused, McpServerProblem, Locked, MigrationFailed, NoModel, Offline, PairingFailed, SchemaTooNew, SchemaTooOld, WrongPassword } from "@lyrica/core";
import type * as Api from "./api.ts";
import { COOKIE } from "./auth.ts";

/** An error with an HTTP status. Its message is shown to the user. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

/** An update is draining: a send is 409 with `{ updating: true }`, so the message stays in the box. */
export class Updating extends HttpError {
  constructor() { super(409, "Lyrica is updating"); }
}

/** Commands running now keep what a network change takes away: 409 with `running`, nothing changed. The change is sent again with `running` "stop" or "keep". */
export class CommandsRunning extends HttpError {
  constructor(readonly running: Api.CommandsRunning) { super(409, "running commands keep their network access until they end"); }
}

export interface Request {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  /** The route pattern, e.g. `/api/u/:userId/threads`. Logged instead of the path. */
  route: string;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The client's address: its proxy's X-Forwarded-For when the listener's own proxy is in front of it (Lyricad.behind), else the socket's. */
  ip: string;
  cookie: string | undefined;
  /** "tailnet": it came through the server's own tailnet address (`tailscale serve` to its own loopback port). */
  via?: "tailnet";
  /** The parsed JSON body. */
  json<T>(): Promise<T>;
  /** The raw body, up to `limit` bytes. */
  bytes(limit: number): Promise<Buffer>;
}

export type Handler = (r: Request) => unknown;

export interface Route {
  method: string;
  pattern: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
}

export function route(method: string, pattern: string, handler: Handler): Route {
  const keys: string[] = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_m, k: string) => { keys.push(k); return "([^/]+)"; })}$`);
  return { method, pattern, re, keys, handler };
}

export function match(routes: Route[], method: string, path: string): { route: Route; params: Record<string, string> } | "method" | undefined {
  let other = false;
  for (const r of routes) {
    const m = r.re.exec(path);
    if (!m) continue;
    if (r.method !== method) { other = true; continue; }
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]!); });
    return { route: r, params };
  }
  return other ? "method" : undefined;
}

const JSON_LIMIT = 1 << 20;

export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) return reject(new HttpError(413, `too large: the limit is ${limit} bytes`));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, `too large: the limit is ${limit} bytes`)); req.destroy(); return; }
      chunks.push(c);
    });
    // Over HTTP/2 a request cut off part-way still ends, without an error: what arrived is never taken for the whole body.
    const cutOff = () => reject(new HttpError(400, "the upload was cut off; send it again"));
    req.on("aborted", cutOff);
    req.on("end", () => { if (req.aborted || size < declared) cutOff(); else resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}

/** Whose forwarded headers a listener believes: on 127.0.0.1 only its own proxy's, the built-in Caddy's in Built-in mode or tailscale serve's in Tailnet mode (Lyricad.behind); on the extra listener, the external proxy's. */
export type TrustForwarded = (remote: string) => boolean;

export const fromLoopback: TrustForwarded = (remote) => remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";

export function makeRequest(req: IncomingMessage, res: ServerResponse, route: string, params: Record<string, string>, url: URL,
  trust: TrustForwarded = fromLoopback, via?: "tailnet"): Request {
  let body: Promise<Buffer> | undefined;
  const bytes = (limit: number) => (body ??= readBody(req, limit));
  return {
    req, res, method: req.method ?? "GET", route, params, query: url.searchParams, ip: clientIp(req, trust), cookie: cookieOf(req),
    ...(via ? { via } : {}), bytes,
    async json<T>() {
      const raw = await bytes(JSON_LIMIT);
      if (!raw.length) return {} as T;
      try {
        return JSON.parse(raw.toString("utf8")) as T;
      } catch {
        throw new HttpError(400, "the body isn't valid JSON");
      }
    },
  };
}

function cookieOf(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return undefined;
}

function clientIp(req: IncomingMessage, trust: TrustForwarded): string {
  const remote = req.socket.remoteAddress;
  if (!remote) return "local"; // the Unix socket
  const forwarded = req.headers["x-forwarded-for"];
  if (trust(remote) && typeof forwarded === "string") return forwarded.split(",").pop()!.trim() || remote;
  return remote;
}

/** An address as a client socket reports it, without the IPv4-mapped prefix. */
export const plainAddress = (a: string | undefined): string => (a ?? "").replace(/^::ffff:/, "");

/**
 * A state-changing request must come from a page on this host. HTTP/2 names
 * the host in `:authority`; a trusted proxy that rewrote Host names the
 * browser's in `X-Forwarded-Host`, and `also` holds the front door's own
 * names (the Tailnet mode's) for a proxy that sends neither.
 */
export function checkOrigin(req: IncomingMessage, trusted = false, also: string[] = []): void {
  const origin = req.headers.origin;
  let host: string | undefined;
  try {
    host = origin ? new URL(origin).host : undefined;
  } catch { /* refused below */ }
  const forwarded = trusted ? req.headers["x-forwarded-host"] : undefined;
  const hosts = [req.headers.host ?? req.headers[":authority"], ...(typeof forwarded === "string" ? [forwarded.split(",")[0]!.trim()] : []), ...also];
  if (!host || !hosts.includes(host)) throw new HttpError(403, "cross-origin requests are refused");
}

const LOOPBACK_NAME = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1)$/i;

/** A Host or X-Forwarded-Host value without its port, in lower case. IPv6 keeps its brackets. */
const bareName = (host: string): string => host.trim().replace(/:\d+$/, "").toLowerCase();

/**
 * Whether a plain-HTTP request was addressed to a name that isn't this
 * machine: it came through something that forwards to loopback, such as the server's
 * userspace tailscaled, which hands every port on its tailnet address to the
 * same port here. A trusted proxy that says `X-Forwarded-Proto: https`
 * (the built-in Caddy, `tailscale serve`) terminated TLS itself. A request
 * with no Host header (HTTP/1.0) names no door at all, so it is the wrong
 * one too: the answer is the empty name.
 *
 * `names`: the front's own names (WebAccess.frontNames). Behind the proxy,
 * Host must be one of them or loopback's, and X-Forwarded-Host one of them:
 * a page that rebinds its own name to 127.0.0.1 can set the forwarded
 * headers but not the Host its browser sends.
 */
export function wrongDoor(req: IncomingMessage, trusted: boolean, names: string[]): string | undefined {
  if (!req.socket.remoteAddress) return undefined; // the Unix socket
  const host = req.headers.host;
  if (!host) return "";
  const name = bareName(host);
  if (trusted && req.headers["x-forwarded-proto"] === "https") {
    if (!LOOPBACK_NAME.test(name) && !names.includes(name)) return name;
    const forwarded = req.headers["x-forwarded-host"];
    const fwd = typeof forwarded === "string" ? bareName(forwarded.split(",")[0]!) : undefined;
    return fwd === undefined || names.includes(fwd) ? undefined : fwd;
  }
  return LOOPBACK_NAME.test(name) ? undefined : name;
}

/**
 * HTTP/2's receive windows: how much a browser may send before lyricad says it has read it. The protocol's 64 KiB
 * holds an upload to 64 KiB per round trip (about 16 MiB/s over a 2 ms one, measured); 4 MiB a stream covers a
 * 2.5 Gbit/s link at 10 ms, and 16 MiB bounds what one connection can have in flight.
 */
const STREAM_WINDOW = 4 * 1024 * 1024;
const SESSION_WINDOW = 16 * 1024 * 1024;
/**
 * How long a whole request may take to arrive on a listener: no limit. Node's own five minutes cut off the upload of a
 * large Lyrica file. Node's limit on the headers stays, and an import ends when its body stops arriving.
 */
export const REQUEST_TIMEOUT_MS = 0;

/** A listener lyricad can close, whatever protocol it speaks. */
export type Listener = NetServer & { closeAllConnections(): void; closeIdleConnections(): void };

/**
 * lyricad's own HTTPS: HTTP/2, with HTTP/1.1 for clients that don't offer it.
 * Over HTTP/1.1 a browser opens about six connections per site across all its
 * tabs, and every open thread holds one for its stream; HTTP/2 carries them
 * all on one. The compatibility API gives handlers the same request and
 * response calls as node:http's.
 */
export function secureServer(tls: { key: string; cert: string }, handler: (req: IncomingMessage, res: ServerResponse) => void): Listener {
  // Each socket's HTTP/1.1 requests still open, so an idle keep-alive socket can be closed as node:http does.
  const open = new Map<TLSSocket, number>();
  const sessions = new Set<Http2Session>();
  const server = createSecureServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2", allowHTTP1: true, settings: { initialWindowSize: STREAM_WINDOW } }, (req, res) => {
    if (req.httpVersionMajor === 1) {
      const socket = req.socket as TLSSocket;
      open.set(socket, (open.get(socket) ?? 0) + 1);
      res.once("close", () => { if (open.has(socket)) open.set(socket, open.get(socket)! - 1); });
    }
    handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  });
  server.on("secureConnection", (s: TLSSocket) => { open.set(s, 0); s.once("close", () => open.delete(s)); });
  server.on("session", (s) => {
    sessions.add(s);
    s.once("close", () => sessions.delete(s));
    // The connection's own window, past the 64 KiB HTTP/2 starts with.
    s.setLocalWindowSize(SESSION_WINDOW);
  });
  return Object.assign(server, {
    // For its HTTP/1.1 requests.
    requestTimeout: REQUEST_TIMEOUT_MS,
    closeAllConnections: () => { for (const s of open.keys()) s.destroy(); },
    // HTTP/2 sessions finish their open requests and take no more.
    closeIdleConnections: () => {
      for (const s of sessions) s.close();
      for (const [s, n] of open) if (!n && s.alpnProtocol !== "h2") s.destroy();
    },
  });
}

/** Headers on every response: a strict CSP, no framing, no sniffing, no referrer. No CORS headers, ever. */
export const SECURITY_HEADERS: Record<string, string> = {
  // style-src allows inline styles: the emoji picker (a custom element) styles its shadow root with a <style> it injects. Scripts stay 'self'.
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(body ?? { ok: true });
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(data);
}

/**
 * Sends a stream as the response's body, once its head is written. A stream that fails ends the response (unheard, its
 * error would stop lyricad), and a response the client left, by Cancel, a seek or a closed tab, stops the stream, so the
 * file it reads or the sandbox behind it is let go.
 */
export function sendStream(stream: Readable, res: ServerResponse): void {
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  // The client may have left while the stream was opened, and that close isn't heard again. HTTP/2's response says so on its stream.
  if (res.destroyed || (res as { stream?: { destroyed: boolean } }).stream?.destroyed) stream.destroy();
  else stream.pipe(res);
}

/** The status for an error thrown by core or a handler. Validation errors are plain `Error`s with readable messages. */
export function statusOf(err: unknown): number {
  if (err instanceof HttpError) return err.status;
  if (err instanceof Locked) return 503;
  if (err instanceof Forbidden) return 403;
  // 502 like a host that can't be reached: 503 means locked, and sends the web UI to unlock.
  if (err instanceof Offline) return 502;
  if (err instanceof AuthError || err instanceof WrongPassword) return 401;
  // A database this release can't read or migrate: said plainly, and a failed health check for the updater.
  if (err instanceof SchemaTooNew || err instanceof SchemaTooOld || err instanceof MigrationFailed) return 409;
  // A Git host that refused a token or didn't answer: said as the reason the account wasn't saved.
  if (err instanceof CloudModelForbidden || err instanceof NoModel || err instanceof PairingFailed || err instanceof GitAccountProblem || err instanceof McpServerProblem) return 400;
  // A model host's refusal keeps its meaning; anything else from it is a bad gateway.
  if (err instanceof HostRefused) return ({ invalid: 400, need_repo: 400, refused: 403, not_found: 404, in_use: 409, load_cancelled: 409, above_recommended: 409, too_big: 507, no_space: 507 } as Record<string, number>)[err.code] ?? 502;
  // A system error (ENOENT, EACCES, ...) is also a plain Error, but it is the server's, and its message names a server path.
  if (err instanceof Error && err.constructor === Error && !("errno" in err || "syscall" in err)) return 400;
  return 500;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};

/** Serves the built web UI. Unknown paths without an extension get index.html, for client-side routes. A HEAD gets the headers alone. */
export function serveStatic(dir: string, path: string, res: ServerResponse, head = false): boolean {
  if (!existsSync(dir)) return false;
  const root = normalize(dir);
  let file = normalize(join(root, decodeURIComponent(path)));
  if (file !== root && !file.startsWith(root + sep)) return false;
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (extname(path)) return false;
    file = join(root, "index.html");
    if (!existsSync(file)) return false;
  }
  const hashed = /[.-][0-9a-zA-Z_-]{8,}\.(js|css|woff2|png|svg)$/.test(file);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
  });
  if (head) { res.end(); return true; }
  sendStream(createReadStream(file), res);
  return true;
}

/**
 * Listens on a Unix socket at `path`, replacing any old one, created with `mode` from the start so others never get a
 * window to connect. The process-wide umask is narrowed only around `listen()`, which binds the socket before it
 * returns, and restored before anything else runs: no other code ever writes files under it.
 */
export async function listenSocket<S extends HttpServer>(server: S, path: string, mode: number): Promise<S> {
  rmSync(path, { force: true });
  const listening = new Promise<void>((resolve, reject) => { server.once("error", reject); server.once("listening", resolve); });
  const umask = process.umask(0o777 & ~mode);
  try { server.listen(path); } finally { process.umask(umask); }
  await listening;
  chmodSync(path, mode);
  return server;
}
