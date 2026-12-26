import { readdirSync, readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import { isThreadView, Memory, openEncrypted, projectSlug, readView, scopeOf, searchView, Users, type PoolStore, PushStore, migrate, wipePools, type Keyring } from "../src/index.ts";
import { stem } from "../src/store/refs.ts";
import { freshKeyring, profile } from "./helpers.ts";
import { tmpdir } from "node:os";

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Al"), { admin: true });
  await users.authenticate("ada", "pw");
  return { keyring, users, ada, memory: new Memory(keyring, users) };
}

/** A logged thread with one user message, for notes to cite. */
function said(store: PoolStore, text: string, opts: { unlogged?: boolean } = {}) {
  const thread = store.createThread({ interface: "cli", unlogged: opts.unlogged });
  const entry = store.appendEntry(thread.id, { piId: "a1", role: "user", data: { type: "message" }, text });
  return { thread: thread.id, entry };
}

describe("unlogged threads", () => {
  it("are never indexed, can't write lines, and pass that on to daughters", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const u = said(own, "the zeppelin surprise party", { unlogged: true });
    expect(own.search("zeppelin")).toEqual([]);
    const page = own.createPage({ title: "Parties", summary: "Parties" }, "lyrica");
    expect(() => own.addLine(page, "party", { author: "lyrica", thread: u.thread, sources: [u.entry] })).toThrow(/isn't logged/);

    const daughter = own.createThread({ interface: "cli", parent: u.thread });
    expect(daughter.unlogged).toBe(true);
    expect(() => own.setUnlogged(daughter.id, false)).toThrow(/parent/);
    own.appendEntry(daughter.id, { piId: "d1", role: "user", data: {}, text: "zeppelin again" });
    expect(own.search("zeppelin")).toEqual([]);
    expect(own.exportThread(u.thread, "web").unlogged).toBe(true);
  });

  it("don't expose earlier entries when logging is turned on later", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const u = said(own, "the zeppelin surprise party", { unlogged: true });
    own.setUnlogged(u.thread, false);
    const later = own.appendEntry(u.thread, { piId: "a2", role: "user", data: {}, text: "the zeppelin cake" });
    expect(own.search("zeppelin").map((h) => h.id)).toEqual([later]);
    expect(own.entryWindow(u.entry, 4, "elsewhere").map((e) => e.id)).toEqual([later]);
    expect(own.entryWindow(u.entry, 4, u.thread)).toHaveLength(2);
  });
});

describe("messages", () => {
  it("counts a message from another of her threads as hers, not the person's", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const brief = said(own, "[From t:web/1a2b3c4d]\n\nImplement the zebra crossing fix");
    const theirs = said(own, "Please look at the zebra crossing");
    expect(own.get(brief.entry)!.origin).toBe("lyrica");
    expect(own.get(theirs.entry)!.origin).toBe("user");
    expect(Object.fromEntries(own.search("zebra crossing").map((h) => [h.id, h.origin]))).toEqual({ [brief.entry]: "lyrica", [theirs.entry]: "user" });
  });
});

describe("editing", () => {
  it("lets WAKE and the journal be edited too", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    own.putWake("Al is moving next week.", "sleep");
    const j = own.addJournal("A dream about trains.", "sleep");
    const owner = memory.openOwnerView(ada.id);
    owner.general.edit("wake", { text: "Al moved last week." }, `user:${ada.id}`);
    owner.general.edit(j, { text: "A dream about boats." }, `user:${ada.id}`);
    expect(own.getWake()).toBe("Al moved last week.");
    expect(own.listJournal()[0]!.text).toBe("A dream about boats.");
    expect(own.revisions("wake")).toHaveLength(2);
    owner.close();
  });
});

describe("deletion", () => {
  it("forgets several threads at once, their subagents' search rows and vectors too, and leaves other threads' alone", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const a = said(own, "the lighthouse keeper");
    const sub = own.createThread({ interface: "cli", parent: a.thread, subagent: true });
    const subEntry = own.appendEntry(sub.id, { piId: "s1", role: "assistant", data: { type: "message" }, text: "the lighthouse lamp" });
    const b = said(own, "the lighthouse cat");
    const other = said(own, "a lighthouse further north");
    const v = (id: string) => ({ id, kind: "entry" as const, vec: new Float32Array([1, 0]) });
    own.putVectors("m", [v(a.entry), v(subEntry), v(b.entry), v(other.entry)]);
    own.forgetThreads([sub.id, a.thread, b.thread, "cli/gone"], "lyrica");
    expect(own.vectorCount("m")).toEqual({ done: 1, refused: 0, left: 0 });
    expect([a.thread, sub.id, b.thread].map((id) => own.getThread(id))).toEqual([undefined, undefined, undefined]);
    expect(own.search("lighthouse").map((h) => h.id)).toEqual([other.entry]);
    expect(own.search("lamp")).toEqual([]);
  });

  it("a thread forgotten without keepMemories leaves no thread tombstone", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const a = said(own, "first");
    own.forgetThread(a.thread, "lyrica");
    expect(own.getThreadTombstone(a.thread)).toBeUndefined();
  });
});

describe("threads", () => {
  it("export copies keep entry IDs and aren't indexed twice", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const s = said(own, "the harbour at dawn");
    const copy = own.exportThread(s.thread, "web");
    expect(copy.parent).toBe(s.thread);
    expect(own.loadEntries(copy.id)).toEqual(own.loadEntries(s.thread));
    expect(own.lastEntry(copy.id)!.id).toBe(s.entry);
    expect(own.search("harbour").map((h) => h.id)).toEqual([s.entry]);
  });

  it("names the last entry's Pi ID after the session header, for a new entry's parent, without loading the thread", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const thread = own.createThread({ interface: "web" });
    own.appendEntry(thread.id, { piId: "s1", role: "session", data: { type: "session", id: "s1" }, text: "" });
    expect(own.lastPiId(thread.id)).toBeNull();
    own.appendEntry(thread.id, { piId: "a1", role: "user", data: { type: "message", id: "a1" }, text: "hello" });
    own.appendEntry(thread.id, { piId: "a2", role: "toolResult", data: { type: "message", id: "a2" }, text: "image: Made" });
    expect(own.lastPiId(thread.id)).toBe("a2");
  });

  it("finds a message by its file's name now, once only a branch still holds it", async () => {
    const { memory, ada } = await setup();
    const own = memory.openThreadView(ada.id, "general").own;
    const found = (q: string) => own.search(q).map((h) => h.id);
    const start = (name: string) => {
      const t = own.createThread({ interface: "web" });
      own.appendEntry(t.id, { piId: "u1", role: "user", data: {}, text: "hello" });
      own.appendEntry(t.id, { piId: "u2", role: "user", data: {}, text: `see /workspace/${name}.md` });
      return { t, b: own.branchThread(t.id, 2), id: `e:${t.id}#2` };
    };
    const rename = (thread: string, was: string, now: string) => own.rewriteMentions(thread, [`/workspace/${was}.md`], (s) => s.replaceAll(`/workspace/${was}.md`, `/workspace/${now}.md`));
    // Rewound, then renamed in the branch.
    const one = start("tulips");
    own.truncateThread(one.t.id, 2, "lyrica");
    rename(one.b.id, "tulips", "roses");
    expect([found("tulips"), found("roses")]).toEqual([[], [one.id]]);
    // Renamed in the original, whose message a rewind then takes: the branch still says the old name.
    const two = start("lilies");
    rename(two.t.id, "lilies", "irises");
    expect([found("lilies"), found("irises")]).toEqual([[], [two.id]]);
    own.truncateThread(two.t.id, 2, "lyrica");
    expect([found("lilies"), found("irises")]).toEqual([[two.id], []]);
  });

  it("branches: the turns up to the chosen one, copied, with the source unchanged", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const t = own.createThread({ interface: "web", title: "Garden", unlogged: false });
    const add = (piId: string, role: string, text: string) => own.appendEntry(t.id, { piId, role, data: { id: piId }, text });
    add("u1", "user", "plant tulips");
    const reply = add("a1", "assistant", "read(\"beds.md\")");
    add("r1", "toolResult", "read: beds.md");
    add("a2", "assistant", "tulips in bed two");
    add("u2", "user", "and roses?");
    const note = own.addLine(own.createPage({ title: "Garden", summary: "The garden" }, "lyrica"), "{user} plants tulips", { author: "lyrica", thread: t.id, sources: [reply] });
    const before = own.loadEntries(t.id);

    // From a reply that called a tool: its result comes along, nothing after it.
    const branch = own.branchThread(t.id, 2);
    expect(branch).toMatchObject({ parent: t.id, subagent: false, title: "Garden (branch)" });
    expect(own.loadEntries(branch.id)).toEqual(before.slice(0, 3));
    expect(own.loadEntries(t.id)).toEqual(before);
    // Copies keep their originals' IDs: a note citing one resolves, and search and sleep see it once.
    expect(own.lastEntry(branch.id)!.id).toBe(`e:${t.id}#3`);
    expect(own.cameFrom(note)).toContain(reply);
    expect(own.entryWindow(reply, 0).map((e) => e.text)).toEqual(['read("beds.md")']);
    expect(own.search("tulips").filter((h) => h.kind === "entry").map((h) => h.id).sort()).toEqual([`e:${t.id}#1`, `e:${t.id}#4`]);
    expect(own.sleepMaterial(undefined, new Date(Date.now() + 1000).toISOString()).threads.map((x) => x.id)).toEqual([t.id]);
    // It goes on from there as a thread of its own.
    own.appendEntry(branch.id, { piId: "u9", role: "user", data: {}, text: "lilies instead" });
    expect(own.lastEntry(branch.id)!.id).toBe(`e:${branch.id}#4`);

    // Recent lists what both say once, and never sleep's own session.
    own.appendEntry(own.createThread({ interface: "sleep" }).id, { piId: "s", role: "user", data: {}, text: "this is your time" });
    const recent = () => own.recentEntries({ limit: 20 }).map((e) => e.text);
    expect(recent().filter((x) => x === "plant tulips")).toHaveLength(1);
    expect(recent()).not.toContain("this is your time");

    // With its source gone, the branch's messages are its own: found, listed and slept there, and in one place when branched again.
    const second = own.branchThread(branch.id, 2);
    own.forgetThread(t.id, "lyrica");
    expect(own.get(note)).toBeUndefined();
    expect(own.lastEntry(branch.id)!.id).toBe(`e:${branch.id}#4`);
    expect(own.search("tulips").map((h) => h.id)).toEqual([`e:${branch.id}#1`]);
    expect(own.searchMessages("tulips", { limit: 5 }).map((m) => m.thread)).toEqual([branch.id]);
    expect(recent()).toContain("plant tulips");
    expect(own.sleepMaterial(undefined, new Date(Date.now() + 1000).toISOString()).threads).toMatchObject([{ id: branch.id, entries: 4 }]);
    own.forgetThread(branch.id, "lyrica");
    expect(own.search("tulips").map((h) => h.id)).toEqual([`e:${second.id}#1`]);

    const quiet = own.createThread({ interface: "web", unlogged: true });
    own.appendEntry(quiet.id, { piId: "q", role: "user", data: {}, text: "hush" });
    expect(own.branchThread(quiet.id, 1, { title: "Mine" })).toMatchObject({ unlogged: true, title: "Mine" });
    expect(() => own.branchThread(quiet.id, 99)).toThrow(/no entry 99/);
  });

  it("rewinds the command output and artifact versions of the removed turns, keeping earlier ones", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const t = own.createThread({ interface: "web" });
    const call = (id: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: {} }] } });
    own.appendEntry(t.id, { piId: "a1", role: "assistant", data: call("call-1"), text: "" });
    const out = (id: string, callId: string, startedAt: string) => own.outputs.save(t.id, { id, call: callId, kind: "call", place: "sandbox", command: "ls", cwd: "/workspace", startedAt, state: "exited", bytes: 3, dropped: 0 }, Buffer.from("ok\n"));
    out("c1", "call-1", new Date().toISOString());
    const site = own.artifacts.publish({ thread: t.id, path: "/workspace/a.html", kind: "html", bytes: Buffer.from("<p>one</p>"), author: "lyrica" }).artifact;
    const at = new Date(Date.now() + 50).toISOString();
    own.appendEntry(t.id, { piId: "a2", role: "assistant", data: call("call-2"), text: "" }, at);
    await new Promise((r) => setTimeout(r, 80));
    out("c2", "call-2", new Date().toISOString());
    // The same ID again, in a reply after the rewind point: a model may reuse one.
    own.artifacts.publish({ thread: t.id, path: "/workspace/a.html", kind: "html", bytes: Buffer.from("<p>two</p>"), author: "lyrica" });
    const fresh = own.artifacts.publish({ thread: t.id, path: "/workspace/b.html", kind: "html", bytes: Buffer.from("<p>new</p>"), author: "lyrica" }).artifact;
    own.truncateThread(t.id, 2, "lyrica");
    expect(own.outputs.get(t.id, "c1")).toBeDefined();
    expect(own.outputs.get(t.id, "c2")).toBeUndefined();
    expect(own.artifacts.get(site.id)).toMatchObject({ version: 1 });
    expect(own.artifacts.read(site.id)!.bytes.toString()).toBe("<p>one</p>");
    expect(own.artifacts.get(fresh.id)).toBeUndefined();
  });

  it("keeps child threads one level deep, and forgets them with their parent only when asked", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const parent = own.createThread({ interface: "web", unlogged: true });
    const child = own.createThread({ interface: "web", parent: parent.id, child: true, title: "Child" });
    expect(child).toMatchObject({ child: true, unlogged: true, parent: parent.id });
    expect(() => own.createThread({ interface: "web", parent: child.id, child: true })).toThrow(/can't start child threads/);
    expect(() => own.createThread({ interface: "web", child: true })).toThrow(/needs its parent/);
    const sub = own.createThread({ interface: "web", parent: parent.id, subagent: true });
    expect(own.listThreads({ includeHidden: true, parent: parent.id, children: true }).map((t) => t.id)).toEqual([child.id]);

    own.forgetThread(parent.id, "lyrica");
    expect(own.getThread(sub.id)).toBeUndefined();
    // Kept, it is a thread of its own, so it may start children.
    expect(own.getThread(child.id)).toMatchObject({ parent: undefined, child: false, unlogged: true });
    expect(own.createThread({ interface: "web", parent: child.id, child: true })).toMatchObject({ child: true, parent: child.id });

    const p2 = own.createThread({ interface: "web" });
    const c2 = own.createThread({ interface: "web", parent: p2.id, child: true });
    const b2 = own.createThread({ interface: "web", parent: c2.id });
    own.forgetThread(p2.id, "lyrica", { children: true });
    expect([own.getThread(c2.id), own.getThread(b2.id)]).toEqual([undefined, undefined]);
  });

  it("makes projects of top-level threads only, and keeps their branches in the project", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const project = own.createThread({ interface: "web", project: true, title: "Homelab" });
    expect(project).toMatchObject({ project: true });
    const thread = own.createThread({ interface: "web", parent: project.id, child: true, title: "DNS" });
    expect(() => own.setProject(thread.id)).toThrow(/top-level/);
    expect(() => own.createThread({ interface: "web", parent: project.id, child: true, project: true })).toThrow(/top-level/);
    expect([own.projectOf(project.id), own.projectOf(thread.id)]).toEqual([project.id, project.id]);
    // A child of a project's thread is refused, as for any child thread.
    expect(() => own.createThread({ interface: "web", parent: thread.id, child: true })).toThrow(/can't start child threads/);

    own.appendEntry(thread.id, { piId: "u1", role: "user", data: {}, text: "use the router for DNS" });
    const branch = own.branchThread(thread.id, 1);
    expect(branch).toMatchObject({ parent: project.id, child: true });
    own.appendEntry(project.id, { piId: "u1", role: "user", data: {}, text: "two at a time" });
    expect(own.branchThread(project.id, 1)).toMatchObject({ parent: project.id, child: true });
    expect(own.projectThreads(project.id)).toHaveLength(4);

    // Making a project of a thread that has children makes them the project's threads.
    const plain = own.createThread({ interface: "web" });
    const kid = own.createThread({ interface: "web", parent: plain.id, child: true });
    expect(own.projectOf(kid.id)).toBeUndefined();
    own.setProject(plain.id);
    expect(own.projectOf(kid.id)).toBe(plain.id);
  });

  it("rewinds turns a branch still holds: their lines stay, and citations resolve through the copy", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const t = own.createThread({ interface: "web" });
    own.appendEntry(t.id, { piId: "u1", role: "user", data: {}, text: "the kettle is copper" });
    const kept = own.appendEntry(t.id, { piId: "a1", role: "assistant", data: {}, text: "a copper kettle" });
    const branch = own.branchThread(t.id, 2);
    const note = own.addLine(own.createPage({ title: "Kitchen", summary: "The kitchen" }, "lyrica"), "{user} has a copper kettle", { author: "lyrica", thread: t.id, sources: [kept] });
    own.setUnlogged(branch.id, true);
    own.appendEntry(branch.id, { piId: "u2", role: "user", data: {}, text: "off the record" });

    expect(own.truncateThread(t.id, 1, "lyrica").removed).toBe(2);
    expect(own.get(note)).toBeDefined();
    expect(own.isExcludedSource(kept)).toBe(false);
    expect(own.entryWindow(kept, 0).map((e) => [e.id, e.text])).toEqual([[kept, "a copper kettle"]]);
    expect(own.entryWindow(kept, 4, t.id).map((e) => e.text)).toEqual(["the kettle is copper", "a copper kettle"]);
    expect(own.search("copper").filter((h) => h.kind === "entry").map((h) => h.id).sort()).toEqual([`e:${t.id}#1`, kept]);
    expect(own.loadEntries(branch.id)).toHaveLength(3);
    // The last copy goes: so do the words in the index and the line that rests on them.
    own.truncateThread(branch.id, 2, "lyrica");
    expect(own.get(note)).toBeUndefined();
    expect(own.search("copper").map((h) => h.id)).toEqual([`e:${t.id}#1`]);
    own.forgetThread(branch.id, "lyrica");
    expect(own.search("copper")).toEqual([]);
    expect(own.unembedded("m", 10)).toEqual([]);
  });

  it("opens a past thread, and pages through it, across the numbers a rewind left out", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const { own } = view;
    const t = own.createThread({ interface: "web" }).id, asking = own.createThread({ interface: "web" }).id;
    const say = (n: number) => own.appendEntry(t, { piId: `m${n}`, role: "user", data: {}, text: `x${n}` });
    for (let n = 1; n <= 10; n++) say(n);
    own.truncateThread(t, 2, "lyrica");
    for (let n = 11; n <= 16; n++) say(n);
    const read = (id: string, page?: "back" | "on") => readView(scopeOf(view, asking), id, asking, page)?.entries?.map((e) => e.text);
    expect(read(`t:${t}`)).toEqual(["x1", "x11", "x12", "x13", "x14"]);
    expect(read(`e:${t}#1`, "on")).toEqual(["x11", "x12", "x13", "x14", "x15", "x16"]);
    expect(read(`e:${t}#12`, "back")).toEqual(["x1", "x11"]);
    own.truncateThread(t, 1, "lyrica");
    say(17);
    expect(read(`t:${t}`)).toEqual(["x17"]);
    view.close();
  });
});

describe("on disk", () => {
  it("holds no memory or thread text in plaintext", async () => {
    const { memory, users, ada } = await setup();
    const view = memory.openThreadView(ada.id, "private");
    const s = said(view.own, "MARKERTHREADTEXT");
    view.own.addLine(view.own.createPage({ title: "MARKERPAGE", summary: "MARKERSUMMARY" }, "lyrica"), "MARKERLINETEXT", { author: "lyrica", thread: s.thread, sources: [s.entry] });
    const general = memory.openThreadView(ada.id, "general");
    said(general.own, "MARKERGENERAL");
    const dir = users.userDir(ada.id);
    const files = readdirSync(dir);
    expect(files).toEqual(expect.arrayContaining(["general.db", "private.db"]));
    for (const f of files) expect(readFileSync(join(dir, f)).toString("latin1")).not.toMatch(/MARKER/);
    view.close();
    general.close();
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).toString("latin1")).not.toMatch(/MARKER/);
  });
});

describe("watches", () => {
  it("round-trips the record a relay makes, a poll's state and a webhook's mark, and settles a watch to its end", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const t = own.createThread({ interface: "cli" });
    const at = "2026-01-01T00:00:00.000Z";
    const id = own.addWatch(t.id, { repo: "ada/lyrica", kind: "forgejo", host: "forge.lan", account: "forge", number: 12 }, at);
    expect(own.watches(t.id)).toEqual([
      { id, thread: t.id, repo: "ada/lyrica", kind: "forgejo", host: "forge.lan", account: "forge", number: 12, head: null, headSince: at, notifiedHeads: [], seenReviews: [], createdAt: at },
    ]);

    // A poll saves decision state, and a signed webhook marks its arrival.
    const state = { head: "abc123", headSince: "2026-01-02T00:00:00.000Z", notifiedHeads: ["abc123"], seenReviews: ["ada:approved"] };
    expect(own.updateWatch(id, state)).toBe(true);
    own.markWatchWebhook(id, "2026-01-03T00:00:00.000Z");
    expect(own.watches()[0]).toMatchObject({ ...state, webhookAt: "2026-01-03T00:00:00.000Z" });

    // Settling the end removes the watch and records the wake-up once.
    const wakeId = own.settleWatch(id, state, true, { thread: t.id, dueAt: "2026-01-03T00:00:00.000Z", text: "PR #12: checks finished." });
    expect(typeof wakeId).toBe("number");
    expect(own.watches()).toEqual([]);
    expect(own.wakeups(t.id)).toEqual([{ id: wakeId, thread: t.id, dueAt: "2026-01-03T00:00:00.000Z", note: "PR #12: checks finished.", setAt: "2026-01-03T00:00:00.000Z", source: "forge" }]);
    // Settling a watch that is gone changes nothing.
    expect(own.settleWatch(id, state, false, null)).toBeUndefined();

    // A kept watch saves the state and adds no wake-up; it can then be removed.
    const id2 = own.addWatch(t.id, { repo: "ada/notes", kind: "github", host: "github.com", account: "gh", number: 3 }, at);
    expect(own.settleWatch(id2, state, false, null)).toBeUndefined();
    expect(own.watches(t.id)).toHaveLength(1);
    expect(own.watches(t.id)[0]).toMatchObject(state);
    expect(own.removeWatch(id2)).toBe(true);
    expect(own.removeWatch(id2)).toBe(false);
  });

  it("removes a watch with its thread", async () => {
    const { memory, ada } = await setup();
    const { own } = memory.openThreadView(ada.id, "general");
    const t = own.createThread({ interface: "cli" });
    own.addWatch(t.id, { repo: "ada/lyrica", kind: "forgejo", host: "forge.lan", account: "forge", number: 1 }, "2026-01-01T00:00:00.000Z");
    own.forgetThread(t.id, "lyrica");
    expect(own.watches()).toEqual([]);
  });
});

describe("credentials stay out of memory", () => {
  it("redacts every memory layer and edit, keeps revisions clean, and leaves conversation intact", async () => {
    const { memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const token = "ghp_" + "a".repeat(40);
    const text = `Ada uses GH_TOKEN: ${token}`;
    const clean = "Ada uses GH_TOKEN: [secret removed]";
    const source = said(view.own, text);
    const page = view.own.createPage({ title: token, summary: token, slug: "fiction" }, "lyrica");
    const line = view.own.addLine(page, text, { author: "lyrica", sources: [source.entry] });
    const journal = view.own.addJournal(text, "sleep");
    view.own.putWake(text, "sleep");
    const run = view.own.startSleepRun("manual", new Date().toISOString());
    const item = view.own.addItem(run, { kind: "question", text });
    const project = view.own.createThread({ interface: "cli", project: true });
    view.close();
    const owner = memory.openOwnerView(ada.id);
    try {
      expect(owner.general.get(line)?.text).toBe(clean);
      expect(owner.general.get(page)).toMatchObject({ text: `- ${clean}`, title: "[secret removed]", summary: "[secret removed]" });
      expect(owner.general.getItem(item)?.text).toBe(clean);
      owner.general.setProjectInstructions(project.id, text, `user:${ada.id}`);
      expect(owner.general.get(`p:${projectSlug(project.id)}`)?.instructions).toBe(clean);
      expect(owner.general.get(journal)?.text).toBe(clean);
      expect(owner.general.get("wake")?.text).toBe(clean);
      expect(owner.general.entryWindow(source.entry, 0)[0]?.text).toBe(text);
      for (const id of [line, journal, "wake"]) {
        owner.general.edit(id, { text: `password="fictional value" ${text}` }, `user:${ada.id}`);
        expect(owner.general.get(id)?.text).toBe(`password=[secret removed] ${clean}`);
        expect(JSON.stringify(owner.general.revisions(id))).not.toContain(token);
      }
    } finally { owner.close(); }
  });
});

describe("sleep history", () => {
  it("prunes runs older than 90 days, keeping the watermark's, the newest and Undo's", async () => {
    const { keyring, users, memory, ada } = await setup();
    const view = memory.openThreadView(ada.id, "general");
    const consolidated = { tidy: { thread: "t", done: true } };
    const night = (skip?: boolean) => {
      if (skip) return view.own.recordSleepRun("scheduled", "no-activity");
      const id = view.own.startSleepRun("scheduled", new Date().toISOString());
      view.own.updateSleepRun(id, { status: "complete", phases: consolidated, finished: true });
      return id;
    };
    const oldest = night();
    const floor = night();
    const skipped = night(true);
    const item = view.own.addItem(skipped, { kind: "thought", text: "A thought." });
    view.own.dismissItem(item);
    const open = view.own.addItem(skipped, { kind: "question", text: "A question?" });
    const recent = night();
    const recentSkip = night(true);
    // Age every run but the last two past 90 days.
    const raw = openEncrypted(join(users.userDir(ada.id), "general.db"), { raw: keyring.subkey(ada.id, "pool:general") });
    const age = raw.prepare("UPDATE sleep_runs SET started_at = ?, until = ?, finished_at = ? WHERE id = ?");
    for (const [i, id] of [oldest, floor, skipped].entries()) {
      const at = new Date(Date.now() - (200 - i) * 24 * 3600_000).toISOString();
      age.run(at, at, at, id);
    }
    raw.close();
    try {
      expect(view.own.pruneSleepRuns()).toBe(2);
      expect(view.own.listSleepRuns(10).map((r) => r.id)).toEqual([recentSkip, recent, floor]);
      // An item still open stays, though its run went; a dismissed one goes.
      expect(view.own.getItem(open)).toBeDefined();
      expect(view.own.getItem(item)).toBeUndefined();
      expect(view.own.watermark()).toBe(view.own.getSleepRun(recent)!.until);
    } finally { view.close(); }
    // Undoing the recent night leaves the kept older one as the watermark, and that one is too old to undo.
    const owner = memory.openOwnerView(ada.id);
    try {
      owner.general.undoSleepRun(recent, `user:${ada.id}`);
      expect(owner.general.watermark()).toBe(owner.general.getSleepRun(floor)!.until);
      expect(owner.general.sleepUndoBlock(floor)).toBe("That night is more than 90 days old.");
    } finally { owner.close(); }
  });
});

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratchDb = () => { const dir = mkdtempSync(join(tmpdir(), "lyrica-push-")); dirs.push(dir); return openEncrypted(join(dir, "user.db"), { raw: Buffer.alloc(32, 7) }); };

it("keeps durable text-free delivery IDs", () => {
  const db = scratchDb();
  migrate(db, "user");
  const store = new PushStore(db);
  store.save({ url: "https://receiver.example/secret", token: "secret", link: false, origin: "https://app.example" });
  expect(new PushStore(db).settings()?.token).toBe("secret");
  store.sent(["question:1"], 100);
  expect(new PushStore(db).pending(["question:1", "question:2"], 200)).toEqual(["question:2"]);
  store.pending([], 300);
  expect(store.pending(["question:1"], 400)).toEqual(["question:1"]);
  store.sent(["question:1"], 100);
  expect(store.pending(["question:1"], 31 * 86400_000)).toEqual(["question:1"]);
  store.off();
  expect(store.settings()).toBeUndefined();
  db.close();
});

/** A user's folder holding the given files, and the keyring and users wipePools needs. */
function home(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), "lyrica-wipe-")); dirs.push(root);
  const dir = join(root, "ada"); mkdirSync(dir);
  for (const f of files) writeFileSync(join(dir, f), f);
  const self = openEncrypted(join(root, "self.db"), { raw: Buffer.alloc(32, 7) });
  migrate(self, "self");
  const keyring = { self: () => self } as unknown as Keyring;
  const users = { all: () => [{ id: "ada" }], userDir: () => dir } as unknown as Users;
  return { dir, wipe: (keep: boolean) => wipePools(keyring, users, undefined, keep), files: () => readdirSync(dir).sort() };
}

describe("wipePools keeping skills", () => {
  it("sets each pool aside with its WAL files, whatever order the folder lists them in", () => {
    const h = home(["general.db-wal", "general.db", "general.db-shm", "private.db", "user.db"]);
    h.wipe(true);
    expect(h.files()).toEqual(["general.keep.db", "general.keep.db-shm", "general.keep.db-wal", "private.keep.db", "user.db"]);
  });

  it("leaves a pool already set aside as it is, and a wipe without keeping deletes it", () => {
    const h = home(["general.keep.db", "general.keep.db-wal", "general.db", "general.db-wal", "user.db"]);
    h.wipe(true);
    expect(h.files()).toEqual(["general.keep.db", "general.keep.db-wal", "user.db"]);
    h.wipe(false);
    expect(h.files()).toEqual(["user.db"]);
  });
});
