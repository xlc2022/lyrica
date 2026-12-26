import { describe, expect, it } from "vitest";
import {
  ABOUT_USER, exportMemories, importMemories, isThreadView, Memory, MEMORY_CAPS, parseMemories, projectSlug, readView, scopeOf, searchView, sleepInstruction, tidyScope, Users,
  type PoolStore, type PoolView,
} from "../src/index.ts";
import { POOL_SCHEMA } from "../src/store/schema.ts";
import { freshKeyring, profile } from "./helpers.ts";

// Memory as pages of short cited lines (docs/memory.md): what a conversation may read, what a write may hold, and
// what a deletion takes with it.

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Al"), { admin: true });
  await users.authenticate("ada", "pw");
  return { keyring, users, ada, memory: new Memory(keyring, users), me: `user:${ada.id}` as const };
}

/** A logged thread with one user message, for lines to cite. */
function said(store: PoolStore, text: string, opts: { parent?: string; child?: boolean } = {}) {
  const thread = store.createThread({ interface: "cli", ...opts });
  const entry = store.appendEntry(thread.id, { piId: "a1", role: "user", data: { type: "message" }, text });
  return { thread: thread.id, entry };
}

/** A line saved from a thread, as `remember` saves it: on a page of the thread's area, citing its message. */
function remember(view: PoolView, from: { thread: string; entry: string }, title: string, text: string): string {
  const project = view.own.projectFor(from.thread);
  const page = view.own.pageIndex([project ?? null]).find((p) => p.title === title)?.id
    ?? view.own.createPage({ title, summary: `About ${title}`, ...(project ? { project } : {}) }, "lyrica");
  return view.own.addLine(page, text, { author: "lyrica", thread: from.thread, sources: [from.entry] });
}

const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

describe("the privacy boundary", () => {
  it("never lets a general view read, search or cite private memory", async () => {
    const { memory, ada } = await setup();
    const priv = memory.openThreadView(ada.id, "private");
    const p = said(priv.own, "the diagnosis came back");
    const secret = remember(priv, p, "Health", "{user} has a quiet diagnosis");

    const general = memory.openThreadView(ada.id, "general");
    const g = said(general.own, "hello");
    const at = scopeOf(general, g.thread);
    expect(general.reads).toEqual([]);
    expect(at.stores.map((s) => s.store.pool)).toEqual(["general"]);
    expect(searchView(at, "diagnosis")).toEqual([]);
    for (const id of [secret, `private/${secret}`, "private/p:health", `private/${p.entry}`]) expect(readView(at, id)).toBeUndefined();
    const page = general.own.createPage({ title: "Notes", summary: "Notes" }, "lyrica");
    expect(() => general.own.addLine(page, `see [private/${secret}]`, { author: "lyrica", thread: g.thread })).toThrow(/can't cite private/);
    general.close();
    priv.close();
  });

  it("lets private read general but write only private, and keeps the owner view out of sessions", async () => {
    const { memory, ada } = await setup();
    const general = memory.openThreadView(ada.id, "general");
    const g = said(general.own, "Satie on the piano");
    const line = remember(general, g, "Music", "{user} plays Satie");

    const priv = memory.openThreadView(ada.id, "private");
    const p = said(priv.own, "private aside");
    const at = scopeOf(priv, p.thread);
    expect(ids(searchView(at, "Satie"))).toContain(`general/${line}`);
    expect(readView(at, `general/${line}`)?.item?.text).toBe("Al plays Satie");
    expect(readView(at, "general/p:music")?.item?.lines?.map((l) => l.text)).toEqual(["Al plays Satie"]);
    const mine = remember(priv, p, "Music", `builds on [general/${line}]`);
    expect(priv.own.cameFrom(mine)).toContain(`general/${line}`);
    expect(general.own.get(mine)).toBeUndefined();
    // The general handle in a private view is a read-only connection.
    expect(() => (priv.reads[0] as unknown as PoolStore).createPage({ title: "x", summary: "x" }, "lyrica")).toThrow();
    const owner = memory.openOwnerView(ada.id);
    expect(isThreadView(owner)).toBe(false);
    expect(isThreadView(priv)).toBe(true);
    expect(() => scopeOf(owner as unknown as PoolView, p.thread)).toThrow(/openThreadView/);
    owner.close();
    general.close();
    priv.close();
  });
});

describe("pages and lines", () => {
  it("saves a line on its page with its source, renders mentions, and corrects a line in place", async () => {
    const { memory, ada, users } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "I ride a blue bike");
    const line = remember(view, a, "The bike", "{user} rides a blue bike; {user:poss} helmet is red");
    expect(view.own.get(line)).toMatchObject({ kind: "line", page: "p:the-bike", text: "Al rides a blue bike; her helmet is red", sources: [a.entry], origin: "lyrica", user: false });
    expect(view.own.get(line, { raw: true })!.text).toContain(`[[u:${ada.id}]]`);
    expect(view.own.get("p:the-bike")).toMatchObject({ title: "The bike", summary: "About The bike", text: "- Al rides a blue bike; her helmet is red" });
    // A rename changes how it reads and is found, with no rewrite.
    users.updateProfile(ada, ada, { displayName: "Alia" });
    expect(view.own.get(line)!.text).toMatch(/^Alia rides/);
    expect(ids(view.own.search("Alia bike", { kinds: ["line"] }))).toEqual([line]);

    const b = said(view.own, "I painted the bike green");
    const same = view.own.addLine("p:the-bike", "{user} rides a green bike", { author: "lyrica", thread: b.thread, sources: [b.entry], replaces: line });
    expect(same).toBe(line);
    expect(view.own.get(line)).toMatchObject({ text: "Alia rides a green bike", sources: [a.entry, b.entry].sort() });
    // Each version keeps who wrote it and the thread it came from, and a user can put one back.
    expect(view.own.revisions(line).map((r) => [r.author, r.body.thread])).toEqual([["lyrica", a.thread], ["lyrica", b.thread]]);
    expect(view.own.get("p:the-bike")!.lines).toHaveLength(1);
    expect(ids(view.own.search("blue", { kinds: ["line"] }))).toEqual([]);
    // The page's title is part of what a line is found by.
    expect(view.own.search("bike green", { kinds: ["line"] })[0]).toMatchObject({ id: line, page: "p:the-bike", title: "The bike" });
    view.close();
  });

  it("keeps a user's words: only a user changes a line or a page they wrote", async () => {
    const { memory, ada, me } = await setup();
    const owner = memory.openOwnerView(ada.id);
    const page = owner.general.createPage({ title: "Allergies", summary: "What {user} can't eat" }, me);
    owner.general.edit(page, { text: "- No peanuts\n- No shellfish" }, me);
    const [peanuts, shellfish] = owner.general.get(page)!.lines!;
    expect(peanuts).toMatchObject({ text: "No peanuts", user: true, origin: "user", sources: [] });
    const view = memory.openThreadView(ada.id, "general");
    const t = said(view.own, "peanuts are fine now");
    expect(() => view.own.addLine(page, "Peanuts are fine", { author: "lyrica", thread: t.thread, sources: [t.entry], replaces: peanuts!.id })).toThrow(/user's line/);
    expect(() => view.own.editPage(page, { summary: "Food" }, "sleep")).toThrow(/a user's/);
    const other = view.own.addLine(page, "No kiwi either", { author: "lyrica", thread: t.thread, sources: [t.entry] });
    expect(() => view.own.mergeLines([shellfish!.id, other], "No shellfish or kiwi", "sleep")).toThrow(/user's line/);
    // The user's edit of the page's text keeps unchanged lines as they are, makes new ones theirs, and deletes the rest.
    owner.general.edit(page, { text: "- No peanuts\n- No kiwi, ever" }, me);
    expect(owner.general.get(page)!.lines!.map((l) => [l.id === peanuts!.id, l.text, l.user])).toEqual([[true, "No peanuts", true], [false, "No kiwi, ever", true]]);
    expect(owner.general.get(other)).toBeUndefined();
    expect(owner.general.isExcludedSource(t.entry)).toBe(true);
    view.close();
    owner.close();
  });

  it("refuses a write past a cap, saying what to do, and cuts nothing", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const t = said(view.own, "long day");
    const page = view.own.createPage({ title: "Day", summary: "A day" }, "lyrica");
    const add = (p: string, text: string) => view.own.addLine(p, text, { author: "lyrica", thread: t.thread, sources: [t.entry] });
    expect(() => add(page, "x".repeat(MEMORY_CAPS.line + 1))).toThrow(new RegExp(`at most ${MEMORY_CAPS.line} characters.*shorter, or split`));
    const each = "word ".repeat(50).trim();
    const fits = Math.floor(MEMORY_CAPS.page / (each.length + 3));
    for (let i = 0; i < fits; i++) add(page, `${i} ${each}`.slice(0, each.length));
    expect(() => add(page, each)).toThrow(/over its 16000\. Fold lines.*new page for a narrower subject/);
    expect(view.own.get(page)!.lines).toHaveLength(fits);
    // The page about the user has its own cap: every conversation reads it whole.
    const about = view.own.createPage({ title: "About the user", summary: "Who {user} is", slug: "about-user" }, "lyrica");
    expect(about).toBe(ABOUT_USER);
    for (let i = 0; i < Math.floor(MEMORY_CAPS.about / (each.length + 3)); i++) add(about, `${i} ${each}`.slice(0, each.length));
    expect(() => add(about, each)).toThrow(/over its 16000\. Fold lines about the user/);
    // The page index: a page whose title and summary don't fit it isn't made.
    const long = "s".repeat(250);
    expect(() => { for (let i = 0; i < 200; i++) view.own.createPage({ title: `Subject ${i}`, summary: long }, "lyrica"); }).toThrow(/page index would hold \d+ characters, over its 25000: shorten page summaries/);
    expect(view.own.indexText([null]).length).toBeLessThanOrEqual(MEMORY_CAPS.index);
    view.close();
  });
});

describe("no tags", () => {
  // A page is the only way memory is grouped (docs/memory.md, "No tags"): free-form tags grew into hundreds of
  // near-duplicates that nothing kept in order. Adding a column here means a label has come back.
  const columns = (table: string) => {
    const body = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([^;]*)\\);`).exec(POOL_SCHEMA)![1]!;
    return body.split("\n").map((l) => l.trim().split(/\s+/)[0]!).filter(Boolean);
  };

  it("gives a line and a page no column for a tag, a category or a folder", () => {
    expect(columns("lines")).toEqual(["id", "page", "pos", "text", "origin", "author", "user", "created_at", "updated_at"]);
    expect(columns("pages")).toEqual(["slug", "project", "title", "summary", "origin", "author", "user", "instructions", "created_at", "updated_at"]);
    expect(POOL_SCHEMA).not.toMatch(/CREATE TABLE IF NOT EXISTS (?:notes|tags?|labels?)\b/);
  });

  it("holds the page index, the only list of subjects, to its cap", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const make = (i: number) => own.createPage({ title: `Subject ${i}`, summary: "x".repeat(180) }, "lyrica");
    let made = 0;
    expect(() => { for (; made < 300; made++) make(made); }).toThrow(/page index would hold \d+ characters, over its 25000/);
    expect(made).toBeGreaterThan(5);
    expect(own.pageIndex([null])).toHaveLength(made);
  });
});

describe("projects", () => {
  async function world() {
    const s = await setup();
    const view = s.memory.openThreadView(s.ada.id, "general");
    const own = view.own;
    const outside = said(own, "the cat is called Miso");
    const cat = remember(view, outside, "The cat", "{user}'s cat is called Miso");
    const project = own.createThread({ interface: "web", project: true, title: "Boat" });
    const chat = { thread: project.id, entry: own.appendEntry(project.id, { piId: "p1", role: "user", data: { type: "message" }, text: "the hull is cedar" }) };
    const work = said(own, "the mast is spruce", { parent: project.id, child: true });
    const hull = remember(view, chat, "Hull", "The hull is cedar");
    const mast = remember(view, work, "Mast", "The mast is spruce");
    const other = own.createThread({ interface: "web", project: true, title: "Shed" });
    const shedTalk = { thread: other.id, entry: own.appendEntry(other.id, { piId: "s1", role: "user", data: { type: "message" }, text: "the shed is cedar too" }) };
    const shed = remember(view, shedTalk, "Shed walls", "The shed is cedar");
    return { ...s, view, own, outside, cat, project: project.id, chat, work, hull, mast, other: other.id, shedTalk, shed };
  }

  it("gives a project's thread its project's pages and conversations, and nothing else", async () => {
    const w = await world();
    const at = scopeOf(w.view, w.work.thread);
    expect(at.project).toBe(w.project);
    expect(ids(searchView(at, "cedar")).sort()).toEqual([w.chat.entry, w.hull].sort());
    expect(searchView(at, "Miso")).toEqual([]);
    for (const id of [w.cat, "p:the-cat", w.outside.entry, `t:${w.outside.thread}`, w.shed, "p:shed-walls", w.shedTalk.entry, "wake"]) expect(readView(at, id), id).toBeUndefined();
    expect(readView(at, w.hull)?.item?.text).toBe("The hull is cedar");
    expect(readView(at, w.chat.entry)?.entries?.[0]?.text).toBe("the hull is cedar");
    // A subagent reads as its nearest ordinary ancestor does.
    const sub = w.own.createThread({ interface: "web", parent: w.work.thread, subagent: true });
    expect(scopeOf(w.view, sub.id).project).toBe(w.project);
    w.view.close();
  });

  it("gives a thread outside projects only each project's main page title and summary", async () => {
    const w = await world();
    const main = w.own.mainPage(w.project, "lyrica");
    w.own.editPage(main, { summary: "Building a cedar boat" }, "lyrica");
    w.own.addLine(main, "Launch is planned for June", { author: "lyrica", thread: w.chat.thread, sources: [w.chat.entry] });
    const at = scopeOf(w.view, w.outside.thread);
    expect(at.project).toBeUndefined();
    expect(ids(searchView(at, "cedar"))).toEqual([]);
    expect(ids(searchView(at, "June launch"))).toEqual([]);
    for (const id of [w.hull, "p:hull", main, w.chat.entry]) expect(readView(at, id), id).toBeUndefined();
    expect(() => w.own.projectPages()).toThrow();
    expect(w.own.projectsIndex()).toEqual([{ project: w.project, title: "Boat", summary: "Building a cedar boat" }]);
    expect(w.own.indexText([null])).toBe('- [p:the-cat] The cat: About The cat\n- Project "Boat": Building a cedar boat');
    // An unlogged project's title never leaves it.
    w.own.setUnlogged(w.project, true);
    expect(w.own.projectsIndex()).toEqual([]);
    w.view.close();
  });

  it("reads memory outside projects from a project only with its Outside memory on", async () => {
    const w = await world();
    expect(w.own.outsideMemory(w.project)).toBe(false);
    w.own.setOutsideMemory(w.project, true);
    const at = scopeOf(w.view, w.work.thread);
    expect(ids(searchView(at, "Miso"))).toContain(w.cat);
    expect(readView(at, "p:the-cat")?.item?.title).toBe("The cat");
    expect([w.own.counts([null]), w.own.counts([w.project]), w.own.counts()]).toEqual([{ pages: 1, lines: 1 }, { pages: 2, lines: 2 }, { pages: 4, lines: 4 }]);
    // Another project stays closed either way.
    expect(readView(at, w.shed)).toBeUndefined();
    expect(ids(searchView(at, "shed"))).toEqual([]);
    // Sleep tidies a project from the project alone, whatever the setting.
    expect(tidyScope(w.view, w.project).stores.map((s) => s.areas)).toEqual([[w.project]]);
    expect(() => w.own.setOutsideMemory(w.outside.thread, true)).toThrow(/only a project/);
    w.view.close();
  });

  it("keeps general memory from a private project unless its Outside memory is on", async () => {
    const { memory, ada } = await setup();
    const general = memory.openThreadView(ada.id, "general");
    const g = said(general.own, "Satie on the piano");
    const line = remember(general, g, "Music", "{user} plays Satie");
    general.close();
    const priv = memory.openThreadView(ada.id, "private");
    const project = priv.own.createThread({ interface: "web", project: true, title: "Recital" });
    expect(scopeOf(priv, project.id).stores.map((s) => s.store.pool)).toEqual(["private"]);
    expect(searchView(scopeOf(priv, project.id), "Satie")).toEqual([]);
    expect(readView(scopeOf(priv, project.id), `general/${line}`)).toBeUndefined();
    priv.own.setOutsideMemory(project.id, true);
    expect(ids(searchView(scopeOf(priv, project.id), "Satie")).sort()).toEqual([`general/${g.entry}`, `general/${line}`]);
    priv.close();
  });

  it("moves the lines that cite only a thread into the project the thread is moved into", async () => {
    const w = await world();
    const both = w.own.addLine("p:the-cat", "Miso likes the boat", { author: "lyrica", thread: w.outside.thread, sources: [w.outside.entry] });
    const lone = said(w.own, "varnish twice a year");
    const varnish = remember(w.view, lone, "Upkeep", "Varnish twice a year");
    const mixed = w.own.addLine("p:upkeep", "Miso sheds on the varnish", { author: "lyrica", thread: lone.thread, sources: [lone.entry, w.outside.entry] });
    w.own.foldThread(w.project, lone.thread);
    expect(w.own.get(varnish)).toMatchObject({ project: w.project });
    expect(w.own.get(w.own.get(varnish)!.page!)).toMatchObject({ title: "Upkeep", project: w.project });
    // A line that also rests on a conversation outside the project stays where it was.
    expect(w.own.get(mixed)!.project).toBeUndefined();
    expect(w.own.get(both)!.project).toBeUndefined();
    expect(ids(searchView(scopeOf(w.view, lone.thread), "varnish twice"))).toContain(varnish);
    expect(ids(searchView(scopeOf(w.view, w.outside.thread), "varnish twice"))).not.toContain(varnish);
    w.view.close();
  });

  it("keeps a project's instructions on its main page, apart from its lines", async () => {
    const w = await world();
    const owner = w.memory.openOwnerView(w.ada.id);
    owner.general.setProjectInstructions(w.project, "Ask before buying wood.", w.me);
    const main = `p:${projectSlug(w.project)}`;
    expect(owner.general.mainPageOf(w.project)).toMatchObject({ id: main, title: "Boat", instructions: "Ask before buying wood.", project: w.project, lines: [] });
    expect(() => w.own.setProjectInstructions(w.project, "x", "sleep")).toThrow(/can't be changed by sleep/);
    // Forgetting the main page's only source leaves the page: it holds the user's instructions.
    const line = w.own.addLine(main, "Wood comes from the yard", { author: "lyrica", thread: w.work.thread, sources: [w.work.entry] });
    w.own.forgetThread(w.work.thread, "lyrica");
    expect(w.own.get(line)).toBeUndefined();
    expect(w.own.mainPageOf(w.project)?.instructions).toBe("Ask before buying wood.");
    // The project forgotten with its threads takes every page of it, and nothing outside it.
    owner.general.forgetThread(w.project, w.me, { children: true });
    expect(owner.general.pageIndex([w.project])).toEqual([]);
    expect(owner.general.get(w.hull)).toBeUndefined();
    expect(owner.general.get(w.cat)).toBeDefined();
    expect(owner.general.get(w.shed)).toBeDefined();
    owner.close();
    w.view.close();
  });

  it("moves a project's pages outside projects when the project goes and its threads stay", async () => {
    const w = await world();
    const owner = w.memory.openOwnerView(w.ada.id);
    owner.general.setProjectInstructions(w.project, "Ask before buying wood.", w.me);
    const page = owner.general.get(w.mast)!.page!;
    const main = `p:${projectSlug(w.project)}`;
    const kept = owner.general.addLine(main, "The boat is called Puffin", { author: w.me });
    owner.general.forgetThread(w.project, w.me);
    // No page keeps a project that is gone: the line is read outside projects now, by the thread it came from too.
    expect(owner.general.get(page)!.project).toBeUndefined();
    expect(owner.general.get(w.mast)).toBeDefined();
    // What the project chat itself said goes with it, as with any forgotten thread.
    expect(owner.general.get(w.hull)).toBeUndefined();
    expect(owner.general.pageIndex([null]).map((p) => p.id)).toContain(page);
    expect(owner.general.getThread(w.work.thread)).toMatchObject({ child: false });
    expect(owner.general.get(w.mast)!.project).toBeUndefined();
    // The instructions were the project's: they go from the main page and its history, and with its last line the page.
    expect(owner.general.get(main)!.instructions).toBeUndefined();
    expect(JSON.stringify(owner.general.revisions(main))).not.toContain("buying wood");
    owner.general.delete(kept, w.me);
    expect(owner.general.get(main)).toBeUndefined();
    owner.close();
    w.view.close();
  });
});

describe("deletion", () => {
  it("forgets a thread's lines, a merged line when any source goes, and a page left empty", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "the kettle is copper"), b = said(own, "the kettle whistles"), c = said(own, "the teapot is blue");
    const copper = remember(view, a, "Kitchen", "The kettle is copper");
    const whistles = remember(view, b, "Kitchen", "The kettle whistles");
    const teapot = remember(view, c, "Kitchen", "The teapot is blue");
    const alone = remember(view, c, "Tea", "Tea at four");
    const merged = own.mergeLines([copper, whistles], "The copper kettle whistles", "sleep");
    expect(merged).toBe(copper);
    expect(own.get(whistles)).toBeUndefined();
    expect(own.get(merged)!.sources).toEqual([a.entry, b.entry].sort());
    own.putVectors("m", [{ id: merged, kind: "line", vec: new Float32Array([1, 0]) }]);

    own.forgetThread(b.thread, "lyrica");
    // One of its two sources is gone, so the merged line is: what it said can't be told apart any more.
    expect(own.get(merged)).toBeUndefined();
    expect(own.revisions(merged)).toEqual([]);
    expect(own.search("kettle", { kinds: ["line"] })).toEqual([]);
    expect(own.vectorCount("m").done).toBe(0);
    expect(own.get(teapot)).toBeDefined();
    own.forgetThread(c.thread, "lyrica");
    expect(own.get("p:kitchen")).toBeUndefined();
    expect(own.get("p:tea")).toBeUndefined();
    expect(own.get(alone)).toBeUndefined();
    // A page with the user's words stays, empty.
    const owner = memory.openOwnerView(ada.id);
    const d = said(own, "the pantry is cold");
    const page = owner.general.createPage({ title: "Pantry", summary: "The pantry" }, me);
    own.addLine(page, "The pantry is cold", { author: "lyrica", thread: d.thread, sources: [d.entry] });
    owner.general.forgetThread(d.thread, me);
    expect(owner.general.get(page)).toMatchObject({ title: "Pantry", lines: [] });
    owner.close();
    view.close();
  });

  it("keeps a line the user rewrote when its thread or turn is deleted, without the conversation's own version", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const owner = memory.openOwnerView(ada.id);
    const a = said(view.own, "my doctor is Sam"), b = said(view.own, "my dentist is Kit");
    const [doctor, dentist] = [remember(view, a, "Health", "Sam is the doctor"), remember(view, b, "Health", "Kit is the dentist")];
    owner.general.edit(doctor, { text: "The clinic is on Elm Street" }, me);
    owner.general.edit(dentist, { text: "The dentist is upstairs" }, me);
    owner.general.forgetThread(a.thread, me);
    owner.general.truncateThread(b.thread, 1, me);
    expect(owner.general.get("p:health")!.lines!.map((l) => l.text)).toEqual(["The clinic is on Elm Street", "The dentist is upstairs"]);
    expect(owner.general.revisions(doctor).map((r) => r.body.text)).toEqual(["The clinic is on Elm Street"]);
    owner.close();
    view.close();
  });

  it("lets a page index past its cap be shortened, and still refuses to make it longer", async () => {
    const { memory, ada, me } = await setup();
    const owner = memory.openOwnerView(ada.id);
    const project = owner.general.createThread({ interface: "web", project: true, title: "Boat" }).id;
    const long = "s".repeat(1200);
    const page = (n: number, project?: string) => owner.general.createPage({ title: `Page ${n}`, summary: long, ...(project ? { project } : {}) }, me);
    const outside = Array.from({ length: 15 }, (_, i) => page(i));
    for (let i = 15; i < 30; i++) page(i, project);
    owner.general.forgetThread(project, me);
    expect(owner.general.indexText([null]).length).toBeGreaterThan(MEMORY_CAPS.index);
    owner.general.editPage(outside[0]!, { summary: "short" }, me);
    expect(owner.general.get(outside[0]!)!.summary).toBe("short");
    expect(() => owner.general.editPage(outside[0]!, { summary: "longer again" }, me)).toThrow(/page index would hold/);
    expect(() => page(30)).toThrow(/page index would hold/);
    owner.close();
  });

  it("leaves a text-free tombstone for a line the user deletes, so sleep can't write it again", async () => {
    const { memory, ada, me, keyring, users } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "MARKERSECRET the surprise party is on Friday");
    const line = remember(view, a, "Plans", "MARKERSECRET party on Friday");
    const owner = memory.openOwnerView(ada.id);
    expect(() => view.own.deleteLine(line, "lyrica")).toThrow();
    owner.general.delete(line, me);
    expect(owner.general.get(line)).toBeUndefined();
    expect(owner.general.get("p:plans")).toBeUndefined();
    expect(owner.general.isExcludedSource(a.entry)).toBe(true);
    expect(owner.general.search("party", { kinds: ["line"] })).toEqual([]);
    owner.close();
    view.close();
    const { openEncrypted } = await import("../src/index.ts");
    const { join } = await import("node:path");
    const raw = openEncrypted(join(users.userDir(ada.id), "general.db"), { raw: keyring.subkey(ada.id, "pool:general") });
    const rows = raw.prepare("SELECT * FROM tombstones").all();
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] as object).sort()).toEqual(["deleted_at", "deleted_by", "id", "kind"]);
    expect(raw.prepare("SELECT * FROM excluded_sources").all()).toEqual([{ entry: a.entry }]);
    expect(JSON.stringify(rows)).not.toMatch(/MARKERSECRET|party/);
    for (const table of ["lines", "revisions", "citations"]) expect(JSON.stringify(raw.prepare(`SELECT * FROM ${table}`).all())).not.toMatch(/MARKERSECRET/);
    raw.close();
  });

  it("excludes the whole source, keeps sibling memories and accepts a new message", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "Sam lives in Berlin and works at Siemens.");
    const home = remember(view, a, "Home", "Sam lives in Berlin");
    const work = remember(view, a, "Work", "Sam works at Siemens");
    const owner = memory.openOwnerView(ada.id);
    owner.general.delete(home, me);
    expect(view.own.isExcludedSource(a.entry)).toBe(true);
    expect(view.own.get(work)?.text).toBe("Sam works at Siemens");
    expect(view.own.entryWindow(a.entry, 0)[0]?.text).toContain("Berlin");
    for (const text of ["Sam resides in the German capital", "Sam has a job"]) {
      expect(() => view.own.addLine("p:work", text, { author: "sleep", sources: [a.entry] })).toThrow();
    }
    const later = view.own.appendEntry(a.thread, { piId: "a2", role: "user", data: {}, text: "Sam lives in Berlin." });
    expect(view.own.isExcludedSource(later)).toBe(false);
    expect(view.own.addLine("p:work", "Sam lives in Berlin", { author: "sleep", sources: [later] })).toBeTruthy();
    expect(view.own.sleepMaterial(undefined, "9999").threads).toMatchObject([{ entries: 1, first: later, last: later }]);
    owner.general.forgetThread(a.thread, me, { keepMemories: true });
    expect(view.own.isExcludedSource(a.entry)).toBe(false);
    owner.general.delete(work, me);
    expect(view.own.isExcludedSource(a.entry)).toBe(false);
    owner.close();
    view.close();
  });

  it("keeps excluded messages out of sleep pins and preserves their citations when folding surviving lines", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "The roof leaks");
    const b = own.appendEntry(a.thread, { piId: "b", role: "user", data: {}, text: "The gutter leaks too. Call on Friday." });
    const c = own.appendEntry(a.thread, { piId: "c", role: "user", data: {}, text: "Call the roofer." });
    own.pinEntry(a.thread, 2, true);
    own.pinEntry(a.thread, 3, true);
    const roof = remember(view, a, "House", "The roof leaks");
    const gutter = remember(view, { ...a, entry: b }, "House", "The gutter leaks");
    const day = remember(view, { ...a, entry: b }, "House", "Call on Friday");
    const owner = memory.openOwnerView(ada.id);
    owner.general.delete(day, me);
    expect(own.sleepMaterial(undefined, "9999").threads).toMatchObject([{ first: a.entry, last: c, entries: 2, pinned: [c] }]);
    expect(() => own.addLine("p:house", "Call later", { author: "sleep", replaces: gutter, sources: [b] })).toThrow();
    const merged = own.mergeLines([roof, gutter], "The roof and gutter leak", "sleep");
    expect(own.cameFrom(merged)).toEqual([a.entry, b]);
    owner.general.delete(merged, me);
    expect([a.entry, b, c].map((e) => own.isExcludedSource(e))).toEqual([true, true, false]);
    owner.close();
    view.close();
  });

  it("carries an exclusion to the surviving branch and clears it with the last copy", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "The bike is green");
    const b = view.own.branchThread(a.thread, 1);
    const copy = `e:${b.id}#1`;
    const note = remember(view, a, "Things", "A green bike");
    const owner = memory.openOwnerView(ada.id);
    owner.general.delete("p:things", me);
    expect(view.own.get(note)).toBeUndefined();
    expect(() => remember(view, { thread: b.id, entry: copy }, "Bike", "A green bicycle")).toThrow();
    owner.general.forgetThread(a.thread, me);
    expect(view.own.isExcludedSource(a.entry)).toBe(false);
    expect(view.own.isExcludedSource(copy)).toBe(true);
    expect(view.own.sleepMaterial(undefined, "9999").threads).toEqual([]);
    owner.general.forgetThread(b.id, me);
    expect(view.own.isExcludedSource(copy)).toBe(false);
    owner.close();
    view.close();
  });

  it("clears exclusions on rewind unless a branch still holds the message", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "my bike is green");
    const b = said(view.own, "my boat is blue");
    const bike = remember(view, a, "Things", "{user}'s bike is green");
    const boat = remember(view, b, "Things", "{user}'s boat is blue");
    view.own.branchThread(b.thread, 1);
    const owner = memory.openOwnerView(ada.id);
    owner.general.delete(bike, me);
    owner.general.delete(boat, me);
    owner.close();
    view.own.truncateThread(a.thread, 1, "lyrica");
    view.own.truncateThread(b.thread, 1, "lyrica");
    expect(view.own.isExcludedSource(a.entry)).toBe(false);
    // The branch's copy still says it: the tombstone stays.
    expect(view.own.isExcludedSource(b.entry)).toBe(true);
    view.close();
  });

  it("deletes the dreams that read what was deleted, and no others; the journal is never searched", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "the lighthouse"), b = said(own, "the harbour");
    const light = remember(view, a, "Coast", "A lighthouse stands there");
    const harbour = remember(view, b, "Harbour", "The harbour is small");
    const readLine = own.addJournal("I dreamt of a lighthouse.", "sleep", [light]);
    const readThread = own.addJournal("I dreamt of boats in a harbour.", "sleep", [b.entry]);
    const readPage = own.addJournal("I dreamt of the coast.", "sleep", ["p:coast"]);
    const untouched = own.addJournal("I dreamt of nothing much.", "sleep", ["p:harbour"]);
    expect(own.search("dreamt")).toEqual([]);
    expect(readView(scopeOf(view, a.thread), readLine)).toBeUndefined();
    const owner = memory.openOwnerView(ada.id);
    owner.general.delete(light, me);
    expect([readLine, readPage].map((id) => owner.general.get(id))).toEqual([undefined, undefined]);
    expect(owner.general.get(readThread)).toBeDefined();
    owner.general.forgetThread(b.thread, me);
    expect(owner.general.get(readThread)).toBeUndefined();
    expect(owner.general.get(harbour)).toBeUndefined();
    // Its page went with its only line, and so does the dream that read the page.
    expect(owner.general.get(untouched)).toBeUndefined();
    owner.close();
    view.close();
  });
});

describe("sleep's changes", () => {
  it("lists a line the night only moved, on the page it is on now", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const line = remember(view, said(own, "the roof leaks"), "House", "The roof leaks");
    const run = own.startSleepRun("manual", new Date().toISOString());
    const page = own.createPage({ title: "Repairs", summary: "What needs fixing" }, "sleep", run);
    own.moveLines([line], page, "sleep", run);
    expect(own.sleepChanges(own.getSleepRun(run)!.startedAt, new Date().toISOString())).toMatchObject({ lines: [], edited: [line], pages: [page] });
    view.close();
  });

  it("undoes a night: lines, pages and WAKE go back, and a deletion since forbids it", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "the roof leaks"), b = said(own, "the roof leaks by the chimney");
    const first = remember(view, a, "House", "The roof leaks");
    const second = remember(view, b, "House", "The leak is by the chimney");
    own.addLine("p:house", "The leak is by the stove", { author: "lyrica", replaces: second });
    own.addLine("p:house", "The leak is by the chimney", { author: "lyrica", replaces: second });
    own.putWake("Yesterday's wake.", "sleep");
    const history = (id: string) => own.revisions(id).map((r) => r.body.text || r.body.summary);
    const before = [history(first), history(second), history("p:house")];
    const run = own.startSleepRun("manual", new Date().toISOString());
    const merged = own.mergeLines([first, second], "The roof leaks by the chimney", "sleep", run);
    const page = own.createPage({ title: "Repairs", summary: "What needs fixing" }, "sleep", run);
    const added = own.addLine(page, "Call the roofer", { author: "sleep", sources: [b.entry], run });
    own.editPage("p:house", { summary: "The house" }, "sleep", run);
    own.moveLines([merged], page, "sleep", run);
    own.putWake("Tonight's wake.", "sleep", run);
    own.updateSleepRun(run, { status: "complete", phases: { tidy: { thread: "t", done: true } }, finished: true });
    // Its page left empty went, and the changes list what the night did.
    expect(own.get("p:house")).toBeUndefined();
    expect(own.sleepChanges(own.getSleepRun(run)!.startedAt, new Date().toISOString())).toMatchObject({ lines: [added], edited: [merged], pages: [page], wake: "Tonight's wake." });

    const owner = memory.openOwnerView(ada.id);
    expect(owner.general.sleepUndoBlock(run)).toBeUndefined();
    owner.general.undoSleepRun(run, me);
    expect(owner.general.get("p:house")).toMatchObject({ summary: "About House", text: "- The roof leaks\n- The leak is by the chimney" });
    expect(owner.general.get(first)!.sources).toEqual([a.entry]);
    expect(owner.general.get(second)!.sources).toEqual([b.entry]);
    // The folded line and the emptied page have their History again.
    expect([history(first), history(second), history("p:house")]).toEqual(before);
    expect(owner.general.get(page)).toBeUndefined();
    expect(owner.general.get(added)).toBeUndefined();
    expect(owner.general.getWake()).toBe("Yesterday's wake.");
    expect(owner.general.getSleepRun(run)).toMatchObject({ status: "skipped", skipReason: "undone" });
    expect(ids(owner.general.search("chimney", { kinds: ["line"] }))).toEqual([second]);

    // A night after which memory was deleted can't be undone: its record may hold what was deleted, so it is dropped.
    const next = own.startSleepRun("manual", new Date().toISOString());
    own.addLine("p:house", "The gutter is loose", { author: "sleep", sources: [a.entry], run: next });
    own.updateSleepRun(next, { status: "complete", phases: { tidy: { thread: "t", done: true } }, finished: true });
    owner.general.delete(second, me);
    expect(owner.general.sleepUndoBlock(next)).toMatch(/deleted after that night/);
    expect(() => owner.general.undoSleepRun(next, me)).toThrow(/deleted after that night/);
    owner.close();
    view.close();
  });

  it("undoes nights one after another, a dream's night too, and finds lines by the page title put back", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "the roof leaks");
    const first = remember(view, a, "House", "The roof leaks");
    const night = (fn: (run: string) => void) => {
      const run = own.startSleepRun("manual", new Date().toISOString());
      fn(run);
      own.updateSleepRun(run, { status: "complete", phases: { tidy: { thread: "t", done: true } }, finished: true });
      return run;
    };
    const one = night((run) => own.addLine("p:house", "The gutter is loose", { author: "sleep", sources: [a.entry], run }));
    const two = night((run) => { own.editPage("p:house", { title: "Home" }, "sleep", run); own.addJournal("I dreamt of a dry roof.", "sleep", ["p:house"]); });
    const owner = memory.openOwnerView(ada.id);
    owner.general.undoSleepRun(two, me);
    // The night before it can be undone in turn: its own dream going is no deletion by the user.
    expect(owner.general.sleepUndoBlock(one)).toBeUndefined();
    // Its lines are found by the title they are under again, and no longer by the night's.
    expect(owner.general.get("p:house")).toMatchObject({ title: "House" });
    expect(ids(owner.general.search("Home", { kinds: ["line"] }))).toEqual([]);
    expect(ids(owner.general.search("House", { kinds: ["line"] }))).toContain(first);
    owner.general.undoSleepRun(one, me);
    expect(owner.general.get("p:house")!.text).toBe("- The roof leaks");
    // A page's title or summary changed by a person after the night stops its undo, as a line's change does.
    const three = night((run) => own.editPage("p:house", { summary: "The house and its roof" }, "sleep", run));
    // A moment later: times are kept to the millisecond.
    await new Promise((r) => setTimeout(r, 5));
    owner.general.editPage("p:house", { summary: "My house" }, me);
    expect(owner.general.sleepUndoBlock(three)).toMatch(/p:house changed after that night/);
    owner.close();
    view.close();
  });

  it("shows Tidy a night's changed pages whole only while they fit its prompt, and names the others to read", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const t = said(view.own, "a long day");
    // Five pages of about 11,300 characters: four fit 48,000, and the fifth is left to read_memory.
    for (let p = 0; p < 5; p++) for (let i = 0; i < 28; i++) remember(view, t, `Subject ${p}`, `${p}-${i} `.padEnd(400, "x"));
    const material = view.own.sleepMaterial(undefined, new Date(Date.now() + 1000).toISOString());
    const prompt = sleepInstruction("tidy", { view, scope: tidyScope(view), user: "Ada", zone: "UTC", material, runId: "r1" });
    expect(prompt.match(/of 16000 characters\)/g)).toHaveLength(4);
    expect(prompt).toMatch(/…and \[p:subject-\d\]: open them with read_memory\./);
    view.close();
  });

  it("gathers a night's material by scope, and respells renamed files in the lines citing their thread", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const own = view.own;
    const a = said(own, "notes are in /workspace/old/plan.md");
    const project = own.createThread({ interface: "web", project: true, title: "Boat" });
    const work = said(own, "the mast", { parent: project.id, child: true });
    const line = remember(view, a, "Files", "The plan is in `/workspace/old/plan.md`");
    const elsewhere = remember(view, work, "Mast", "See `/workspace/old/plan.md`");
    const m = own.sleepMaterial(undefined, new Date(Date.now() + 1000).toISOString());
    expect(m.threads.map((t) => [t.id, t.project])).toEqual([[a.thread, undefined], [work.thread, project.id]]);
    expect(m.changed.sort()).toEqual(["p:files", "p:mast"]);
    own.recordRename([{ thread: a.thread, swaps: [{ from: "/workspace/old", to: "/workspace/new" }] as never }]);
    const changed = own.applyRenames();
    expect(changed).toEqual([line]);
    expect(own.get(line)!.text).toBe("The plan is in `/workspace/new/plan.md`");
    expect(own.get(line)!.sources).toEqual([a.entry]);
    expect(own.get(elsewhere)!.text).toContain("/workspace/old/");
    expect(own.revisions(line).at(-1)!.author).toBe("sleep");
    view.close();
  });
});

describe("export and import", () => {
  it("keeps whose a page and its lines are, and a citation that ends a line, through a Lyrica file", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "the boat is blue");
    remember(view, a, "Boat", "The boat is blue");
    view.close();
    const o = memory.openOwnerView(ada.id);
    const own = o.general.addLine("p:boat", `The sail is red [${a.entry}]`, { author: me });
    const mine = o.general.createPage({ title: "Mine", summary: "My own words" }, me);
    o.general.addLine(mine, "The oars are ash", { author: me });
    const file = exportMemories(o, [{ pool: "general", id: "p:boat" }, { pool: "general", id: mine }]).markdown;
    o.general.deleteMany(["p:boat", mine], me);
    importMemories(o, [{ text: file }], { author: me, keepOrigin: true });
    expect(o.general.get("p:boat")).toMatchObject({ user: false, origin: "lyrica", author: "lyrica" });
    expect(o.general.get("p:boat")!.lines).toMatchObject([
      { text: "The boat is blue", user: false, origin: "lyrica", sources: [a.entry] },
      { text: `The sail is red [${a.entry}]`, user: true, origin: "user" },
    ]);
    expect(o.general.get(own)).toBeUndefined();
    expect(o.general.get(mine)).toMatchObject({ user: true, origin: "user" });
    o.close();
  });

  it("exports pages with their lines and sources, and imports them as the user's own lines once", async () => {
    const { memory, ada, me } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const a = said(view.own, "three nodes");
    const line = remember(view, a, "Homelab", "{user} keeps three nodes");
    view.own.putWake("awake", "sleep");
    view.close();
    const o = memory.openOwnerView(ada.id);
    const out = exportMemories(o, [{ pool: "general", id: "p:homelab" }, { pool: "general", id: line }, { pool: "general", id: "wake" }]);
    expect(out).toMatchObject({ count: 1, skipped: 1, name: "homelab.md" });
    expect(out.markdown).toContain(`- {user} keeps three nodes [${a.entry}] <lyrica>`);
    expect(out.markdown).not.toMatch(/\[\[u:/);
    expect(parseMemories(out.markdown)).toMatchObject([{ pool: "general", id: "p:homelab", title: "Homelab", lines: [{ text: "{user} keeps three nodes", sources: [a.entry], origin: "lyrica" }] }]);
    // Into the same pool: the page holds the line already.
    expect(importMemories(o, [{ text: out.markdown }], { author: me })).toMatchObject({ imported: [], lines: 0, duplicates: 1 });
    // Into the other pool: the page is made, and the line is the user's and cites nothing there.
    const r = importMemories(o, [{ text: out.markdown }], { author: me, pool: "private" });
    expect(r).toMatchObject({ imported: [{ pool: "private", id: "p:homelab" }], lines: 1, duplicates: 0 });
    expect(o.private.get("p:homelab")!.lines).toMatchObject([{ text: "Al keeps three nodes", user: true, origin: "user", sources: [] }]);
    // A file with no header is one page, a line for each row, named after the file.
    const plain = importMemories(o, [{ name: "Garden notes.md", text: "Tomatoes by the wall\n- Beans by the fence\n" }], { author: me });
    expect(plain).toMatchObject({ imported: [{ pool: "private", id: "p:garden-notes" }], lines: 2 });
    // A page with the same title gets the lines it doesn't have yet, whatever ID the file gives it.
    const again = importMemories(o, [{ text: out.markdown.replace("id: p:homelab", "id: p:rack").replace("three nodes", "three nodes\n- The rack is in the cellar") }], { author: me, pool: "private" });
    expect(again).toMatchObject({ imported: [{ pool: "private", id: "p:homelab" }], lines: 1, duplicates: 1, renamed: 1 });
    expect(o.private.get("p:homelab")!.lines!.map((l) => l.text)).toEqual(["Al keeps three nodes", "The rack is in the cellar"]);
    expect(o.private.get("p:rack")).toBeUndefined();
    // An import past a cap is refused whole.
    expect(() => importMemories(o, [{ name: "Long.md", text: "y".repeat(MEMORY_CAPS.line + 1) }], { author: me })).toThrow(/at most 500 characters/);
    expect(o.private.get("p:long")).toBeUndefined();
    // A project's page whose project isn't here is skipped, never written outside one.
    const foreign = out.markdown.replace("id: p:homelab", "id: p:elsewhere\nproject: web/00000000");
    expect(importMemories(o, [{ text: foreign }], { author: me })).toMatchObject({ imported: [], skipped: 1 });
    // A private page goes only into Private, whatever pool the import names.
    const secret = out.markdown.replace("pool: general", "pool: private").replace("id: p:homelab", "id: p:secret");
    expect(() => importMemories(o, [{ text: secret }], { author: me, pool: "general" })).toThrow("A private page is imported only into Private.");
    expect(o.general.get("p:secret")).toBeUndefined();
    // Left to itself it joins the private page of that title, which holds the line already.
    expect(importMemories(o, [{ text: secret }], { author: me })).toMatchObject({ imported: [], duplicates: 1 });
    // A file of another format version is refused in words, never read as plain rows.
    expect(() => importMemories(o, [{ text: "---\nlyrica: memory 1\nkind: note\nid: n:20261009-k3f9\n---\nAn old note\n" }], { author: me })).toThrow("File from an older release.");
    expect(() => parseMemories(out.markdown.replace("lyrica: memory 2", "lyrica: memory 3"))).toThrow("File from a newer release.");
    o.close();
  });
});
