// Calls to the tailnet. The harness's tailscaled runs with userspace networking, so this
// machine has no route to tailnet addresses; it opens a proxy on loopback
// (`--outbound-http-proxy-listen`) instead. Tailnet destinations go through it
// by HTTP CONNECT (tailnet addresses, MagicDNS names, and ordinary names whose
// DNS records all point into the tailnet), and TLS runs inside the tunnel end to end, so a model
// host's pinned key is checked exactly as on a direct connection. Everything
// else is dialled directly, and so is a tailnet destination when nothing
// listens on the proxy's port (no tailscaled of the harness's own, or one started before
// it had the proxy): a machine with its own Tailscale reaches it that way.
import { lookup } from "node:dns/promises";
import { BlockList, connect as tcp, isIP, type Socket } from "node:net";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";

const TAILNET = new BlockList();
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

let proxy: { host: string; port: number } | undefined;
let suffix: () => string | undefined = () => undefined;
let builtinFetch: typeof fetch | undefined;
let resolveName = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Names outside MagicDNS whose DNS records point into the tailnet (a public
 * `git.example.net` with a 100.x record), with the address to dial through
 * the proxy, or none for an ordinary name; each kept a minute.
 */
const named = new Map<string, { address?: string; until: number }>();
const NAMED_MS = 60_000;
const NAMED_MAX = 1000;

/**
 * A request's options as undici's own fetch takes them. It knows only its own FormData and sends Node's as the
 * text "[object FormData]", so a form goes as the stream Node's Response makes of it, with that stream's
 * boundary. A stream is read once: each try of a request makes its own.
 */
export function undiciInit(init: RequestInit | undefined): RequestInit | undefined {
  if (!(init?.body instanceof FormData)) return init;
  const form = new Response(init.body);
  const headers = new Headers(init.headers);
  headers.set("content-type", form.headers.get("content-type")!);
  return { ...init, headers, body: form.body, duplex: "half" } as RequestInit;
}

/**
 * Sends tailnet destinations through the harness's tailscaled proxy (`host:port` on
 * loopback), from every fetch and every model host connection. `magicDns`
 * gives the tailnet's MagicDNS suffix, when the harness is on one: names under it go
 * through the proxy too, where tailscaled resolves them to its peers.
 *
 * Only those calls change: they go through undici's own fetch with its own
 * dispatcher, as one version. Node's fetch keeps its own dispatcher for
 * everything else, since a newer undici's dispatcher under Node's fetch
 * loses an HTTP/2 answer's headers and so its content encoding.
 */
export function useTailnetProxy(address: string, magicDns: () => string | undefined = () => undefined, resolve?: (host: string) => Promise<string[]>): void {
  const u = new URL(`http://${address}`);
  if (!["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)) throw new Error("the tailnet proxy listens on loopback");
  proxy = { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || 80 };
  suffix = magicDns;
  if (resolve) resolveName = resolve;
  named.clear();
  const direct = buildConnector({});
  const dispatcher = new Agent({
    connect: (opts, callback) => {
      const host = String(opts.hostname).replace(/^\[|\]$/g, "");
      const port = Number(opts.port) || (opts.protocol === "https:" ? 443 : 80);
      tailnetSocket(host, port).then(
        (socket) => (!socket ? direct(opts, callback) : opts.protocol === "https:" ? direct({ ...opts, httpSocket: socket } as never, callback) : callback(null, socket)),
        (err: Error) => callback(err, null),
      );
    },
  });
  const builtin = (builtinFetch ??= globalThis.fetch);
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return tailnetTarget(url.hostname).then((target) => {
      if (!target) return builtin(input, init);
      const from = input instanceof Request
      ? { method: input.method, headers: input.headers, body: input.body, signal: input.signal, duplex: "half", redirect: input.redirect }
      : {};
      return undiciFetch(url, { ...from, ...(undiciInit(init) as object), dispatcher } as never) as unknown as Promise<Response>;
    });
  }) as typeof fetch;
}

/** A name under the harness's tailnet MagicDNS suffix (tailscaled resolves those to its peers). */
export function tailnetName(host: string): boolean {
  const s = suffix()?.replace(/^\.|\.$/g, "").toLowerCase();
  return !!s && host.replace(/\.$/, "").toLowerCase().endsWith(`.${s}`);
}

/** Whether the harness's tailscaled proxy is in use. */
export const tailnetProxied = (): boolean => !!proxy;

/** Whether a host is reached through the proxy: a tailnet address, or a name in the harness's tailnet. */
export function viaTailnet(host: string): boolean {
  if (!proxy) return false;
  const h = host.replace(/^\[|\]$/g, "");
  const v = isIP(h);
  return v ? TAILNET.check(h, v === 6 ? "ipv6" : "ipv4") : tailnetName(h);
}

/**
 * Where a connection to `host` goes through the proxy: the host itself for a
 * tailnet address or a MagicDNS name, the first address for a name whose
 * records all point into the tailnet, or undefined to dial it directly.
 */
export async function tailnetTarget(host: string): Promise<string | undefined> {
  if (!proxy) return undefined;
  const h = host.replace(/^\[|\]$/g, "");
  if (isIP(h) || tailnetName(h)) return viaTailnet(h) ? h : undefined;
  const key = h.replace(/\.$/, "").toLowerCase();
  const known = named.get(key);
  if (known && known.until > Date.now()) return known.address;
  const addresses = await resolveName(h).catch(() => []);
  const inside = addresses.length > 0 && addresses.every((a) => TAILNET.check(a, isIP(a) === 6 ? "ipv6" : "ipv4"));
  if (named.size >= NAMED_MAX) named.clear();
  named.set(key, { address: inside ? addresses[0] : undefined, until: Date.now() + NAMED_MS });
  return inside ? addresses[0] : undefined;
}

/** At most this much of a refused CONNECT's body is read for its reason. */
const REASON_BYTES = 1024;

/**
 * Why tailscaled couldn't dial, from the error it wrote back ("dial tcp
 * 100.64.0.7:7236: connect: connection refused"), in plain words; the
 * error itself, cleaned and cut short, when it isn't a common one.
 */
function dialReason(body: Buffer, port: number): string {
  const text = body.toString("utf8").replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 200);
  const lower = text.toLowerCase();
  if (lower.includes("refused")) return `nothing there takes connections on port ${port}`;
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("deadline")) return "no answer: the machine may be off, or the tailnet's access rules may not let this server reach it";
  if (lower.includes("no route") || lower.includes("unreachable")) return "no route to it in the tailnet";
  if (lower.includes("no such host")) return "no machine of that name in the tailnet";
  return text;
}

/** Not listening: no proxy to go through. */
class NoProxy extends Error {}

/** A connection to `host:port` through the proxy for a tailnet destination; undefined to dial it directly. */
export async function tailnetSocket(host: string, port: number, o: { paused?: boolean } = {}): Promise<Socket | undefined> {
  const target = await tailnetTarget(host);
  if (!target) return undefined;
  return tunnel(target, port, 10_000, o).catch((e) => {
    if (e instanceof NoProxy) return undefined;
    throw e;
  });
}

/**
 * A TCP connection to `host:port` through the proxy, once it has said yes.
 * `paused` holds what arrives until its taker reads it, for a server that
 * speaks first (SSH's banner) to a taker that comes later.
 */
export function tunnel(host: string, port: number, timeoutMs = 10_000, o: { paused?: boolean } = {}): Promise<Socket> {
  const p = proxy;
  if (!p) return Promise.reject(new Error("no tailnet proxy"));
  const target = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  return new Promise((resolve, reject) => {
    const socket = tcp({ host: p.host, port: p.port });
    let said = Buffer.alloc(0);
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(timeoutMs, () => fail(new Error(`connect ETIMEDOUT ${host} (through lyrica-tailscaled)`)));
    const onError = (e: NodeJS.ErrnoException) => fail(e.code === "ECONNREFUSED" ? new NoProxy("lyrica-tailscaled's proxy isn't listening") : e);
    socket.once("error", onError);
    // A proxy that closes without an answer raises no error, and a closed socket no longer times out.
    const onClose = () => fail(new Error("lyrica-tailscaled's proxy closed the connection without an answer"));
    socket.once("close", onClose);
    socket.once("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    const onData = (chunk: Buffer) => {
      said = Buffer.concat([said, chunk]);
      const end = said.indexOf("\r\n\r\n");
      if (end < 0) {
        if (said.length > 8192) fail(new Error("lyrica-tailscaled's proxy gave no answer"));
        return;
      }
      socket.off("data", onData);
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(said.subarray(0, end).toString("latin1"))?.[1]);
      if (status !== 200) {
        // tailscaled answers a CONNECT it couldn't dial with 500 and the dial error as its body: read it for the reason.
        const length = Number(/\r\ncontent-length: *(\d{1,5})\r\n/i.exec(`${said.subarray(0, end).toString("latin1")}\r\n`)?.[1] ?? REASON_BYTES);
        const want = end + 4 + Math.min(length, REASON_BYTES);
        let body = said;
        const done = () => fail(new Error(`connect ${host}:${port}: lyrica-tailscaled couldn't reach it (${dialReason(body.subarray(end + 4, want), port) || (status ? `it answered ${status}` : "no answer")})`));
        if (body.length >= want) return done();
        const wait = setTimeout(done, 1000);
        const more = (chunk: Buffer) => {
          body = Buffer.concat([body, chunk]);
          if (body.length >= want) { clearTimeout(wait); done(); }
        };
        socket.on("data", more);
        socket.once("end", () => { clearTimeout(wait); done(); });
        // A reset mid-body still reports what was said, not the reset.
        socket.off("error", onError);
        socket.once("error", () => { clearTimeout(wait); done(); });
        return;
      }
      if (o.paused) socket.pause();
      socket.setTimeout(0);
      // Whoever takes the socket listens for its errors from here.
      socket.off("close", onClose);
      socket.off("error", onError);
      socket.on("error", () => {});
      // Anything after the answer already belongs to the tunnel.
      if (said.length > end + 4) socket.unshift(said.subarray(end + 4));
      resolve(socket);
    };
    socket.on("data", onData);
  });
}
