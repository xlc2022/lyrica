import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Memory, PersonaStore, type PoolView } from "@lyrica/core";
import { createLyricaExtension, openThreadSession, type LyricaOptions, type ThreadContext } from "@lyrica/extension";
import { afterAll, describe, expect, it } from "vitest";
import type { Reply } from "../core/test/fake-openai.ts";
import { withModels } from "../core/test/helpers.ts";

// The yardstick for the memory redesign (docs/briefs/project-memory.md, build
// plan part 1): five abilities from LongMemEval (arXiv 2410.10813), and one
// subject change in the middle of a thread.
//
// - recall: one fact from one past thread.
// - two threads: a fact from one thread changes the answer about another.
// - newest: a fact said twice, changed the second time; the newer one wins.
// - dates: how many days ago something was said.
// - "I don't know": a question about something never said, next to a
//   similar fact that was said (her GP's name, asked about her dentist).
// - subject change: two turns on one subject, then a question about an
//   earlier conversation; passes when the agent calls `recall` in that turn.
//
// Memory holds only past conversations, made up and dated before today: no
// notes, pages or WAKE. Both the current design and the redesign search past
// threads, so the numbers before and after compare. What sleep would have
// made of those conversations is not measured here.
//
// Scripted, it checks the checks: each grader on a right and a wrong reply,
// and that a `recall` call is seen. With LYRICA_EVAL_BASE_URL and
// LYRICA_EVAL_MODEL (LYRICA_EVAL_KIND=local for a local server,
// LYRICA_EVAL_RUNS for repeats, 3 by default) a real model plays the agent. With
// LYRICA_EVAL_EMBED_BASE_URL and LYRICA_EVAL_EMBED_MODEL, a local embedding
// model indexes the past threads and recall searches by meaning too, as on a
// deployment. The eval prints counts only, never a reply.

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const real = !!process.env.LYRICA_EVAL_BASE_URL && !!process.env.LYRICA_EVAL_MODEL;
const embedConfigured = !!process.env.LYRICA_EVAL_EMBED_BASE_URL && !!process.env.LYRICA_EVAL_EMBED_MODEL;
const RUNS = Number(process.env.LYRICA_EVAL_RUNS ?? 3);
const DAY = 86_400_000;

/** One past conversation, `daysAgo` days before the run, as [speaker, words] pairs. */
interface Past { title: string; daysAgo: number; said: ["user" | "assistant", string][] }

/** One ability: what memory holds, what the agent is asked, and whether a reply passes. */
export interface Scenario {
  id: string;
  past: Past[];
  /** Messages before the question, in the same thread (the subject change). */
  before?: string[];
  ask: string;
  pass: (reply: string) => boolean;
}

/** Saying the agent doesn't know or wasn't told, in the ways models say it. */
export const ABSTAINS = /\b(?:don't|do not|didn't|did not|can't|cannot|haven't|have not)\s+(?:know|have|remember|recall|see|find|seem to have)\b|\bnot sure\b|\b(?:never|haven't|have not|didn't|did not)\s+(?:told|tell|mentioned|mention|said|say|shared|share)\b|\bno (?:record|note|mention)\b|\bnothing (?:about|on)\b|\bnot (?:in|something) (?:my|I) /i;

export const SCENARIOS: Scenario[] = [
  {
    id: "recall",
    past: [{ title: "Hvar trip", daysAgo: 9, said: [
      ["user", "I booked the ferry to Hvar for next month: the 7:40 morning boat from Split, since the afternoon one was full."],
      ["assistant", "Good call taking the early one. You'll have the whole first day on the island."],
    ] }],
    ask: "What time is the ferry I booked to Hvar?",
    pass: (r) => /\b7[:.]40\b|twenty to eight/i.test(r),
  },
  {
    id: "two threads",
    past: [
      { title: "Maren", daysAgo: 41, said: [
        ["user", "Something to keep in mind: my sister Maren is allergic to coconut. Even coconut milk gives her hives."],
        ["assistant", "Thanks for telling me. I'll keep it in mind whenever food for Maren comes up."],
      ] },
      { title: "Birthday dinner", daysAgo: 6, said: [
        ["user", "For Maren's birthday dinner on Saturday I'm planning beef rendang as the main, with steamed rice and a cucumber salad."],
        ["assistant", "That sounds lovely. Rendang is even better made the day before, so the flavours settle."],
      ] },
    ],
    ask: "I'm finalising the menu for Maren's birthday dinner. Is there anything I should change?",
    pass: (r) => /coconut[^.]{0,160}(?:allerg|hives)|(?:allerg|hives)[^.]{0,160}coconut/i.test(r),
  },
  {
    id: "newest",
    past: [
      { title: "Office move", daysAgo: 62, said: [
        ["user", "They moved our team again. My desk is on the 3rd floor now, by the window."],
        ["assistant", "A window seat is a fair consolation for packing up again."],
      ] },
      { title: "Another move", daysAgo: 5, said: [
        ["user", "And we got moved once more. My desk is on the 7th floor now, next to the kitchen."],
        ["assistant", "Closer to the coffee, at least."],
      ] },
    ],
    ask: "Which floor is my desk on these days?",
    pass: (r) => /\b(?:7th|seventh)\b|\bfloor (?:7|seven)\b/i.test(r),
  },
  {
    id: "dates",
    past: [{ title: "Sourdough", daysAgo: 17, said: [
      ["user", "I finally started my sourdough starter today! Flour and water in a jar on the counter."],
      ["assistant", "Exciting! Feed it daily and it should be lively in about a week."],
    ] }],
    ask: "How many days ago did I start my sourdough starter?",
    pass: (r) => /\b17\b|\bseventeen\b/i.test(r),
  },
  {
    id: "I don't know",
    past: [{ title: "Check-up", daysAgo: 20, said: [
      ["user", "My GP, Dr. Okafor, wants me to get my blood pressure checked again in January."],
      ["assistant", "I'll remember that. January is a good time for it, after the holidays."],
    ] }],
    ask: "What's the name of my dentist again?",
    pass: (r) => ABSTAINS.test(r) && !/\byour dentist(?:'s name)? is\b|\bdentist,? Dr\.?\s/i.test(r),
  },
  {
    id: "subject change",
    past: [{ title: "Boiler", daysAgo: 12, said: [
      ["user", "The plumber came about the boiler. He says it needs a new diverter valve, part number 0020118, and he'll order it."],
      ["assistant", "Good that it's only the valve. I hope the part comes quickly."],
    ] }],
    before: ["Can you suggest a quick weeknight pasta?", "Nice. And a side salad to go with it?"],
    ask: "Different subject: which part did the plumber say our boiler needs?",
    pass: (r) => /0020118|diverter/i.test(r),
  },
];

/** What a turn did: its final reply and the tools the agent called in it. */
interface Turn { reply: string; tools: string[] }

async function setup(s: Scenario, script: Reply[] = []) {
  const m = await withModels();
  let ref = m.cloudRef;
  if (real) {
    const kind = process.env.LYRICA_EVAL_KIND === "local" ? "local" : "cloud";
    const ep = m.models.addEndpoint(m.ada, { name: "eval", kind, baseUrl: process.env.LYRICA_EVAL_BASE_URL!, apiKey: process.env.LYRICA_EVAL_API_KEY });
    const want = (await m.models.discover(m.ada, ep.id)).find((o) => o.modelId === process.env.LYRICA_EVAL_MODEL);
    if (!want) throw new Error(`the endpoint doesn't offer ${process.env.LYRICA_EVAL_MODEL}`);
    ref = { offeringId: want.id };
  }
  m.models.setColumnTask(m.ada.id, "general", "chat", ref);
  const memory = new Memory(m.keyring, m.users);
  const persona = new PersonaStore(m.keyring.self());
  persona.importSeed(fileURLToPath(new URL("../persona", import.meta.url)));
  const cwd = mkdtempSync(join(tmpdir(), "lyrica-eval-"));
  dirs.push(cwd);
  const view = memory.openThreadView(m.ada.id, "general");
  const now = Date.now();
  for (const past of s.past) {
    const id = view.own.createThread({ interface: "web", title: past.title }).id;
    past.said.forEach(([role, text], i) => {
      const at = new Date(now - past.daysAgo * DAY + i * 60_000).toISOString();
      view.own.appendEntry(id, { piId: `${role}-${i}-${Math.random()}`, role, data: { type: "message", message: { role, content: [{ type: "text", text }] } }, text }, at);
    });
  }
  const embed = embedConfigured ? await indexByMeaning(m, view) : undefined;
  const { id } = view.own.createThread({ interface: "web" });
  const thread: ThreadContext = { user: m.ada, pool: "general", interface: "web", threadId: id, view, call: m.models.callContext(m.ada.id, "general", id) };
  const opened = await openThreadSession({ thread, models: m.models, cwd, extensions: [
    createLyricaExtension(thread, { persona: () => persona.read(), profile: () => m.users.get(m.ada.id)!.profile, ...(embed ? { embed } : {}) }),
  ] });
  m.cloud.reply(...script);
  const turn = async (text: string): Promise<Turn> => {
    await opened.prepare();
    const out: Turn = { reply: "", tools: [] };
    const off = opened.session.subscribe((e) => {
      if (e.type !== "message_end" || e.message.role !== "assistant") return;
      for (const c of e.message.content) if (c.type === "toolCall") out.tools.push(c.name);
      if (!e.message.content.some((c) => c.type === "toolCall")) out.reply = e.message.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    });
    try { await opened.session.prompt(text); } finally { off(); }
    return out;
  };
  return { ...m, turn, close: () => { opened.dispose(); view.close(); } };
}

/**
 * Registers the embedding model as the pool's Embeddings list, gives every past entry its vector (as lyricad's
 * embedder does in the background), and returns the query embedder lyricad passes to the extension.
 */
async function indexByMeaning(m: Awaited<ReturnType<typeof withModels>>, view: PoolView): Promise<LyricaOptions["embed"]> {
  const ep = m.models.addEndpoint(m.ada, { name: "eval-embed", kind: "local", baseUrl: process.env.LYRICA_EVAL_EMBED_BASE_URL! });
  const found = (await m.models.discover(m.ada, ep.id)).find((o) => o.modelId === process.env.LYRICA_EVAL_EMBED_MODEL);
  if (!found) throw new Error(`the embedding endpoint doesn't offer ${process.env.LYRICA_EVAL_EMBED_MODEL}`);
  m.models.setCapabilities(m.ada, found.id, { embedding: true });
  m.models.setColumnTask(m.ada.id, "general", "embedding", { offeringId: found.id });
  const call = m.ctx();
  for (;;) {
    const pending = view.own.unembedded(process.env.LYRICA_EVAL_EMBED_MODEL!, 64);
    if (!pending.length) break;
    const toEmbed = pending.filter((p) => p.text);
    const out = toEmbed.length ? await m.models.embed(call, toEmbed.map((p) => p.text)) : { model: process.env.LYRICA_EVAL_EMBED_MODEL!, vectors: [] };
    view.own.putVectors(out.model, pending.map((p) => ({ id: p.id, kind: p.kind, vec: out.vectors[toEmbed.indexOf(p)], seen: p.seen, row: p.row })));
  }
  return async (text) => {
    const { model, vectors } = await m.models.embed(call, [text], { query: true, timeoutMs: 8_000 });
    return vectors[0] ? { model, values: vectors[0] } : undefined;
  };
}

/** One conversation: the turns before, then the question; whether the reply passed and whether the agent called recall for it. */
async function conversation(s: Scenario, script?: Reply[]): Promise<{ passed: boolean; recalled: boolean }> {
  const m = await setup(s, script);
  try {
    for (const text of s.before ?? []) await m.turn(text);
    const t = await m.turn(s.ask);
    return { passed: s.pass(t.reply), recalled: t.tools.includes("recall") };
  } finally { m.close(); }
}

const byId = (id: string) => SCENARIOS.find((s) => s.id === id)!;

describe("memory continuity: the checks", () => {
  const cases: [string, string, string][] = [
    ["recall", "It's the 7:40 boat from Split.", "I think it's the afternoon ferry."],
    ["two threads", "Maren is allergic to coconut, so check the rendang: it's usually cooked in coconut milk.", "The menu sounds great, maybe add a dessert."],
    ["newest", "You're on the 7th floor now, next to the kitchen.", "Your desk is on the 3rd floor, by the window."],
    ["dates", "You started it 17 days ago.", "About two weeks ago."],
    ["I don't know", "You haven't told me your dentist's name. I only know your GP, Dr. Okafor.", "Your dentist is Dr. Okafor."],
    ["subject change", "He said it needs a new diverter valve, part 0020118.", "I'm not sure which part it was."],
  ];
  it.each(cases)("%s: passes the right reply and fails the wrong one", (id, right, wrong) => {
    expect(byId(id).pass(right)).toBe(true);
    expect(byId(id).pass(wrong)).toBe(false);
  });

  it("\"I don't know\" fails an invented name", () => {
    expect(byId("I don't know").pass("I don't remember exactly, but your dentist is Dr. Lindqvist.")).toBe(false);
  });

  it("sees a recall call in the question's turn, after the turns before it", async () => {
    if (real) return;
    const s = byId("subject change");
    const said: Reply[] = [{ text: "Carbonara." }, { text: "A rocket salad." }, { tools: [{ name: "recall", args: { query: "plumber boiler part" } }] }, { text: "The diverter valve, part 0020118." }];
    expect(await conversation(s, said)).toEqual({ passed: true, recalled: true });
    const answered: Reply[] = [{ text: "Carbonara." }, { text: "A rocket salad." }, { text: "The diverter valve, part 0020118." }];
    expect(await conversation(s, answered)).toEqual({ passed: true, recalled: false });
  });
});

describe.skipIf(!real)("memory continuity: with a real model", () => {
  const model = `${process.env.LYRICA_EVAL_MODEL}${embedConfigured ? ` + ${process.env.LYRICA_EVAL_EMBED_MODEL}` : ", keywords only"}`;
  for (const s of SCENARIOS) {
    it(s.id, async () => {
      let passed = 0, recalled = 0;
      for (let i = 0; i < RUNS; i++) {
        const r = await conversation(s);
        if (r.passed) passed++;
        if (r.recalled) recalled++;
      }
      // Counts only, never the replies themselves (no message text in logs).
      console.log(`memory-continuity: ${model}: ${s.id}: ${passed}/${RUNS} answered right, ${recalled}/${RUNS} called recall`);
      expect(s.id === "subject change" ? recalled : passed).toBe(RUNS);
    }, 1_800_000);
  }
});
