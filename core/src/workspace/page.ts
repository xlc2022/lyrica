// Principles 1 and 8: what every project rebuilt for itself (a screenshot with WebGL, pixel checks, one offline file,
// a 3D library) is one tool's work, and the libraries are already on the machine (docs/workspace.md).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { inflateSync } from "node:zlib";
import { build, type Loader, type Plugin } from "esbuild";

/** Where the offline libraries are in every sandbox, read-only. */
export const LIBS = "/opt/libs";

/** The libraries, by package: each is mounted whole at LIBS/<package>, and a bare import of its name resolves to `entry`. */
export const LIBRARIES = [
  { name: "three", entry: "build/three.module.js", label: "three.js", addons: { prefix: "three/addons/", dir: "examples/jsm/" } },
  { name: "simplex-noise", entry: "dist/esm/simplex-noise.js", label: "simplex-noise" },
  { name: "@tweenjs/tween.js", entry: "dist/tween.esm.js", label: "tween.js" },
] as const;

let libs: { name: string; label: string; dir: string; version: string }[] | undefined;
/** Each library's folder in Lyrica's own node_modules, and its version; one that isn't installed is left out. Found once. */
export function libraryDirs(): { name: string; label: string; dir: string; version: string }[] {
  if (libs) return libs;
  const found = [];
  for (const lib of LIBRARIES) {
    for (let at = dirname(new URL(import.meta.url).pathname); ; at = dirname(at)) {
      const dir = join(at, "node_modules", lib.name);
      if (existsSync(join(dir, "package.json"))) {
        found.push({ name: lib.name, label: lib.label, dir, version: String(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version) });
        break;
      }
      if (dirname(at) === at) break;
    }
  }
  return (libs = found);
}

/** The prompt's line on the libraries, or nothing if none is installed. */
export function librariesLine(libs = libraryDirs()): string {
  if (!libs.length) return "";
  const named = libs.map((l) => `${l.label} ${l.version} ("${l.name}")`).join(", ");
  return `Offline libraries, read-only in ${LIBS}: ${named}; three.js addons import as "three/addons/…". Import them by name in a module script and run page bundle to make one file the person can open. Use one rather than writing your own engine.`;
}

/** The preview script, run by the sandbox's node (page-preview.cjs). */
export const PREVIEW_SCRIPT = readFileSync(new URL("./page-preview.cjs", import.meta.url), "utf8");

/** What the preview script prints. */
export interface PreviewOutput {
  console: { level: string; text: string }[];
  errors: string[];
  blocked: string[];
  loaded: boolean;
  title?: string;
  canvases?: [number, number][];
  text?: number;
  png?: string;
  fail?: string;
}

/** An 8-bit, non-interlaced RGB or RGBA PNG (what Chromium writes), as rows of pixels. */
export function decodePng(png: Buffer): { width: number; height: number; channels: 3 | 4; data: Buffer } {
  if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let at = 8, width = 0, height = 0, channels: 3 | 4 = 4;
  const idat: Buffer[] = [];
  while (at + 8 <= png.length) {
    const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), body = png.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      const [depth, color, , , interlace] = body.subarray(8, 13);
      if (depth !== 8 || (color !== 2 && color !== 6) || interlace !== 0) throw new Error(`unsupported PNG (depth ${depth}, colour type ${color}, interlace ${interlace})`);
      channels = color === 2 ? 3 : 4;
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels, data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[y * stride + x - channels]! : 0, b = y ? data[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y ? data[(y - 1) * stride + x - channels]! : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predict = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      if (predict === undefined) throw new Error(`bad PNG filter ${filter}`);
      data[y * stride + x] = (row[x]! + predict) & 0xff;
    }
  }
  return { width, height, channels, data };
}

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/**
 * The background (the commonest corner colour), how many pixels differ from it by more than a little, and the
 * commonest colours (each channel in 8 steps, shown as the bucket's mean colour, with its share).
 */
export function pixelStats(img: ReturnType<typeof decodePng>): { background: string; drawn: number; colours: { colour: string; share: number }[] } {
  const { width, height, channels, data } = img, n = width * height;
  const at = (i: number) => [data[i * channels]!, data[i * channels + 1]!, data[i * channels + 2]!] as const;
  const corners = [0, width - 1, (height - 1) * width, n - 1].map((i) => at(i));
  const key = (c: readonly number[]) => c.join(",");
  const bg = corners.map((c) => [c, corners.filter((d) => key(d) === key(c)).length] as const).sort((x, y) => y[1] - x[1])[0]![0];
  let drawn = 0;
  const buckets = new Map<number, [number, number, number, number]>();
  for (let i = 0; i < n; i++) {
    const [r, g, b] = at(i);
    if (Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2])) > 16) drawn++;
    const k = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const s = buckets.get(k) ?? [0, 0, 0, 0];
    s[0] += r; s[1] += g; s[2] += b; s[3]++;
    buckets.set(k, s);
  }
  const colours = [...buckets.values()].sort((x, y) => y[3] - x[3]).slice(0, 5)
    .map(([r, g, b, c]) => ({ colour: hex(Math.round(r / c), Math.round(g / c), Math.round(b / c)), share: c / n }));
  return { background: hex(...bg), drawn: n ? drawn / n : 0, colours };
}

/** What a page would still reach outside itself: loads from the network, network calls in its code, and local files. */
export interface PageCheck {
  /** http(s) or protocol-relative addresses it loads: src, href (not a link), url(), @import, import from. */
  loads: string[];
  /** Network calls in its code: fetch, XMLHttpRequest, WebSocket, EventSource, a dynamic import of an address, a worker. */
  calls: string[];
  /** Local files it still refers to, which one file can't carry. */
  local: string[];
}

// Each is linear in the page's length, so a fetched page can't hold lyricad's thread:
// a tag runs greedily to its ">" (one pass), then its attributes are read inside it.
const TAG = /<(?!a\b)[a-z][^>]*/gi;
const LOAD_ATTR = /\s(?:src|href|poster|data)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi;
const LOADS = [
  /url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi,
  /@import\s+(?:url\(\s*)?["']((?:https?:)?\/\/[^"']+)/gi,
  /\b(?:import|from)\s*(?:\(\s*)?["']((?:https?:)?\/\/[^"']+)["']/g,
];
const CALLS = /\b(fetch\s*\(|new\s+XMLHttpRequest\b|new\s+WebSocket\b|new\s+EventSource\b|new\s+(?:Shared)?Worker\s*\(|importScripts\s*\(|navigator\.sendBeacon\s*\()/g;
const LOCAL_ATTR = /\s(?:src|href|poster)\s*=\s*["']?(?!data:|blob:|#|javascript:|mailto:|about:|(?:https?:)?\/\/)([^"'\s>]+)/gi;
/** Each value of `attr` in the tags of `html` (not links); a `srcset`'s addresses are read as if each were a `src`. */
const inTags = (html: string, attr: RegExp) => [...html.matchAll(TAG)].flatMap((t) => {
  const srcset = attribute(t[0], "srcset");
  const tag = srcset ? t[0] + srcsetUrls(srcset.value).map((u) => ` src="${u.url}"`).join("") : t[0];
  return [...tag.matchAll(attr)].map((m) => m[1]!);
});

/** The attribute `name` of an opening tag: its value, where that stands in the tag, and where the whole attribute does. */
function attribute(tag: string, name: string): { value: string; at: number; from: number; to: number } | undefined {
  for (const m of tag.matchAll(/\s([^\s=>"'/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g)) {
    if (m[1]!.toLowerCase() !== name || m[2] === undefined) continue;
    const to = m.index + m[0].length, quoted = /^["']/.test(m[2]) && m[2].length > 1 ? 1 : 0;
    return { value: m[2].slice(quoted, m[2].length - quoted), at: to - m[2].length + quoted, from: m.index, to };
  }
  return undefined;
}

/** A `srcset`'s addresses, each with where it starts: a comma inside one (a `data:` address) is part of it. */
function srcsetUrls(value: string): { url: string; at: number }[] {
  const out: { url: string; at: number }[] = [];
  const next = /[^\s,]\S*/g;
  for (let m = next.exec(value); m; m = next.exec(value)) {
    let end = m[0].length;
    while (m[0][end - 1] === ",") end--;
    out.push({ url: m[0].slice(0, end), at: m.index });
    if (end < m[0].length) continue;
    // Its size (`2x`, `640w`) goes up to the next comma.
    const comma = value.indexOf(",", next.lastIndex);
    if (comma < 0) break;
    next.lastIndex = comma;
  }
  return out;
}

/** `html` with its comments blanked, every offset kept: nothing in one loads or runs. `<!--` in a script, a style or a text box is its text. */
function withoutComments(html: string): string {
  let out = "", at = 0;
  const open = /<!--|<(script|style|textarea|title)\b[^<>]*>/gi, closed = new Set<string>();
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const tag = m[1]?.toLowerCase() ?? "";
    // One left open once is not looked for again, so many of them stay one read of the page.
    if (closed.has(tag)) continue;
    const close = tag ? new RegExp(`</${tag}>`, "gi") : /-->/g;
    close.lastIndex = tag ? open.lastIndex : m.index + 2;
    if (!close.exec(html)) { closed.add(tag); continue; }
    open.lastIndex = close.lastIndex;
    if (tag) continue;
    out += html.slice(at, m.index) + " ".repeat(close.lastIndex - m.index);
    at = close.lastIndex;
  }
  return out + html.slice(at);
}

/**
 * `html` up to the end of its last `close` (a global regex). An element
 * pattern run on this can't rescan to the end of the page from each opening
 * tag of an element left open; such an element matches nothing either way.
 */
function closedPart(html: string, close: RegExp): string {
  let end = 0;
  for (const m of html.matchAll(close)) end = m.index + m[0].length;
  return html.slice(0, end);
}
const SCRIPT_CLOSE = /<\/script>/gi;
/** `html` with each closed script's code taken out, its tags kept. */
function withoutScriptCode(html: string): string {
  const closed = closedPart(html, SCRIPT_CLOSE);
  return closed.replace(/(<script\b[^<>]*>)[^]*?(<\/script>)/gi, "$1$2") + html.slice(closed.length);
}

const STYLE_CLOSE = /<\/style>/gi, COMMENT_CLOSE = /\*\//g;
/** A style's code without its comments. */
function withoutCssComments(css: string): string {
  const closed = closedPart(css, COMMENT_CLOSE);
  return closed.replace(/\/\*[^]*?\*\//g, " ") + css.slice(closed.length);
}
const CSS_URL = /url\(\s*("[^"]*"|'[^']*'|[^"'()\s][^()\s]*)\s*\)/gi;
const unquoted = (s: string) => s.replace(/^["']|["']$/g, "");
/** An attribute's value as the browser reads it, and back into one. */
const ENTITIES: Record<string, string> = { "&quot;": '"', "&#34;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'", "&amp;": "&" };
const unescaped = (value: string) => value.replace(/&(?:quot|#34|#39|#x27|apos|amp);/gi, (e) => ENTITIES[e.toLowerCase()]!);
const escaped = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** The addresses a page's own styles point at: in its style elements, and in the style attributes of its tags. */
function styleUrls(html: string): string[] {
  const css = [...closedPart(html, STYLE_CLOSE).matchAll(/<style\b[^<>]*>([\s\S]*?)<\/style>/gi)].map((m) => withoutCssComments(m[1]!));
  for (const [tag] of html.matchAll(/<[a-z][^<>]*/gi)) if (/url\(/i.test(tag)) css.push(unescaped(attribute(tag, "style")?.value ?? ""));
  return css.flatMap((c) => [...c.matchAll(CSS_URL), ...c.matchAll(/@import\s+("[^"]*"|'[^']*')/gi)].map((m) => unquoted(m[1]!)));
}

/** Checks one page's HTML: each list at most 20, without repeats. */
export function checkPage(page: string): PageCheck {
  const html = withoutComments(page), markup = withoutScriptCode(html);
  const found = (patterns: RegExp[]) => [...new Set([...inTags(html, LOAD_ATTR), ...patterns.flatMap((p) => [...html.matchAll(p)].map((m) => m[1]!))])].slice(0, 20);
  // A link (<a href>) is somewhere to go, not something loaded; a script's own text is checked for calls, not for links in its strings.
  return {
    loads: found(LOADS),
    calls: [...new Set([...html.matchAll(CALLS)].map((m) => m[1]!.replace(/\s+/g, " ").replace(/ ?\($/, "")))].slice(0, 20),
    // A tag in a script's string is code (a template), so local files are looked for outside scripts' code only.
    local: [...new Set([...inTags(markup, LOCAL_ATTR), ...styleUrls(markup)])]
      .filter((p) => p && !p.startsWith("#") && !p.startsWith("//") && !/^[a-z][\w+.-]*:/i.test(p) || p.startsWith("file:")).slice(0, 20),
  };
}

/** One line per finding, or that there is none. */
export function describeCheck(c: PageCheck): string {
  const lines = [
    ...(c.loads.length ? [`Loads from the network: ${c.loads.join(", ")}.`] : []),
    ...(c.calls.length ? [`Network calls in its code: ${c.calls.join(", ")}. Check they aren't needed offline.`] : []),
    ...(c.local.length ? [`Refers to local files one file can't carry: ${c.local.join(", ")}.`] : []),
  ];
  return lines.length ? lines.join("\n") : "Nothing loads from the network or from other files.";
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm",
};
const ext = (p: string) => posix.extname(p).slice(1).toLowerCase();
const LOADER: Record<string, Loader> = { js: "js", mjs: "js", cjs: "js", jsx: "jsx", ts: "ts", tsx: "tsx", css: "css", json: "json", glsl: "text", vert: "text", frag: "text", txt: "text" };
const remote = (s: string) => /^(?:[a-z][\w+.-]*:|\/\/)/i.test(s) && !s.startsWith("file:");

/** Reads a file as the thread may (its sandbox's read), by absolute path. */
export type ReadFile = (path: string) => Promise<Buffer>;

/** What bundling made: the page, what was inlined, and the import-map entries it used. */
export interface Bundled { html: string; inlined: string[] }

/**
 * One self-contained page from `entry` (an absolute path): its local scripts (module scripts bundled with their
 * imports, bare names resolved by the page's import map or the offline libraries), stylesheets (with their @imports
 * and url()s) and images, each read through `read`. An address is left as it is, for the check to report.
 */
export async function bundlePage(entry: string, read: ReadFile): Promise<Bundled> {
  const base = posix.dirname(entry);
  let page = (await read(entry)).toString("utf8");
  const inlined = new Set<string>();
  const importMap: Record<string, string> = {};
  const local = (ref: string, from = base) => posix.resolve(from, decodeURI(ref.split(/[?#]/)[0]!));
  const libsPlugin: Plugin = {
    name: "lyrica-files",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return { path: args.path, namespace: "file" };
        let spec = args.path;
        // A stylesheet's address is a path from the stylesheet, "./" or not; "#name" is something in the page itself.
        if (args.kind === "url-token" || args.kind === "import-rule") {
          return remote(spec) || spec.startsWith("#") ? { path: spec, external: true } : { path: local(spec, posix.dirname(args.importer)), namespace: "file" };
        }
        const mapped = importMap[spec] ?? Object.entries(importMap).find(([k]) => k.endsWith("/") && spec.startsWith(k));
        if (typeof mapped === "string") spec = mapped;
        else if (mapped) spec = mapped[1] + spec.slice(mapped[0].length);
        if (remote(spec)) return { path: spec, external: true };
        if (!spec.startsWith(".") && !spec.startsWith("/")) {
          const lib = LIBRARIES.find((l) => spec === l.name || ("addons" in l && spec.startsWith(l.addons.prefix)) || spec.startsWith(`${l.name}/`));
          if (!lib) return { errors: [{ text: `"${args.path}" isn't a file or one of the offline libraries (${LIBRARIES.map((l) => l.name).join(", ")})` }] };
          const rest = spec === lib.name ? lib.entry : "addons" in lib && spec.startsWith(lib.addons.prefix) ? lib.addons.dir + spec.slice(lib.addons.prefix.length) : spec.slice(lib.name.length + 1);
          return { path: posix.join(LIBS, lib.name, rest), namespace: "file" };
        }
        // The page's import map gives addresses from the page, whichever file imports the name.
        const from = mapped ? base : args.importer && args.namespace === "file" ? posix.dirname(args.importer) : args.resolveDir || base;
        return { path: local(spec, from), namespace: "file" };
      });
      b.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
        const contents = await read(args.path).catch((err: Error) => { throw new Error(`${args.path}: ${err.message}`); });
        inlined.add(args.path);
        const loader = LOADER[ext(args.path)] ?? (MIME[ext(args.path)] ? "dataurl" : undefined);
        if (!loader) return { errors: [{ text: `${args.path}: no way to inline a .${ext(args.path)} file` }] };
        return { contents, loader, resolveDir: posix.dirname(args.path) };
      });
    },
  };
  const bundle = async (input: { file: string } | { code: string; loader: Loader }, format: "esm" | undefined) => {
    const r = await build({
      ...("file" in input ? { entryPoints: [input.file] } : { stdin: { contents: input.code, loader: input.loader, resolveDir: base, sourcefile: entry } }),
      bundle: true, write: false, minify: true, legalComments: "none", format, target: "es2022", logLevel: "silent", plugins: [libsPlugin],
      loader: Object.fromEntries(Object.keys(MIME).map((e) => [`.${e}`, "dataurl" as const])),
    });
    return r.outputFiles[0]!.text.trim();
  };
  const style = (code: string) => code.replace(/<\/(style)/gi, "<\\/$1");
  const matches = (re: RegExp, outside = true, close?: RegExp) => {
    const html = withoutComments(page);
    const scripts = outside ? [...closedPart(html, SCRIPT_CLOSE).matchAll(/<script\b[^<>]*>[\s\S]*?<\/script>/gi)].map((m) => [m.index!, m.index! + m[0].length]) : [];
    return [...(close ? closedPart(html, close) : html).matchAll(re)].filter((m) => !scripts.some(([a, b]) => m.index! > a! && m.index! < b!));
  };
  /** Replaces each match outside a comment, awaited; with `outside`, never one inside a script, whose strings may hold tags. `close` ends an element `re` matches (see closedPart). */
  const replaceAsync = async (re: RegExp, fn: (m: RegExpExecArray) => Promise<string>, outside = true, close?: RegExp) => {
    const found = matches(re, outside, close);
    const done = await Promise.all(found.map((m) => fn(m as RegExpExecArray)));
    let out = "", at = 0;
    found.forEach((m, i) => { out += page.slice(at, m.index) + done[i]; at = m.index! + m[0].length; });
    page = out + page.slice(at);
  };
  await replaceAsync(/<script\b[^<>]*\btype\s*=\s*["']?importmap["']?[^<>]*>([\s\S]*?)<\/script>/gi, async (m) => {
    try { Object.assign(importMap, JSON.parse(m[1]!).imports ?? {}); return ""; } catch { return m[0]; }
  }, false, SCRIPT_CLOSE);
  // Inline styles that import or point at files, then stylesheets.
  await replaceAsync(/<style\b([^<>]*)>([\s\S]*?)<\/style>/gi, async (m) => (/@import|url\(/i.test(m[2]!)
    ? `<style${m[1]}>${style(await bundle({ code: m[2]!, loader: "css" }, undefined))}</style>` : m[0]), true, STYLE_CLOSE);
  await replaceAsync(/<link\b[^<>]*>/gi, async (m) => {
    const rel = attribute(m[0], "rel")?.value.toLowerCase() ?? "", at = attribute(m[0], "href"), href = at?.value;
    if (!at || href === undefined || remote(href)) return m[0];
    // An alternate one is off until picked, and a style element has no such state: it stays, for the check to name.
    if (rel.split(/\s+/).includes("alternate")) return m[0];
    const media = attribute(m[0], "media");
    if (rel.split(/\s+/).includes("stylesheet")) return `<style${media ? m[0].slice(media.from, media.to) : ""}>${style(await bundle({ file: local(href) }, undefined))}</style>`;
    if (rel.split(/\s+/).some((r) => r === "icon" || r === "apple-touch-icon") && MIME[ext(href)]) {
      return m[0].slice(0, at.at) + await dataUrl(local(href), read, inlined) + m[0].slice(at.at + href.length);
    }
    return m[0];
  });
  // Files that style attributes point at.
  await replaceAsync(/<[a-z][^<>]*>/gi, async (m) => {
    const found = /url\(/i.test(m[0]) ? attribute(m[0], "style") : undefined;
    if (!found) return m[0];
    const css = unescaped(found.value);
    let out = "", at = 0;
    for (const u of css.matchAll(CSS_URL)) {
      const url = unquoted(u[1]!);
      if (url.startsWith("#") || remote(url) || !MIME[ext(url.split(/[?#]/)[0]!)]) continue;
      out += `${css.slice(at, u.index)}url(${await dataUrl(local(url), read, inlined)})`;
      at = u.index + u[0].length;
    }
    if (!at) return m[0];
    const quoted = /["']/.test(m[0][found.at - 1]!), value = escaped(out + css.slice(at));
    return m[0].slice(0, found.at) + (quoted ? value : `"${value}"`) + m[0].slice(found.at + found.value.length);
  });
  // Images and media by their src or srcset (and a video's poster).
  await replaceAsync(/<(?:img|source|audio|video|input)\b[^<>]*>/gi, async (m) => {
    let tag = m[0];
    for (const name of ["src", "poster", "srcset"]) {
      const found = attribute(tag, name);
      if (!found) continue;
      const urls = name === "srcset" ? srcsetUrls(found.value) : [{ url: found.value, at: 0 }];
      // From the last, so the ones before keep their places.
      for (const { url, at } of urls.reverse()) {
        if (remote(url) || !MIME[ext(url.split(/[?#]/)[0]!)]) continue;
        const from = found.at + at;
        tag = tag.slice(0, from) + await dataUrl(local(url), read, inlined) + tag.slice(from + url.length);
      }
    }
    return tag;
  });
  // Scripts last, so nothing above looks into their code: a local file inlined (a module bundled with its imports),
  // an inline module with imports bundled. A classic script with defer runs after the page is parsed, which only one
  // with a src does: inlined, it goes to the end of the body, in the page's order. Module scripts wait for the page too,
  // so one after a module becomes a module that adds it as a classic script, which keeps its turn.
  const isModule = (open: string) => /\btype\s*=\s*["']?module/i.test(open);
  const isAsync = (open: string) => flag("async").test(bare(open));
  const firstModule = matches(/<script\b([^<>]*)>[\s\S]*?<\/script>/gi, false, SCRIPT_CLOSE).find((m) => isModule(m[1]!) && !isAsync(m[1]!))?.index ?? Infinity;
  const deferred: { at: number; tag: string }[] = [];
  await replaceAsync(/<script\b([^<>]*)>([\s\S]*?)<\/script>/gi, async (m) => {
    const open = m[1]!, body = m[2]!;
    const module = isModule(open);
    const at = attribute(open, "src"), src = at?.value;
    if (at && src !== undefined) {
      if (remote(src)) return m[0];
      const file = local(src);
      if (module) return `<script type="module">${script(await bundle({ file }, "esm"))}</script>`;
      const code = (await read(file)).toString("utf8");
      inlined.add(file);
      const tag = `<script${open.slice(0, at.from)}${open.slice(at.to)}>${script(code)}</script>`;
      if (!flag("defer").test(bare(open))) return tag;
      if (m.index > firstModule) return `<script type="module">{const s=document.createElement("script");s.textContent=${script(JSON.stringify(code))};document.head.append(s)}</script>`;
      deferred.push({ at: m.index, tag });
      return "";
    }
    if (module && /\bimport\b/.test(body)) return `<script type="module">${script(await bundle({ code: body, loader: "js" }, "esm"))}</script>`;
    return m[0];
  }, false, SCRIPT_CLOSE);
  if (deferred.length) {
    const end = matches(/<\/body>/gi).at(-1)?.index ?? page.length;
    page = page.slice(0, end) + deferred.sort((a, b) => a.at - b.at).map((d) => d.tag).join("\n") + page.slice(end);
  }
  return { html: page, inlined: [...inlined] };
}

/** A tag's attributes with their quoted values emptied, and a switch among them (`defer`), so a value that names one isn't it. */
const bare = (open: string) => open.replace(/"[^"]*"|'[^']*'/g, '""');
const flag = (name: string) => new RegExp(`\\s${name}(?=[\\s=/]|$)`, "i");

async function dataUrl(file: string, read: ReadFile, inlined: Set<string>): Promise<string> {
  const bytes = await read(file);
  inlined.add(file);
  return `data:${MIME[ext(file)]};base64,${bytes.toString("base64")}`;
}

/** Keep inline JavaScript from closing its HTML script element. */
export const script = (code: string): string => code.replace(/<\/(script)/gi, "<\\/$1");
