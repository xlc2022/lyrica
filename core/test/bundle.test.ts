// A thread or project as a Lyrica file carries it (docs/daemon.md, "Export and import of threads and projects"): the round trip keeps each
// message's "Do not log" flag and the memories that came from the thread, and a file without memories is the
// conversation alone.
import { describe, expect, it } from "vitest";
import { exportBundle, importBundle, Memory, Users, type BundleContents, type OwnerView } from "../src/index.ts";
import { freshKeyring, profile } from "./helpers.ts";

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  return { ada, memory: new Memory(keyring, users) };
}

const msg = (role: string, text: string, id: string, parentId: string | null) => ({ piId: id, role, data: { type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } }, text });
/** Through JSON, as a file would carry it. */
const viaFile = (c: BundleContents): BundleContents => ({ ...JSON.parse(JSON.stringify({ threads: c.threads, memories: c.memories })), entries: new Map(JSON.parse(JSON.stringify([...c.entries]))) });
const same = (c: BundleContents) => new Map(c.threads.map((t) => [t.thread.id, t.thread.id]));

/** A project with one thread: a logged message, one written while "Do not log" was on, a recall, and a note from the first. */
function project(memory: Memory, userId: string) {
  const view = memory.openThreadView(userId, "general");
  const own = view.own;
  const chat = own.createThread({ interface: "web", title: "Greenhouse", project: true, goal: "Build the greenhouse" });
  const work = own.createThread({ interface: "web", parent: chat.id, child: true, title: "Foundations" });
  const first = own.appendEntry(work.id, msg("user", "The slab is four metres by three.", "u1", null));
  own.appendEntry(work.id, { piId: "c1", role: "assistant", data: { type: "message", id: "c1", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "recall", arguments: { query: "slab" } }] } }, text: "recall({})" });
  own.appendEntry(work.id, { piId: "r1", role: "toolResult", data: { type: "message", id: "r1", parentId: "c1", message: { role: "toolResult", toolName: "recall", toolCallId: "t1", content: [{ type: "text", text: "nothing yet" }] } }, text: "nothing yet" });
  own.setUnlogged(work.id, true);
  own.appendEntry(work.id, msg("user", "The neighbour's fence is rotten.", "u2", "r1"));
  own.setUnlogged(work.id, false);
  const [note] = own.addNotes([{ text: "The greenhouse slab is four metres by three", source: first }], { author: "lyrica", thread: work.id });
  own.appendEntry(work.id, msg("assistant", `Noted the slab [${note}].`, "a1", "u2"));
  own.pinEntry(work.id, 1, true);
  own.putPage({ slug: `project-${chat.id.replace("/", "-")}`, title: "Greenhouse", summary: "the build", text: `A slab of four by three [${note}].` }, "sleep");
  view.close();
  const o = memory.openOwnerView(userId);
  o.general.setProjectInstructions(chat.id, "Ask {user} before buying glass.", `user:${userId}`);
  o.close();
  return { chat: chat.id, work: work.id, note: note! };
}

const flags = (o: OwnerView, thread: string) => o.general.wholeEntries(thread).map((e) => [e.n, e.unlogged, !!e.pinned]);

describe("a thread or project as a Lyrica file", () => {
  it("comes back as it was after a delete: each message's flag, the pin, the notes and the project page", async () => {
    const { memory, ada } = await setup();
    const p = project(memory, ada.id);
    const o = memory.openOwnerView(ada.id);
    const file = viaFile(exportBundle(o, "general", p.chat, { children: true, memories: true }));
    expect(file.threads.map((t) => t.thread.title)).toEqual(["Greenhouse", "Foundations"]);
    expect(file.threads[0]!.instructions).toBe("Ask {user} before buying glass.");
    expect(file.memories!.count).toBe(2);
    const before = flags(o, p.work);
    expect(before).toEqual([[1, false, true], [2, false, false], [3, false, false], [4, true, false], [5, false, false]]);
    o.general.forgetProjectMemory(p.chat, `user:${ada.id}`);
    o.general.forgetThread(p.chat, `user:${ada.id}`, { children: true });
    expect(o.general.getThread(p.work)).toBeUndefined();
    expect(o.general.get(p.note)).toBeUndefined();

    const back = importBundle(o, "general", file, { ids: same(file), memories: true, author: `user:${ada.id}` });
    expect(back.threads.map((t) => t.id)).toEqual([p.chat, p.work]);
    expect(back.root).toMatchObject({ project: true, goal: "Build the greenhouse" });
    expect(o.general.getThread(p.work)).toMatchObject({ parent: p.chat, child: true });
    expect(flags(o, p.work)).toEqual(before);
    // What was said while "Do not log" was on is never searchable; the rest is.
    expect(o.general.search("fence").length).toBe(0);
    expect(o.general.search("slab metres").some((h) => h.id === `e:${p.work}#1`)).toBe(true);
    // The note came back as hers, still citing the message; the page is sleep's, with the user's instructions.
    const note = o.general.listMemories("note", { limit: 10 })[0]!;
    expect(note).toMatchObject({ origin: "lyrica" });
    expect(o.general.cameFrom(note.id)).toContain(`e:${p.work}#1`);
    const page = o.general.pageForProject(p.chat)!;
    expect(page).toMatchObject({ origin: "sleep" });
    expect(page.instructions).toContain("before buying glass");
    expect(back.memories).toMatchObject({ linksWorded: 0 });
    o.close();
  });

  it("imports a second copy under new IDs, with every link following", async () => {
    const { memory, ada } = await setup();
    const p = project(memory, ada.id);
    const o = memory.openOwnerView(ada.id);
    const file = viaFile(exportBundle(o, "general", p.chat, { children: true, memories: true }));
    const ids = new Map([[p.chat, "web/00000001"], [p.work, "web/00000002"]]);
    expect(() => importBundle(o, "general", file, { ids: same(file), memories: true, author: `user:${ada.id}` })).toThrow(/already taken/);
    const copy = importBundle(o, "general", file, { ids, memories: true, author: `user:${ada.id}` });
    expect(copy.threads.map((t) => t.id)).toEqual(["web/00000001", "web/00000002"]);
    // The same notes are already here, so none is written twice; the copy's project gets its own page.
    expect(copy.memories).toMatchObject({ duplicates: 1 });
    expect(o.general.pageForProject("web/00000001")?.text).toContain("four by three");
    // The first import refused left nothing behind.
    expect(o.general.listThreads({ includeHidden: true }).length).toBe(4);
    o.close();
  });

  it("without memories is the conversation alone: no lookups, no citations, no notes, the chain whole", async () => {
    const { memory, ada } = await setup();
    const p = project(memory, ada.id);
    const o = memory.openOwnerView(ada.id);
    const file = viaFile(exportBundle(o, "general", p.work, { children: false, memories: false }));
    expect(file.memories).toBeUndefined();
    const sent = JSON.stringify([...file.entries]);
    expect(sent).not.toContain("recall");
    expect(sent).not.toContain(p.note);
    const copy = importBundle(o, "general", file, { ids: new Map([[p.work, "web/00000003"]]), memories: false, author: `user:${ada.id}` });
    // Exported on its own with no project to go back to: an ordinary thread.
    expect(copy.root).toMatchObject({ child: false, project: false });
    expect(copy.root.parent).toBeUndefined();
    const entries = o.general.wholeEntries("web/00000003");
    expect(entries.map((e) => [e.n, e.unlogged])).toEqual([[1, false], [2, true], [3, false]]);
    expect((entries[1]!.data as { parentId: string }).parentId).toBe("u1");
    o.close();
  });

  it("a whole file imported without its memories is stored as the conversation alone", async () => {
    const { memory, ada } = await setup();
    const p = project(memory, ada.id);
    const o = memory.openOwnerView(ada.id);
    const task = "Restore the fixture.".padEnd(600, " Check the imported thread.");
    o.general.setCodeTask(p.work, task, "Exported the fixture");
    const file = viaFile(exportBundle(o, "general", p.work, { children: false, memories: true }));
    const { root } = importBundle(o, "general", file, { ids: new Map([[p.work, "web/00000004"]]), memories: false, author: `user:${ada.id}` });
    expect(o.general.codeTask(root.id)).toMatchObject({ task, done: "Exported the fixture" });
    expect(JSON.stringify(o.general.wholeEntries(root.id))).not.toContain("recall");
    expect(o.general.listMemories("note", { limit: 10 }).length).toBe(1);
    o.close();
  });
});
