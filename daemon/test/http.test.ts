import { describe, expect, it } from "vitest";
import { HIDDEN, originOnly, redactUrl, unredactUrl } from "../src/redact.ts";
import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, constants, createServer as createHttp2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { readBody, sendStream, wrongDoor } from "../src/http.ts";

describe("URLs as the API shows them", () => {
  const stored = "https://mcp.example.com/mcp?api_key=FAKE-secret-value&scope=a:b%20c";

  it("hides query values named like a credential, and leaves the rest exactly as stored", () => {
    expect(redactUrl(stored)).toBe(`https://mcp.example.com/mcp?api_key=${HIDDEN}&scope=a:b%20c`);
    expect(redactUrl("http://192.168.1.50:1234/v1")).toBe("http://192.168.1.50:1234/v1");
    expect(redactUrl("https://x.example/?a=1&token=t#frag")).toBe(`https://x.example/?a=1&token=${HIDDEN}#frag`);
  });

  it("keeps the stored value when an edit sends the hidden one back on the same origin", () => {
    const edited = redactUrl(stored).replace("/mcp?", "/v2/mcp?");
    expect(unredactUrl(edited, stored)).toBe("https://mcp.example.com/v2/mcp?api_key=FAKE-secret-value&scope=a:b%20c");
    const encoded = `https://mcp.example.com/mcp?api_key=${encodeURIComponent(HIDDEN)}`;
    expect(unredactUrl(encoded, stored)).toBe("https://mcp.example.com/mcp?api_key=FAKE-secret-value");
  });

  it("hides a user name and password, and gives them back on an edit to the same origin", () => {
    const signed = "https://ada:FAKE-pass@mcp.example.com/mcp";
    expect(redactUrl(signed)).toBe(`https://${HIDDEN}@mcp.example.com/mcp`);
    expect(redactUrl("https://x.example/a@b")).toBe("https://x.example/a@b");
    expect(unredactUrl(`https://${HIDDEN}@mcp.example.com/v2`, signed)).toBe("https://ada:FAKE-pass@mcp.example.com/v2");
    expect(unredactUrl(`https://${encodeURIComponent(HIDDEN)}@mcp.example.com/mcp`, signed)).toBe(signed);
    expect(unredactUrl(`https://${HIDDEN}@other.example/mcp`, signed)).toBe(`https://${HIDDEN}@other.example/mcp`);
  });

  it("shows another user only the origin", () => {
    expect(originOnly("https://ada:FAKE-pass@x.example:8443/k/FAKE-key/v1?token=t")).toBe("https://x.example:8443");
    expect(originOnly("not a url")).toBe("");
  });

  it("never carries a key to another host", () => {
    expect(unredactUrl(`https://other.example/mcp?api_key=${HIDDEN}`, stored)).toBe(`https://other.example/mcp?api_key=${HIDDEN}`);
  });
});

const req = (headers: Record<string, string>, remote = "127.0.0.1") => ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;
const proxied = (host: string, fwd?: string) => req({ host, "x-forwarded-proto": "https", ...(fwd ? { "x-forwarded-host": fwd } : {}) });

describe("wrongDoor behind the built-in Caddy", () => {
  const names = ["lyrica.example.net"];

  it("accepts the proxy's own name, as Caddy passes the browser's Host on", () => {
    expect(wrongDoor(proxied("lyrica.example.net", "lyrica.example.net"), true, names)).toBeUndefined();
    expect(wrongDoor(proxied("127.0.0.1:7340"), true, names)).toBeUndefined();
  });

  it("refuses a page that rebound its own name to loopback, whatever forwarded headers its script sets", () => {
    expect(wrongDoor(proxied("evil.example:7340", "lyrica.example.net"), true, names)).toBe("evil.example");
    expect(wrongDoor(proxied("lyrica.example.net", "evil.example"), true, names)).toBe("evil.example");
    expect(wrongDoor(req({ host: "evil.example:7340" }), true, names)).toBe("evil.example");
  });

  it("ignores forwarded headers from a listener with no proxy in front", () => {
    expect(wrongDoor(proxied("lyrica.example.net"), false, names)).toBe("lyrica.example.net");
    expect(wrongDoor(req({ host: "localhost:7340" }), false, [])).toBeUndefined();
  });
});

describe("a client that leaves part-way", () => {
  /** A listener as lyricad has them, HTTP/1.1 (behind a proxy) or HTTP/2 (its own certificate), for one request. */
  const listen = async (h2: boolean, handler: (req: IncomingMessage, res: ServerResponse) => void) => {
    const server = h2 ? createHttp2Server((req, res) => handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)) : createServer(handler);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  /** Asks for `/` and leaves: at once, or after the first bytes. */
  const leave = (h2: boolean, base: string, when: "asked" | "reading", asked: Promise<void>) => {
    if (h2) {
      const client = connect(base), stream = client.request({ ":path": "/" });
      const cancel = () => { stream.close(constants.NGHTTP2_CANCEL); client.close(); };
      stream.on("error", () => {});
      if (when === "reading") stream.once("data", cancel); else void asked.then(cancel);
    } else {
      const req = get(base, (res) => { res.on("error", () => {}); res.once("data", () => req.destroy()); });
      req.on("error", () => {});
      if (when === "asked") void asked.then(() => req.destroy());
    }
  };

  it.each([["HTTP/1.1", false, "reading"], ["HTTP/2", true, "reading"], ["HTTP/1.1", false, "asked"], ["HTTP/2", true, "asked"]] as const)("stops the file's stream over %s (HTTP/2: %s) when it left while %s", async (_name, h2, when) => {
    // Never ends, as a large clip doesn't before the person seeks again.
    const file = new Readable({ read() { setImmediate(() => this.push(Buffer.alloc(16_384))); } });
    const stopped = new Promise<void>((done) => file.once("close", done));
    let gotRequest!: () => void;
    const asked = new Promise<void>((done) => { gotRequest = done; });
    const { server, base } = await listen(h2, (_req, res) => {
      res.on("close", () => { if (when === "asked") setImmediate(() => sendStream(file, res)); });
      if (when === "reading") { res.writeHead(200); sendStream(file, res); }
      gotRequest();
    });
    try {
      leave(h2, base, when, asked);
      await stopped;
      expect(file.destroyed).toBe(true);
    } finally { server.close(); }
  });

  it("refuses an upload cut off over HTTP/2, and never takes its first part for the whole", async () => {
    let taken!: (r: unknown) => void;
    const result = new Promise((done) => { taken = done; });
    const { server, base } = await listen(true, (req) => { readBody(req, 1 << 20).then((b) => taken(b.length), taken); });
    try {
      const client = connect(base), stream = client.request({ ":method": "POST", ":path": "/", "content-length": "100" });
      stream.on("error", () => {});
      stream.write("the first part");
      setTimeout(() => { stream.close(constants.NGHTTP2_CANCEL); client.close(); }, 50);
      expect(await result).toMatchObject({ status: 400, message: "the upload was cut off; send it again" });
    } finally { server.close(); }
  });
});
