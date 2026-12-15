import { describe, expect, it } from "vitest";
import { memorySections } from "../src/index.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { withMemory } from "./helpers.ts";

describe("automatic recall with a reranker", () => {
  it("shows only what the reranker says is about the message, the surest first, and as found when it is away", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const other = view.own.createThread({ interface: "cli" }).id;
    const texts = ["the basil on the balcony has holes in its leaves", "basil pesto wants pine nuts", "the basil seedlings go outside in May", "basil is the name of the plumber", "basil tea, said the neighbour, cures nothing",
      "basil and thyme share a pot", "the basil recipe book is overdue"];
    // A page each, so a line brings no neighbour along.
    const ids = texts.map((text, i) => lineOn(view.own, `Subject ${i}`, text, { thread: other }));
    const ctx = { threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true };
    const shown = (recall?: string) => (recall ?? "").split("\n").filter((l) => l.startsWith("- [")).map((l) => l.slice(3, l.indexOf("]")));

    const asFound = shown((await memorySections(view, "what is wrong with my basil", ctx)).recall);
    expect(asFound).toHaveLength(5);

    // The judge reads each line whole and is asked about the message itself.
    const heard: { message: string; texts: string[] }[] = [];
    const about = (word: string, sure = 0.99) => async (message: string, read: string[]) => { heard.push({ message, texts: read }); return read.map((t) => (t.includes(word) ? sure + (t.includes("holes") ? 0.005 : 0) : 0.4)); };
    const garden = shown((await memorySections(view, "what is wrong with my basil", { ...ctx, rerank: about("the basil") })).recall);
    expect(heard[0]!.message).toBe("what is wrong with my basil");
    // A line is read with its page's title: its subject.
    expect([...heard[0]!.texts].sort()).toEqual(texts.map((t, i) => `Subject ${i}: ${t}`).sort());
    expect(garden[0]).toBe(ids[0]);
    expect([...garden].sort()).toEqual([ids[0], ids[2], ids[6]].sort());

    // A memory plainly about its message scored 0.885 on a real deployment: it is shown; 0.7 is not.
    expect(shown((await memorySections(view, "what is wrong with my basil", { ...ctx, rerank: about("the basil", 0.885) })).recall)).toHaveLength(3);
    expect((await memorySections(view, "what is wrong with my basil", { ...ctx, rerank: about("the basil", 0.7) })).recall).toBeUndefined();

    // Nothing is about the message: nothing comes up. A reranker that is away, slow or answers short changes nothing.
    expect((await memorySections(view, "what is wrong with my basil", { ...ctx, rerank: about("zebra") })).recall).toBeUndefined();
    for (const rerank of [async () => { throw new Error("away"); }, async () => undefined, async () => [1]]) {
      expect(shown((await memorySections(view, "what is wrong with my basil", { ...ctx, rerank })).recall)).toEqual(asFound);
    }
  });
});
