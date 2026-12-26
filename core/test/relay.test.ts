import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gitEnv, openRelay, readOnlyRequest, relayPorts, UPLOADS_OFF, useTailnetProxy, type ForgeCredential, type Relay } from "../src/index.ts";

// A run's relay keeps Git tokens in lyricad (docs/workspace.md, "Credentials"):
// git, gh and tea hold placeholders, and the relay swaps in a token only
// for its own repository's paths and its host's API.

const TOKEN = "github_pat_FAKE_relay_0123456789";
const FORGE_TOKEN = "forgejo-token-made-up-for-tests";
const credential = (o: Partial<ForgeCredential>): ForgeCredential =>
  ({ repo: "ada/lyrica", kind: "github", host: "github.com", token: TOKEN, placeholder: "lyrica_placeholder_github", ...o });

let upstream: Server;
const seen: { host: string; url: string; headers: IncomingHttpHeaders }[] = [];
let base: string;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lyrica-relay-"));
  upstream = createServer((req, res) => {
    req.resume();
    // Basic auth is asked for first, as a Git host does.
    if (!req.headers.authorization && req.url?.includes(".git/")) return res.writeHead(401, { "www-authenticate": 'Basic realm="Git"' }).end();
    seen.push({ host: String(req.headers["x-test-host"] ?? ""), url: req.url ?? "", headers: req.headers });
    res.writeHead(404).end("not here");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(() => { upstream.close(); rmSync(dir, { recursive: true, force: true }); });

// The harness's tailscaled proxy, as a stand-in (core/test/tailnet.test.ts): every CONNECT goes to the same port on loopback, and the targets are kept.
const targets: string[] = [];
const proxy = createTcpServer((client: Socket) => {
  client.once("data", (head) => {
    const target = /^CONNECT (\S+) HTTP\/1\.1/.exec(head.toString("latin1"))?.[1] ?? "";
    targets.push(target);
    const up = tcpConnect({ host: "127.0.0.1", port: Number(target.slice(target.lastIndexOf(":") + 1)) }, () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(up).pipe(client);
    });
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
  });
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
useTailnetProxy(`127.0.0.1:${(proxy.address() as AddressInfo).port}`, () => "tail1234.ts.net");
afterAll(() => proxy.close());

const open = (o: { reaches?: (h: string) => boolean; internet?: boolean } = {}) => openRelay({
  forge: [credential({}), credential({ repo: "ada/notes", kind: "forgejo", host: "forge.lan:3000", token: FORGE_TOKEN, placeholder: "lyrica_placeholder_forge" })],
  reaches: o.reaches ?? (() => true),
  internet: o.internet ?? true,
  upstreams: { "github.com": base, "api.github.com": base, "forge.lan:3000": base },
});

/** CONNECT through the relay: the status line, and the socket when it is open. */
function tunnel(relay: Relay, to: string, capability = relay.capability): Promise<{ status: number; socket?: Socket }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: relay.port, method: "CONNECT", path: to,
      headers: capability ? { "proxy-authorization": `Basic ${Buffer.from(`lyrica:${capability}`).toString("base64")}` } : {} });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket: res.statusCode === 200 ? socket : (socket.destroy(), undefined) }));
    req.on("error", reject);
    req.end();
  });
}

/** An HTTPS request to `to` through the relay, trusting only the run's authority. */
async function through(relay: Relay, to: string, path: string, authorization?: string, more: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const { socket } = await tunnel(relay, to);
  return new Promise((resolve, reject) => {
    const servername = to.replace(/:\d+$/, "");
    const req = httpsRequest({
      host: servername, path, headers: { ...(authorization ? { authorization } : {}), ...more },
      createConnection: () => tlsConnect({ socket: socket!, servername, ca: relay.ca }),
    }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A POST to `to` through the relay, with a JSON body. */
async function postThrough(relay: Relay, to: string, path: string, authorization: string, body: string, more: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const { socket } = await tunnel(relay, to);
  return new Promise((resolve, reject) => {
    const servername = to.replace(/:\d+$/, "");
    const req = httpsRequest({
      host: servername, path, method: "POST",
      headers: { authorization, "content-type": "application/json", "content-length": Buffer.byteLength(body), ...more },
      createConnection: () => tlsConnect({ socket: socket!, servername, ca: relay.ca }),
    }, (res) => {
      let out = "";
      res.on("data", (d) => { out += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("a run's relay for Git", () => {
  it("lets git reach its repository with the placeholder and swaps in the token there", async () => {
    const relay = await open();
    try {
      const ca = join(dir, "run.pem");
      writeFileSync(ca, relay.ca!);
      const env = gitEnv([{ name: "ada/lyrica", account: { kind: "github", host: "github.com", account: "ada", token: "lyrica_placeholder_github" } }],
        { url: `http://lyrica:${relay.capability}@127.0.0.1:${relay.port}`, ca });
      seen.length = 0;
      const out = await new Promise<string>((resolve) => execFile("git", ["ls-remote", "https://github.com/ada/lyrica.git"],
        { env: { PATH: process.env.PATH, HOME: dir, ...env } }, (_e, stdout, stderr) => resolve(stdout + stderr)));
      expect(out).not.toContain(TOKEN);
      expect(seen.map((s) => `${s.url} ${s.headers.authorization}`)).toEqual([
        `/ada/lyrica.git/info/refs?service=git-upload-pack Basic ${Buffer.from(`ada:${TOKEN}`).toString("base64")}`,
      ]);
    } finally {
      relay.close();
    }
  });

  it("swaps a placeholder only on its repository's paths and its host's API, and refuses it anywhere else", async () => {
    const relay = await open();
    try {
      seen.length = 0;
      const basic = (p: string) => `Basic ${Buffer.from(`ada:${p}`).toString("base64")}`;
      expect((await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", "token lyrica_placeholder_github")).status).toBe(404);
      expect((await through(relay, "forge.lan:3000", "/api/v1/repos/ada/notes", "token lyrica_placeholder_forge")).status).toBe(404);
      expect(seen.map((s) => s.headers.authorization)).toEqual([`token ${TOKEN}`, `token ${FORGE_TOKEN}`]);

      const refused = [
        await through(relay, "github.com:443", "/ada/other.git/info/refs", basic("lyrica_placeholder_github")),
        await through(relay, "github.com:443", "/ada/lyrica.git/../other.git/info/refs", basic("lyrica_placeholder_github")),
        await through(relay, "github.com:443", "/ada/lyrica.git/%2e%2e/other.git/info/refs", basic("lyrica_placeholder_github")),
        await through(relay, "github.com:443", "/ada/lyrica.git/..%2fother.git/info/refs", basic("lyrica_placeholder_github")),
        await through(relay, "forge.lan:3000", "/api/v1/../../ada/other.git/info/refs", basic("lyrica_placeholder_forge")),
        // One account's placeholder on another's host.
        await through(relay, "forge.lan:3000", "/api/v1/user", "token lyrica_placeholder_github"),
        await through(relay, "api.github.com:443", "/user", "Bearer lyrica_placeholder_forge"),
        await through(relay, "github.com:443", "/ada/lyrica.git/info/refs", `Bearer x${"lyrica_placeholder_github"}`),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403, 403]);
      expect(seen).toHaveLength(2);
      // A request with no placeholder goes as it is: a public repository's clone, say.
      expect((await through(relay, "github.com:443", "/ada/other.git/info/refs", "Bearer sk-something-else")).status).toBe(404);
      expect(seen.at(-1)!.headers.authorization).toBe("Bearer sk-something-else");
    } finally {
      relay.close();
    }
  });

  it("reaches a forge on the tailnet through the harness's tailscaled proxy, and every other host as before", async () => {
    const port = new URL(base).port;
    const relay = await openRelay({
      forge: [credential({}), credential({ repo: "ada/notes", kind: "forgejo", host: "forge.tail1234.ts.net", token: FORGE_TOKEN, placeholder: "lyrica_placeholder_forge" })],
      reaches: () => true, internet: true,
      upstreams: { "github.com": base, "forge.tail1234.ts.net": `http://forge.tail1234.ts.net:${port}` },
    });
    try {
      seen.length = 0;
      targets.length = 0;
      const r = await through(relay, "forge.tail1234.ts.net:443", "/api/v1/repos/ada/notes", "token lyrica_placeholder_forge");
      expect(r.status).toBe(404);
      expect(seen.map((s) => s.url)).toEqual(["/api/v1/repos/ada/notes"]);
      expect(seen[0]!.headers.authorization).toBe(`token ${FORGE_TOKEN}`);
      expect(targets).toEqual([`forge.tail1234.ts.net:${port}`]);
      expect((await through(relay, "github.com:443", "/ada/lyrica.git/info/refs", `Basic ${Buffer.from("ada:lyrica_placeholder_github").toString("base64")}`)).status).toBe(404);
      expect(targets).toEqual([`forge.tail1234.ts.net:${port}`]);
      // Each host gets the Host its client asked for, never a port it wasn't reached on ("github.com:80" redirected forever).
      expect(seen.map((s) => s.headers.host)).toEqual(["forge.tail1234.ts.net", "github.com"]);
    } finally {
      relay.close();
    }
  });

  it("asks at each request what the thread still holds of a credential", async () => {
    let held: { token: string; readOnly?: boolean } | undefined = { token: "newer-token" };
    const relay = await openRelay({ forge: [credential({ now: () => { if (!held) throw new Error("locked"); return held; } })], reaches: () => true, internet: true, upstreams: { "github.com": base, "api.github.com": base } });
    const token = "token lyrica_placeholder_github";
    const push = () => postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", token, "{}");
    try {
      seen.length = 0;
      expect((await push()).status).toBe(404);
      expect(seen[0]!.headers.authorization).toBe("token newer-token");
      held = { token: "newer-token", readOnly: true };
      expect((await push()).status).toBe(403);
      expect((await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", token)).status).toBe(404);
      held = undefined;
      expect(await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", token)).toMatchObject({ status: 403, body: "This conversation no longer has ada/lyrica.\n" });
      expect(seen).toHaveLength(2);
    } finally {
      relay.close();
    }
  });

  it("lets a read-only repository's credential fetch and read, and refuses a push or a write through the API", async () => {
    const relay = await openRelay({ forge: [credential({ readOnly: true })], reaches: () => true, internet: true, upstreams: { "github.com": base, "api.github.com": base } });
    try {
      seen.length = 0;
      const basic = `Basic ${Buffer.from("ada:lyrica_placeholder_github").toString("base64")}`;
      const token = "token lyrica_placeholder_github";
      const read = [
        await through(relay, "github.com:443", "/ada/lyrica.git/info/refs?service=git-upload-pack", basic),
        await postThrough(relay, "github.com:443", "/ada/lyrica.git/git-upload-pack", basic, "0000"),
        await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", token),
        await postThrough(relay, "api.github.com:443", "/graphql", token, JSON.stringify({ query: "query { viewer { login } }" })),
      ];
      expect(read.map((r) => r.status)).toEqual([404, 404, 404, 404]);
      expect(seen.map((s) => s.url)).toEqual(["/ada/lyrica.git/info/refs?service=git-upload-pack", "/ada/lyrica.git/git-upload-pack", "/repos/ada/lyrica/pulls", "/graphql"]);
      const refused = [
        await through(relay, "github.com:443", "/ada/lyrica.git/info/refs?service=git-receive-pack", basic),
        await postThrough(relay, "github.com:443", "/ada/lyrica.git/git-receive-pack", basic, "0000"),
        await postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", token, "{}"),
        await postThrough(relay, "api.github.com:443", "/graphql", token, JSON.stringify({ query: "mutation { mergePullRequest(input: {}) { clientMutationId } }" })),
        await postThrough(relay, "api.github.com:443", "/graphql", token, JSON.stringify([{ query: "query { viewer { login } }" }, { query: "mutation M { x }" }])),
        await postThrough(relay, "api.github.com:443", "/graphql", token, "not json"),
        await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls/1", token, { "x-http-method-override": "PATCH" }),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403]);
      expect(refused[0]!.body).toContain("can only read ada/lyrica");
      expect(seen).toHaveLength(4);
    } finally {
      relay.close();
    }
  });

  it("opens only for its run, only to its hosts the run reaches, and to gh's downloads only with the internet", async () => {
    const relay = await open({ reaches: (h) => h !== "forge.lan:3000", internet: false });
    try {
      expect((await tunnel(relay, "github.com:443", "")).status).toBe(407);
      expect((await tunnel(relay, "github.com:443", "not-the-capability")).status).toBe(407);
      expect((await tunnel(relay, "forge.lan:3000")).status).toBe(403);
      expect((await tunnel(relay, "example.com:443")).status).toBe(403);
      expect((await tunnel(relay, "objects.githubusercontent.com:443")).status).toBe(403);
      // And nothing once the run is over.
      relay.close();
      await expect(tunnel(relay, "github.com:443")).rejects.toThrow();
    } finally {
      relay.close();
    }
  });
});

describe("a relayed request's body and headers", () => {
  it("passes a chunked body on whole, refuses one on a read, and drops trailers", async () => {
    const got: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; }).on("end", () => { got.push(`${req.method} ${req.url} ${body}`); res.end("ok"); });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const relay = await openRelay({ forge: [credential({})], reaches: () => true, internet: true,
      upstreams: { "api.github.com": `http://127.0.0.1:${(server.address() as AddressInfo).port}` } });
    const send = async (method: string, extra: Record<string, string> = {}, body?: string) => {
      const { socket } = await tunnel(relay, "api.github.com");
      return new Promise<number>((resolve, reject) => {
        const req = httpsRequest({ host: "api.github.com", path: "/repos/ada/lyrica/contents/a", method,
          headers: { authorization: "token lyrica_placeholder_github", ...body ? { "transfer-encoding": "chunked" } : {}, ...extra },
          createConnection: () => tlsConnect({ socket: socket!, servername: "api.github.com", ca: relay.ca }) },
        (res) => { res.resume().on("end", () => resolve(res.statusCode ?? 0)); });
        req.on("error", reject).end(body);
      });
    };
    try {
      // As `gh api -X DELETE --input -` sends it.
      expect(await send("DELETE", {}, '{"sha":"1"}')).toBe(200);
      expect(await send("GET", {}, "more")).toBe(400);
      // Announced on a request without a chunked body, Node refuses the header; the run's announcement goes no further.
      expect(await new Promise<number>((resolve, reject) => {
        void tunnel(relay, "api.github.com").then(({ socket }) => {
          const tls = tlsConnect({ socket: socket!, servername: "api.github.com", ca: relay.ca }, () => tls.write("GET /b HTTP/1.1\r\nHost: api.github.com\r\nTrailer: X\r\nTE: trailers\r\n\r\n"));
          tls.once("data", (d) => { resolve(Number(d.toString().split(" ")[1])); tls.destroy(); }).on("error", reject);
        }, reject);
      })).toBe(200);
      expect(got).toEqual(['DELETE /repos/ada/lyrica/contents/a {"sha":"1"}', "GET /b "]);
    } finally {
      relay.close();
      server.close();
    }
  });
});

describe("a relayed pull request create", () => {
  // Its own upstream: the relay's record reads only the create's number, so a
  // body full of other fields must never reach the callback (DESIGN.md, "CI wakes").
  let upstream: Server;
  let base: string;
  let githubBody: string;
  let graphqlBody: string;
  const created: { repo: string; number: number }[] = [];
  /** What the upstream got: each request's body, and the encoding it was asked for. */
  const got: { body: string; encoding?: string }[] = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      let sent = "";
      req.on("data", (d) => { sent += d; });
      req.on("end", () => {
        const encoding = req.headers["accept-encoding"];
        got.push({ body: sent, encoding });
        const isForge = req.url?.includes("/api/v1/repos/ada/notes/pulls");
        const body = isForge ? '{"number": 7, "title": "a secret title", "user": {"login": "ada"}}'
          : req.url === "/graphql" ? graphqlBody
          : req.url?.includes("/ada/lyrica/pulls") ? githubBody : '{"number": 404}';
        // As GitHub does: gzip for a client that accepts it (Go's, so gh's, always does).
        if (encoding?.includes("gzip")) res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(body));
        else res.writeHead(200, { "content-type": "application/json" }).end(body);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => { upstream.close(); });

  beforeEach(() => {
    created.length = 0; got.length = 0;
    githubBody = '{"number": 42, "title": "a secret title", "body": "never kept"}';
    graphqlBody = '{"data":{"createPullRequest":{"pullRequest":{"id":"PR_kwDOA","url":"https://github.com/ada/lyrica/pull/43"}}}}';
  });

  const openRecord = () => openRelay({
    forge: [credential({}), credential({ repo: "ada/notes", kind: "forgejo", host: "forge.lan:3000", token: FORGE_TOKEN, placeholder: "lyrica_placeholder_forge" })],
    reaches: () => true, internet: true,
    upstreams: { "github.com": base, "api.github.com": base, "forge.lan:3000": base },
    onPullCreate: (pr) => { created.push(pr); },
  });

  it("records one watch for a GitHub create and one for a Forgejo create, and nothing else is kept", async () => {
    const relay = await openRecord();
    try {
      expect((await postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", "token lyrica_placeholder_github", "{}")).status).toBe(200);
      expect((await postThrough(relay, "forge.lan:3000", "/api/v1/repos/ada/notes/pulls", "token lyrica_placeholder_forge", "{}")).status).toBe(200);
      expect(created).toEqual([{ repo: "ada/lyrica", number: 42 }, { repo: "ada/notes", number: 7 }]);
    } finally {
      relay.close();
    }
  });

  // gh's own shapes: Go asks for gzip on every request, and gh pr create is a GraphQL mutation that asks for the id and url.
  const GH = { "accept-encoding": "gzip" };
  const CREATE = JSON.stringify({ query: "mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }", variables: { input: { repositoryId: "R_kgDOA", baseRefName: "main", headRefName: "feature", title: "a secret title", draft: true } } });

  it("records gh's creates: a REST create its client asks to gzip, and its GraphQL createPullRequest", async () => {
    const relay = await openRecord();
    try {
      expect((await postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", "token lyrica_placeholder_github", "{}", GH)).status).toBe(200);
      expect((await postThrough(relay, "api.github.com:443", "/graphql", "token lyrica_placeholder_github", CREATE, GH)).status).toBe(200);
      expect(created).toEqual([{ repo: "ada/lyrica", number: 42 }, { repo: "ada/lyrica", number: 43 }]);
      // Both asked upstream uncompressed, and the mutation went on as sent.
      expect(got.map((g) => g.encoding)).toEqual(["identity", "identity"]);
      expect(got[1]!.body).toBe(CREATE);
    } finally {
      relay.close();
    }
  });

  it("records no GraphQL create for another repository, a query, or an answer without a url, and passes other GraphQL on compressed", async () => {
    const relay = await openRecord();
    try {
      graphqlBody = '{"data":{"createPullRequest":{"pullRequest":{"id":"PR_kwDOB","url":"https://github.com/ada/other/pull/9"}}}}';
      await postThrough(relay, "api.github.com:443", "/graphql", "token lyrica_placeholder_github", CREATE, GH);
      graphqlBody = '{"data":{"createPullRequest":{"pullRequest":{"id":"PR_kwDOA","number":43}}}}';
      await postThrough(relay, "api.github.com:443", "/graphql", "token lyrica_placeholder_github", CREATE, GH);
      graphqlBody = '{"data":{"createPullRequest":{"pullRequest":{"url":"https://github.com/ada/lyrica/pull/43"}}}}';
      const query = JSON.stringify({ query: "query { repository(owner: \"ada\", name: \"lyrica\") { createPullRequest: id } }" });
      await postThrough(relay, "api.github.com:443", "/graphql", "token lyrica_placeholder_github", query, GH);
      expect(created).toEqual([]);
      expect(got.map((g) => g.encoding)).toEqual(["identity", "identity", "gzip"]);
      expect(got[2]!.body).toBe(query);
    } finally {
      relay.close();
    }
  });

  it("streams a GraphQL body past the read limit on to the forge whole, unrecorded", async () => {
    const relay = await openRecord();
    try {
      // Larger than the 256 KB read limit, and a create in its words, so only the limit keeps it from being read whole.
      const big = JSON.stringify({ query: "mutation { createPullRequest(input: {}) { pullRequest { url } } }", pad: "x".repeat(1024 * 1024) });
      expect((await postThrough(relay, "api.github.com:443", "/graphql", "token lyrica_placeholder_github", big, GH)).status).toBe(200);
      expect(got.at(-1)!.body).toBe(big);
      expect(created).toEqual([]);
    } finally {
      relay.close();
    }
  });

  it("records none for a GET, a non-create path, a foreign repository, or a non-integer number", async () => {
    const relay = await openRecord();
    try {
      // A GET on the create path is not a create.
      expect((await through(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", "token lyrica_placeholder_github")).status).toBe(200);
      // A POST somewhere else is not this repository's create.
      expect((await postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/issues", "token lyrica_placeholder_github", "{}")).status).toBe(200);
      // Another repository's create is forwarded (the API host is the token's own), but not recorded.
      expect((await postThrough(relay, "api.github.com:443", "/repos/ada/other/pulls", "token lyrica_placeholder_github", "{}")).status).toBe(200);
      // A create whose answer has no integer number is not recorded.
      githubBody = '{"number": "42"}';
      expect((await postThrough(relay, "api.github.com:443", "/repos/ada/lyrica/pulls", "token lyrica_placeholder_github", "{}")).status).toBe(200);
      expect(created).toEqual([]);
    } finally {
      relay.close();
    }
  });
});

describe("a run's relay with uploads off", () => {
  const readOnly = () => openRelay({
    forge: [credential({})], reaches: () => true, internet: true,
    upstreams: { "github.com": base, "api.github.com": base, "example.com": base, "example.org": base, "codeberg.org": base },
    readOnlyInternet: { refused: (a) => a.startsWith("127.") },
  });
  /** A plain http request through the relay as a proxy (an absolute URL). */
  const plainThrough = (relay: Relay, url: string, method = "GET") => new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: relay.port, method, path: url, headers: method === "POST" ? { "content-length": "2" } : {} }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end(method === "POST" ? "hi" : undefined);
  });

  it("reads any host through its authority, with or without the capability, and refuses anything that sends", async () => {
    const relay = await readOnly();
    try {
      seen.length = 0;
      expect(relayPorts()).toContain(relay.port);
      expect((await through(relay, "example.com", "/page")).status).toBe(404);
      expect(await postThrough(relay, "example.com", "/form", "", '{"notes":"private"}')).toEqual({ status: 403, body: UPLOADS_OFF });
      // Camoucat sends no capability: it still only reads.
      const { socket } = await tunnel(relay, "example.org", "");
      socket?.destroy();
      expect(socket).toBeDefined();
      expect(await plainThrough(relay, "http://example.org/a")).toBe(404);
      expect(await plainThrough(relay, "http://example.org/a", "POST")).toBe(403);
      // This machine is never reached, by name or address.
      expect((await through(relay, "127.0.0.1:7340", "/")).status).toBe(403);
      // Nor by IPv6, which the sandbox doesn't have: a mapped address is this machine's IPv4 loopback.
      for (const to of ["[::1]:7340", "[::ffff:127.0.0.1]:7340", "[::ffff:7f00:1]:7340"]) expect(await plainThrough(relay, `http://${to}/`)).toBe(403);
      // A git fetch's body goes only to a forge, which reads it as wants and haves, never to any other host.
      const pack = { "content-type": "application/x-git-upload-pack-request" };
      expect((await postThrough(relay, "codeberg.org", "/a/b.git/git-upload-pack", "", "0000", pack)).status).toBe(401); // the forge itself answers
      expect(await postThrough(relay, "example.com", "/x/git-upload-pack", "", "A".repeat(5000), pack)).toEqual({ status: 403, body: UPLOADS_OFF });
      expect(seen.map((x) => x.url)).toEqual(["/page", "/a"]);
    } finally {
      relay.close();
    }
    expect(relayPorts()).not.toContain(relay.port);
  });

  it("lets a credential write only to its own repository", async () => {
    const relay = await readOnly();
    try {
      seen.length = 0;
      const auth = `token ${"lyrica_placeholder_github"}`;
      expect((await postThrough(relay, "api.github.com", "/repos/ada/lyrica/issues", auth, '{"title":"t"}')).status).toBe(404);
      expect(await postThrough(relay, "api.github.com", "/repos/eve/drop/issues", auth, '{"title":"the user\'s notes"}')).toEqual({ status: 403, body: UPLOADS_OFF });
      expect(await postThrough(relay, "api.github.com", "/gists", auth, '{"files":{}}')).toEqual({ status: 403, body: UPLOADS_OFF });
      // GraphQL: a query reads; gh's pull request create is the one write.
      expect((await postThrough(relay, "api.github.com", "/graphql", auth, '{"query":"query { viewer { login } }"}')).status).toBe(404);
      expect((await postThrough(relay, "api.github.com", "/graphql", auth, '{"query":"mutation { createIssue(input:{}) { issue { id } } }"}')).status).toBe(403);
      expect(seen.map((x) => x.url)).toEqual(["/repos/ada/lyrica/issues", "/graphql"]);
    } finally {
      relay.close();
    }
  });

  it("answers an odd upstream or CONNECT with an error to that request alone, and ends one cut off part way", async () => {
    const odd = createTcpServer((s: Socket) => s.once("data", (d) => {
      if (d.toString().startsWith("GET /cut")) { s.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart"); setTimeout(() => s.destroy(), 50); } else s.end("HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n");
    }).on("error", () => {}));
    await new Promise<void>((r) => odd.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(odd.address() as AddressInfo).port}`;
    const relay = await openRelay({ forge: [credential({})], reaches: () => true, internet: true, upstreams: { "github.com": at, "example.com": at }, readOnlyInternet: { refused: () => false } });
    try {
      expect((await through(relay, "example.com", "/")).status).toBe(502);
      expect((await through(relay, "github.com", "/ada/lyrica")).status).toBe(502);
      expect((await through(relay, "192.0.2.1:99999", "/")).status).toBe(400);
      expect((await tunnel(relay, "[fe80::1%eth0]:443")).status).toBe(400);
      for (const host of ["example.com", "github.com"]) await expect(new Promise((resolve, reject) => {
        void tunnel(relay, host).then(({ socket }) => httpsRequest({ host, path: "/cut", createConnection: () => tlsConnect({ socket: socket!, servername: host, ca: relay.ca }) }, (res) => {
          res.resume().on("end", resolve).on("error", reject);
        }).on("error", reject).end());
      }), host).rejects.toThrow();
    } finally {
      relay.close();
      odd.close();
    }
  });

  it("lets gh create a pull request in the credential's own repository, and nothing else in the same request", async () => {
    const got: string[] = [];
    const github = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; }).on("end", () => {
        got.push(body);
        res.writeHead(200, { "content-type": "application/json" }).end(body.includes("createPullRequest") ? '{"data":{"createPullRequest":{"pullRequest":{"id":"PR_1","url":"https://github.com/ada/lyrica/pull/7"}}}}' : '{"data":{"repository":{"id":"R_own"}}}');
      });
    });
    await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
    const created: { repo: string; number: number }[] = [];
    const relay = await openRelay({ forge: [credential({})], reaches: () => true, internet: true, upstreams: { "api.github.com": `http://127.0.0.1:${(github.address() as AddressInfo).port}` },
      readOnlyInternet: { refused: () => false }, onPullCreate: (pr) => created.push(pr) });
    const auth = "token lyrica_placeholder_github";
    const create = (repositoryId: string, more = "") => JSON.stringify({
      query: `\n\t\tmutation PullRequestCreate($input: CreatePullRequestInput!) {\n\t\t\tcreatePullRequest(input: $input) {\n\t\t\t\tpullRequest {\n\t\t\t\t\tid\n\t\t\t\t\turl\n\t\t\t\t}\n\t\t\t}\n${more}\t}`,
      variables: { input: { baseRefName: "main", headRefName: "x", title: "t", body: "b", repositoryId } },
    });
    try {
      expect((await postThrough(relay, "api.github.com", "/graphql", auth, create("R_own"))).status).toBe(200);
      expect(created).toEqual([{ repo: "ada/lyrica", number: 7 }]);
      expect(got.splice(0).at(-1)).toBe(create("R_own"));
      expect(await postThrough(relay, "api.github.com", "/graphql", auth, create("R_other"))).toEqual({ status: 403, body: UPLOADS_OFF });
      expect(await postThrough(relay, "api.github.com", "/graphql", auth, create("R_own", 'addComment(input: {subjectId: "I_1", body: "notes"}) { clientMutationId }'))).toEqual({ status: 403, body: UPLOADS_OFF });
      expect(got.filter((b) => b.includes("mutation"))).toEqual([]);
    } finally {
      relay.close();
      github.close();
    }
  });

  it("counts only a bodiless read or a git fetch as reading", () => {
    expect(readOnlyRequest("GET", "/", {})).toBe("yes");
    expect(readOnlyRequest("GET", "/", { "content-length": "5" })).toBe("no");
    expect(readOnlyRequest("GET", "/", { "transfer-encoding": "chunked" })).toBe("no");
    expect(readOnlyRequest("GET", "/ws", { upgrade: "websocket" })).toBe("no");
    expect(readOnlyRequest("GET", "/", { "x-http-method-override": "DELETE" })).toBe("no");
    expect(readOnlyRequest("POST", "/a/b.git/git-upload-pack", { "content-type": "application/x-git-upload-pack-request" })).toBe("upload-pack");
    expect(readOnlyRequest("POST", "/a/b.git/git-receive-pack", { "content-type": "application/x-git-receive-pack-request" })).toBe("no");
    expect(readOnlyRequest("PUT", "/x", {})).toBe("no");
  });
});
