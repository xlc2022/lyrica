import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type IncomingHttpHeaders } from "node:http2";
import { createServer as createTcp, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
// Like the proxy, which dials the address: the certificate is checked against it, whatever the Host header says.
import { checkServerIdentity, createSecureContext, createServer as createTlsServer, type PeerCertificate, type SecureContext } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import type { HostAddress, WebAccess, WebAccessStatus } from "../src/api.ts";
import { browser, daemon, fakeTailscale, login, runtime } from "./helpers.ts";
import type { LyricadOptions } from "../src/lyricad.ts";

const TOKEN = "cf-token-7d1e5b0a9c2f4e6b8a1d3c5e7f9b0a2c";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });
const track = (s: Server | ReturnType<typeof createTcp>) => cleanup.push(() => new Promise((r) => { s.close(r); (s as Server).closeAllConnections?.(); }));

/** A fake Caddy admin API on a Unix socket: GET /config/ and POST /load, which can be told to refuse. */
async function fakeCaddy(dir: string) {
  const socket = join(dir, "caddy-admin.sock");
  const state = { config: { admin: { listen: `unix/${socket}|0660` } } as unknown, loads: [] as any[], refuse: false as boolean | string };
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/config/") { res.writeHead(200); return res.end(JSON.stringify(state.config)); }
      if (req.method === "POST" && req.url === "/load") {
        if (state.refuse) { res.writeHead(400); return res.end(JSON.stringify({ error: typeof state.refuse === "string" ? state.refuse : `loading config: API token '${TOKEN}' appears invalid` })); }
        state.config = JSON.parse(body);
        state.loads.push(state.config);
        res.writeHead(200);
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
  });
  track(srv);
  await new Promise<void>((r) => srv.listen(socket, r));
  return { socket, state };
}

/** A test CA that issues certificates for names, like Let's Encrypt would. */
function testCa() {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-ca-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=Test CA", "-days", "2");
  const issue = (name: string) => {
    writeFileSync(join(dir, "ext"), `subjectAltName=DNS:${name}\n`);
    ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "1", "-extfile", "ext");
    return createSecureContext({ key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.pem`)) });
  };
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), issue };
}

/**
 * "Caddy" serving HTTPS on 127.0.0.1, at a port it holds from the start, so
 * another test file can't take it first; it answers for the names given to `add`.
 */
async function caddyServing(ca: ReturnType<typeof testCa>) {
  const contexts = new Map<string, SecureContext>();
  const srv = createTlsServer({ SNICallback: (n, cb) => cb(contexts.has(n) ? null : new Error("no certificate"), contexts.get(n)) }, (s) => s.end());
  track(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { port: (srv.address() as AddressInfo).port, add: (...names: string[]) => names.forEach((n) => contexts.set(n, ca.issue(n))) };
}

const freePort = async () => {
  const s = createTcp();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};

async function setup(addresses: HostAddress[] = [{ address: "127.0.0.1", kind: "lan", interface: "lo" }], rtIn?: Awaited<ReturnType<typeof runtime>>, more: Partial<LyricadOptions> = {},
  /** Where the name points: the machine's own address, as a setup that works has it, unless a test says otherwise. */
  resolve: (name: string) => Promise<string[]> = async () => ["127.0.0.1"]) {
  const rt = rtIn ?? await runtime();
  const caddy = await fakeCaddy(rt.home);
  const ca = testCa();
  const tls = await caddyServing(ca);
  const httpsPort = tls.port;
  const { web: moreWeb, ...rest } = more;
  const dm = await daemon(rt, {
    web: { caddySocket: caddy.socket, tlsLog: join(rt.home, "tls.log"), httpsPort, addresses: () => addresses, resolve, certWaitMs: 1500, trustCa: ca.ca, ...moreWeb },
    rateLimit: { free: 1, baseMs: 60_000, maxMs: 600_000 }, ...rest,
  });
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const url = `/api/u/${rt.ada.id}/admin/web-access`;
  return { rt, ...dm, caddy, tls, httpsPort, ada, url };
}

const builtin = (name = "lyrica.example.net") => ({
  mode: "builtin", name, builtin: { addresses: ["127.0.0.1"], provider: "cloudflare", credentials: { api_token: TOKEN }, staging: false },
});
const routes = (cfg: any) => cfg.apps.http.servers.lyrica.routes.map((r: any) => r.match[0].host[0]);

describe("web access, Direct", () => {
  it("serves HTTP/2 and checks mutation origins against :authority without Host", async () => {
    const rt = await runtime();
    const port = await freePort();
    const { base } = await daemon(rt, {
      web: { directPort: port, addresses: () => [{ address: "127.0.0.1", kind: "lan", interface: "lo" }], caddySocket: join(rt.home, "no-caddy.sock") },
    });
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const panel = await ada.put<WebAccess>(`/api/u/${rt.ada.id}/admin/web-access`, { mode: "direct" });
    expect(panel.status).toBe(200);
    const origin = `https://127.0.0.1:${port}`;
    const client = connect(origin, {
      ca: panel.body.direct!.pem, servername: "",
      checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
    });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("error", reject);
      });
      expect(client.alpnProtocol).toBe("h2");
      const request = (path: string, postOrigin?: string) => new Promise<number>((resolve, reject) => {
        // No Host header: HTTP/2 supplies :authority instead.
        const req = client.request({ ":path": path, ":authority": new URL(origin).host,
          ...(postOrigin ? { ":method": "POST", origin: postOrigin, "content-type": "application/json" } : {}) });
        let headers: IncomingHttpHeaders;
        req.on("response", (h) => { headers = h; });
        req.on("error", reject);
        req.on("end", () => resolve(Number(headers[":status"])));
        req.resume();
        req.end(postOrigin ? JSON.stringify({ login: "ada", password: "pw" }) : undefined);
      });
      expect(await request("/api/state")).toBe(200);
      expect(await request("/api/login", origin)).toBe(200);
      expect(await request("/api/login", "https://other.example.net")).toBe(403);
    } finally {
      client.destroy();
    }
  });
});

/** What Direct is saved as: its addresses and its certificate. */
const savedDirect = (home: string): { addresses: string[]; tls: { cert: string } } => JSON.parse(readFileSync(join(home, "web-external.json"), "utf8"));

describe("web access, Direct on changing addresses", () => {
  it("waits for an address after a start without one, and keeps its certificate while that names every address", async () => {
    const rt = await runtime();
    const lan = (address: string, on = "eth0"): HostAddress => ({ address, kind: "lan", interface: on });
    let now = [lan("127.0.0.1"), lan("127.0.0.2", "wlan0")];
    const web = { directPort: await freePort(), addresses: () => now, addressCheckMs: 50, caddySocket: join(rt.home, "no-caddy.sock") };
    const first = await daemon(rt, { web });
    await browser(first.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(first.base, "ada", "pw");
    expect((await ada.put(`/api/u/${rt.ada.id}/admin/web-access`, { mode: "direct" })).status).toBe(200);
    const { cert } = savedDirect(rt.home).tls;
    await first.stop();

    // After a power cut lyricad starts before the router has given the machine an address; a container's bridge isn't one.
    now = [lan("127.0.0.3", "br-0123456789ab")];
    const { d } = await daemon(rt, { web });
    expect(d.external.listeningOn()).toEqual([]);
    now = [lan("127.0.0.1"), lan("127.0.0.3", "br-0123456789ab")];
    await expect.poll(() => d.external.listeningOn()).toEqual(["127.0.0.1"]);
    now = [lan("127.0.0.1"), lan("127.0.0.2", "wlan0")];
    await expect.poll(() => d.external.listeningOn()).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect(savedDirect(rt.home).tls.cert).toBe(cert);

    // An address the certificate doesn't name needs a new one.
    now = [lan("127.0.0.4")];
    await expect.poll(() => d.external.listeningOn()).toEqual(["127.0.0.4"]);
    expect(savedDirect(rt.home).tls.cert).not.toBe(cert);
  });
});

describe("web access, built-in Caddy", () => {
  it("writes Caddy's config for the site, DNS provider and upstream, and never gives the token back", async () => {
    const { rt, d, caddy, tls, httpsPort, ada, url, logs } = await setup();
    tls.add("lyrica.example.net");
    const put = await ada.put<WebAccess>(url, builtin());
    expect(put.status).toBe(200);
    const cfg = caddy.state.config as any;
    expect(cfg.admin.listen).toBe(`unix/${caddy.socket}|0660`);
    expect(cfg.logging.logs.default).toEqual({ exclude: ["tls"] }); // TLS errors (which can quote a token) never reach the journal
    const server = cfg.apps.http.servers.lyrica;
    expect(server.listen).toEqual([`127.0.0.1:${httpsPort}`]);
    expect(routes(cfg)).toEqual(["lyrica.example.net"]);
    expect(server.routes[0].handle[0]).toMatchObject({ handler: "reverse_proxy", upstreams: [{ dial: `127.0.0.1:${d.port}` }] });
    expect(server.automatic_https).toEqual({ disable_redirects: true });
    expect(server.protocols).toEqual(["h1", "h2"]); // no HTTP/3: it stalls over a relayed tailnet path
    const policy = cfg.apps.tls.automation.policies[0];
    expect(policy.subjects).toEqual(["lyrica.example.net"]);
    expect(policy.issuers[0]).toMatchObject({ module: "acme", challenges: { dns: { provider: { name: "cloudflare", api_token: TOKEN } } } });

    // The token never comes back, and saving the same provider again without it keeps it.
    expect(put.body.builtin!.credentials).toEqual({ api_token: { set: true } });
    expect(JSON.stringify((await ada.get(url)).body)).not.toContain(TOKEN);
    expect((await ada.put(url, { ...builtin(), builtin: { ...builtin().builtin, credentials: {} } })).status).toBe(200);
    expect(JSON.stringify(caddy.state.config)).toContain(TOKEN);

    const status = (await ada.get<WebAccessStatus>(`${url}/status`)).body;
    expect(status).toMatchObject({
      mode: "builtin", caddy: { answers: true, configured: true, applied: true },
      // The certificate says where it was read, and the name says where it points.
      certificate: { address: "127.0.0.1", subject: "lyrica.example.net" }, dns: { addresses: ["127.0.0.1"], served: true },
    });
    expect(JSON.stringify(status)).not.toContain(TOKEN);

    // Encrypted at rest with the rest of self.db, and never logged.
    for (const f of readdirSync(rt.home).filter((x) => x.startsWith("self.db"))) expect(readFileSync(join(rt.home, f)).includes(TOKEN)).toBe(false);
    expect(logs.join("\n")).not.toContain(TOKEN);

    // Sandboxes: the front door's port on this machine and wherever the name resolves.
    expect(d.services!.web.frontDoor()).toEqual({ ports: [httpsPort], hosts: ["lyrica.example.net"], exclude: [] });
  });

  it("keeps the old name served until the new one's certificate verifies, and goes back if none comes", async () => {
    const { caddy, tls, ada, url } = await setup();
    tls.add("old.example.net");
    expect((await ada.put(url, builtin("old.example.net"))).status).toBe(200);
    const settled = caddy.state.config;

    // No certificate for the new name (no DNS record yet, a token for the wrong zone): both names were served while
    // waiting, then the old config is back and nothing is saved.
    caddy.state.loads.length = 0;
    const failed = await ada.put<{ error: string }>(url, builtin("new.example.net"));
    expect(failed.status).toBe(400);
    expect(failed.body.error).toMatch(/no certificate for new\.example\.net came within/);
    expect(routes(caddy.state.loads[0])).toEqual(["new.example.net", "old.example.net"]);
    expect(caddy.state.config).toEqual(settled);
    expect((await ada.get<WebAccess>(url)).body.name).toBe("old.example.net");

    // Once it can get one, the switch finishes and the old name goes.
    tls.add("new.example.net");
    caddy.state.loads.length = 0;
    expect((await ada.put(url, builtin("new.example.net"))).status).toBe(200);
    expect(caddy.state.loads.map(routes)).toEqual([["new.example.net", "old.example.net"], ["new.example.net"]]);
  });

  it("keeps the previous config when Caddy refuses the new one", async () => {
    const { caddy, ada, url, logs } = await setup();
    expect((await ada.put<{ error: string }>(url, builtin("not a host"))).body.error).toMatch(/^the hostname is a domain name/);
    caddy.state.refuse = true;
    const refused = await ada.put<{ error: string }>(url, builtin());
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("appears invalid");
    expect(refused.body.error).not.toContain(TOKEN);
    expect((await ada.get<WebAccess>(url)).body.mode).toBe("off");
    expect(logs.join("\n")).not.toContain(TOKEN);
    // Something else holds loopback's port, where the server's tailnet address reaches Caddy: the refusal names it.
    caddy.state.refuse = "loading new config: http app module: start: listening on 127.0.0.1:443: listen tcp 127.0.0.1:443: bind: address already in use";
    expect((await ada.put<{ error: string }>(url, builtin())).body.error).toMatch(/^something else on this machine listens on 127\.0\.0\.1:\d+/);
  });

  it("says when the name points at an address Caddy doesn't serve on", async () => {
    // As when the DNS record was set to the server's own tailnet address: the certificate is fine, the name lands elsewhere.
    const { tls, ada, url } = await setup(undefined, undefined, {}, async () => ["100.91.57.112"]);
    tls.add("lyrica.example.net");
    expect((await ada.put(url, builtin())).status).toBe(200);
    const status = (await ada.get<WebAccessStatus>(`${url}/status`)).body;
    expect(status.certificate).toMatchObject({ address: "127.0.0.1", subject: "lyrica.example.net" });
    expect(status.dns).toEqual({ addresses: ["100.91.57.112"], served: false });
  });

  it("says when this machine can't resolve the name", async () => {
    const { tls, ada, url } = await setup(undefined, undefined, {}, () => Promise.reject(
      Object.assign(new Error("queryA ENOTFOUND lyrica.example.net"), { code: "ENOTFOUND" }),
    ));
    tls.add("lyrica.example.net");
    expect((await ada.put(url, builtin())).status).toBe(200);
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body.dns).toEqual({ error: "this machine can't resolve lyrica.example.net" });
  });

  it("says when the resolver doesn't answer, which is this machine's problem, not the name's", async () => {
    const { tls, ada, url } = await setup(undefined, undefined, {}, () => Promise.reject(
      Object.assign(new Error("queryA EAI_AGAIN lyrica.example.net"), { code: "EAI_AGAIN" }),
    ));
    tls.add("lyrica.example.net");
    expect((await ada.put(url, builtin())).status).toBe(200);
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body.dns).toEqual({ error: "this machine's resolver didn't answer about lyrica.example.net" });
  });

  it("says when Caddy runs with no site", async () => {
    const { tls, caddy, ada, url } = await setup();
    tls.add("lyrica.example.net");
    await ada.put(url, builtin());
    caddy.state.config = { admin: { listen: `unix/${caddy.socket}|0660` } }; // its saved config was set aside at start
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body.caddy).toEqual({ answers: true, configured: false, applied: false });
  });

  it("is for administrators only", async () => {
    const { base, rt, url } = await setup();
    const sam = await login(base, "sam", "pw2");
    const samUrl = url.replace(rt.ada.id, rt.sam.id);
    for (const p of [samUrl, `${samUrl}/status`, `${samUrl}/snippet`]) expect((await sam.get(p)).status).toBe(403);
    expect((await sam.put(samUrl, builtin())).status).toBe(403);
    expect((await sam.get(url)).status).toBe(401);
  });
});

// The external listener needs an address other than loopback, as on a LAN.
const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;

/** One request to the extra listener: status, or the error. */
function call(o: { https: boolean; port: number; path: string; method?: string; ca?: string; headers?: Record<string, string>; body?: string }): Promise<number | string> {
  return new Promise((resolve) => {
    const make = o.https ? httpsRequest : httpRequest;
    const req = make({ host: lan, port: o.port, path: o.path, method: o.method ?? "GET", headers: o.headers, timeout: 5000, ...(o.https ? { ca: o.ca, checkServerIdentity: (_h: string, cert: PeerCertificate) => checkServerIdentity(lan!, cert) } : {}) }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", (err) => resolve(err.message));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(o.body);
  });
}

const external = (port: number, proxies: string[], extra: Record<string, unknown> = {}) =>
  ({ mode: "external", name: "lyrica.example.net", external: { address: lan, port, proxies, ...extra } });

/**
 * Turns the external listener on at a free port. Other test files run
 * alongside and can take a port between freePort and the daemon's listen,
 * so a port it couldn't open is tried again with another. Any other answer
 * fails the test with its reason.
 */
async function onFreePort(ada: Awaited<ReturnType<typeof login>>, url: string, proxies: string[], extra: Record<string, unknown> = {}) {
  for (let tries = 1; ; tries++) {
    const port = await freePort();
    const put = await ada.put<WebAccess & { error?: string }>(url, external(port, proxies, extra));
    if (put.status === 400 && /couldn't listen/.test(put.body.error ?? "") && tries < 5) continue;
    expect(put.status, put.body.error).toBe(200);
    return { port, put };
  }
}

describe.skipIf(!lan)("web access, external proxy", () => {
  it("listens for the listed proxies only, over HTTPS the proxy pins, and believes only their forwarded addresses", async () => {
    const { rt, d, ada, url } = await setup([{ address: lan!, kind: "lan", interface: "eth0" }]);
    const { port, put } = await onFreePort(ada, url, ["192.0.2.250"], { proxyPort: 8443 });
    expect(put.status).toBe(200);
    const ext = put.body.external!;
    expect(ext).toMatchObject({ address: lan, port, https: true, proxyPort: 8443, fingerprint: expect.stringMatching(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/) });

    // Its settings and TLS key are in a file only lyricad's user can read, so it can open before unlock.
    const file = join(rt.home, "web-external.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("PRIVATE KEY");

    // From an address that isn't a listed proxy (this machine's own): refused.
    expect(typeof await call({ https: true, port, path: "/api/state", ca: ext.pem })).toBe("string");

    // Listed: HTTPS with the pinned certificate works; plain HTTP on a LAN address doesn't, nor an unpinned client.
    await ada.put(url, external(port, [lan!], { proxyPort: 8443 }));
    expect(await call({ https: true, port, path: "/api/state", ca: ext.pem })).toBe(200);
    expect(await call({ https: false, port, path: "/api/state" })).not.toBe(200);
    expect(typeof await call({ https: true, port, path: "/api/state" })).toBe("string");

    // A new name keeps the certificate (it names only the address), so the proxy's pin holds.
    const renamed = (await ada.put<WebAccess>(url, { ...external(port, [lan!]), name: "home.example.net" })).body.external!;
    expect(renamed.fingerprint).toBe(ext.fingerprint);

    // X-Forwarded-For from the proxy names the client: each forwarded address is limited on its own.
    const attempt = (ip: string, loginName: string) => call({
      https: true, port, path: "/api/login", method: "POST", ca: ext.pem, body: JSON.stringify({ login: loginName, password: "x" }),
      headers: { "content-type": "application/json", host: "home.example.net", origin: "https://home.example.net", "x-forwarded-for": ip },
    });
    expect(await attempt("203.0.113.1", "nobody-1")).toBe(401);
    expect(await attempt("203.0.113.2", "nobody-2")).toBe(401);
    expect(await attempt("203.0.113.1", "nobody-3")).toBe(429);

    // The proxy's site, and the front door for sandboxes: its port on the proxy and the name, and the extra port everywhere.
    const snippet = (await ada.get<{ caddyfile: string }>(`${url}/snippet`)).body.caddyfile;
    expect(snippet).toContain("home.example.net {");
    expect(snippet).toContain(`reverse_proxy https://${lan}:${port}`);
    expect(snippet).toContain("tls_trust_pool file");
    expect(snippet).toContain("dns cloudflare");
    expect(d.services!.web.frontDoor()).toEqual({ ports: [443], hosts: ["home.example.net", lan], exclude: [port] });

    // Back to off: the extra listener closes and its file goes.
    expect((await ada.put(url, { mode: "off" })).status).toBe(200);
    expect(typeof await call({ https: true, port, path: "/api/state", ca: ext.pem })).toBe("string");
    expect(readdirSync(rt.home)).not.toContain("web-external.json");
  });

  it("opens before unlock, answering only state, unlock and the web UI", async () => {
    const first = await setup([{ address: lan!, kind: "lan", interface: "eth0" }]);
    const { port, put } = await onFreePort(first.ada, first.url, [lan!]);
    const ext = put.body.external!;
    await first.stop();

    const again = await daemon(first.rt, { web: { caddySocket: first.caddy.socket, addresses: () => [{ address: lan!, kind: "lan", interface: "eth0" }] } });
    expect(again.d.locked).toBe(true);
    expect(await call({ https: true, port, path: "/api/state", ca: ext.pem })).toBe(200);
    expect(await call({ https: true, port, path: `/api/u/${first.rt.ada.id}/threads`, ca: ext.pem })).toBe(503);
  });

  it("serves plain HTTP only on a Tailscale interface, whatever the address range", async () => {
    const { ada, url } = await setup([{ address: lan!, kind: "tailscale", interface: "tailscale0" }]);
    const { port, put } = await onFreePort(ada, url, [lan!]);
    expect(put.body.external).toMatchObject({ https: false });
    expect(await call({ https: false, port, path: "/api/state" })).toBe(200);
    expect((await ada.get<{ caddyfile: string }>(`${url}/snippet`)).body.caddyfile).toContain(`reverse_proxy ${lan}:${port}`);
  });

  it("refuses an address that isn't this machine's, or a taken port, and keeps the previous setup", async () => {
    const { d, ada, url } = await setup([{ address: lan!, kind: "lan", interface: "eth0" }]);
    expect((await ada.put(url, external(7999, ["192.0.2.1"], { address: "192.0.2.99" }))).status).toBe(400);
    expect((await ada.put(url, external(d.port, ["192.0.2.1"]))).status).toBe(400);
    const busy = createTcp();
    track(busy);
    await new Promise<void>((r) => busy.listen(0, lan, r));
    const taken = (busy.address() as AddressInfo).port;
    const r = await ada.put<{ error: string }>(url, external(taken, ["192.0.2.1"]));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/couldn't listen/);
    expect((await ada.get<WebAccess>(url)).body.mode).toBe("off");

    // Changing the port: if the new one can't open, the old listener keeps working.
    const { port, put } = await onFreePort(ada, url, [lan!]);
    const ext = put.body.external!;
    expect((await ada.put(url, external(taken, [lan!]))).status).toBe(400);
    expect(await call({ https: true, port, path: "/api/state", ca: ext.pem })).toBe(200);
  });
});

/** A plain request to a loopback port with its own headers (fetch won't send a Host of our choosing). */
function raw(port: number, method: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("web access, Tailnet beside built-in Caddy", () => {
  const KEY = "tskey-auth-kQ4yS9cNTRL-0a2c4e6b8d1f3a5c7e9b0d2f4a6c8e1b";

  async function both() {
    const rt = await runtime();
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale(KEY, dir);
    const s = await setup(undefined, rt, { tailnet: { binary: ts.bin, socket: join(rt.home, "tailscaled.sock") } });
    await s.ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY });
    s.tls.add("lyrica.example.net");
    /** The server is renamed in Tailscale's admin console. */
    const rename = (name: string) => {
      const file = join(dir, "status.json"), status = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...status, Self: { ...status.Self, DNSName: `${name}.` }, CertDomains: [name] }));
    };
    return { ...s, ts, rename, serves: () => ts.calls().map((c) => c.args.slice(2).join(" ")).filter((c) => c.startsWith("serve")) };
  }

  it("lets its own self-check in through tailscale serve while switching from Direct to Tailnet", async () => {
    // As first-run setup does it: Direct on, then Tailnet. The check reaches lyricad as `tailscale serve` sends it,
    // before the change is saved, so the serve port must already believe that proxy and accept the ts.net name.
    const rt = await runtime();
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale(KEY, dir);
    let servePort = 0;
    const seen: number[] = [];
    const fetchState = async (u: string) => {
      const host = new URL(u).hostname;
      const status = await raw(servePort, "GET", "/api/state", { host, "x-forwarded-proto": "https", "x-forwarded-host": host });
      seen.push(status);
      return { ok: status === 200, status };
    };
    const { d, ada, url } = await setup(undefined, rt, { tailnet: { binary: ts.bin, socket: join(rt.home, "tailscaled.sock") }, web: { directPort: await freePort(), fetchState } });
    servePort = d.servePort;
    await ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY });
    expect((await ada.put(url, { mode: "direct" })).status).toBe(200);
    const on = await ada.put<WebAccess>(url, { mode: "tailnet" });
    expect(on.status).toBe(200);
    expect(seen).toEqual([200]);
    expect(on.body.tailnet).toEqual({ dnsName: "lyrica.example.ts.net", certificates: true });
    // Saved, the pending change's trust is the saved one's; another name is still refused.
    expect(await raw(servePort, "GET", "/api/state", { host: "evil.example", "x-forwarded-proto": "https" })).toBe(403);
  });

  it("follows the server's new name in the tailnet, alone and beside Caddy, and serves again after joining again", async () => {
    const { d, ada, url, rt, rename, serves, caddy } = await both();
    await ada.put(url, { mode: "tailnet" });
    const web = d.services!.web, serve = `serve --bg --https=443 http://127.0.0.1:${d.servePort}`;
    await web.followTailnet();
    expect(serves()).toEqual([serve]);
    rename("home.example.ts.net");
    await web.followTailnet();
    expect(serves()).toEqual([serve, serve]);
    expect(web.view().tailnet?.dnsName).toBe("home.example.ts.net");
    expect(readFileSync(join(rt.home, "web-front-names"), "utf8")).toContain("home.example.ts.net");
    await web.followTailnet(true);
    expect(serves()).toHaveLength(3);

    await ada.put(url, { ...builtin(), tailnet: true });
    rename("attic.example.ts.net");
    await web.followTailnet();
    expect(routes(caddy.state.config)).toEqual(["lyrica.example.net", "attic.example.ts.net"]);
    expect(web.frontNames()).toContain("attic.example.ts.net");
  });

  it("serves the server's ts.net name and the hostname together, and only the hostname once Tailnet is off", async () => {
    const { d, ada, url, rt, serves, httpsPort, caddy } = await both();
    expect((await ada.put(url, { mode: "tailnet" })).status).toBe(200);
    // From Tailnet to Built-in: Caddy takes the ts.net name over, then tailscale serve resets, freeing 443 for Caddy.
    const on = await ada.put<WebAccess>(url, { ...builtin(), tailnet: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ mode: "builtin", name: "lyrica.example.net", tailnet: { dnsName: "lyrica.example.ts.net" } });
    expect(serves()).toEqual([`serve --bg --https=443 http://127.0.0.1:${d.servePort}`, "serve reset"]);
    expect(readFileSync(join(rt.home, "web-front"), "utf8").trim()).toBe("both");
    expect(readFileSync(join(rt.home, "web-front-names"), "utf8").split("\n").filter(Boolean)).toEqual(["lyrica.example.net", "lyrica.example.ts.net", "100.101.102.103"]);

    // Caddy on the main port for its name and on the serve port for the ts.net name: both log in.
    const login = JSON.stringify({ login: "ada", password: "pw" });
    expect(await raw(d.port, "POST", "/api/login", { host: "lyrica.example.net", "x-forwarded-proto": "https", "x-forwarded-host": "lyrica.example.net", origin: "https://lyrica.example.net" }, login)).toBe(200);
    expect(await raw(d.servePort, "POST", "/api/login", { host: "lyrica.example.ts.net", "x-forwarded-proto": "https", "x-forwarded-host": "lyrica.example.ts.net", origin: "https://lyrica.example.ts.net" }, login)).toBe(200);
    // A name that is neither is still a wrong door on either port (DNS rebinding).
    expect(await raw(d.port, "GET", "/api/state", { host: "evil.example", "x-forwarded-proto": "https" })).toBe(403);
    expect(await raw(d.servePort, "GET", "/api/state", { host: "evil.example", "x-forwarded-proto": "https" })).toBe(403);
    // Sandboxes never reach either front door.
    expect(d.services!.web.frontDoor()).toEqual({ ports: [httpsPort, 443], hosts: ["lyrica.example.net", "100.101.102.103"], exclude: [] });
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body.tailnet).toMatchObject({ dnsName: "lyrica.example.ts.net" });

    // Left out, it stays on; turned off, Caddy keeps only its own name.
    expect((await ada.put<WebAccess>(url, builtin())).body.tailnet).not.toBeNull();
    const off = await ada.put<WebAccess>(url, { ...builtin(), tailnet: false });
    expect(off.body.tailnet).toBeNull();
    expect(routes(caddy.state.config)).toEqual(["lyrica.example.net"]);
    expect(readFileSync(join(rt.home, "web-front"), "utf8").trim()).toBe("builtin");
    expect(await raw(d.servePort, "GET", "/api/state", { host: "lyrica.example.ts.net", "x-forwarded-proto": "https" })).toBe(403);
  });

  it("serves a name that points at the server's own tailnet address through loopback, beside its ts.net name too", async () => {
    // The userspace tailscaled hands 443 on the server's address to 127.0.0.1:443, so Caddy listens there too, never on a wildcard.
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale(KEY, dir);
    const { d, ada, url, caddy, tls, httpsPort, logs } = await setup([{ address: "10.0.0.5", kind: "lan", interface: "eth0" }, { address: "127.0.0.1", kind: "lan", interface: "lo" }],
      undefined, { tailnet: { binary: ts.bin, socket: join(dir, "tailscaled.sock") } }, async () => ["100.101.102.103"]);
    await ada.put(url.replace(/web-access$/, "tailnet"), { authKey: KEY });
    tls.add("lyrica.example.net");
    const both = { ...builtin(), builtin: { ...builtin().builtin, addresses: ["127.0.0.1", "10.0.0.5"] } };
    expect((await ada.put(url, both)).status).toBe(200);
    let server = (caddy.state.config as any).apps.http.servers.lyrica;
    expect(server.listen).toEqual([`127.0.0.1:${httpsPort}`, `10.0.0.5:${httpsPort}`]);
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body.dns).toEqual({ addresses: ["100.101.102.103"], served: true, tailnet: "forwarded" });

    // Tailnet name on: Caddy serves the ts.net name too, to the serve port, with the tailnet's certificate,
    // and tailscale serve is reset so 443 on the server's address reaches Caddy for both names.
    expect((await ada.put(url, { ...both, tailnet: true })).status).toBe(200);
    const cfg = caddy.state.config as any;
    server = cfg.apps.http.servers.lyrica;
    expect(routes(cfg)).toEqual(["lyrica.example.net", "lyrica.example.ts.net"]);
    expect(server.routes[1].handle[0].upstreams).toEqual([{ dial: `127.0.0.1:${d.servePort}` }]);
    expect(server.automatic_https).toEqual({ disable_redirects: true, skip_certificates: ["lyrica.example.ts.net"] });
    expect(cfg.apps.tls.automation.policies.map((p: any) => p.subjects)).toEqual([["lyrica.example.net"]]);
    expect(cfg.apps.tls.certificates.load_pem).toEqual([{ certificate: expect.stringContaining("TEST-LEAF-lyrica.example.ts.net"), key: expect.stringContaining("TEST-KEY"), tags: ["tailnet"] }]);
    expect(cfg.apps.tls.certificates.load_pem[0].certificate).toContain("TEST-CA");
    expect(ts.calls().map((c) => c.args.slice(2).join(" ")).filter((c) => c.startsWith("serve"))).toEqual(["serve reset"]);
    expect((await ada.get<WebAccessStatus>(`${url}/status`)).body).toMatchObject({ caddy: { applied: true }, dns: { addresses: ["100.101.102.103"], served: true, tailnet: "forwarded" } });
    // The key reaches Caddy only.
    expect(logs.join("\n")).not.toContain("TEST-KEY");
    expect(JSON.stringify((await ada.get(url)).body)).not.toContain("TEST-KEY");
  });

  it("after unlock, puts back a Caddy config that lost the tailnet name", async () => {
    const { d, ada, url, caddy } = await both();
    expect((await ada.put(url, { ...builtin(), tailnet: true })).status).toBe(200);
    const current = caddy.state.config as any;
    // Caddy with only its own name.
    const old = structuredClone(current);
    old.apps.http.servers.lyrica.routes = old.apps.http.servers.lyrica.routes.slice(0, 1);
    delete old.apps.tls.certificates;
    old.apps.http.servers.lyrica.automatic_https = { disable_redirects: true };
    caddy.state.config = old;
    await d.services!.web.resume();
    expect(caddy.state.config).toEqual(current);
    // Nothing changed: no reload.
    const loads = caddy.state.loads.length;
    await d.services!.web.resume();
    expect(caddy.state.loads.length).toBe(loads);
  });

  it("serves its own name when the tailnet's certificate doesn't come after unlock, and adds the tailnet's as soon as it does", async () => {
    const rt = await runtime();
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale(KEY, dir);
    const s = await setup(undefined, rt, { tailnet: { binary: ts.bin, socket: join(rt.home, "tailscaled.sock") }, web: { retryMs: 100 } });
    await s.ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY });
    s.tls.add("lyrica.example.net");
    expect((await s.ada.put(s.url, { ...builtin(), tailnet: true })).status).toBe(200);
    const web = s.d.services!.web, full = s.caddy.state.config;
    // Caddy still has its site: it keeps it, both names.
    ts.failCert(true);
    await web.resume();
    expect(s.caddy.state.config).toEqual(full);
    // Caddy started with none: its own name comes up without waiting for the tailnet.
    s.caddy.state.config = { admin: {} };
    await web.resume();
    expect(routes(s.caddy.state.config)).toEqual(["lyrica.example.net"]);
    ts.failCert(false);
    await expect.poll(() => routes(s.caddy.state.config), { timeout: 5000 }).toEqual(["lyrica.example.net", "lyrica.example.ts.net"]);
    expect(s.logs.filter((l) => l.includes("certificate didn't come"))).toHaveLength(1);
    web.close();
  });

  it("refuses to leave the tailnet through Caddy at the server's tailnet address, and allows it over the LAN", async () => {
    const { d, ada, url, rt } = await both();
    expect((await ada.put(url, builtin())).status).toBe(200);
    const off = (from: string) => raw(d.port, "POST", `/api/u/${rt.ada.id}/admin/tailnet/disconnect`, {
      host: "lyrica.example.net", "x-forwarded-proto": "https", "x-forwarded-host": "lyrica.example.net", "x-forwarded-for": from, origin: "https://lyrica.example.net", cookie: ada.cookie! }, "{}");
    // tailscaled hands Caddy every tailnet browser from 127.0.0.1.
    expect(await off("127.0.0.1")).toBe(409);
    expect(await off("10.0.0.9")).toBe(200);
  });

  it("reads the server's certificate again on a timer once a change turns Tailnet name on, and reloads Caddy when it renewed", async () => {
    const rt = await runtime();
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale(KEY, dir);
    const s = await setup(undefined, rt, { tailnet: { binary: ts.bin, socket: join(rt.home, "tailscaled.sock") }, web: { renewMs: 200 } });
    await s.ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY });
    s.tls.add("lyrica.example.net");
    const certs = () => ts.calls().filter((c) => c.args[2] === "cert").length;
    expect((await s.ada.put(s.url, { ...builtin(), tailnet: true })).status).toBe(200);
    const after = certs();
    // tailscaled renewed it: the next read gives a new certificate, and Caddy gets it.
    ts.renew();
    await expect.poll(certs, { timeout: 3000 }).toBeGreaterThan(after);
    await expect.poll(() => JSON.stringify((s.caddy.state.config as any).apps.tls.certificates), { timeout: 3000 }).toContain("TEST-RENEWED");
    s.d.services!.web.close();
  });

  it("keeps tailscale serve alone if Caddy's certificate never comes, and leaving the tailnet keeps Caddy's own name", async () => {
    const { ada, url, rt, caddy, serves, ts } = await both();
    expect((await ada.put(url, builtin())).status).toBe(200);
    expect(serves()).toEqual([]);
    // No certificate for a new name: Caddy goes back, and tailscale serve was never touched.
    const settled = caddy.state.config;
    const failed = await ada.put<{ error: string }>(url, { ...builtin("new.example.net"), tailnet: true });
    expect(failed.status).toBe(400);
    expect(serves()).toEqual([]);
    expect(caddy.state.config).toEqual(settled);
    expect((await ada.get<WebAccess>(url)).body).toMatchObject({ name: "lyrica.example.net", tailnet: null });

    expect((await ada.put(url, { ...builtin(), tailnet: true })).status).toBe(200);
    expect(routes(caddy.state.config)).toEqual(["lyrica.example.net", "lyrica.example.ts.net"]);
    // Connecting to another tailnet leaves this one, even when the other refuses the key.
    ts.failLogin(true);
    expect((await ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY, leave: true })).status).toBe(400);
    ts.failLogin(false);
    expect((await ada.get<WebAccess>(url)).body).toMatchObject({ mode: "builtin", tailnet: null });
    expect(routes(caddy.state.config)).toEqual(["lyrica.example.net"]);
    await ada.put(`/api/u/${rt.ada.id}/admin/tailnet`, { authKey: KEY });
    expect((await ada.put(url, { ...builtin(), tailnet: true })).status).toBe(200);
    expect((await ada.del(`/api/u/${rt.ada.id}/admin/tailnet`)).status).toBe(200);
    const after = (await ada.get<WebAccess>(url)).body;
    expect(after).toMatchObject({ mode: "builtin", name: "lyrica.example.net", tailnet: null });
    expect(routes(caddy.state.config)).toEqual(["lyrica.example.net"]);
    expect((caddy.state.config as any).apps.tls.certificates).toBeUndefined();
    expect(readFileSync(join(rt.home, "web-front"), "utf8").trim()).toBe("builtin");
  });
});

describe("the harness's tailscaled proxy", () => {
  it("knows the tailnet's names soon after tailscaled connects, and keeps them while it connects again", async () => {
    const rt = await runtime();
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ts-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const ts = fakeTailscale("tskey-auth-test", dir);
    const is = (BackendState: string) => writeFileSync(join(dir, "status.json"), JSON.stringify({ BackendState, Self: {}, ...(BackendState === "Running" ? { CurrentTailnet: { MagicDNSSuffix: "example.ts.net", MagicDNSEnabled: true } } : {}) }));
    is("Starting");
    const { d } = await daemon(rt, { tailnet: { binary: ts.bin, socket: "x", proxy: "127.0.0.1:1" } });
    await expect.poll(() => ts.calls().length).toBe(1);
    is("Running");
    await expect.poll(() => d.tailnet.magicDnsSuffix, { timeout: 8000 }).toBe("example.ts.net");
    is("Starting");
    await d.tailnet.status();
    expect(d.tailnet.magicDnsSuffix).toBe("example.ts.net");
  }, 15_000);

  it("is never forwarded into a sandbox, even with Local services on", async () => {
    const { d } = await daemon(await runtime(), { tailnet: { proxy: "127.0.0.1:1056", binary: "/nonexistent/tailscale" } });
    // Local services forwards every loopback port but these, so the agent's commands can't reach the tailnet through it.
    expect(d.sandboxExcluded).toEqual(expect.arrayContaining([1056, d.port, d.servePort]));
  });
});
