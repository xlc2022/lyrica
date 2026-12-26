import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bundlePage, checkPage, decodePng, describeCheck, libraryDirs, librariesLine, LIBS, pixelStats, PREVIEW_SCRIPT } from "../src/index.ts";

/** A PNG of `rows` (each [r, g, b(, a)] per pixel), each row written with the filter in `filters` (0 to 4). */
function encodePng(rows: number[][][], channels: 3 | 4, filters: number[]): Buffer {
  const width = rows[0]!.length, height = rows.length, stride = width * channels;
  const flat = rows.map((r) => Buffer.from(r.flat()));
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const f = filters[y % filters.length]!;
    raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? flat[y]![x - channels]! : 0, b = y ? flat[y - 1]![x]! : 0, c = x >= channels && y ? flat[y - 1]![x - channels]! : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predict = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]!;
      raw[y * (stride + 1) + 1 + x] = (flat[y]![x]! - predict) & 0xff;
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = channels === 3 ? 2 : 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const image = (w: number, h: number, at: (x: number, y: number) => number[]) => Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => at(x, y)));

describe("a preview's screenshot", () => {
  // A run read Chromium's 3-channel PNGs as 4-channel and argued for an afternoon over a bug that didn't exist.
  it("decodes RGB and RGBA PNGs with every row filter", () => {
    const rows = image(7, 5, (x, y) => [x * 30, y * 50, (x * y * 13) % 256]);
    for (const channels of [3, 4] as const) {
      const px = rows.map((r) => r.map((p) => (channels === 4 ? [...p, 255] : p)));
      const out = decodePng(encodePng(px, channels, [0, 1, 2, 3, 4]));
      expect(out).toMatchObject({ width: 7, height: 5, channels });
      expect([...out.data]).toEqual(px.flat(2));
    }
  });

  it("refuses what it can't read", () => {
    expect(() => decodePng(Buffer.from("not a png at all, just some text here"))).toThrow(/not a PNG/);
  });

  it("finds the background, how much is drawn on it and the commonest colours", () => {
    // A dark page with a red square over a quarter of it.
    const rows = image(20, 20, (x, y) => (x < 10 && y < 10 ? [255, 0, 0] : [16, 32, 48]));
    const stats = pixelStats(decodePng(encodePng(rows, 3, [1])));
    expect(stats.background).toBe("#102030");
    expect(stats.drawn).toBe(0.25);
    expect(stats.colours.map((c) => [c.colour, c.share])).toEqual([["#102030", 0.75], ["#ff0000", 0.25]]);
  });
});

describe("the preview script", () => {
  // A Chromium that died at start reset its pipe, and the script crashed on the reset with node's stack trace instead of saying why.
  it("says why Chromium stopped when it dies before the screenshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-preview-"));
    try {
      const chrome = join(dir, "chromium");
      writeFileSync(chrome, '#!/bin/sh\necho "FATAL: no usable GPU process" >&2\nsleep 0.3\nkill -SEGV $$\n');
      chmodSync(chrome, 0o755);
      const r = spawnSync(process.execPath, ["-e", PREVIEW_SCRIPT, "file:///nowhere.png", "1280", "800", "0", "5000"], { env: { ...process.env, CHROME_PATH: chrome }, encoding: "utf8", timeout: 20_000 });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim());
      expect(out.png).toBeUndefined();
      expect(out.fail).toMatch(/^Chromium (exited \(SIGSEGV\)|closed its connection) before the page was captured: FATAL: no usable GPU process$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // It exited straight after writing its line, and node drops what a pipe hasn't taken by then: a screenshot past
  // 64 KB came out cut, and the tool said "Preview failed: exit 0".
  it("writes a screenshot larger than a pipe holds whole before it exits", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-preview-"));
    try {
      // A stand-in Chromium on the same pipe: it answers every call, fires the load and returns a 1 MB screenshot.
      const fake = join(dir, "fake-chromium.cjs");
      writeFileSync(fake, `const fs = require("node:fs"); let buf = "";
const send = (m) => fs.writeSync(4, JSON.stringify(m) + "\\0");
fs.createReadStream(null, { fd: 3 }).on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\\0")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const result = m.method === "Target.createTarget" ? { targetId: "t" } : m.method === "Target.attachToTarget" ? { sessionId: "s" }
      : m.method === "Runtime.evaluate" ? { result: { value: JSON.stringify({ title: "", canvases: [], text: 0 }) } }
      : m.method === "Page.captureScreenshot" ? { data: "A".repeat(1 << 20) } : {};
    send({ id: m.id, result });
    if (m.method === "Page.navigate") send({ method: "Page.loadEventFired", params: {} });
  }
});`);
      const chrome = join(dir, "chromium");
      writeFileSync(chrome, `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`);
      chmodSync(chrome, 0o755);
      // A reader that is slow to start, as the sandbox's can be: the pipe fills before anything drains it.
      const r = spawnSync("sh", ["-c", '"$0" -e "$1" file:///page.html 1280 800 0 5000 | { sleep 1; cat; }', process.execPath, PREVIEW_SCRIPT],
        { env: { ...process.env, CHROME_PATH: chrome }, encoding: "utf8", timeout: 20_000, maxBuffer: 4 << 20 });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim());
      expect(out.loaded).toBe(true);
      expect(out.png).toHaveLength(1 << 20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a page that shows an alert", () => {
  it("is answered and captured, with the alert's words in its console", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-preview-"));
    try {
      // As Chromium does: nothing else is answered while the page's dialog is open.
      const fake = join(dir, "fake.js");
      writeFileSync(fake, `const { createReadStream, createWriteStream } = require("node:fs");
const to = createWriteStream(null, { fd: 4 }), send = (m) => to.write(JSON.stringify(m) + "\\0");
let buffer = "", open = false, held = [];
const answer = (m) => {
  if (m.method === "Page.handleJavaScriptDialog") { open = false; send({ id: m.id, result: {} }); send({ method: "Page.loadEventFired", params: {} }); return held.splice(0).forEach(answer); }
  if (open) return held.push(m);
  const result = m.method === "Target.createTarget" ? { targetId: "t" } : m.method === "Target.attachToTarget" ? { sessionId: "s" }
    : m.method === "Runtime.evaluate" ? { result: { value: JSON.stringify({ title: "", canvases: [], text: 0 }) } } : m.method === "Page.captureScreenshot" ? { data: "PNG" } : {};
  send({ id: m.id, result });
  if (m.method === "Page.navigate") { open = true; send({ method: "Page.javascriptDialogOpening", params: { type: "alert", message: "Welcome" } }); }
};
createReadStream(null, { fd: 3 }).on("data", (d) => { buffer += d; let i; while ((i = buffer.indexOf("\\0")) >= 0) { const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); answer(m); } });`);
      const chrome = join(dir, "chromium");
      writeFileSync(chrome, `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`);
      chmodSync(chrome, 0o755);
      const r = spawnSync(process.execPath, ["-e", PREVIEW_SCRIPT, "file:///page.html", "1280", "800", "0", "5000"], { env: { ...process.env, CHROME_PATH: chrome }, encoding: "utf8", timeout: 10_000 });
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ loaded: true, png: "PNG", console: [{ level: "alert", text: "Welcome" }] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("checking a page", () => {
  it("lists loads from the network, network calls and local files, but not links or data", () => {
    const html = `<link rel="stylesheet" href="https://cdn.example.com/a.css"><script src="//unpkg.example/three.js"></script>
      <img src="sprites/hero.png"><img src="data:image/png;base64,AAAA"><a href="https://example.com/about">about</a>
      <style>@import url("https://fonts.example/f.css"); body { background: url(https://example.com/bg.jpg) }</style>
      <script type="module">import x from "https://esm.example/x.js"; fetch("/api"); new WebSocket("wss://x");</script>`;
    const c = checkPage(html);
    expect([...c.loads].sort()).toEqual(["//unpkg.example/three.js", "https://cdn.example.com/a.css", "https://esm.example/x.js", "https://example.com/bg.jpg", "https://fonts.example/f.css"]);
    expect(c.calls).toEqual(["fetch", "new WebSocket"]);
    expect(c.local).toEqual(["sprites/hero.png"]);
    expect(describeCheck(checkPage("<p>Hi</p>"))).toBe("Nothing loads from the network or from other files.");
  });
});

describe("bundling a page", () => {
  const files: Record<string, string> = {
    "/workspace/site/index.html": `<!doctype html><html><head><link rel="stylesheet" href="css/main.css"><script type="importmap">{"imports":{"util":"./js/util.js"}}</script></head>
<body><img src="img/dot.png" alt="dot"><canvas></canvas>
<script src="js/classic.js"></script>
<script type="module" src="js/app.js"></script>
<script type="module">import { twice } from "util"; console.log(twice(2));</script></body></html>`,
    "/workspace/site/css/main.css": `@import "./base.css"; .hero { background: url(../img/dot.png) }`,
    "/workspace/site/css/base.css": "body { margin: 0 }",
    "/workspace/site/js/classic.js": `window.note = "</script> is safe here"; window.tpl = '<img src="never-read.png">';`,
    "/workspace/site/js/app.js": `import * as THREE from "three"; import { OrbitControls } from "three/addons/controls/OrbitControls.js"; import { createNoise2D } from "simplex-noise";
import { twice } from "./util.js"; window.parts = [THREE.REVISION, typeof OrbitControls, typeof createNoise2D(), twice(1)];`,
    "/workspace/site/js/util.js": "export const twice = (n) => n * 2;",
  };
  const dot = encodePng([[[255, 0, 0]]], 3, [0]);
  const dirs = new Map(libraryDirs().map((l) => [`${LIBS}/${l.name}`, l.dir]));
  // The sandbox's read: the page's files, and the libraries as /opt/libs mounts them.
  const read = async (path: string) => {
    if (path === "/workspace/site/img/dot.png") return dot;
    if (path in files) return Buffer.from(files[path]!);
    for (const [mount, dir] of dirs) if (path.startsWith(`${mount}/`)) return readFileSync(join(dir, path.slice(mount.length)));
    throw new Error("no such file");
  };

  it("inlines scripts, modules with their imports and the offline libraries, stylesheets and images into one file", async () => {
    const { html, inlined } = await bundlePage("/workspace/site/index.html", read);
    // A tag in a script's string is code, not something to inline: never-read.png isn't read.
    expect(html.replace(/<script\b[^>]*>[^]*?<\/script>/g, "")).not.toMatch(/\ssrc="(?!data:)/);
    expect(html).not.toContain("<link");
    expect(html).not.toContain("importmap");
    expect(html).toContain("margin:0");
    expect(html).toContain(`url(data:image/png;base64,${dot.toString("base64")})`);
    expect(html).toContain(`<img src="data:image/png;base64,${dot.toString("base64")}" alt="dot">`);
    expect(html).toContain(`window.note = "<\\/script> is safe here"; window.tpl = '<img src="never-read.png">';`);
    expect(/<script type="module">([^]*?)<\/script>/.exec(html)![1]!.length).toBeGreaterThan(100_000);
    expect(inlined).toEqual(expect.arrayContaining(["/workspace/site/js/app.js", "/workspace/site/js/util.js", `${LIBS}/three/build/three.module.js`,
      `${LIBS}/three/examples/jsm/controls/OrbitControls.js`, "/workspace/site/css/base.css", "/workspace/site/img/dot.png"]));
    expect(checkPage(html)).toEqual({ loads: [], calls: [], local: [] });
  }, 30_000);

  it("leaves addresses for the check, and says when a name isn't a file or a library", async () => {
    const page = (body: string) => async (path: string) => (path === "/workspace/p.html" ? Buffer.from(body) : read(path));
    const { html } = await bundlePage("/workspace/p.html", page(`<script src="https://cdn.example/lib.js"></script><p>hi</p>`));
    expect(checkPage(html).loads).toEqual(["https://cdn.example/lib.js"]);
    await expect(bundlePage("/workspace/p.html", page(`<script type="module">import "left-pad";</script>`)))
      .rejects.toThrow(/"left-pad" isn't a file or one of the offline libraries/);
    await expect(bundlePage("/workspace/p.html", page(`<script src="missing.js"></script>`))).rejects.toThrow(/no such file/);
  });
});

describe("bundling what ordinary pages do", () => {
  const bundle = (files: Record<string, string>) => bundlePage("/w/index.html", async (path) => {
    if (path in files) return Buffer.from(files[path]!);
    throw new Error("no such file");
  });

  it("keeps a stylesheet's media, leaves an alternate one, and inlines what style attributes point at", async () => {
    const { html } = await bundle({
      "/w/index.html": `<link rel="stylesheet" href="print.css" media="print and (color)"><link rel="alternate stylesheet" title="Dark" href="dark.css">
        <div style="color:red;background:url(&quot;bg.svg&quot;) no-repeat">a</div><p style='background:url("bg.svg")'>b</p><i style="mask:url(#m)">c</i>`,
      "/w/print.css": "body { margin: 0 }", "/w/bg.svg": "<svg/>",
    });
    const data = `url(data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")})`;
    expect(html).toContain(`<style media="print and (color)">body{margin:0}`);
    expect(html).toContain(`<div style="color:red;background:${data} no-repeat">`);
    expect(html).toContain(`<p style='background:${data}'>`);
    expect(html).toContain(`<i style="mask:url(#m)">`);
    expect(checkPage(html)).toEqual({ loads: [], calls: [], local: ["dark.css"] });
  });

  it("names the local files a page's styles point at", () => {
    expect(checkPage(`<style>/* url(old.png) */ @import "a.css"; b { background: url( 'b.png' ) } i { fill: url(#g) }</style>
      <a style="background:url(&quot;c.png&quot;)">x</a><script>const t = '<b style="background:url(d.png)">';</script>`).local).toEqual(["b.png", "a.css", "c.png"]);
  });

  it("takes a stylesheet's addresses as paths from the stylesheet, and leaves a reference into the page", async () => {
    const { html } = await bundle({
      "/w/index.html": `<link rel="stylesheet" href="css/main.css"><style>.b { background: url(img/bg.svg) }</style>`,
      "/w/css/main.css": `@import "a.css"; .hero { background: url(img/bg.svg); fill: url(#grad) }`,
      "/w/css/a.css": "body { margin: 0 }", "/w/css/img/bg.svg": "<svg id='css'/>", "/w/img/bg.svg": "<svg id='page'/>",
    });
    expect(html).toContain("margin:0");
    expect(html).toContain("url(#grad)");
    expect(html.match(/data:image\/svg\+xml/g)).toHaveLength(2);
    expect(html).toContain("css");
    expect(html).toContain("page");
  });

  it("runs a deferred script after the page is parsed, in the page's order", async () => {
    const { html } = await bundle({
      "/w/index.html": `<html><head><script defer src="one.js"></script><script src="now.js"></script><script src="two.js" defer></script></head><body><p id="a"></p></body></html>`,
      "/w/one.js": "one('</body>')", "/w/two.js": "two()", "/w/now.js": "now()",
    });
    expect(html).toBe(`<html><head><script>now()</script></head><body><p id="a"></p><script defer>one('</body>')</script>\n<script defer>two()</script></body></html>`);
  });

  it("keeps a deferred script's turn after a module before it", async () => {
    const { html } = await bundle({
      "/w/index.html": `<script type="module" src="setup.js"></script><script defer src="app.js"></script><p></p>`,
      "/w/setup.js": "window.ready = 1", "/w/app.js": "start('</script>')",
    });
    expect(html).toMatch(/^<script type="module">window\.ready=1;<\/script><script type="module">.*textContent="start\('<\\\/script>'\)".*<\/script><p><\/p>$/);
  });

  it("puts an image's data in its own attribute and in its srcset, and leaves comments alone", async () => {
    const { html } = await bundle({
      "/w/index.html": `<!-- <script src="old.js"></script> --><img alt="logo.png" src="logo.png"><img srcset="logo.png, big.png 2x">`,
      "/w/logo.png": "L", "/w/big.png": "B",
    });
    expect(html).toBe(`<!-- <script src="old.js"></script> --><img alt="logo.png" src="data:image/png;base64,TA=="><img srcset="data:image/png;base64,TA==, data:image/png;base64,Qg== 2x">`);
    expect(checkPage(html)).toEqual({ loads: [], calls: [], local: [] });
    expect(checkPage(`<img srcset="big.png 2x, https://example.org/a.png 3x">`)).toEqual({ loads: ["https://example.org/a.png"], calls: [], local: ["big.png"] });
  });

  it("takes an import map's addresses from the page, whichever file imports the name", async () => {
    const { inlined } = await bundle({
      "/w/index.html": `<script type="importmap">{"imports":{"garden":"./vendor/garden.js"}}</script><script type="module" src="src/main.js"></script>`,
      "/w/src/main.js": `import { grow } from "garden"; grow();`, "/w/vendor/garden.js": "export const grow = () => console.log(1);",
    });
    expect(inlined).toContain("/w/vendor/garden.js");
  });
});

describe("the libraries", () => {
  it("are found in Lyrica's node_modules and named with their versions", () => {
    const libs = libraryDirs();
    expect(libs.map((l) => l.name)).toEqual(["three", "simplex-noise", "@tweenjs/tween.js"]);
    const three = JSON.parse(readFileSync(posix.join(libs[0]!.dir, "package.json"), "utf8")).version;
    expect(librariesLine(libs)).toContain(`three.js ${three} ("three")`);
    expect(librariesLine([])).toBe("");
  });
});
