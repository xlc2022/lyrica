import { randomBytes, timingSafeEqual } from "node:crypto";
import { Agent as HttpAgent, createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest, type RequestOptions } from "node:https";
import { lookup } from "node:dns/promises";
import { connect, isIP, type AddressInfo, type Socket } from "node:net";
import * as tls from "node:tls";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { tailnetProxied, tailnetSocket, viaTailnet } from "../models/tailnet.ts";
import { makeAuthority } from "./certs.ts";
import type { Dialer } from "./mullvad.ts";
import type { GitKind } from "./settings.ts";

// A sandbox run's way to the services its credentials are for (docs/workspace.md,
// "Credentials"). The tokens stay in lyricad: the run gets this relay's
// address, forwarded into its sandbox, a random capability that opens it,
// and a random placeholder for each token. git, gh and tea reach their Git
// hosts through it as an HTTPS proxy. For a Git host the relay ends TLS itself, with a
// certificate from an authority made for this run, and swaps a placeholder
// for its token only on that repository's paths and its host's API.
// Anywhere else a placeholder is refused. It logs nothing and keeps
// nothing, and closes when the run ends, so what a run's environment holds
// is worth nothing afterwards or anywhere else.

/** A repository whose account's token the relay holds for a run. */
export interface ForgeCredential {
  /** owner/name on its host. */
  repo: string;
  kind: GitKind;
  /** host or host:port. */
  host: string;
  token: string;
  /** What the run holds instead. */
  placeholder: string;
  /** Reading only: clone, fetch and the API's reads; a push or a write through the API is refused here, whatever the token allows. */
  readOnly?: boolean;
  /** What the thread holds of it now, asked at each request, so a credential taken away stops a command that is running. Undefined: nothing. */
  now?: () => { token: string; readOnly?: boolean } | undefined;
}

export interface RelaySpec {
  forge?: ForgeCredential[];
  /** Whether the run's network reaches a host (host or host:port): the relay goes nowhere it doesn't. */
  reaches: (host: string) => boolean;
  /** Whether the run has the internet: gh's downloads pass through only then. */
  internet: boolean;
  /** Where a host's requests go instead of https://host: for tests. */
  upstreams?: Record<string, string>;
  /** Called when the relay forwards a successful pull request create: only the repository and its number, never the body (DESIGN.md, "CI wakes"). */
  onPullCreate?: (pr: { repo: string; number: number }) => void;
  /**
   * Uploads off (Network.uploads): the run's internet is only this relay, which ends TLS for any host and passes
   * reads alone (`readOnlyRequest`); a credential still writes, but only to its own repository. `refused` says which
   * addresses the run's internet never reaches: this machine's own, as the firewall shuts them.
   */
  readOnlyInternet?: { refused(address: string): boolean };
  /**
   * Mullvad on (Network.mullvad): the run's internet is only this relay, and every connection it makes for the run
   * goes through this dialer (mullvad.ts), names looked up inside the tunnel; while the tunnel is down it fails rather
   * than going direct. With uploads on a CONNECT is tunnelled as it is, without ending its TLS.
   */
  mullvad?: Dialer;
}

export interface Relay {
  /** The loopback port the relay listens on, forwarded into the run's sandbox. */
  port: number;
  /** What opens it: the proxy password. Random, for this run only. */
  capability: string;
  /** The run's certificate authority, which the run trusts for its Git hosts and, with uploads off, every host; none without either. */
  ca?: string;
  close(): void;
}

/**
 * Headers never passed on: the proxy's own, those about one connection (trailers aren't relayed, so neither is their
 * announcement), and what Node's request sets itself. A body the run sent chunked goes on chunked (`framing`).
 */
const DROPPED = new Set(["host", "connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/** Whether a request carries a body. */
const hasBody = (headers: IncomingHttpHeaders) => headers["transfer-encoding"] !== undefined || Number(headers["content-length"] ?? 0) > 0;

/** How a streamed body is delimited on its way out. Said for every method: Node's request adds nothing by itself for a GET or a DELETE. */
const framing = (req: IncomingMessage): IncomingHttpHeaders => req.headers["transfer-encoding"] !== undefined ? { "transfer-encoding": "chunked" } : {};

/**
 * Hosts gh's downloads are redirected to (logs, artifacts, archives),
 * passed through untouched when the run has the internet: they need no
 * token, and the run could reach them anyway.
 */
const DOWNLOADS = [/\.githubusercontent\.com$/, /^codeload\.github\.com$/, /\.blob\.core\.windows\.net$/];

/**
 * What the relay trusts upstream: Node's roots and the host system's, as git
 * in the sandbox did, so a Forgejo behind a CA only this machine trusts still
 * works. Node before 22.15 has no way to read the system's, so there it
 * trusts Node's own roots only.
 */
let trusted: string[] | undefined;
const upstreamCAs = () => typeof tls.getCACertificates !== "function" ? undefined
  : trusted ??= [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])];

/**
 * How an upstream on the harness's tailnet is reached: through its tailscaled proxy,
 * with TLS inside the tunnel, as a model host is (core/src/models/tailnet.ts).
 * Node's request takes its own connection for that one request, as does a
 * Git host's name while the proxy is in use (its lookup decides); every other
 * host keeps the relay's agent and its kept-alive connections.
 */
function tunnelTo(host: string, port: number, secure: boolean, mayResolveInto: boolean): Pick<RequestOptions, "createConnection" | "agent"> {
  // A Git host's name may point into the tailnet (a public name with a 100.x record): only the lookup says.
  if (!viaTailnet(host) && !(mayResolveInto && tailnetProxied() && !isIP(host))) return {};
  const createConnection: NonNullable<RequestOptions["createConnection"]> = (o, cb) => {
    tailnetSocket(host, port).then((raw) => {
      if (!secure) return cb(null, raw ?? connect(port, host));
      const { ca } = o as tls.ConnectionOptions;
      cb(null, tls.connect({ host, port, ca, ...(raw ? { socket: raw } : {}), ...(isIP(host) ? {} : { servername: host }) }));
    }, (err: Error) => cb(err, undefined as never));
    return undefined;
  };
  return { createConnection, agent: undefined };
}

/** A request's own connection through Mullvad (RelaySpec.mullvad), with TLS inside it end to end. */
function throughMullvad(dial: Dialer, host: string, port: number, secure: boolean): Pick<RequestOptions, "createConnection" | "agent"> {
  const createConnection: NonNullable<RequestOptions["createConnection"]> = (o, cb) => {
    dial(host, port).then((raw) => {
      if (!secure) return cb(null, raw);
      const { ca } = o as tls.ConnectionOptions;
      cb(null, tls.connect({ socket: raw, ca, host, ...(isIP(host) ? {} : { servername: host }) }));
    }, (err: Error) => cb(err, undefined as never));
    return undefined;
  };
  // No agent: with one (agent: false makes a fresh one) Node would ignore createConnection.
  return { createConnection, agent: undefined };
}

/** host:port as a CONNECT names it, without :443. */
const target = (hostPort: string) => hostPort.toLowerCase().replace(/:443$/, "");
const hostname = (t: string) => /^\[([^\]]*)\](?::\d+)?$/.exec(t)?.[1] ?? t.replace(/:\d+$/, "");

/** Whether a path, decoded as a server would, stays where it starts: no `.` or `..` segment, no `//`. */
function plain(path: string): boolean {
  let d: string;
  try { d = decodeURIComponent(path.split("?")[0]!); } catch { return false; }
  return !d.includes("//") && !d.split(/[/\\]/).some((x) => x === "." || x === "..");
}

/** Whether a placeholder for `c` may be swapped on a request to `to` for `path`. */
function allowed(c: ForgeCredential, to: string, path: string): boolean {
  const host = target(c.host);
  const p = path.toLowerCase();
  if (c.kind === "github" && host === "github.com" && (to === "api.github.com" || to === "uploads.github.com")) return true;
  // On the Git host itself: the repository's own Git paths and the host's API, never a way out of them.
  if (to !== host || !plain(path)) return false;
  if (p.startsWith(`/${c.repo.toLowerCase()}.git/`)) return true;
  if (c.kind === "github") return host !== "github.com" && p.startsWith("/api/");
  return (c.kind === "gitea" || c.kind === "forgejo") && p.startsWith("/api/v1/");
}

/**
 * Whether a read-only credential's request only reads: a fetch on the
 * repository's Git paths (never `git-receive-pack`, which is a push), and on
 * an API GET or HEAD, or a GraphQL query (checked from its body).
 */
function readsOnly(c: ForgeCredential, to: string, method: string, path: string): "yes" | "no" | "graphql" {
  const p = path.toLowerCase();
  const [route = "", query = ""] = p.split("?");
  if (to === target(c.host) && route.startsWith(`/${c.repo.toLowerCase()}.git/`)) {
    if (route.endsWith("/git-receive-pack") || /(^|&)service=git-receive-pack(&|$)/.test(query)) return "no";
    if (method === "GET" || method === "HEAD") return "yes";
    return method === "POST" && route.endsWith("/git-upload-pack") ? "yes" : "no";
  }
  if (method === "GET" || method === "HEAD") return "yes";
  return method === "POST" && (route === "/graphql" || route === "/api/graphql") ? "graphql" : "no";
}

/** Whether a GraphQL request only queries: one JSON body (or a batch) whose documents hold no mutation. A body that doesn't parse is a write. */
function graphqlReads(body: Buffer): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return false; }
  const docs = (Array.isArray(parsed) ? parsed : [parsed]).map((x) => (x as { query?: unknown } | null)?.query);
  // Strings and comments can't hide an operation keyword from this: any "mutation" or "subscription" word refuses it.
  return docs.length > 0 && docs.every((q) => typeof q === "string" && !/\b(mutation|subscription)\b/.test(q));
}

/** Headers some servers take as the real method. */
const METHOD_OVERRIDES = ["x-http-method-override", "x-http-method", "x-method-override"];

/** A GraphQL query's body is read before it goes on; anything larger is refused for a read-only credential. */
const GRAPHQL_LIMIT = 256 * 1024;

/** The Git hosts a credential is used on: its own, and GitHub's API hosts. */
const hostsOf = (c: ForgeCredential) => target(c.host) === "github.com" && c.kind === "github"
  ? ["github.com", "api.github.com", "uploads.github.com"] : [target(c.host)];

/** A forge's "pull created" answer fits easily in this; anything larger is piped on without a record. */
const CAPTURE_LIMIT = 64 * 1024;

/** Whether a request, with this credential, is that repository's pull request create (DESIGN.md, "CI wakes"). */
function pullCreatePath(c: ForgeCredential, method: string | undefined, path: string): boolean {
  if (method !== "POST") return false;
  const p = path.toLowerCase().split("?")[0]!;
  if (c.kind === "github") return p === `/repos/${c.repo.toLowerCase()}/pulls`;
  return (c.kind === "forgejo" || c.kind === "gitea") && p === `/api/v1/repos/${c.repo.toLowerCase()}/pulls`;
}

/** The only fact from a create's answer: its number, with the repository already known. Nothing else is kept. */
function notePullCreate(c: ForgeCredential, body: Buffer, onPullCreate: NonNullable<RelaySpec["onPullCreate"]>): void {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return; }
  const number = (parsed as { number?: unknown } | null)?.number;
  if (typeof number !== "number" || !Number.isInteger(number)) return;
  onPullCreate({ repo: c.repo, number });
}

/** Whether a GitHub GraphQL request body holds a createPullRequest mutation, as `gh pr create` sends. */
function graphqlCreatesPull(body: Buffer): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return false; }
  const query = (parsed as { query?: unknown } | null)?.query;
  return typeof query === "string" && /\bmutation\b/.test(query) && /\bcreatePullRequest\b/.test(query);
}

/** gh's own create, word by word: one mutation with one field, its values all in `$input`. */
const GH_CREATE = /^mutation(?: \w+)? \( \$ input : CreatePullRequestInput ! \) \{ createPullRequest \( input : \$ input \) \{ pullRequest \{(?: \w+)+ \} \} \}$/;

/**
 * gh's pull request create and nothing beside it, for a run with uploads off: the repository it names by node ID, and
 * the request to send on, built again from what was checked. Undefined for anything else.
 */
function ghPullCreate(body: Buffer): { repositoryId: string; body: Buffer } | undefined {
  let parsed: { query?: unknown; variables?: { input?: { repositoryId?: unknown } | null } | null } | null;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return undefined; }
  if (typeof parsed?.query !== "string" || !GH_CREATE.test((parsed.query.match(/\w+|[^\s,]/g) ?? []).join(" "))) return undefined;
  const id = parsed.variables?.input?.repositoryId;
  return typeof id === "string" ? { repositoryId: id, body: Buffer.from(JSON.stringify({ query: parsed.query, variables: parsed.variables })) } : undefined;
}

/**
 * The number from a GraphQL create's answer: `pullRequest.number`, or the
 * number in its `url` (gh asks only for the id and url). The mutation names
 * the repository by node ID, so the answer's url must be this credential's
 * repository; nothing else is kept.
 */
function noteGraphqlPullCreate(c: ForgeCredential, body: Buffer, onPullCreate: NonNullable<RelaySpec["onPullCreate"]>): void {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return; }
  const pull = (parsed as { data?: { createPullRequest?: { pullRequest?: { number?: unknown; url?: unknown } } } } | null)?.data?.createPullRequest?.pullRequest;
  if (!pull || typeof pull.url !== "string") return;
  let url: URL;
  try { url = new URL(pull.url); } catch { return; }
  const m = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  if (!m || m[1]!.toLowerCase() !== c.repo.toLowerCase()) return;
  const number = typeof pull.number === "number" ? pull.number : Number(m[2]);
  if (!Number.isInteger(number) || number !== Number(m[2])) return;
  onPullCreate({ repo: c.repo, number });
}

/** The ports of every relay open now: no sandbox but the run's own may reach one (sandbox.ts excludes the others). */
const live = new Set<number>();
export const relayPorts = (): number[] => [...live];

/** What a run with uploads off may send to the internet. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A git fetch's request: wants and haves, refused past this. */
export const UPLOAD_PACK_LIMIT = 1024 * 1024;
/**
 * Where a git fetch's POST may go with uploads off, besides the hosts of the run's own Git credentials: forges whose
 * upload-pack endpoint reads the body as wants and haves, so a third party can't collect it there. Anywhere else the
 * body would be an upload channel (object ids are free-form hex), so a clone from another host uses the dumb protocol.
 */
export const PACK_HOSTS: readonly string[] = ["github.com", "gitlab.com", "codeberg.org", "bitbucket.org"];
export const UPLOADS_OFF = "Uploads are off in this conversation: only GET, HEAD and OPTIONS requests (and a git fetch) reach the internet.\n";

/**
 * Whether a request only reads, for a run with uploads off: GET, HEAD or OPTIONS with no body, or a git fetch's
 * upload-pack POST (its body is held to UPLOAD_PACK_LIMIT as it passes). A method override, an upgrade (a WebSocket
 * sends both ways) or a body on a read is refused.
 */
export function readOnlyRequest(method: string | undefined, path: string, headers: IncomingHttpHeaders): "yes" | "upload-pack" | "no" {
  const m = String(method ?? "GET").toUpperCase();
  if (METHOD_OVERRIDES.some((h) => headers[h] !== undefined) || headers.upgrade !== undefined) return "no";
  if (READS.has(m)) return hasBody(headers) ? "no" : "yes";
  const route = path.split("?")[0]!.toLowerCase();
  const type = String(headers["content-type"] ?? "").toLowerCase();
  return m === "POST" && route.endsWith("/git-upload-pack") && type.startsWith("application/x-git-upload-pack-request") ? "upload-pack" : "no";
}

/**
 * Whether a credential's write with uploads off stays in its own repository: a push to its Git paths, or its own
 * repository's REST API. Anything else it writes (another repository's issue, a gist) would carry text out.
 */
export function ownRepository(c: ForgeCredential, to: string, path: string): boolean {
  if (!plain(path)) return false;
  const route = path.split("?")[0]!.toLowerCase(), repo = c.repo.toLowerCase(), host = target(c.host);
  const under = (prefix: string) => route === prefix || route.startsWith(`${prefix}/`);
  if (to === host && route.startsWith(`/${repo}.git/`)) return true;
  if (c.kind === "github") return host === "github.com" ? (to === "api.github.com" || to === "uploads.github.com") && under(`/repos/${repo}`) : to === host && under(`/api/v3/repos/${repo}`);
  return (c.kind === "gitea" || c.kind === "forgejo") && to === host && under(`/api/v1/repos/${repo}`);
}

/** Opens a relay for one run. */
export async function openRelay(spec: RelaySpec): Promise<Relay> {
  const capability = randomBytes(32).toString("base64url");
  const forge = spec.forge ?? [];
  const same = (given: string, expected: string) => {
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const readOnly = spec.readOnlyInternet;
  const mullvad = spec.mullvad;
  const authority = forge.length || readOnly ? makeAuthority() : undefined;
  const contexts = new Map<string, SecureContext>();
  const contextFor = (host: string) => {
    if (!contexts.has(host)) contexts.set(host, createSecureContext(authority!.issue(host)));
    return contexts.get(host)!;
  };
  const ends = new Set(forge.flatMap(hostsOf).filter((h) => spec.reaches(h)));
  // This relay's own connections to its Git hosts: never one that another run's requests went over.
  const agents = { http: new HttpAgent({ keepAlive: true }), https: new HttpsAgent({ keepAlive: true }) };
  const sockets = new Set<Socket>();
  const track = (s: Socket) => { sockets.add(s); s.on("close", () => sockets.delete(s)); s.on("error", () => s.destroy()); return s; };

  /**
   * Starts an upstream's answer to the run, and says whether its body may follow. An answer that can't be passed on (a
   * status such as 099, a header Node refuses) is a 502 to that request, never an error thrown in lyricad; one cut off
   * part way ends the run's connection too, and a run that goes away ends the upstream's.
   */
  const passHead = (out: ClientRequest, up: IncomingMessage, res: ServerResponse): boolean => {
    up.on("error", () => res.destroy());
    res.on("close", () => { if (!res.writableFinished) out.destroy(); });
    const status = up.statusCode ?? 0;
    try {
      if (status < 200 || status > 599) throw new Error(`status ${status}`);
      res.writeHead(status, up.headers);
      return true;
    } catch {
      if (res.headersSent) res.destroy(); else res.writeHead(502, { "content-type": "text/plain" }).end("The server's answer isn't valid HTTP.\n");
      out.destroy();
      return false;
    }
  };

  /** A request to one of the run's Git hosts, with TLS and the tunnel it needs. */
  const send = (to: string, path: string, method: string | undefined, headers: IncomingHttpHeaders, onAnswer: (up: IncomingMessage) => void): ClientRequest => {
    const base = new URL(spec.upstreams?.[to] ?? `https://${to}`);
    const secure = base.protocol === "https:";
    const request = secure ? httpsRequest : httpRequest;
    // The Host the client asked for, set here: with a connection of its own (tunnelTo) Node has no agent, takes 80 as the
    // default port and would send "github.com:80" over TLS, which GitHub answered with redirects until git gave up.
    return request({ protocol: base.protocol, hostname: hostname(base.host), port: base.port || undefined, method, path, headers: { ...headers, host: to },
      agent: secure ? agents.https : agents.http,
      ...secure ? { ca: upstreamCAs() } : {},
      ...spec.mullvad && !spec.upstreams?.[to] ? throughMullvad(spec.mullvad, hostname(base.host), Number(base.port) || (secure ? 443 : 80), secure)
        : tunnelTo(hostname(base.host), Number(base.port) || (secure ? 443 : 80), secure, true) }, onAnswer);
  };

  /** The node ID of a credential's repository, asked as gh asks for it; undefined when GitHub doesn't say. */
  const repositoryId = (c: ForgeCredential, to: string, path: string, headers: IncomingHttpHeaders) => new Promise<string | undefined>((resolve) => {
    const [owner, name] = c.repo.split("/");
    const body = Buffer.from(JSON.stringify({ query: "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}", variables: { owner, name } }));
    const out = send(to, path, "POST", { ...headers, "content-length": String(body.length), "accept-encoding": "identity" }, (up) => {
      const chunks: Buffer[] = [];
      let size = 0;
      up.on("data", (d: Buffer) => { size += d.length; if (size <= CAPTURE_LIMIT) chunks.push(d); });
      up.on("error", () => resolve(undefined));
      up.on("end", () => {
        try {
          const id = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data?: { repository?: { id?: unknown } } }).data?.repository?.id;
          resolve(typeof id === "string" ? id : undefined);
        } catch { resolve(undefined); }
      });
    });
    out.on("error", () => resolve(undefined));
    out.end(body);
  });

  /** The request Node makes for one of the run's, or a 400 to the run when Node refuses to: never an error thrown in lyricad. */
  const opened = (req: IncomingMessage, res: ServerResponse, make: () => ClientRequest): ClientRequest | undefined => {
    try { return make(); } catch { refuse(req, res, 400, "That request can't be passed on.\n"); return undefined; }
  };

  const forward = (to: string, path: string, req: IncomingMessage, res: ServerResponse, headers: IncomingHttpHeaders, capture?: (body: Buffer) => void,
    body?: Buffer, rest = false) => {
    const out = opened(req, res, () => send(to, path, req.method, body && !rest ? headers : { ...headers, ...framing(req) }, (up) => {
      if (!passHead(out!, up, res)) return;
      // A create's answer is asked for uncompressed; one that comes compressed anyway is passed on unread.
      if (!capture || up.headers["content-encoding"]) { up.pipe(res); return; }
      // A create's answer is small and worth a look; anything larger is piped on without a record.
      const chunks: Buffer[] = [];
      let size = 0;
      up.on("data", (c: Buffer) => { res.write(c); if (size < CAPTURE_LIMIT) { chunks.push(c); size += c.length; } });
      up.on("end", () => { res.end(); if (size <= CAPTURE_LIMIT) capture(Buffer.concat(chunks)); });
    }));
    if (!out) return;
    out.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
    // `rest`: the body so far was read first, and the rest of the request follows it.
    if (body && rest) { out.write(body); req.pipe(out); } else if (body) out.end(body); else req.pipe(out);
  };
  const refuse = (req: IncomingMessage, res: ServerResponse, status: number, body: string, type = "text/plain") => {
    req.resume();
    res.writeHead(status, { "content-type": type }).end(body);
  };
  const passed = (req: IncomingMessage, drop: string[] = []) => {
    const headers: IncomingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROPPED.has(k) && !drop.includes(k)) headers[k] = v;
    return headers;
  };

  // Plain HTTP to the relay: only a proxy request, with uploads off or Mullvad on.
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    // Uploads off: a plain http request through the relay as its proxy (an absolute URL), to read.
    if ((readOnly || mullvad) && /^http:\/\//i.test(path)) {
      let url: URL;
      try { url = new URL(path); } catch { return refuse(req, res, 400, "Not a URL.\n"); }
      return readOnly ? outbound(url.host, false, `${url.pathname}${url.search}`, req, res) : passOn(url, req, res);
    }
    refuse(req, res, 401, "Not this run's relay.\n");
  });

  // Git: requests that came through CONNECT to one of its hosts, after the relay ended their TLS.
  const via = new WeakMap<object, string>();
  const git = createServer((req, res) => {
    const to = via.get(req.socket)!;
    const path = req.url ?? "/";
    // No Git host reads a body on these, and servers differ on what they do with one.
    if (READS.has(String(req.method)) && hasBody(req.headers)) return refuse(req, res, 400, `A ${req.method} to ${to} can't have a body.\n`);
    const headers = passed(req);
    const auth = String(req.headers.authorization ?? "");
    let c: ForgeCredential | undefined;
    if (auth) {
      const [scheme = "", value = ""] = auth.trim().split(/\s+/, 2);
      const basic = /^basic$/i.test(scheme) ? Buffer.from(value, "base64").toString() : undefined;
      const secret = basic === undefined ? value : basic.slice(basic.indexOf(":") + 1);
      c = forge.find((x) => same(secret, x.placeholder));
      if (c ? !allowed(c, to, path) : forge.some((x) => auth.includes(x.placeholder) || basic?.includes(x.placeholder))) {
        return refuse(req, res, 403, `This run's Git credential isn't for ${to}${path.split("?")[0]}.\n`);
      }
      if (c?.now) {
        let held: ReturnType<NonNullable<ForgeCredential["now"]>>;
        // Locked meanwhile: nothing is held then.
        try { held = c.now(); } catch { held = undefined; }
        if (!held) return refuse(req, res, 403, `This conversation no longer has ${c.repo}.\n`);
        c = { ...c, token: held.token, readOnly: held.readOnly };
      }
      if (c) headers.authorization = basic === undefined ? `${scheme} ${c.token}` : `Basic ${Buffer.from(`${basic.slice(0, basic.indexOf(":"))}:${c.token}`).toString("base64")}`;
    }
    // Uploads off: what a credential writes stays in its own repository, and anything else only reads.
    if (readOnly && readOnlyRequest(req.method, path, req.headers) === "no" && !(c && ownRepository(c, to, path))) {
      const graphql = c && req.method === "POST" && readsOnly(c, to, "POST", path) === "graphql";
      if (!graphql || req.headers["content-encoding"]) return refuse(req, res, 403, UPLOADS_OFF);
      // A GraphQL query still reads, and gh's pull request create is its one write; any other mutation is refused.
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (d: Buffer) => { size += d.length; if (size <= GRAPHQL_LIMIT) chunks.push(d); });
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (size <= GRAPHQL_LIMIT && graphqlReads(body)) return forward(to, path, req, res, headers, undefined, body);
        const create = size <= GRAPHQL_LIMIT && !c!.readOnly ? ghPullCreate(body) : undefined;
        if (!create) return refuse(req, res, 403, UPLOADS_OFF);
        // The create names its repository by node ID, so whose it is only GitHub can say.
        void repositoryId(c!, to, path, headers).then((id) => {
          if (id === undefined) return refuse(req, res, 502, `${to} didn't say which repository ${c!.repo} is, so the pull request wasn't created.\n`);
          if (id !== create.repositoryId) return refuse(req, res, 403, UPLOADS_OFF);
          headers["accept-encoding"] = "identity";
          headers["content-length"] = String(create.body.length);
          forward(to, path, req, res, headers, spec.onPullCreate ? (answer) => noteGraphqlPullCreate(c!, answer, spec.onPullCreate!) : undefined, create.body);
        });
      });
      return;
    }
    if (c?.readOnly) {
      const reads = readsOnly(c, to, String(req.method ?? "GET").toUpperCase(), path);
      const no = () => refuse(req, res, 403, `This run can only read ${c!.repo}: ${req.method} ${to}${path.split("?")[0]} would change it.\n`);
      // A method override would make a GET a write upstream: refused, so "GET reads" holds here, not by the forge's grace.
      if (reads === "no" || METHOD_OVERRIDES.some((h) => req.headers[h] !== undefined)) return no();
      if (reads === "graphql") {
        if (req.headers["content-encoding"]) return no();
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (d: Buffer) => { size += d.length; if (size <= GRAPHQL_LIMIT) chunks.push(d); });
        req.on("end", () => {
          const body = Buffer.concat(chunks);
          if (size > GRAPHQL_LIMIT || !graphqlReads(body)) return no();
          forward(to, path, req, res, headers, undefined, body);
        });
        return;
      }
    }
    // A pull request create is recorded for CI wakes; its answer is asked for uncompressed, as gh's client would gzip it.
    if (c && spec.onPullCreate && pullCreatePath(c, req.method, path)) {
      headers["accept-encoding"] = "identity";
      return forward(to, path, req, res, headers, (body) => notePullCreate(c!, body, spec.onPullCreate!));
    }
    if (c && spec.onPullCreate && c.kind === "github" && req.method === "POST" && readsOnly(c, to, "POST", path) === "graphql") {
      // gh pr create is a GraphQL mutation: its body is read first and sent on as it came. One past the limit isn't
      // a create gh sends: what was read goes on, with the rest of the request streamed after it.
      const chunks: Buffer[] = [];
      let size = 0;
      const data = (d: Buffer) => {
        chunks.push(d);
        size += d.length;
        if (size <= GRAPHQL_LIMIT) return;
        req.off("data", data).off("end", end).pause();
        forward(to, path, req, res, headers, undefined, Buffer.concat(chunks), true);
      };
      const end = () => {
        const body = Buffer.concat(chunks);
        if (req.headers["content-encoding"] || !graphqlCreatesPull(body)) return forward(to, path, req, res, headers, undefined, body);
        headers["accept-encoding"] = "identity";
        forward(to, path, req, res, headers, (answer) => noteGraphqlPullCreate(c!, answer, spec.onPullCreate!), body);
      };
      req.on("data", data).on("end", end);
      return;
    }
    forward(to, path, req, res, headers);
  });

  /**
   * A read going out with uploads off, to `to` (host or host:port) at an address the run's internet reaches: the name
   * is looked up here and the request goes to that address, so a name can't be pointed at this machine afterwards.
   */
  const outbound = (to: string, secure: boolean, path: string, req: IncomingMessage, res: ServerResponse) => {
    const kind = readOnlyRequest(req.method, path, req.headers);
    const host = hostname(to);
    if (kind === "no" || (kind === "upload-pack" && !PACK_HOSTS.includes(host.toLowerCase()) && !forge.some((c) => c.host.toLowerCase() === host.toLowerCase()))) return refuse(req, res, 403, UPLOADS_OFF);
    const port = Number(/^(?:\[[^\]]*\]|[^:]*):(\d+)$/.exec(to)?.[1] ?? (secure ? 443 : 80));
    if (port < 1 || port > 65535) return refuse(req, res, 400, `${port} isn't a port.\n`);
    const base = spec.upstreams?.[to] ? new URL(spec.upstreams[to]!) : undefined;
    const go = (address: string, p: number, tls: boolean, dial?: Dialer) => {
      const out = opened(req, res, () => (tls ? httpsRequest : httpRequest)({
        host: address, port: p, method: req.method, path, agent: false, headers: { ...passed(req), ...framing(req), host: to },
        ...tls ? { ca: upstreamCAs(), ...(isIP(host) ? {} : { servername: host }) } : {},
        ...dial ? throughMullvad(dial, address, p, tls) : {},
      }, (up) => { if (passHead(out!, up, res)) up.pipe(res); }));
      if (!out) return;
      out.on("error", (err) => { if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end(dial ? `${err.message}.\n` : `${to} couldn't be reached.\n`); else res.destroy(); });
      if (kind === "upload-pack") {
        let size = 0;
        req.on("data", (d: Buffer) => { size += d.length; if (size > UPLOAD_PACK_LIMIT) { out.destroy(); res.destroy(); } });
      }
      req.pipe(out);
    };
    if (base) return go(hostname(base.host), Number(base.port) || (base.protocol === "https:" ? 443 : 80), base.protocol === "https:");
    // Through Mullvad the name is looked up inside the tunnel, and the connection leaves from Mullvad's server, where
    // this machine's own addresses are as far away as any other host's.
    if (mullvad) return go(host, port, secure, mullvad);
    (isIP(host) ? Promise.resolve([host]) : lookup(host, { all: true, family: 4 }).then((a) => a.map((x) => x.address))).then((addresses) => {
      // IPv4 only, as the sandbox is: an IPv6 literal (::1, ::ffff:127.0.0.1) could reach this machine's loopback.
      if (addresses.some((a) => isIP(a) !== 4)) return refuse(req, res, 403, `${host} is an IPv6 address; with uploads off the internet is reached over IPv4 only.\n`);
      const address = addresses.find((a) => !readOnly!.refused(a));
      if (!address) return refuse(req, res, 403, `${host} is this machine, which the internet switch never reaches.\n`);
      go(address, port, secure);
    }, () => refuse(req, res, 502, `${host} doesn't resolve.\n`)).catch(() => res.destroy());
  };
  /** Mullvad on with uploads on: a plain http request through the relay as its proxy, sent on through the tunnel as it came. */
  const passOn = (url: URL, req: IncomingMessage, res: ServerResponse) => {
    const port = Number(url.port) || 80;
    const out = opened(req, res, () => httpRequest({ host: url.hostname, port, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...passed(req), ...framing(req), host: url.host },
      ...throughMullvad(mullvad!, hostname(url.host), port, false) }, (up) => { if (passHead(out!, up, res)) up.pipe(res); }));
    if (!out) return;
    out.on("error", (err) => { if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end(`${err.message}.\n`); else res.destroy(); });
    req.pipe(out);
  };
  // Uploads off: requests that came through CONNECT to any other host, after the relay ended their TLS.
  const web = createServer((req, res) => outbound(via.get(req.socket)!, true, req.url ?? "/", req, res));

  /** Ends a CONNECT's TLS here, as `to`, and hands its requests to `requests`. */
  const endTls = (socket: Socket, head: Buffer, to: string, requests: Server) => {
    let secureContext: SecureContext;
    // The run names the host, so one no certificate can be made for (an IPv6 zone) is its mistake, not lyricad's error.
    try { secureContext = contextFor(hostname(to)); } catch { return void socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"); }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    const tls = track(new TLSSocket(socket, { isServer: true, secureContext }));
    via.set(tls, to);
    requests.emit("connection", tls);
  };

  server.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    track(socket);
    const proxyAuth = String(req.headers["proxy-authorization"] ?? "");
    const decoded = /^basic\s+/i.test(proxyAuth) ? Buffer.from(proxyAuth.replace(/^basic\s+/i, ""), "base64").toString() : "";
    const authed = same(decoded.slice(decoded.indexOf(":") + 1), capability);
    const to = target(req.url ?? "");
    // Uploads off: any host but a Git host's credentialed request is read here, with or without the capability
    // (Camoucat sends none), since only this run's sandbox can reach this port.
    if (readOnly && !(authed && ends.has(to))) return endTls(socket, head, to, web);
    // Mullvad on with uploads on: any host but a Git host's credentialed request goes through the tunnel as it is,
    // its TLS untouched; while the tunnel is down the run is told why, and nothing goes direct.
    if (mullvad && !(authed && ends.has(to))) {
      const port = Number(/:(\d+)$/.exec(req.url ?? "")?.[1] ?? 443);
      mullvad(hostname(to), port).then((up) => {
        track(up);
        // The run may have left while this was dialled, or the relay closed.
        if (socket.destroyed) return void up.destroy();
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(socket).pipe(up);
      }, (err: Error) => {
        const body = `${err.message}.\n`;
        socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      });
      return;
    }
    if (!forge.length || !authed) {
      return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="lyrica"\r\nContent-Length: 0\r\n\r\n');
    }
    if (ends.has(to)) {
      endTls(socket, head, to, git);
    } else if (spec.internet && !mullvad && /:443$/.test(req.url ?? "") && DOWNLOADS.some((d) => d.test(hostname(to)))) {
      const up = track(connect(443, hostname(to), () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(socket).pipe(up);
      }));
      up.on("error", () => socket.destroy());
    } else {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
  });

  // No keep-alive across runs: close() ends every connection.
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as AddressInfo).port;
  live.add(port);
  return {
    port,
    capability,
    ca: authority?.cert,
    close: () => {
      live.delete(port);
      server.close();
      server.closeAllConnections();
      for (const s of sockets) s.destroy();
      agents.http.destroy();
      agents.https.destroy();
    },
  };
}
