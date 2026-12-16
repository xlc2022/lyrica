import { describe, expect, it } from "vitest";
import { ABOUT_USER, projectSlug, type PoolStore } from "@lyrica/core";
import { assemble, DEFAULT_BUDGETS, memorySections, type MemorySections } from "../src/index.ts";
import { WORDS_ONLY } from "../src/memory.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { withMemory } from "./helpers.ts";

// Automatic recall as the prompt gets it (docs/memory.md, "Recall"): which lines reach the judge, and how the chosen
// ones are packed into the turn's <recall> section. Every text here is made up.

/** The line IDs of a recall section, in the order it shows them. */
const shownIds = (recall?: string) => [...(recall ?? "").matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1]!);

async function setup() {
  const m = await withMemory();
  const t = m.thread();
  const other = t.view.own.createThread({ interface: "cli" }).id;
  const ctx = { threadId: t.threadId, user: { id: m.user.id, profile: m.user.profile }, recall: true };
  return { ...m, ...t, other, ctx };
}

/** A page of lines, in order, with their IDs. */
function page(store: PoolStore, title: string, texts: string[], thread: string): string[] {
  return texts.map((text) => lineOn(store, title, text, { thread }));
}

describe("automatic recall: what is packed into the prompt", () => {
  it("shows a page's lines in the page's own order, ranges merged, with a gap marked between ranges apart", async () => {
    const s = await setup();
    // Two hits on one page, lines 4 and 2: their sections (3-5 and 1-3) overlap.
    const bike = page(s.view.own, "The bike", ["the frame is steel", "the chain squeaks in the rain", "the saddle is leather", "the chain was oiled in May", "the bell is brass"], s.other);
    // Line 4 is the stronger hit, so its page section is reached first.
    const merged = await memorySections(s.view, "was the chain oiled", s.ctx);
    expect(shownIds(merged.recall)).toEqual(bike);
    expect(merged.recall).not.toContain("…");

    // Two hits far apart on one page, lines 2 and 6: two ranges, in order, with the gap marked.
    const boat = page(s.view.own, "The boat", ["the hull is blue", "the anchor rope frays", "the mast is new", "the sail is white", "the rudder sticks", "the anchor chain rusts", "the deck is teak"], s.other);
    const apart = await memorySections(s.view, "the anchor", s.ctx);
    expect(shownIds(apart.recall)).toEqual([boat[0], boat[1], boat[2], boat[4], boat[5], boat[6]]);
    const section = apart.recall!.slice(apart.recall!.indexOf(`[${boat[2]}]`), apart.recall!.indexOf(`[${boat[4]}]`));
    expect(section).toContain("\n- …\n");
  });

  it("never spends the judge's ten places on lines the prompt already holds whole", async () => {
    const s = await setup();
    const about = s.view.own.createPage({ slug: "about-user", title: "About Ada", summary: "who Ada is" }, "lyrica");
    expect(about).toBe(ABOUT_USER);
    const known = Array.from({ length: 10 }, (_, i) => s.view.own.addLine(ABOUT_USER, `{user} drinks green tea number ${i} in the morning`, { author: "lyrica" }));
    const fresh = lineOn(s.view.own, "Kitchen", "the tea kettle whistles too loud", { thread: s.other });
    const heard: string[][] = [];
    const rerank = async (_m: string, texts: string[]) => { heard.push(texts); return texts.map(() => 0.95); };
    const got = await memorySections(s.view, "green tea", { ...s.ctx, rerank });
    // The page about the user is in the prompt whole.
    expect(known).toHaveLength(10);
    expect(got.about).toContain("green tea number 0");
    expect(heard[0]!.some((t) => t.includes("kettle"))).toBe(true);
    expect(heard[0]!.some((t) => t.includes("green tea number"))).toBe(false);
    expect(shownIds(got.recall)).toEqual([fresh]);
  });

  it("leaves out a project's main page lines, which every thread of the project starts with whole", async () => {
    const s = await setup();
    const project = s.view.own.createThread({ interface: "web", project: true, title: "Boat" }).id;
    const thread = s.view.own.createThread({ interface: "web", parent: project, child: true }).id;
    const main = s.view.own.mainPageOf(project)?.id ?? s.view.own.createPage({ slug: projectSlug(project), title: "Boat", summary: "the boat project", project }, "lyrica");
    const known = s.view.own.addLine(main, "the anchor is a Danforth", { author: "lyrica" });
    const fresh = lineOn(s.view.own, "Mooring", "the anchor chain is 30 metres", { thread });
    const got = await memorySections(s.view, "anchor", { ...s.ctx, threadId: thread });
    expect(got.project).toContain(known);
    expect(shownIds(got.recall)).toEqual([fresh]);
  });

  it("finds a short question's fact after a long pasted preamble", async () => {
    const s = await setup();
    const fact = lineOn(s.view.own, "Gate", "the gate code is 4417", { thread: s.other });
    expect(shownIds((await memorySections(s.view, "the gate code?", s.ctx)).recall)).toEqual([fact]);
    // A pasted log of many distinct words, then the request.
    const preamble = Array.from({ length: 300 }, (_, i) => `step${i} ok`).join(" ").slice(0, 2950);
    const heard: string[] = [];
    const rerank = async (message: string, texts: string[]) => { heard.push(message); return texts.map(() => 0.95); };
    const got = await memorySections(s.view, `${preamble}\n\nthe gate code?`, { ...s.ctx, rerank });
    expect(shownIds(got.recall)).toEqual([fact]);
    // The judge is asked about the message whole; the reranker's own cut keeps its end (core/test/rerank.test.ts).
    expect(heard[0]!.endsWith("the gate code?")).toBe(true);
  });

  it("fits every chosen line in the recall budget, adding neighbours only while there is room, and reports what was shown", async () => {
    const s = await setup();
    const filler = (i: number, side: string) => `${side} ${i}: ${"a long note on nothing much at all, ".repeat(16)}`.slice(0, 500);
    const hits = Array.from({ length: 5 }, (_, i) => {
      const [, hit] = page(s.view.own, `A subject with a long and descriptive title, number ${i}`, [filler(i, "before"), `the kettle fact ${i} ${"says something useful about kettles ".repeat(16)}`.slice(0, 500), filler(i, "after")], s.other);
      return hit!;
    });
    const memory: MemorySections = await memorySections(s.view, "kettle", s.ctx);
    const { turn } = assemble({ persona: { core: [], topics: [] }, topics: [], memory, profile: s.user.profile, now: new Date(0) });
    const recall = /<recall>\n([\s\S]*)\n<\/recall>/.exec(turn)![1]!;
    expect(recall.length).toBeLessThanOrEqual(DEFAULT_BUDGETS.recall);
    expect(recall).not.toMatch(/\n…$/);
    for (const h of hits) expect(recall).toContain(`[${h}]`);
    // Words only (no Embeddings model here), said within the budget.
    expect(recall).toContain(WORDS_ONLY);
    // What was shown, from the packed section: the five hits, and the neighbours that fitted.
    expect(memory.recalled?.lines).toEqual(expect.arrayContaining(hits));
    expect(memory.recalled?.lines).toHaveLength(5);
    expect(new Set([...memory.recalled!.lines, ...memory.recalled!.context])).toEqual(new Set(shownIds(recall)));
  });
});
