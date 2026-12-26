// One Camoucat per thread. The sandbox's node -e reads and writes JSON lines.
// Form approvals travel with a single action. Install the document gate before navigation.
const { basename, dirname } = require("node:path");
const { rmSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync, writeFileSync } = require("node:fs");
const [profile, markers] = process.argv.slice(1);
let CHECKS = [];
try { CHECKS = Object.entries(JSON.parse(markers)); } catch {}
let tab, frame, status, mayPost, heldPost;
const notes = [], numbers = new Map(), byNumber = new Map(), frames = new Map();
let seq = 0, refs = 0;
const LOAD_MS = 20_000, SETTLE_MS = 600;
/** Moves of the pointer, 50 ms apart, before a click that can't be seen to land is made by script. */
const POINTER_TRIES = 40;
// Anubis works out a proof of work in the page, a few seconds, and then loads the real page by itself.
const CHECK_MS = 30_000;
// Preserve even session cookies and a login just before a forced shutdown.
// Never read the old Chromium profile or its cookie snapshot.
const userData = `${profile}/camoucat`;
const COOKIES = `${userData}/lyrica-cookies.json`;
// Files the agent attaches are copied here by lyricad, and stay until the browser starts again, so a form sends them.
const ATTACH = `${profile}/attach`;
// A file a page offers is saved here under its download's id, then lyricad moves it into the thread's folder. One that grows
// past DOWNLOAD_BYTES, would leave the disk less free room than it keeps, or gets no data for STALL_MS is cancelled.
// An action waits up to DOWNLOAD_WAIT_MS for the downloads it started; one still going then is answered as going,
// goes on, and is answered again after a later action.
const DOWNLOADS_AT_ONCE = 5;
const DOWNLOADS = `${profile}/downloads`, DOWNLOAD_BYTES = 2_000_000_000, DOWNLOAD_WAIT_MS = 45_000, STALL_MS = 120_000;
/** Downloads not yet answered, by id: the site's name for the file, its state and size, when data last came, and when it ends. */
const downloads = new Map();
const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
/** The disk's free room and the room downloads leave it: a tenth of the disk, and at least 2 GB. */
function room() {
  try { const s = statfsSync(DOWNLOADS); return { free: s.bavail * s.bsize, keep: Math.max(2e9, (s.blocks * s.bsize) / 10) }; } catch { return undefined; }
}

// Playwright deletes its own files when the context closes. Hand a completed
// file to lyricad by renaming it on the same filesystem, before that happens.
const INCOMING = profile + "/incoming";
const lengths = new Map();
function watchResponse(response) {
  const size = Number(response.headers()["content-length"]);
  if (!size || !response.request().isNavigationRequest()) return;
  // Use a declared size only as an early warning. The live and final checks
  // below follow the actual transfer, including chunked and decoded bodies.
  const key = response.url();
  lengths.set(key, size);
  if (lengths.size > 100) lengths.delete(lengths.keys().next().value);
}

function checkSize(d) {
  const total = Math.max(d.bytes, d.total);
  if (total > DOWNLOAD_BYTES) return `it is over ${gb(DOWNLOAD_BYTES)}`;
  const r = room();
  if (!r) return "free disk space could not be checked";
  if (r.free - (total - d.bytes) < r.keep) return `the disk would have less than ${gb(r.keep)} free`;
  if (Date.now() - d.at > STALL_MS) return `no data came for ${STALL_MS / 1000} seconds`;
}

function track(download) {
  const id = require("node:crypto").randomUUID();
  const d = {
    name: download.suggestedFilename() || "download", state: "inProgress",
    bytes: 0, total: lengths.get(download.url()) ?? 0, at: Date.now(),
  };
  lengths.delete(download.url());
  downloads.set(id, d);
  d.done = receive(download, id, d);
}

async function receive(download, id, d) {
  // Pinned Playwright 1.65.1 exposes the local artifact here before path()
  // resolves. Never guess from directory order, URL or suggested filename.
  const path = download._artifact?._initializer?.absolutePath;
  let timer;
  const poll = () => {
    if (d.why) return;
    try {
      const bytes = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (bytes > d.bytes) { d.bytes = bytes; d.at = Date.now(); }
      d.why = checkSize(d);
    } catch { d.why = "the transfer could not be measured"; }
    if (d.why) void quiet(download.cancel());
  };
  try {
    if (typeof path !== "string" || dirname(path) !== INCOMING || !/^[a-f0-9-]{36}$/.test(basename(path))) d.why = "the transfer could not be tracked";
    if ([...downloads.values()].filter((x) => x.state === "inProgress" && !x.why).length > DOWNLOADS_AT_ONCE)
      d.why = `more than ${DOWNLOADS_AT_ONCE} were downloading at once`;
    if (d.why) { await download.cancel(); return; }
    poll();
    timer = setInterval(poll, 100);
    if (await download.path() !== path) throw new Error();
    poll();
    if (d.why) return;
    renameSync(path, `${DOWNLOADS}/${id}`);
    d.state = "completed";
  } catch { d.why ??= "the site stopped it"; }
  finally {
    clearInterval(timer);
    if (d.state !== "completed") {
      d.state = "failed";
      await quiet(download.delete());
    }
  }
}

// The page's side, in a world of its own, so the page's scripts can't reach or change it. Numbers are kept per
// element and never reused in a browser's life, so an old number can't come to mean something else on a new page.
// The world keeps its document's own number (`seq`), and answers it: an address that changes without a new document keeps it.
const PAGE = `((seq) => {
  if (globalThis.__ly) return globalThis.__ly.seq;
  const S = { n: 0, ids: new WeakMap(), els: new Map(), held: new WeakSet(), frames: [], over: false, overOn: null, onOver: (ev) => { if (ev.isTrusted) S.over = true; } };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "SVG", "CANVAS", "VIDEO", "AUDIO", "OBJECT", "EMBED"]);
  const ROLES = { button: "button", link: "link", checkbox: "checkbox", radio: "radio", tab: "tab", menuitem: "menu item", menuitemcheckbox: "checkbox", menuitemradio: "radio", option: "option", switch: "checkbox", combobox: "field", textbox: "field", searchbox: "field" };
  const clean = (s, max = 100) => { s = String(s ?? "").replace(/\\s+/g, " ").trim(); return s.length > max ? s.slice(0, max) + "…" : s; };
  const tag = (el) => el.tagName.toUpperCase();
  const shown = (el) => el.getAttribute("aria-hidden") !== "true" && (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : getComputedStyle(el).display !== "none");
  function kind(el, style) {
    const t = tag(el);
    if (t === "A" && el.hasAttribute("href")) return "link";
    if (t === "BUTTON" || t === "SUMMARY") return "button";
    if (t === "INPUT") {
      const ty = (el.getAttribute("type") || "text").toLowerCase();
      if (ty === "hidden") return null;
      if (["submit", "button", "reset", "image"].includes(ty)) return "button";
      if (ty === "checkbox" || ty === "radio") return ty;
      return ty === "password" ? "password field" : ty === "file" ? "file field" : "field";
    }
    if (t === "TEXTAREA") return "field";
    if (t === "SELECT") return "select";
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "field";
    const role = ROLES[el.getAttribute("role")];
    if (role) return role;
    // A thing a script made clickable: the outermost element the pointer changes over.
    if (el.hasAttribute("onclick") || (style.cursor === "pointer" && el.parentElement && getComputedStyle(el.parentElement).cursor !== "pointer")) return "button";
    return null;
  }
  const isField = (k) => k === "field" || k === "password field" || k === "file field" || k === "select" || k === "checkbox" || k === "radio";
  function name(el, k) {
    const label = el.getAttribute("aria-label") || el.labels?.[0]?.innerText || "";
    if (isField(k)) return clean(label || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "");
    return clean(label || el.innerText || el.value || el.getAttribute("title") || el.querySelector?.("img[alt]")?.alt || "");
  }
  const value = (el) => (el.type === "password" ? (el.value ? "•••" : "") : tag(el) === "SELECT" ? clean(el.selectedOptions[0]?.label) : "value" in el ? clean(el.value, 200) : clean(el.innerText, 200));
  function ref(el) {
    let id = S.ids.get(el);
    if (!id) { id = ++S.n; S.ids.set(el, id); S.els.set(id, new WeakRef(el)); }
    return id;
  }
  function line(el, k) {
    let s = "\\uE000" + ref(el) + "\\uE001 " + k + " " + JSON.stringify(name(el, k));
    if (k === "checkbox" || k === "radio") { if (el.checked || el.getAttribute("aria-checked") === "true") s += " (checked)"; }
    else if (k === "select") s += " = " + JSON.stringify(value(el)) + " (options: " + [...el.options].slice(0, 15).map((o) => clean(o.label, 40)).join(" | ") + (el.options.length > 15 ? " | …" : "") + ")";
    else if (k === "field" || k === "password field") s += " = " + JSON.stringify(value(el));
    else if (k === "file field") s += " = " + JSON.stringify([...el.files].map((f) => f.name).join(", "));
    if (el.disabled || el.getAttribute("aria-disabled") === "true") s += " (disabled)";
    return s;
  }
  function snap() {
    S.frames = [];
    const out = [];
    let cur = "";
    const flush = () => { cur = cur.replace(/\\s+/g, " ").trim(); if (cur) out.push(cur); cur = ""; };
    const walk = (node, quietText) => {
      if (node.nodeType === 3) { if (!quietText) cur += node.nodeValue; return; }
      if (node.nodeType !== 1) return;
      const el = node, t = tag(el);
      if (SKIP.has(t) || !shown(el)) return;
      if (t === "BR") return flush();
      // A frame is marked where it stands; the driver puts its page there. One too small to see is left out.
      if (t === "IFRAME" || t === "FRAME") {
        flush();
        if (el.clientWidth < 2 || el.clientHeight < 2) return;
        S.frames.push(el);
        out.push("\\uE002" + (S.frames.length - 1) + "\\uE003" + clean(el.getAttribute("title") || el.src || "", 120) + "\\uE002");
        return;
      }
      if (t === "IMG") { const alt = clean(el.alt); if (alt && !quietText) cur += " [image: " + alt + "] "; return; }
      const style = getComputedStyle(el);
      const k = kind(el, style);
      if (k) { flush(); out.push(line(el, k)); return; }
      const block = !style.display.startsWith("inline") && style.display !== "contents";
      if (block) flush();
      if (/^H[1-6]$/.test(t)) cur += "#".repeat(Number(t[1])) + " ";
      else if (t === "LI") cur += "- ";
      // A label's words are its control's name already.
      const quietHere = quietText || (t === "LABEL" && !!el.control);
      const kids = t === "SLOT" && el.assignedNodes().length ? el.assignedNodes() : (el.shadowRoot ?? el).childNodes;
      for (const c of kids) walk(c, quietHere);
      if (style.display === "table-cell") cur += " | ";
      if (block) flush();
    };
    if (document.body) walk(document.body, false);
    flush();
    return { url: location.href, title: clean(document.title, 200), text: out.join("\\n"), seq };
  }
  const find = (n) => { const el = S.els.get(n)?.deref(); return el && el.isConnected ? el : null; };
  // One tab: a form that would answer in another, by its own target, its button's or the page's base, answers here.
  const stay = (form) => { form.setAttribute("target", "_self"); for (const e of form.elements) e.removeAttribute("formtarget"); };
  /** Whether a frame of this tab has this name: a target naming none opens a new tab. Another site's page above can't be looked through, so it may. */
  const framed = (name) => {
    const has = (w) => w.name === name || [...w.document.querySelectorAll("iframe, frame, object")].some((f) => f.name === name || (f.contentDocument && has(f.contentWindow)));
    try { return has(top); } catch { return true; }
  };
  const opens = (el, attr) => {
    const target = el.getAttribute(attr) ?? "";
    return /^_blank$/i.test(target) || (!!target && !/^_(self|parent|top)$/i.test(target) && !framed(target));
  };
  /** The same for every form of the page that would open a new tab, before the user's own click or key. */
  const stayAll = () => {
    const base = document.querySelector("base[target]");
    for (const form of document.forms) {
      if ((form.hasAttribute("target") ? opens(form, "target") : base && opens(base, "target")) || [...form.elements].some((e) => opens(e, "formtarget"))) stay(form);
    }
  };
  /** Where to click it, or that a synthetic click was made because something covers it. */
  function point(n) {
    const el = find(n);
    if (!el) return { gone: true };
    if (el.disabled) return { fail: "it is disabled" };
    const link = el.closest("a[target]"), form = el.form ?? el.closest("form");
    if (link) link.target = "_self";
    if (form) stay(form);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    let top = document.elementFromPoint(x, y);
    while (top?.shadowRoot?.elementFromPoint(x, y) && top.shadowRoot.elementFromPoint(x, y) !== top) top = top.shadowRoot.elementFromPoint(x, y);
    const hit = top && (el.contains(top) || top.contains(el) || el.getRootNode().host?.contains?.(top) || (el.labels && [...el.labels].some((l) => l.contains(top))));
    if (!r.width || !r.height || !hit) { el.click(); return { clicked: true }; }
    // Whether the pointer has reached it: the browser finds a frame from another site by where it last drew it, which
    // can lag a scroll, so a press is sent only once a move is seen to land here.
    S.over = false;
    if (S.overOn !== el) { S.overOn?.removeEventListener("mousemove", S.onOver, true); S.overOn = el; el.addEventListener("mousemove", S.onOver, true); }
    return { x, y };
  }
  /** "over" once the pointer's move has landed on the thing being clicked; at the last try, a click by script instead. */
  const over = (last) => S.over ? "over" : last && S.overOn ? (S.overOn.click(), "clicked") : "";
  /** Ready to type into: focused, with what it holds selected so the new text replaces it. */
  function focus(n) {
    const el = find(n);
    if (!el) return { gone: true };
    const k = kind(el, getComputedStyle(el));
    if (k !== "field" && k !== "password field") return { fail: "it isn't a field to type into" };
    if (el.disabled || el.readOnly) return { fail: "it can't be changed" };
    if (el.form) stay(el.form);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    el.focus();
    if (typeof el.select === "function") { try { el.select(); } catch {} }
    else { const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
    return { empty: !("value" in el ? el.value : el.innerText) };
  }
  function pick(n, text) {
    const el = find(n);
    if (!el) return { gone: true };
    if (tag(el) !== "SELECT") return { fail: "it isn't a select" };
    if (el.disabled) return { fail: "it is disabled" };
    const want = String(text).trim().toLowerCase(), options = [...el.options];
    const o = options.find((x) => x.label.trim().toLowerCase() === want) ?? options.find((x) => x.value.toLowerCase() === want) ?? options.find((x) => x.label.toLowerCase().includes(want));
    if (!o) return { fail: "it has no option " + JSON.stringify(text) };
    o.selected = true;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return {};
  }
  /** The form this action would send, or null: a click on a submit control, or Enter in a form's field once it holds the text typed first. */
  function sends(n, how, text) {
    const el = find(n);
    if (!el) return null;
    let form, by;
    if (how === "click") {
      by = el.closest("button, input");
      const ty = (by?.getAttribute("type") || "").toLowerCase();
      const submits = by && (tag(by) === "BUTTON" ? ty === "" || ty === "submit" : ty === "submit" || ty === "image");
      form = submits ? by.form : null;
    } else if (tag(el) === "INPUT") form = el.form;
    // A page load this element posted before without a go-ahead: it asks from then on.
    if (!form) return S.held.has(el) ? { site: location.host, to: location.host, method: "POST", button: name(el, "button"), fields: [] } : null;
    const method = (by?.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase();
    if (method === "dialog") return null;
    const all = [...form.elements];
    const heavy = all.some((e) => e.type === "password" || e.type === "file" || tag(e) === "TEXTAREA");
    const search = form.getAttribute("role") === "search" || !!form.closest("[role=search]") || all.some((e) => e.type === "search");
    // A form that only looks something up: sent in the address, to a stated place or as a search.
    if (method === "get" && !heavy && !S.held.has(el) && (form.hasAttribute("action") || search)) return null;
    // A posted form that is one plain text box and nothing else to fill in (the owner, 2026-11-11): many searches
    // are one. It goes without asking, and its post is let through.
    const filled = all.filter((e) => { const k = kind(e, getComputedStyle(e)); return k && k !== "button"; });
    const box = filled.length === 1 && tag(filled[0]) === "INPUT" && ["", "text", "search"].includes((filled[0].getAttribute("type") || "").toLowerCase());
    // Not one that says it deletes or removes, in its buttons, its box's name, where it goes or a hidden
    // _method (the owner, 2026-11-11): a "type DELETE to confirm" box is one text box too.
    const says = () => [by?.getAttribute("formaction"), form.getAttribute("action"), name(filled[0], "field"), ...all.map((e) => {
      const k = kind(e, getComputedStyle(e));
      return k === "button" ? name(e, k) : e.type === "hidden" && e.name === "_method" ? e.value : "";
    })].join(" ");
    if (method === "post" && box && !S.held.has(el) && !/delet|remov/i.test(says())) return { free: true };
    const fields = [];
    for (const e of all) {
      const k = kind(e, getComputedStyle(e));
      if (!k || k === "button" || e.disabled) continue;
      if ((k === "checkbox" || k === "radio") && !e.checked) continue;
      // A file field shows the names of the files it holds.
      const v = k === "checkbox" || k === "radio" ? "yes" : k === "file field" ? [...e.files].map((f) => f.name).join(", ")
        : e === el && text !== undefined ? (e.type === "password" ? text && "•••" : clean(text, 200)) : value(e);
      if (v || k === "password field") fields.push({ name: name(e, k).replace(/\\s*[:：]$/, "") || k, value: v });
    }
    let to = location.host;
    try { to = new URL(by?.getAttribute("formaction") || form.getAttribute("action") || location.href, location.href).host; } catch {}
    return { site: location.host, to, method: method.toUpperCase(), button: by ? name(by, "button") : "", fields: fields.slice(0, 40) };
  }
  const hold = (n) => { const el = find(n); if (el) S.held.add(el); };
  /** A numbered thing in words, for a card that asks about an action on it. */
  /** A file field by number, for the driver to set its files, or why not. */
  const fileField = (n) => { const el = find(n); if (!el) return "gone"; return tag(el) === "INPUT" && el.type === "file" ? (el.disabled ? "disabled" : el) : "not a file field"; };
  const what = (n) => { const el = find(n); const k = el && kind(el, getComputedStyle(el)); return { site: location.host, what: k ? k + " " + JSON.stringify(name(el, k)) : "" }; };
  /** Which marked frame an element is, -1 if none. */
  const frameIndex = (el) => S.frames.indexOf(el);
  /** Where a frame's page starts on screen, inside its border and padding. */
  const box = (el) => { const r = el.getBoundingClientRect(), st = getComputedStyle(el); return { x: r.left + el.clientLeft + parseFloat(st.paddingLeft), y: r.top + el.clientTop + parseFloat(st.paddingTop) }; };
  globalThis.__ly = { seq, stayAll, snap, point, over, focus, pick, sends, hold, what, frameIndex, box, fileField };
  return seq;
})`;

// Camoucat evaluates in an isolated world. A fresh document gets fresh
// numbers. Never retry an action in the document that replaced its target.
async function inFrame(id, expression) {
  if (id.isDetached()) throw new Error("the frame is gone");
  if (!frames.has(id)) {
    frames.set(id, await id.evaluate(`${PAGE}(${++seq})`));
  }
  return id.evaluate(expression);
}
const page = (expression) => inFrame(frame, expression);
async function onOwner(id, fn) {
  const owner = await id.frameElement();
  try { return await owner.evaluate(fn); }
  finally { await owner.dispose(); }
}

/** Where a frame's page starts in the page's own coordinates, which is where a mouse event is sent. */
async function offset(id) {
  if (id === frame) return { x: 0, y: 0 };
  const own = await onOwner(id, (el) => __ly.box(el));
  const up = await offset(id.parentFrame());
  return { x: up.x + own.x, y: up.y + own.y };
}

/** Scrolls a frame into view in each frame around it, outermost first. */
async function reveal(id) {
  if (id === frame) return;
  await reveal(id.parentFrame());
  await onOwner(id, (el) => el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }));
}

/** Our number for an element's own number in a frame's document. */
function number(id, seq, local) {
  const key = `${seq}:${local}`;
  if (!numbers.has(key)) { numbers.set(key, ++refs); byNumber.set(refs, { id, seq, local }); }
  return numbers.get(key);
}
/** The frame and its own number for one of ours, or null when that page has changed since. */
async function element(n) {
  const e = byNumber.get(Number(n));
  // The frame went somewhere: only its own world knows whether that was a new document.
  if (e && !frames.has(e.id)) await quiet(inFrame(e.id, "0"));
  return e && frames.get(e.id) === e.seq ? e : null;
}
/** Runs a call on one of our numbers in its frame's world; undefined when it is gone. */
const onElement = async (n, call) => { const e = await element(n); return e ? inFrame(e.id, call(e.local)) : undefined; };
/** The form an action on one of our numbers would send, if any. */
const formOf = (n, how, text) => onElement(n, (local) => `__ly.sends(${local}, ${JSON.stringify(how)}, ${JSON.stringify(text)})`);

/** Waits for what an action set off: a page load if one began, then a moment for the page to fill itself in. */
async function settle() {
  await sleep(400);
  await quiet(tab.waitForLoadState());
  await sleep(SETTLE_MS);
  await passCheck();
}

/** An Anubis check page goes on to the real page by itself: wait for that, so the agent reads the page and not the check. */
async function passCheck() {
  for (const end = Date.now() + CHECK_MS; Date.now() < end; await sleep(500)) {
    const checking = await page(`!!document.getElementById("anubis_challenge")`).catch(() => true);
    if (!checking) return;
  }
}

/** Frames read inside one another at most this deep, and this many in one page. */
const FRAME_DEPTH = 3, FRAME_COUNT = 20;

/** A frame's page as text, our numbers on it, with each frame it shows read in where it stands. */
async function frameText(id, depth, count) {
  const s = await inFrame(id, "__ly.snap()");
  let text = s.text.replace(/\uE000(\d+)\uE001/g, (_, n) => `[${number(id, s.seq, Number(n))}]`);
  const kids = new Map();
  for (const kid of id.childFrames()) {
    const i = await onOwner(kid, (el) => __ly.frameIndex(el)).catch(() => -1);
    if (i >= 0) kids.set(i, kid);
  }
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(/\uE002(\d+)\uE003([^\uE002]*)\uE002/g)) {
    parts.push(text.slice(at, m.index));
    at = m.index + m[0].length;
    const kid = kids.get(Number(m[1]));
    let inner;
    if (kid && depth < FRAME_DEPTH && count.n < FRAME_COUNT) {
      count.n++;
      inner = await frameText(kid, depth + 1, count).catch(() => undefined);
    }
    if (!inner) { parts.push(`[a frame, not read: ${m[2]}]`); continue; }
    let host = inner.url;
    try { host = new URL(inner.url).host || inner.url; } catch {}
    parts.push(`[frame from ${host}]\n${inner.text || "(no text)"}\n[end of frame]`);
  }
  parts.push(text.slice(at));
  return { url: s.url, title: s.title, text: parts.join("") };
}

/** The opened page's HTTP status and which bot check it is, if one (web.ts BOT_MARKERS): only counted, never shown. */
const seen = () => page(`(() => { const h = document.documentElement.outerHTML.slice(0, 512000); return { check: (${JSON.stringify(CHECKS)}).find(([, m]) => m.some((x) => h.includes(x)))?.[0] }; })()`).catch(() => ({}));

async function snapshot() {
  const s = await frameText(frame, 0, { n: 0 });
  return { url: s.url, title: s.title, text: s.text, notes: notes.splice(0) };
}

const GONE = "That number isn't on the page any more. Here is the page as it is now.";

// Keep just the most recent frame. The user polls at their connection's pace. A frame
// and its input never enter snapshot(), notes, the thread event stream or the model.
let live, postId = 0;
function origin() {
  const url = URL.parse(tab.url());
  return url && ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
}
function decision(allow) {
  const pending = live?.pending;
  if (!pending) return;
  live.pending = undefined;
  pending.resolve(allow);
}
async function stopView() {
  if (!live) return;
  decision(false);
  const { down, restore } = live;
  live = undefined;
  if (down) await tab.mouse.up();
  await tab.screencast.stop();
  if (restore) await tab.setViewportSize(restore);
}
async function view({ events, size }) {
  if (!live) {
    const session = live = {};
    // Lay out the same document for a narrow drawer. Keep this size while
    // the phone keyboard comes and goes, then restore the agent's viewport.
    if (size) {
      session.restore = tab.viewportSize() ?? await page("({width:innerWidth,height:innerHeight})");
      await tab.setViewportSize(size);
    }
    // Playwright's default 800 px image makes small type unreadable when zoomed on a phone.
    await tab.screencast.start({ size: size ?? { width: 1920, height: 1200 }, fps: 10, quality: 75, onFrame: ({ data, viewportWidth, viewportHeight }) => {
      if (live === session) session.frame = { data, width: viewportWidth, height: viewportHeight, origin: origin() };
    } });
  }
  for (const e of events) {
    if (e.kind === "form") {
      if (e.id === live.pending?.post.id) decision(e.allow);
      continue;
    }
    // Do not send queued typing or a click to a different site after a redirect.
    if (live.pending || !live.shown || live.shown !== origin()) continue;
    if (e.kind === "click" || e.kind === "down" || e.kind === "key") for (const f of tab.frames()) await quiet(inFrame(f, "__ly.stayAll()"));
    if (e.kind === "text") await tab.keyboard.insertText(e.text);
    else if (e.kind === "key") await tab.keyboard.press(e.key);
    else {
      await tab.mouse.move(e.x, e.y);
      if (e.kind === "wheel") await tab.mouse.wheel(e.dx, e.dy);
      if (e.kind === "click" || e.kind === "down") { await tab.mouse.down(); live.down = true; }
      if (e.kind === "click" || e.kind === "up") { await tab.mouse.up(); live.down = false; }
    }
  }
  const shot = live.frame;
  const frame = { origin: origin(), post: live.pending?.post };
  if (!frame.origin) throw new Error("No website open");
  if (shot && shot.origin === frame.origin) {
    live.shown = frame.origin;
    Object.assign(frame, { image: shot.data.toString("base64"), width: shot.width, height: shot.height });
  }
  return { frame };
}

const ops = {
  site: () => origin() ? { frame: { origin: origin() } } : { fail: "Open a website first." },
  view,
  async release() { await stopView(); return { frame: { origin: origin() } }; },
  async open({ url }) {
    status = 0;
    const before = downloads.size;
    try { await tab.goto(url); }
    catch (err) {
      // A download stops navigation. Firefox reports its event separately.
      if (downloads.size === before) await sleep(500);
      if (downloads.size > before) return snapshot();
      if (err.name !== "TimeoutError") return { fail: "the page could not be opened" };
    }
    await sleep(SETTLE_MS);
    await passCheck();
    return { ...(await snapshot()), ...(await seen()), status };
  },
  read: () => snapshot(),
  async sends({ action, ref, submit, text }) {
    const how = action === "click" ? "click" : action === "type" && submit ? "enter" : undefined;
    const form = how ? await formOf(ref, how, text) : null;
    return { sends: form?.free ? null : form ?? null, ...((await onElement(ref, (n) => `__ly.what(${n})`)) ?? (await page("({ site: location.host, what: '' })"))) };
  },
  async click({ ref, approved }) {
    return acting(ref, "click", approved, async () => {
      const e = await element(ref);
      if (!e) return { gone: true };
      // A thing in a frame: the frame into view first, then the thing in it, and the click where both put it.
      await reveal(e.id);
      const at = await inFrame(e.id, `__ly.point(${e.local})`);
      if (at.gone || at.fail) return at;
      if (at.clicked) return {};
      const o = await offset(e.id);
      const x = at.x + o.x, y = at.y + o.y;
      // Moved there until the move lands on it, so the press can't go to whatever stood there before a scroll.
      let seen = "";
      for (let i = 0; i <= POINTER_TRIES && !seen; i++) {
        if (i) await sleep(50);
        await tab.mouse.move(x, y);
        seen = await inFrame(e.id, `__ly.over(${i === POINTER_TRIES})`);
      }
      if (seen === "clicked") return {};
      // Its frame went to another page meanwhile: what it was is gone.
      if (!seen) return await element(ref) ? { fail: "the pointer couldn't reach it" } : { gone: true };
      if (!await element(ref)) return { gone: true };
      await tab.mouse.click(x, y);
      return {};
    });
  },
  async type({ ref, text, submit, approved }) {
    return acting(ref, submit ? "enter" : undefined, approved, async () => {
      const e = await element(ref);
      if (!e) return { gone: true };
      await reveal(e.id);
      const f = await inFrame(e.id, `__ly.focus(${e.local})`);
      if (f.gone || f.fail) return f;
      if (text) await tab.keyboard.insertText(String(text));
      else if (!f.empty) await tab.keyboard.press("Delete");
      if (submit) await tab.keyboard.press("Enter");
      return {};
    }, text);
  },
  async select({ ref, text }) {
    return acting(ref, undefined, false, async () => (await onElement(ref, (n) => `__ly.pick(${n}, ${JSON.stringify(String(text ?? ""))})`)) ?? { gone: true });
  },
  async attach({ ref, file }) {
    return acting(ref, undefined, false, async () => {
      const e = await element(ref);
      if (!e) return { gone: true };
      const handle = await e.id.evaluateHandle(`__ly.fileField(${e.local})`);
      try {
        const field = handle.asElement();
        if (!field) {
          const reason = await handle.jsonValue();
          return reason === "gone" ? { gone: true } : { fail: `it is ${reason}` };
        }
        await field.setInputFiles(String(file));
      } finally { await handle.dispose(); }
      return {};
    });
  },
  async scroll({ direction }) {
    await page(`window.scrollBy(0, ${direction === "up" ? -1 : 1} * innerHeight * 0.85)`);
    await sleep(SETTLE_MS);
    return snapshot();
  },
  async back() {
    const before = tab.url();
    const result = await tab.goBack();
    if (!result && tab.url() === before) return { fail: "there is no earlier page" };
    await sleep(SETTLE_MS);
    return snapshot();
  },
  async screenshot() {
    const shot = await tab.screenshot({ type: "jpeg", quality: 70 });
    const s = await page("({ url: location.href, title: document.title })");
    return { url: s.url, title: s.title, image: shot.toString("base64") };
  },
};

/** Only what `finishDownloads` answers: lyricad's look before it would close an idle browser. */
ops.downloads = async () => ({});

/**
 * Waits a while for the downloads this action started, and answers each one not yet ended: saved (its id and
 * size), still going (its size so far), or why not.
 */
async function finishDownloads() {
  if (!downloads.size) return [];
  const all = [...downloads];
  await Promise.race([Promise.all(all.filter(([, d]) => !d.told).map(([, d]) => d.done)), sleep(DOWNLOAD_WAIT_MS)]);
  const out = [];
  for (const [guid, d] of all) {
    if (d.state === "inProgress" && !d.why) { d.told = true; out.push({ name: d.name, bytes: d.bytes, going: true }); continue; }
    downloads.delete(guid);
    if (d.state === "completed" && !d.why) { out.push({ file: guid, name: d.name, bytes: d.bytes }); continue; }
    rmSync(`${DOWNLOADS}/${guid}`, { force: true });
    out.push({ name: d.name, fail: d.why ?? "the site stopped it" });
  }
  return out;
}

/**
 * One action on a numbered thing: refused without a go-ahead when it would send a form, or when `approved`, the form
 * the user said yes to, isn't what it would send now. A post it sets off without a go-ahead is stopped.
 */
async function acting(ref, how, approved, run, text) {
  const e = await element(ref);
  if (!e) return { ...(await snapshot()), fail: GONE };
  const form = how ? await formOf(ref, how, text) ?? null : null;
  if (approved ? JSON.stringify(form) !== JSON.stringify(approved) : form && !form.free) return { unapproved: true, changed: !!approved };
  mayPost = approved || form?.free ? e.id : undefined;
  heldPost = undefined;
  try {
    const r = await run();
    if (r.fail) return { fail: r.fail };
    if (r.gone) return { ...(await snapshot()), fail: GONE };
    await settle();
  } finally { mayPost = undefined; }
  if (heldPost?.apart) notes.push(`The page tried to send a form to ${heldPost.to} in a new tab, which this browser can't do. Nothing was sent.`);
  else if (heldPost) {
    await onElement(ref, (n) => `__ly.hold(${n})`).catch(() => {});
    notes.push(`The page tried to send a form to ${heldPost.to}. That needs the user's go-ahead, so nothing was sent; the same action again asks them.`);
  }
  return snapshot();
}

async function intercept(route) {
  const r = route.request();
  if (!r.isNavigationRequest() || ["GET", "HEAD"].includes(r.method())) return route.continue();
  if (live) {
    // Hold only this exact navigation. Never copy the form data out of the browser.
    if (live.pending) return route.abort("aborted");
    const post = { id: ++postId, origin: new URL(r.url()).origin, method: r.method() };
    const yes = await new Promise((resolve) => { live.pending = { post, resolve }; });
    return yes ? route.continue() : route.abort("aborted");
  }
  // A new tab's first request has no frame yet, and Playwright throws.
  let from;
  try { from = r.frame(); } catch {}
  if (mayPost && mayPost === from) {
    mayPost = undefined;
    return route.continue();
  }
  heldPost = { to: URL.parse(r.url())?.host || "another page", apart: !from };
  return route.abort("aborted");
}

(async () => {
  // browseArgv holds an exclusive lock on this profile for the driver's lifetime.
  // Firefox persists imported relay roots. Discard only the certificate database
  // of our dedicated profile, even after an unclean exit, before importing this run's CA.
  mkdirSync(userData, { recursive: true });
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(userData + "/cert9.db" + suffix, { force: true });
  for (const dir of [DOWNLOADS, INCOMING, ATTACH]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(DOWNLOADS);
  mkdirSync(INCOMING);
  const context = await launch({
    persistent_context: true, user_data_dir: userData, downloadsPath: INCOMING,
    acceptDownloads: true, serviceWorkers: "block",
  });
  context.setDefaultTimeout(LOAD_MS);
  await context.route("**/*", intercept);
  tab = context.pages()[0] ?? await context.newPage();
  frame = tab.mainFrame();
  tab.on("framedetached", (id) => frames.delete(id));
  tab.on("framenavigated", (id) => frames.delete(id));
  tab.on("response", (response) => {
    watchResponse(response);
    const r = response.request();
    if (r.isNavigationRequest() && r.frame() === frame) status = response.status();
  });
  tab.on("download", track);
  context.on("dialog", (dialog) => {
    const type = dialog.type(), accept = type === "alert" || type === "beforeunload";
    if (type !== "beforeunload") notes.push(`The page showed a ${accept ? "message" : "question"} box, ${accept ? "closed" : "answered no"}: ${JSON.stringify(dialog.message().slice(0, 300))}`);
    void quiet(accept ? dialog.accept() : dialog.dismiss());
  });
  context.on("page", async (other) => {
    if (other === tab) return;
    const url = other.url();
    await quiet(other.close());
    if (/^https?:/.test(url)) {
      notes.push("A new tab opened. Its page is shown here instead.");
      await quiet(tab.goto(url));
    }
  });
  let closing = false;
  context.browser().once("disconnected", () => { if (!closing) process.exit(1); });
  try {
    const kept = JSON.parse(readFileSync(COOKIES, "utf8"));
    await context.clearCookies();
    await context.addCookies(kept);
  } catch {}
  const keepCookies = async () => {
    writeFileSync(`${COOKIES}.new`, JSON.stringify(await context.cookies()), { mode: 0o600 });
    renameSync(`${COOKIES}.new`, COOKIES);
  };
  const shut = async () => {
    closing = true;
    decision(false);
    await context.close();
    process.exit(0);
  };
  // Requests are answered one at a time, in order.
  let line = "", queue = Promise.resolve();
  const answer = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const handle = async (text) => {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m.op === "close") return shut();
    let r;
    try { r = ops[m.op] ? await ops[m.op](m) : { fail: `unknown op ${m.op}` }; }
    catch { r = { fail: "The browser could not finish that action." }; }
    if (!["sends", "site", "view", "release"].includes(m.op)) { const got = await finishDownloads(); if (got.length) r = { ...r, downloads: got }; }
    // Kept before the answer, so a browser killed right after an action has them.
    if (!["sends", "site", "view"].includes(m.op)) await quiet(keepCookies());
    answer({ id: m.id, ...r });
  };
  process.stdin.setEncoding("utf8").on("data", (d) => {
    line += d;
    let i;
    while ((i = line.indexOf("\n")) >= 0) { const text = line.slice(0, i); line = line.slice(i + 1); queue = queue.then(() => handle(text)); }
  });
  process.stdin.on("end", () => { queue = queue.then(shut); });
  answer({ ready: true });
})().catch(() => {
  process.stdout.write(JSON.stringify({ fail: "Camoucat could not start in the sandbox." }) + "\n", () => process.exit(1));
});
