import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BOT_MARKERS, Browser, BROWSE_CHANGED, BROWSE_MOVED, BROWSE_SCRIPT, BROWSE_UNAPPROVED, BROWSE_UNAPPROVED_FILE, browseFormText, browseFormWarning, renderArgv, renderedPage, type BrowserProcess } from "../src/index.ts";

// Exercise the actual Camoucat driver against a loopback site.
const SHOP = `<title>Shop</title><h1>Shop</h1><p>Welcome to the <a href="/two">second page</a>.</p>
<form action="/find"><input type="search" name="q" placeholder="Search"><button>Go</button></form>
<form method="post" action="/login"><label>Email: <input name="email"></label><label for="pw">Password</label><input id="pw" type="password" name="pw">
<select name="c" aria-label="Country"><option>Austria</option><option>Brazil</option></select><button type="submit">Sign in</button></form>
<form method="post" action="/ask"><input type="hidden" name="t" value="1"><input name="q" placeholder="Ask"><button>Send</button></form>
<form method="post" action="/ask"><input name="q" placeholder="Note"><input type="checkbox" name="keep" aria-label="Keep"><button>Save</button></form>
<form method="post" action="/ask"><input name="c" placeholder="Type the name to confirm"><button>Delete account</button></form>
<form method="post" action="/items/remove"><input name="c" placeholder="Which"><button>Confirm</button></form>
<form method="post" action="/ask"><input type="hidden" name="_method" value="delete"><input name="c" placeholder="Why"><button>Yes</button></form>
<div id="js" style="cursor:pointer">Poster</div><div style="display:none">hidden words</div>
<script>document.getElementById("js").addEventListener("click", () => { const f = document.createElement("form"); f.method = "post"; f.action = "/login"; document.body.append(f); f.submit(); });</script>`;

describe("the browse tool's browser", () => {
  let server: Server, site: string, dir: string;
  const posts: string[] = [];
  const browsers: Browser[] = [];
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "lyrica-browse-"));
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        res.setHeader("content-type", "text/html");
        if (req.method === "POST" && url.pathname === "/ask") { posts.push(body); return res.end("<title>Asked</title><p>Asked</p>"); }
        if (req.method === "POST") { posts.push(body); res.setHeader("set-cookie", ["sid=abc; Max-Age=9999", "visit=now"]); return res.end("<title>In</title><p>Signed in</p>"); }
        if (url.pathname === "/find") return res.end(`<title>Results</title><p>Results for ${url.searchParams.get("q")}</p>`);
        // Anubis's check: a moment of work in the page, then the real page.
        if (url.pathname === "/checked") return res.end(`<title>Making sure</title><p>Checking your browser</p><script id="anubis_challenge" type="application/json">{}</script><script>setTimeout(() => { location.href = "/two"; }, 1500);</script>`);
        // A page with a frame from its own site and one from another (localhost), each with things to use.
        if (url.pathname === "/framed") return res.end(`<title>Framed</title><p>Outside words</p><iframe title="Same" src="/inner?n=same" width="500" height="300"></iframe><p>Between</p><iframe title="Other" src="${site.replace("127.0.0.1", "localhost")}/inner?n=other" width="500" height="300"></iframe><iframe src="/inner?n=tiny" width="1" height="1"></iframe>`);
        if (url.pathname === "/inner") return res.end(`<title>Inner</title><p>Inside ${url.searchParams.get("n")}</p><label><input type="checkbox" name="h"> I am human</label>
<form method="post" action="/ask"><input name="a" placeholder="First"><input name="b" placeholder="Second"><button>Send it</button></form>
<div id="p" style="cursor:pointer">Poster</div><script>document.getElementById("p").addEventListener("click", () => { const f = document.createElement("form"); f.method = "post"; f.action = "/ask"; document.body.append(f); f.submit(); });</script>`);
        if (url.pathname === "/report") { res.setHeader("content-type", "application/pdf"); res.setHeader("content-disposition", 'attachment; filename="report.pdf"'); return res.end("%PDF-1.4 a report"); }
        if (url.pathname === "/batch") return res.end(`<button onclick="for (const a of document.links) a.click()">All</button>${[0, 1, 2, 3, 4].map(i => `<a download href="/part?i=${i}">Save</a>`).join("")}`);
        if (url.pathname === "/part") {
          const n = Number(url.searchParams.get("i"));
          res.setHeader("content-disposition", 'attachment; filename="same.txt"');
          if (n === 1) res.setHeader("content-length", "2000000001");
          res.write(`${n}`);
          setTimeout(() => res.end("!"), (5 - n) * 250);
          return;
        }
        if (url.pathname === "/manual") return res.end(`<form action="/login" method="post" target="${url.searchParams.get("target") ?? "_blank"}"><input name="q" style="position:fixed;left:0;top:0;width:100px;height:40px"><input type="password" name="password"><button>Enter</button></form>`);
        if (url.pathname === "/thin") return res.end(`<main></main><script>document.querySelector("main").textContent = "Rendered for " + (document.cookie || "a visitor")</script>`);
        if (url.pathname === "/files") return res.end(`<title>Files</title><p><a href="/report">The report</a></p>`);
        if (url.pathname === "/upload") return res.end(`<title>Upload</title><form method="post" action="/ask" enctype="multipart/form-data"><label>Your file <input type="file" name="doc"></label><button>Upload it</button></form>`);
        if (url.pathname === "/popup") return res.end(`<button onclick="if (!confirm('Continue?')) window.open('/two')">Other window</button>`);
        if (url.pathname === "/agent") return res.end(`<title>Agent</title><p>${req.headers["user-agent"]}</p><p>${req.headers["sec-ch-ua"]}</p><p>${req.headers["accept-language"]}</p>`);
        if (url.pathname === "/blocked") { res.statusCode = 403; return res.end(`<title>Just a moment...</title><script>window._cf_chl_opt = {};</script>`); }
        if (url.pathname === "/tabs") return res.end(`<title>Tabs</title><form method="post" action="/ask" target="_blank"><input name="a" placeholder="First"><input name="b" placeholder="Second"><button>Send it</button></form>
<form method="post" action="/ask"><input name="c" placeholder="Third"><input name="d" placeholder="Fourth"><button formtarget="_blank">Buy</button></form>
<button onclick="const f = document.createElement('form'); f.method = 'post'; f.action = '/ask'; f.target = '_blank'; document.body.append(f); f.submit()">Made</button>`);
        if (url.pathname === "/moves") return res.end(`<title>Moves</title><form method="post" action="/ask"><input name="a" placeholder="First"><input name="b" placeholder="Second"><button>Send it</button></form><button onclick="history.pushState({}, '', '?step=2'); document.forms[0].b.value = 'other'">Next</button>`);
        if (url.pathname === "/two") return res.end(`<title>Two</title><p>Cookie: ${req.headers.cookie ?? "none"}</p>`);
        res.end(SHOP);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Pay the cold start once before timing individual actions.
    const first = browser("warm");
    await first.act("0", { action: "open", url: site });
    await first.close();
    browsers.length = 0;
  }, 120_000);
  afterEach(async () => { await Promise.all(browsers.splice(0).map((b) => b.close())); posts.length = 0; });
  afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

  const start = (profile: string, markers = "{}"): BrowserProcess =>
    spawn(process.execPath, ["-e", BROWSE_SCRIPT, join(dir, profile), markers], {
      stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, LYRICA_BROWSER_TMP: dir },
    });
  const browser = (profile: string, markers = "{}") => {
    const b = new Browser(async () => start(profile, markers));
    browsers.push(b);
    return b;
  };
  /** The number of the thing whose line holds `words`. */
  const ref = (text: string | undefined, words: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z ]+ "${words}`).exec(text ?? "")?.[1]);

  it("reads a page as text with a number on each thing to act on, and goes where a click leads", async () => {
    const b = browser("a");
    const page = await b.act("1", { action: "open", url: site });
    expect(page.title).toBe("Shop");
    expect(page.text).toContain("# Shop");
    expect(page.text).toMatch(/\[\d+\] link "second page"/);
    expect(page.text).toMatch(/\[\d+\] password field "Password" = ""/);
    expect(page.text).toMatch(/\[\d+\] select "Country" = "Austria" \(options: Austria \| Brazil\)/);
    expect(page.text).not.toContain("hidden words");
    const two = await b.act("2", { action: "click", ref: ref(page.text, "second page") });
    expect(two.url).toBe(`${site}/two`);
    // A number from the page before is gone, and never means something on this one.
    expect((await b.act("3", { action: "click", ref: ref(page.text, "Go") })).fail).toContain("isn't on the page any more");
    expect((await b.act("4", { action: "screenshot" })).image).toBeTruthy();
  }, 60_000);

  it.each(["_blank", "checkout"])("hands the live page to one user, gates a form for %s, then returns the same signed-in tab", async (target) => {
    const b = browser(`manual${target}`);
    await b.act("open", { action: "open", url: `${site}/manual?target=${target}` });
    await b.handover(async (origin, view) => {
      expect(origin).toBe(site);
      expect((await b.act("agent", { action: "read" })).fail).toBeTruthy();
      let shot = await view([], { width: 390, height: 640 });
      for (let i = 0; !shot.image && i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        shot = await view([]);
      }
      expect(shot.image?.startsWith("/9j/")).toBe(true);
      expect(shot).toMatchObject({ width: 390, height: 640 });
      await view([{ kind: "click", x: 20, y: 15 }, { kind: "text", text: "testing" }, { kind: "key", key: "Enter" }]);
      for (let i = 0; !shot.post && i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        shot = await view([]);
      }
      expect(shot.post?.origin).toBe(site);
      expect(posts).toHaveLength(0);
      await view([{ kind: "form", id: shot.post!.id, allow: true }]);
      await new Promise((resolve) => setTimeout(resolve, 600));
      return true;
    });
    expect(posts).toEqual(["q=testing&password="]);
    expect((await b.act("after", { action: "read" })).title).toBe("In");
    await b.handover(async (_origin, view) => { await view([]); return false; });
    expect(b.running).toBe(false);
  }, 60_000);

  it("uses Camoucat and reports the status and check of a refusing site", async () => {
    const b = browser("agent", JSON.stringify(BOT_MARKERS));
    const page = await b.act("1", { action: "open", url: `${site}/agent` });
    expect(page.text).toMatch(/Firefox\/\d+/);
    expect(page.status).toBe(200);
    expect(await b.act("2", { action: "open", url: `${site}/blocked` })).toMatchObject({ status: 403, check: "cloudflare" });
  }, 60_000);

  it("declines a question and shows the new window in the same tab", async () => {
    const b = browser("popup");
    const page = await b.act("1", { action: "open", url: `${site}/popup` });
    const r = await b.act("2", { action: "click", ref: ref(page.text, "Other window") });
    expect(r.notes?.join(" ")).toContain("answered no");
    expect(r.title).toBe("Two");
    expect((await b.act("3", { action: "read" })).url).toBe(`${site}/two`);
  }, 60_000);

  it("waits out an Anubis check and reads the page it leads to", async () => {
    const page = await browser("anubis").act("1", { action: "open", url: `${site}/checked` });
    expect(page.url).toBe(`${site}/two`);
    expect(page.text).not.toContain("Checking your browser");
  }, 60_000);

  it("reads the frames a page shows, from its own site or another, and uses what is in them under the same rules", async () => {
    const b = browser("frames");
    let page = await b.act("1", { action: "open", url: `${site}/framed` });
    const other = new URL(site.replace("127.0.0.1", "localhost")).host;
    // Each frame where it stands, from its site, with numbers like the page's own; one too small to see is left out.
    expect(page.text).toMatch(new RegExp(`Outside words\\n\\[frame from ${new URL(site).host.replace(/\./g, "\\.")}\\]\\nInside same\\n[\\s\\S]*\\[end of frame\\]\\nBetween\\n\\[frame from ${other}\\]\\nInside other\\n`));
    expect(page.text).not.toContain("Inside tiny");
    const boxes = [...page.text!.matchAll(/\[(\d+)\] checkbox "I am human"/g)].map((m) => Number(m[1]));
    expect(boxes.length).toBe(2);
    expect(new Set(boxes).size).toBe(2);

    // A click and typing reach a frame from another site.
    page = await b.act("2", { action: "click", ref: boxes[1] });
    expect(page.text).toMatch(new RegExp(`\\[${boxes[1]}\\] checkbox "I am human" \\(checked\\)`));
    const fields = [...page.text!.matchAll(/\[(\d+)\] field "First"/g)].map((m) => Number(m[1]));
    page = await b.act("3", { action: "type", ref: fields[1], text: "Ada" });
    expect(page.text).toContain('field "First" = "Ada"');

    // A form in a frame asks first, naming the frame's site; a post its script sets off is stopped there too.
    const sendIt = [...page.text!.matchAll(/\[(\d+)\] button "Send it"/g)].map((m) => Number(m[1]));
    const seen = await b.look({ action: "click", ref: sendIt[1] });
    expect(seen.form?.site).toBe(other);
    expect((await b.act("4", { action: "click", ref: sendIt[1] })).fail).toBe(BROWSE_UNAPPROVED);
    const posters = [...page.text!.matchAll(/\[(\d+)\] button "Poster"/g)].map((m) => Number(m[1]));
    for (const [i, poster] of posters.entries()) expect((await b.act(`5${i}`, { action: "click", ref: poster })).notes?.join(" ")).toContain("nothing was sent");
    expect(posts).toEqual([]);
    b.approve("6", seen.form);
    await b.act("6", { action: "click", ref: sendIt[1] });
    expect(posts).toEqual(["a=Ada&b="]);
  }, 90_000);

  it("stops only the oversized download among five with the same name", async () => {
    const saved: string[] = [];
    const b = new Browser(async () => start("batch"),
      undefined, undefined, async (file) => { saved.push(readFileSync(join(dir, "batch", "downloads", file), "utf8")); return file; });
    browsers.push(b);
    const page = await b.act("1", { action: "open", url: `${site}/batch` });
    const r = await b.act("2", { action: "click", ref: ref(page.text, "All") });
    expect(r.downloads?.filter(d => d.fail)).toEqual([{ name: "same.txt", fail: "it is over 2.0 GB" }]);
    expect(saved.sort()).toEqual(["0!", "2!", "3!", "4!"]);
  }, 60_000);

  it("saves a file a page offers, from a link or its address, and hands it on", async () => {
    const saved: [string, string][] = [];
    const b = new Browser(async () => start("dl"),
      undefined, undefined, async (file, name) => { saved.push([readFileSync(join(dir, "dl", "downloads", file), "utf8"), name]); return `/workspace/downloads/${name}`; });
    browsers.push(b);
    const page = await b.act("1", { action: "open", url: `${site}/files` });
    const got = await b.act("2", { action: "click", ref: ref(page.text, "The report") });
    expect(got.title).toBe("Files");
    expect(got.downloads).toEqual([{ name: "report.pdf", bytes: 17, path: "/workspace/downloads/report.pdf" }]);
    expect((await b.act("3", { action: "open", url: `${site}/report` })).downloads).toEqual([{ name: "report.pdf", bytes: 17, path: "/workspace/downloads/report.pdf" }]);
    expect(saved).toEqual([["%PDF-1.4 a report", "report.pdf"], ["%PDF-1.4 a report", "report.pdf"]]);
  }, 60_000);

  it("attaches a thread file to a file field only with the user's yes, and shows it on the form's card", async () => {
    const b = new Browser(async () => start("up"),
      undefined, undefined, undefined, async (path) => { const file = join(dir, "staged-notes.txt"); writeFileSync(file, `the notes from ${path}`); return file; });
    browsers.push(b);
    let page = await b.act("1", { action: "open", url: `${site}/upload` });
    const field = ref(page.text, "Your file");
    expect((await b.look({ action: "attach", ref: field, path: "notes.txt" })).words).toBe(`attach notes.txt to file field "Your file" on ${new URL(site).host}`);
    expect((await b.act("2", { action: "attach", ref: field, path: "notes.txt" })).fail).toBe(BROWSE_UNAPPROVED_FILE);
    b.approve("3");
    page = await b.act("3", { action: "attach", ref: field, path: "notes.txt" });
    expect(page.text).toContain('file field "Your file" = "staged-notes.txt"');
    const seen = await b.look({ action: "click", ref: ref(page.text, "Upload it") });
    expect(browseFormText(seen.form!)).toContain("Your file: staged-notes.txt");
    b.approve("4", seen.form);
    await b.act("4", { action: "click", ref: ref(page.text, "Upload it") });
    expect(posts.join("")).toContain("the notes from notes.txt");
  }, 60_000);

  it("searches without asking, and never sends a form without the user's yes for that call", async () => {
    const b = browser("b");
    let page = await b.act("1", { action: "open", url: site });
    const search = ref(page.text, "Search");
    expect((await b.look({ action: "type", ref: search, submit: true })).form).toBeUndefined();
    const found = await b.act("2", { action: "type", ref: search, text: "shoes", submit: true });
    expect(found.text).toContain("Results for shoes");

    page = await b.act("3", { action: "back" });
    await b.act("4", { action: "type", ref: ref(page.text, "Email"), text: "ada@example.com" });
    await b.act("5", { action: "select", ref: ref(page.text, "Country"), text: "Brazil" });
    page = await b.act("6", { action: "type", ref: ref(page.text, "Password"), text: "hunter2" });
    // The password is never read back, on the page or on the card.
    expect(page.text).toContain('password field "Password" = "•••"');
    expect(page.text).not.toContain("hunter2");
    const signIn = ref(page.text, "Sign in");
    const seen = await b.look({ action: "click", ref: signIn });
    expect(browseFormWarning(seen.form!)).toBe(`This sends a form on ${new URL(site).host}.`);
    expect(browseFormText(seen.form!)).toBe(`POST to ${new URL(site).host} (Sign in)\nEmail: ada@example.com\nPassword: •••\nCountry: Brazil`);

    // Without the gate's yes the driver refuses, whatever the caller meant.
    expect((await b.act("7", { action: "click", ref: signIn })).fail).toBe(BROWSE_UNAPPROVED);
    // A yes is for one call: another call's id doesn't carry it.
    b.approve("8", seen.form);
    expect((await b.act("9", { action: "click", ref: signIn })).fail).toBe(BROWSE_UNAPPROVED);
    expect(posts).toEqual([]);
    b.approve("10", seen.form);
    expect((await b.act("10", { action: "click", ref: signIn })).text).toContain("Signed in");
    expect(posts).toEqual(["email=ada%40example.com&pw=hunter2&c=Brazil"]);
  }, 90_000);

  it("sends a posted form that is one text box without asking, and asks for one with anything else to fill in or that deletes", async () => {
    const b = browser("f");
    let page = await b.act("1", { action: "open", url: site });
    const ask = ref(page.text, "Ask");
    expect((await b.look({ action: "type", ref: ask, submit: true })).form).toBeUndefined();
    expect((await b.act("2", { action: "type", ref: ask, text: "tea", submit: true })).text).toContain("Asked");
    expect(posts).toEqual(["t=1&q=tea"]);
    page = await b.act("3", { action: "back" });
    expect((await b.look({ action: "click", ref: ref(page.text, "Send") })).form).toBeUndefined();
    expect((await b.look({ action: "click", ref: ref(page.text, "Save") })).form).toBeTruthy();
    expect((await b.act("4", { action: "click", ref: ref(page.text, "Save") })).fail).toBe(BROWSE_UNAPPROVED);
    // One box, but it says it deletes or removes: in its button, where it goes, or a hidden _method.
    for (const button of ["Delete account", "Confirm", "Yes"]) expect((await b.look({ action: "click", ref: ref(page.text, button) })).form).toBeTruthy();
    expect((await b.look({ action: "type", ref: ref(page.text, "Type the name to confirm"), submit: true })).form).toBeTruthy();
    expect((await b.act("5", { action: "click", ref: ref(page.text, "Delete account") })).fail).toBe(BROWSE_UNAPPROVED);
    expect(posts.length).toBe(1);
  }, 60_000);

  it("stops a post a page's script sets off, keeps the page, and asks for the same click from then on", async () => {
    const b = browser("c");
    const page = await b.act("1", { action: "open", url: site });
    const poster = ref(page.text, "Poster");
    expect((await b.look({ action: "click", ref: poster })).form).toBeUndefined();
    const held = await b.act("2", { action: "click", ref: poster });
    expect(posts).toEqual([]);
    expect(held.title).toBe("Shop");
    expect(held.notes?.join(" ")).toContain("nothing was sent");
    const { form } = await b.look({ action: "click", ref: poster });
    expect(form).toBeTruthy();
    b.approve("3", form);
    expect((await b.act("3", { action: "click", ref: poster })).text).toContain("Signed in");
    expect(posts.length).toBe(1);
  }, 60_000);

  it("sends an approved form that opens a new tab in the same tab, and says so when it can't", async () => {
    const b = browser("tabs");
    const open = async (id: string) => (await b.act(id, { action: "open", url: `${site}/tabs` })).text;
    let text = await open("1");
    // The card shows the text the same call types.
    const typed = { action: "type", ref: ref(text, "Second"), text: "two", submit: true } as const;
    let { form } = await b.look(typed);
    expect(form?.fields).toEqual([{ name: "Second", value: "two" }]);
    b.approve("2", form);
    expect((await b.act("2", typed)).title).toBe("Asked");
    text = await open("3");
    const buy = { action: "click", ref: ref(text, "Buy") } as const;
    ({ form } = await b.look(buy));
    b.approve("4", form);
    expect((await b.act("4", buy)).title).toBe("Asked");
    expect(posts).toEqual(["a=&b=two", "c=&d="]);
    text = await open("5");
    const made = await b.act("6", { action: "click", ref: ref(text, "Made") });
    expect(made.title).toBe("Tabs");
    expect(made.notes?.join(" ")).toContain("in a new tab, which this browser can't do. Nothing was sent.");
    expect(posts).toHaveLength(2);
  }, 60_000);

  it("keeps the numbers when only the address changes, and sends no form that differs from the one approved", async () => {
    const b = browser("moves");
    const { text } = await b.act("1", { action: "open", url: `${site}/moves` });
    const send = { action: "click", ref: ref(text, "Send it") } as const;
    const before = await b.look(send);
    const moved = await b.act("2", { action: "click", ref: ref(text, "Next") });
    expect(moved.url).toBe(`${site}/moves?step=2`);
    expect(ref(moved.text, "Send it")).toBe(send.ref);
    b.approve("3", before.form);
    expect((await b.act("3", send)).fail).toBe(BROWSE_CHANGED);
    expect(posts).toEqual([]);
    b.approve("4", (await b.look(send)).form);
    expect((await b.act("4", send)).title).toBe("Asked");
    expect(posts).toEqual(["a=&b=other"]);
  }, 60_000);

  // A cookie with no end date too: many sites' logins are one.
  it("keeps a login when the browser closes and opens again", async () => {
    const b = browser("d");
    const page = await b.act("1", { action: "open", url: site });
    b.approve("2", (await b.look({ action: "click", ref: ref(page.text, "Sign in") })).form);
    await b.act("2", { action: "click", ref: ref(page.text, "Sign in") });
    await b.act("3", { action: "close" });
    expect(b.running).toBe(false);
    // The other web tool sees a fresh session even on the same site.
    const url = `${site}/thin`;
    const { stdout } = await promisify(execFile)(process.execPath, renderArgv(url).slice(1), {
      env: { ...process.env, LYRICA_BROWSER_TMP: dir }, encoding: "buffer", timeout: 36_500,
    });
    expect((await renderedPage(url, { code: 0, stdout }))?.text).toContain("Rendered for a visitor");
    expect((await b.act("4", { action: "open", url: `${site}/two` })).text).toMatch(/Cookie: (?=.*sid=abc)(?=.*visit=now)/);
  }, 60_000);
  it("keeps a fresh login when the browser is killed", async () => {
    let child: BrowserProcess | undefined;
    const b = new Browser(async () => (child = start("e")));
    browsers.push(b);
    const page = await b.act("1", { action: "open", url: site });
    b.approve("2", (await b.look({ action: "click", ref: ref(page.text, "Sign in") })).form);
    await b.act("2", { action: "click", ref: ref(page.text, "Sign in") });
    // Killed at once, before Camoucat has written its own cookie store.
    child!.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
    expect((await b.act("3", { action: "open", url: `${site}/two` })).text).toMatch(/Cookie: (?=.*sid=abc)(?=.*visit=now)/);
  }, 60_000);
});

it("stays open while a download is going, then keeps the file and says so at the next action", async () => {
  const saved: string[] = [];
  let looks = 0, starts = 0;
  const b = new Browser(async () => {
    starts++;
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.on("data", (line: Buffer) => {
      const { id, op } = JSON.parse(String(line)) as { id: number; op: string };
      const downloads = op === "downloads" ? [++looks < 3 ? { name: "big.iso", bytes: looks, going: true } : { name: "big.iso", bytes: 9, file: "f1" }]
        : starts === 1 ? [{ name: "big.iso", bytes: 0, going: true }] : undefined;
      stdout.write(`${JSON.stringify({ id, text: "page", ...(downloads ? { downloads } : {}) })}\n`);
    });
    setImmediate(() => stdout.write('{"ready":true}\n'));
    return { stdin, stdout, kill: () => true, on: (_event, listener) => stdin.on("end", listener) };
  }, 20, undefined, async (file, name) => { saved.push(file); return `downloads/${name}`; });
  expect((await b.act("1", { action: "open", url: "https://example.com" })).downloads).toMatchObject([{ going: true }]);
  await expect.poll(() => b.running).toBe(false);
  expect(looks).toBe(3);
  expect(saved).toEqual(["f1"]);
  expect((await b.act("2", { action: "read" })).downloads).toEqual([{ name: "big.iso", bytes: 9, path: "downloads/big.iso" }]);
  await b.close();
});

it("keeps the download a stopped call's answer tells of, and says so at the next action", async () => {
  let answer = () => {};
  const b = new Browser(async () => {
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.on("data", (line: Buffer) => {
      const { id, op } = JSON.parse(String(line)) as { id: number; op: string };
      const say = () => stdout.write(`${JSON.stringify({ id, text: "page", ...(op === "click" ? { downloads: [{ name: "a.pdf", bytes: 3, file: "f1" }] } : {}) })}\n`);
      if (op === "click") answer = say; else say();
    });
    setImmediate(() => stdout.write('{"ready":true}\n'));
    return { stdin, stdout, kill: () => true, on: (_event, listener) => stdin.on("end", listener) };
  }, undefined, undefined, async (_file, name) => { await new Promise((r) => setTimeout(r, 30)); return `downloads/${name}`; });
  await b.act("1", { action: "open", url: "https://example.com" });
  const stop = new AbortController();
  const click = b.act("2", { action: "click", ref: 1 }, stop.signal);
  setTimeout(() => stop.abort(), 10);
  await expect(click).rejects.toThrow("aborted");
  answer();
  expect((await b.act("3", { action: "read" })).downloads).toEqual([{ name: "a.pdf", bytes: 3, path: "downloads/a.pdf" }]);
  await b.close();
});

it("closes when its thread's network changes, at once or before the next action, and says so once", async () => {
  let place = "internet", starts = 0;
  const seen: string[] = [];
  const b = new Browser(async () => {
    const at = `${++starts} ${place}`;
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.on("data", (line: Buffer) => {
      const { id, op } = JSON.parse(String(line)) as { id: number; op: string };
      seen.push(`${at} ${op}`);
      stdout.write(`${JSON.stringify({ id, text: "page" })}\n`);
    });
    setImmediate(() => stdout.write('{"ready":true}\n'));
    return { stdin, stdout, kill: () => true, on: (_event, listener) => stdin.on("end", listener) };
  }, undefined, undefined, undefined, undefined, () => place);
  await b.act("1", { action: "open", url: "https://example.com" });
  await b.follow();
  expect(b.running).toBe(true);
  // The settings are saved: closed without any call.
  place = "mullvad";
  await b.follow();
  expect(b.running).toBe(false);
  expect(await b.act("2", { action: "click", ref: 3 })).toEqual({ fail: BROWSE_MOVED });
  await b.act("3", { action: "open", url: "https://example.com" });
  // A change nobody passed on is met at the next call: the card's look, then the action, never reach the old browser.
  place = "off";
  expect(await b.look({ action: "click", ref: 3 })).toEqual({ words: "click" });
  expect(await b.act("4", { action: "open", url: "https://example.com" })).toEqual({ id: expect.any(Number), text: "page" });
  expect(seen).toEqual(["1 internet open", "2 mullvad open", "3 off open"]);
  await b.close();
});

it("stays open while it is used, also after two actions at once", async () => {
  let starts = 0;
  const b = new Browser(async () => {
    starts++;
    const stdin = new PassThrough(), stdout = new PassThrough();
    stdin.on("data", (lines: Buffer) => {
      for (const line of String(lines).trim().split("\n")) stdout.write(`${JSON.stringify({ id: (JSON.parse(line) as { id: number }).id, text: "page" })}\n`);
    });
    setImmediate(() => stdout.write('{"ready":true}\n'));
    return { stdin, stdout, kill: () => true, on: (_event, listener) => stdin.on("end", listener) };
  }, 300);
  await Promise.all([b.act("1", { action: "read" }), b.act("2", { action: "read" })]);
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 100));
    await b.act(`r${i}`, { action: "read" });
  }
  expect(starts).toBe(1);
  await expect.poll(() => b.running).toBe(false);
});

it("keeps a character split between two chunks of the browser's answer", async () => {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const b = new Browser(async () => ({ stdin, stdout, kill: () => true, on: () => {} }));
  stdin.on("data", (line: Buffer) => {
    const answer = Buffer.from(`${JSON.stringify({ id: JSON.parse(String(line)).id, text: "日本語" })}\n`);
    const at = answer.indexOf("日") + 1;
    stdout.write(answer.subarray(0, at));
    setImmediate(() => stdout.write(answer.subarray(at)));
  });
  setImmediate(() => stdout.write('{"ready":true}\n'));
  expect((await b.act("1", { action: "read" })).text).toBe("日本語");
});
