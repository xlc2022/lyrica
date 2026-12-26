import { describe, expect, it } from "vitest";
import { scopeOf } from "@lyrica/core";
import { memorySections } from "../src/index.ts";
import { saveLine } from "../src/tools.ts";
import { formatEntry, formatHit, inContext, localOnlyWords, saysWordsOnly, search, WORDS_ONLY, wordsOnlyNote } from "../src/memory.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { withMemory } from "./helpers.ts";

const say = (own: Parameters<typeof memorySections>[0]["own"], thread: string, role: string, text: string) =>
  own.appendEntry(thread, { piId: `${role}-${Math.random()}`, role, data: { type: "message", message: { role, content: [{ type: "text", text }] } }, text });

describe("a past message the recall tool finds", () => {
  it("names its thread and, when short, what it answered", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const old = view.own.createThread({ interface: "cli", title: "Board  rebuild" }).id;
    say(view.own, old, "user", "Did the isopropyl get all the old thermal paste off the board?");
    const reply = say(view.own, old, "assistant", "Yes, it is completely clean.");
    say(view.own, old, "user", `The case is completely clean as well, and ${"the fans spin quietly again ".repeat(6)}`);
    say(view.own, old, "toolResult", "The lighthouse keeper's cottage is completely clean on weekends.");
    const at = scopeOf(view, threadId);
    const user = { id: m.user.id, profile: m.user.profile };
    const found = inContext(at, search(at, "completely clean", {})).map((h) => formatHit(h, user)).join("\n");
    expect(found).toContain(`[${reply}] (entry by you, `);
    expect(found).toMatch(/thread "Board rebuild"\) Yes, it is completely clean\. \(replying to Ada: "Did the isopropyl get all the old thermal paste off the board\?"\)/);
    // A longer message stands on its own: only its thread comes along. A tool result is neither's words.
    expect(found).toMatch(/\(entry by Ada, \d{4}-\d{2}-\d{2}, thread "Board rebuild"\) The case is completely clean as well[^\n(]*$/m);
    expect(found).toMatch(/\(tool result, \d{4}-\d{2}-\d{2}, thread "Board rebuild"\) The lighthouse keeper/);
  });
});

describe("a stored time shown to the agent", () => {
  it("is in the user's time zone, as the date line is", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const profile = { ...m.user.profile, timeZone: "Asia/Tokyo" };
    const id = view.own.appendEntry(threadId, { piId: "late", role: "user", data: { type: "message", message: { role: "user", content: [{ type: "text", text: "The lighthouse is lit." }] } }, text: "The lighthouse is lit." }, "2026-10-22T19:30:00.000Z");
    const at = scopeOf(view, threadId);
    expect(formatHit(search(at, "lighthouse", {})[0]!, { id: m.user.id, profile })).toContain("2026-10-23");
    expect(formatEntry(view.own.latestEntries(threadId, 1)[0]!, "Asia/Tokyo")).toBe(`[${id}] user (2026-10-23 04:30): The lighthouse is lit.`);
  });
});

describe("automatic recall", () => {
  it("shows the page sections about the message, never a past message, a dream or WAKE's own words", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const old = view.own.createThread({ interface: "cli", title: "Coast" }).id;
    const said = say(view.own, old, "user", "The lighthouse by the railway is painted red and white.");
    const before = lineOn(view.own, "The coast", "The harbour is small", { thread: old, entry: said });
    const line = lineOn(view.own, "The coast", "The lighthouse by the railway is red and white", { thread: old, entry: said });
    const after = lineOn(view.own, "The coast", "The keeper is called Sam", { thread: old, entry: said });
    lineOn(view.own, "The coast", "The ferry leaves at nine", { thread: old, entry: said });
    view.own.addJournal("I dreamed of a lighthouse at the end of a railway line.", "sleep");
    const ctx = { threadId, user: { id: m.user.id, profile: m.user.profile } };
    const reached: string[] = [];
    const got = await memorySections(view, "a lighthouse by the railway", { ...ctx, recall: true, reached: (ids) => reached.push(...ids) });
    // The line comes with the lines around it, under its page, so the fact has its subject.
    expect(got.recall).toBe(`[p:the-coast] "The coast"\n- [${before}] The harbour is small\n- [${line}] The lighthouse by the railway is red and white\n- [${after}] The keeper is called Sam\n\n${WORDS_ONLY}`);
    // Every line shown is reached: the hit and the lines around it.
    expect(reached).toEqual([line, before, after]);
    // Not asked to recall (a later message of the thread): nothing is searched.
    expect((await memorySections(view, "a lighthouse by the railway", { ...ctx, recall: false })).recall).toBeUndefined();
  });

  it("keeps the lines saved in a local-only thread, and a page of only such lines, from a thread that may call a cloud model", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const quiet = view.own.createThread({ interface: "cli", title: "Quiet" }).id;
    const said = say(view.own, quiet, "user", "The zebra diagnosis came back.");
    const about = view.own.createPage({ slug: "about-user", title: "About {user}", summary: "who {user} is" }, "lyrica");
    view.own.addLine(about, "{user} likes zebras", { author: "lyrica", thread: threadId });
    view.own.addLine(about, "{user} got a zebra diagnosis", { author: "lyrica", thread: quiet, sources: [said] });
    lineOn(view.own, "Diagnosis", "The zebra diagnosis is benign", { thread: quiet, entry: said });
    const hide = localOnlyWords(view, [quiet]);
    const got = await memorySections(view, "zebra diagnosis", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true, hide });
    expect(got.about).toBe("- Ada likes zebras");
    expect(got.pageIndex).toBe("- [p:about-user] About Ada: who Ada is");
    expect(JSON.stringify(got)).not.toMatch(/diagnosis/i);
    // Without the switch, it is all there.
    expect(JSON.stringify(await memorySections(view, "zebra diagnosis", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true }))).toMatch(/benign/);
  });
  it("keeps a local-only project's title, summary and pages from a thread that may call a cloud model, a person's lines and empty pages too", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const own = view.own;
    const project = own.createThread({ interface: "web", project: true, title: "Otter sanctuary" }).id;
    const main = own.mainPage(project, "lyrica");
    own.editPage(main, { summary: "Plans for the otter sanctuary" }, "lyrica");
    // A person's own line cites no thread, and an empty page has no lines to judge it by: both are the project's.
    const owner = m.memory.openOwnerView(m.user.id);
    const notes = owner.general.createPage({ project, title: "Otter permits", summary: "Which permits the otters need" }, `user:${m.user.id}`);
    const typed = owner.general.addLine(notes, "The otter permit costs 40 euros", { author: `user:${m.user.id}` });
    const empty = owner.general.createPage({ project, title: "Otter budget", summary: "" }, `user:${m.user.id}`);
    owner.close();
    const hide = localOnlyWords(view, [project]);
    for (const id of [main, notes, typed, empty]) expect(hide?.(id), id).toBe(true);
    const got = await memorySections(view, "otter", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true, hide });
    expect(JSON.stringify(got)).not.toMatch(/otter/i);
    // Not local-only: the project is listed for threads outside it.
    expect((await memorySections(view, "otter", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: false })).pageIndex).toMatch(/Otter sanctuary": Plans for the otter sanctuary/);
    // Still so once the project is deleted and its pages are outside projects: a line added and a title kept there too.
    const after = m.memory.openOwnerView(m.user.id);
    after.general.forgetThread(project, `user:${m.user.id}`);
    expect(own.restsOn(project)).toBe(true);
    const more = after.general.addLine(notes, "The otter permit runs out in May", { author: `user:${m.user.id}` });
    for (const id of [notes, typed, empty, more]) expect(hide?.(id), id).toBe(true);
    expect(JSON.stringify(await memorySections(view, "otter", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true, hide }))).not.toMatch(/otter/i);
    expect(own.unembedded("cloud", 10, [project])).toEqual([]);
    expect(own.unembedded("local", 10).map((p) => p.id).sort()).toEqual([typed, more].sort());
    // Saved by title from a thread that can't see that page: a page of its own, which it can.
    const said = saveLine(view, scopeOf(view, threadId), { page: "Otter permits", summary: "Permits", text: "Ada asked about permits" }, { author: "lyrica", thread: threadId, hide });
    expect(hide?.(said.id!)).toBe(false);
    after.close();
  });

  it("in a private thread, says general memory was searched by words only when its model can't be used there", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread("private");
    const general = m.memory.openThreadView(m.user.id, "general");
    try {
      const old = general.own.createThread({ interface: "cli", title: "Coast" }).id;
      lineOn(general.own, "The coast", "The lighthouse is red and white", { thread: old });
      const asked: string[][] = [];
      // As Models.queryVectors answers when General's model is a cloud one: a vector for the private pool alone.
      const embed = async (_text: string, pools: readonly ("general" | "private")[]) => { asked.push([...pools]); return { private: { model: "m", values: Float32Array.from([1, 0]) } }; };
      const got = await memorySections(view, "the lighthouse", { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true, embed });
      expect(asked).toEqual([["private", "general"]]);
      const note = wordsOnlyNote(["general"], ["private", "general"]);
      expect(note).toMatch(/^\(General memory was searched by words only:/);
      expect(got.recall).toContain("The lighthouse is red and white");
      expect(got.recall!.endsWith(note)).toBe(true);
      expect(got.recall).not.toContain(WORDS_ONLY);
      // The recall marker counts it as a search by words only, as the full note.
      expect(saysWordsOnly(got.recall!) && saysWordsOnly(WORDS_ONLY)).toBe(true);
      expect(saysWordsOnly("The lighthouse is red")).toBe(false);
    } finally {
      general.close();
    }
  });
});
