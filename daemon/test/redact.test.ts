import { describe, expect, it } from "vitest";
import { HIDDEN, originOnly, redactUrl, unredactUrl } from "../src/redact.ts";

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
