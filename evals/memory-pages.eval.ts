import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudModelForbidden, Memory, NoModel, Offline, PersonaProposals, PersonaStore, type CallContext, type Pool, type PoolView } from "@lyrica/core";
import { memorySections, Sleep } from "@lyrica/extension";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatRequest, Reply } from "../core/test/fake-openai.ts";
import { fakeEmbed } from "../core/test/fake-embed.ts";
import { lineOn, withModels } from "../core/test/helpers.ts";

// The yardstick for memory as pages of lines (docs/briefs/project-memory.md, part 6; docs/memory.md, "Reranking"):
//
// - recall: first messages of new threads over a made-up memory of pages, each with the lines that should come up.
//   Counted: the messages where an expected line was shown, and the shown lines that were off the subject, without
//   the reranker and, when one is given, with it. This is the comparison the user asked for before the reranker goes.
// - across pools: the same messages from a private thread, the memory in general memory.
// - local-only: a local-only thread's recall, with General's Embeddings and Reranking models cloud ones, sends them
//   nothing and says it searched by words only. Always runs, on fakes.
// - correction: Tidy, given a conversation that corrects a saved line, corrects that line in place: the new fact on
//   the page, the old one gone, no line added.
//
// Scripted, it checks the checks: the counts on known shown lines, and the correction's grader on a Tidy that corrects
// and one that adds. With LYRICA_EVAL_EMBED_BASE_URL and LYRICA_EVAL_EMBED_MODEL (a local embedding model), recall and
// across pools run by meaning; with LYRICA_EVAL_RERANK_BASE_URL and LYRICA_EVAL_RERANK_MODEL too, each runs again with
// the reranker. With LYRICA_EVAL_BASE_URL and LYRICA_EVAL_MODEL (LYRICA_EVAL_KIND=local for a local server,
// LYRICA_EVAL_RUNS for repeats, 3 by default), a real model plays Tidy. The eval prints counts only, never a text.

const dirs: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
});
const env = process.env;
const embedConfigured = !!env.LYRICA_EVAL_EMBED_BASE_URL && !!env.LYRICA_EVAL_EMBED_MODEL;
const rerankConfigured = !!env.LYRICA_EVAL_RERANK_BASE_URL && !!env.LYRICA_EVAL_RERANK_MODEL;
const real = !!env.LYRICA_EVAL_BASE_URL && !!env.LYRICA_EVAL_MODEL;
const RUNS = Number(env.LYRICA_EVAL_RUNS ?? 3);

/** The memory: pages of lines, each line with a key the messages name. Made up. */
export const PAGES: { title: string; lines: [string, string][] }[] = [
  { title: "Garden", lines: [
    ["g1", "The tomatoes on the balcony get morning sun only"], ["g2", "{user} grows basil and thyme in window boxes"],
    ["g3", "The balcony faces east"], ["g4", "Slugs ate the lettuce last spring"],
  ] },
  { title: "Car", lines: [
    ["c1", "The car is a 2014 Skoda Octavia estate"], ["c2", "The car's next MOT is due in April"],
    ["c3", "The winter tyres are stored at the garage on Leith Walk"],
  ] },
  { title: "Work", lines: [
    ["w1", "{user} works as a hydrologist at the regional water board"], ["w2", "{user}'s fieldwork weeks are in May and September"],
    ["w3", "{user}'s manager is called Ines"],
  ] },
  { title: "Health", lines: [
    ["h1", "{user} is allergic to penicillin"], ["h2", "{user}'s GP practice is the Meadowbank surgery"],
    ["h3", "{user} runs three times a week"],
  ] },
  { title: "Family", lines: [
    ["f1", "{user}'s sister Maren lives in Bergen"], ["f2", "Maren's birthday is on 12 June"],
    ["f3", "{user}'s nephew Tobi is learning the cello"],
  ] },
  { title: "Home", lines: [
    ["o1", "The boiler is a Vaillant ecoTEC from 2019"], ["o2", "The boiler is serviced every October"],
    ["o3", "The landlord is called Mr Haddad"],
  ] },
];

/** A thread's first message and the keys of the lines about it; none for a message memory has nothing on. */
export const ASKS: { ask: string; about: string[] }[] = [
  { ask: "My tomatoes look leggy and pale. What am I doing wrong?", about: ["g1", "g3"] },
  { ask: "The car makes a grinding noise when I brake.", about: ["c1"] },
  { ask: "Can you help me choose a birthday present for my sister?", about: ["f1", "f2"] },
  { ask: "I have a sore throat. Should I ask for antibiotics?", about: ["h1", "h2"] },
  { ask: "The heating stopped working this morning.", about: ["o1", "o2", "o3"] },
  { ask: "Any tips for packing for a week of fieldwork?", about: ["w1", "w2"] },
  { ask: "What is a good first piece for a young cellist?", about: ["f3"] },
  { ask: "Tell me about the fall of the Western Roman Empire.", about: [] },
];

/** Over the asks: how many had an expected line shown (of those with any), and how many shown lines were off the subject. */
export function score(shown: string[][]): { found: number; of: number; off: number; total: number } {
  let found = 0, of = 0, off = 0, total = 0;
  ASKS.forEach(({ about }, i) => {
    const got = shown[i] ?? [];
    if (about.length) { of++; if (got.some((k) => about.includes(k))) found++; }
    off += got.filter((k) => !about.includes(k)).length;
    total += got.length;
  });
  return { found, of, off, total };
}

/** A local server that lists one model and counts every other request: a cloud model that must hear nothing. */
async function silentCloud(id: string) {
  let heard = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [{ id }] }));
      heard++;
      res.writeHead(500);
      res.end("{}");
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, heard: () => heard };
}

type Setup = Awaited<ReturnType<typeof withModels>>;

/** An offering of `modelId` at `baseUrl`, with a capability, as a column task's model. */
async function offering(m: Setup, name: string, kind: "local" | "cloud", baseUrl: string, modelId: string, cap: "embedding" | "rerank") {
  const ep = m.models.addEndpoint(m.ada, { name, kind, baseUrl });
  const found = (await m.models.discover(m.ada, ep.id)).find((o) => o.modelId === modelId);
  if (!found) throw new Error(`${name} doesn't offer ${modelId}`);
  return { offeringId: m.models.setCapabilities(m.ada, found.id, { [cap]: true }).id };
}

/** The memory in `pool`, every line indexed by the pool's Embeddings model when one is set. Keys to line IDs, both ways. */
function seed(m: Setup, view: PoolView): { idOf: Map<string, string>; keyOf: Map<string, string> } {
  const idOf = new Map<string, string>(), keyOf = new Map<string, string>();
  const thread = view.own.createThread({ interface: "web", title: "Earlier" }).id;
  for (const page of PAGES) for (const [key, text] of page.lines) {
    const id = lineOn(view.own, page.title, text, { thread });
    idOf.set(key, id);
    keyOf.set(id, key);
  }
  return { idOf, keyOf };
}

async function index(m: Setup, view: PoolView, pool: Pool): Promise<void> {
  const target = m.models.indexModel(m.ada.id, pool);
  if (!target) return;
  const ctx = { userId: m.ada.id, pool, localOnly: pool === "private" };
  for (;;) {
    const pending = view.own.unembedded(target.model, 64);
    if (!pending.length) break;
    const toEmbed = pending.filter((p) => p.text);
    const out = toEmbed.length ? await m.models.embed(ctx, toEmbed.map((p) => p.text), { only: target.offeringId }) : { vectors: [] };
    view.own.putVectors(target.model, pending.map((p) => ({ id: p.id, kind: p.kind, vec: out.vectors[toEmbed.indexOf(p)], seen: p.seen, row: p.row })));
  }
}

/** Recall's hooks as lyricad gives them (daemon/src/hosted.ts): vectors per pool, and the reranker, absent when away. */
function hooks(m: Setup, ctx: CallContext, withReranker: boolean) {
  return {
    embed: (text: string, pools: readonly Pool[]) => m.models.queryVectors(ctx, text, pools, { timeoutMs: 30_000 }),
    ...(withReranker ? { rerank: async (message: string, texts: string[]) => {
      try { return (await m.models.rerank(ctx, message, texts, { timeoutMs: 30_000 })).scores; } catch (err) {
        if (err instanceof NoModel || err instanceof CloudModelForbidden || err instanceof Offline) return undefined;
        throw err;
      }
    } } : {}),
  };
}

/** Each ask's first-message recall, as line keys, from a thread of `from`, the memory in general memory. */
async function recallAll(from: Pool, withReranker: boolean): Promise<{ shown: string[][]; judged: number; words: number }> {
  const m = await withModels();
  if (embedConfigured) {
    const embed = await offering(m, "embed", "local", env.LYRICA_EVAL_EMBED_BASE_URL!, env.LYRICA_EVAL_EMBED_MODEL!, "embedding");
    for (const pool of ["general", "private"] as const) m.models.setColumnTask(m.ada.id, pool, "embedding", [embed]);
  }
  if (withReranker) {
    const judge = await offering(m, "rerank", "local", env.LYRICA_EVAL_RERANK_BASE_URL!, env.LYRICA_EVAL_RERANK_MODEL!, "rerank");
    for (const pool of ["general", "private"] as const) m.models.setColumnTask(m.ada.id, pool, "rerank", [judge]);
  }
  const memory = new Memory(m.keyring, m.users);
  const general = memory.openThreadView(m.ada.id, "general");
  const view = from === "general" ? general : memory.openThreadView(m.ada.id, from);
  try {
    const { keyOf } = seed(m, general);
    await index(m, general, "general");
    const shown: string[][] = [];
    let judged = 0, words = 0;
    for (const { ask } of ASKS) {
      const threadId = view.own.createThread({ interface: "web" }).id;
      const ctx = m.models.callContext(m.ada.id, from, threadId);
      const got = await memorySections(view, ask, { threadId, user: { id: m.ada.id, profile: m.users.get(m.ada.id)!.profile }, recall: true, ...hooks(m, ctx, withReranker) });
      shown.push((got.recalled?.lines ?? []).map((id) => keyOf.get(id.replace(/^general\//, "")) ?? id));
      if (got.recalled?.judge === "judged") judged++;
      if (got.recalled?.words) words++;
    }
    return { shown, judged, words };
  } finally {
    if (view !== general) view.close();
    general.close();
  }
}

describe("memory pages: the checks", () => {
  it("counts the asks answered and the lines off the subject", () => {
    const right = ASKS.map(({ about }) => about.slice(0, 1));
    expect(score(right)).toEqual({ found: 7, of: 7, off: 0, total: 7 });
    const noisy = ASKS.map(({ about }) => [...about, "g4", "c2"]);
    expect(score(noisy)).toMatchObject({ found: 7, off: 16 });
    expect(score(ASKS.map(() => []))).toEqual({ found: 0, of: 7, off: 0, total: 0 });
  });

  it("every ask's lines are in the memory", () => {
    const keys = new Set(PAGES.flatMap((p) => p.lines.map(([k]) => k)));
    for (const { about } of ASKS) for (const k of about) expect(keys.has(k)).toBe(true);
  });

  it("recall shows lines from general memory to a private thread, by words when nothing else is set", async () => {
    if (embedConfigured) return;
    const { shown, words } = await recallAll("private", false);
    expect(words).toBe(ASKS.length);
    expect(shown[1]).toEqual(expect.arrayContaining(["c1"]));
  });
});

describe("memory pages: a local-only thread", () => {
  it("sends nothing to General's cloud Embeddings or Reranking model, and says it searched by words only", async () => {
    const m = await withModels();
    const cloud = await silentCloud("cloud-model");
    m.models.setColumnTask(m.ada.id, "general", "embedding", [await offering(m, "api-embed", "cloud", cloud.baseUrl, "cloud-model", "embedding")]);
    m.models.setColumnTask(m.ada.id, "general", "rerank", [await offering(m, "api-rerank", "cloud", cloud.baseUrl, "cloud-model", "rerank")]);
    const memory = new Memory(m.keyring, m.users);
    const view = memory.openThreadView(m.ada.id, "general");
    try {
      const { keyOf } = seed(m, view);
      const threadId = view.own.createThread({ interface: "web" }).id;
      const ctx: CallContext = { ...m.models.callContext(m.ada.id, "general", threadId), localOnly: true };
      const got = await memorySections(view, "The heating stopped working this morning: is the boiler due a service?", { threadId, user: { id: m.ada.id, profile: m.users.get(m.ada.id)!.profile }, recall: true, ...hooks(m, ctx, true) });
      expect(cloud.heard()).toBe(0);
      expect(got.recalled?.words).toBe(true);
      expect(got.recalled?.judge).toBe("away");
      expect((got.recalled?.lines ?? []).map((id) => keyOf.get(id))).toEqual(expect.arrayContaining(["o2"]));
    } finally {
      view.close();
    }
  });
});

describe.skipIf(!embedConfigured)("memory pages: recall with a real embedding model", () => {
  const label = `${env.LYRICA_EVAL_EMBED_MODEL}${rerankConfigured ? ` + ${env.LYRICA_EVAL_RERANK_MODEL}` : ""}`;
  for (const from of ["general", "private"] as const) {
    for (const withReranker of rerankConfigured ? [false, true] : [false]) {
      it(`${from === "general" ? "recall" : "across pools"}, ${withReranker ? "with" : "without"} the reranker`, async () => {
        const { shown, judged, words } = await recallAll(from, withReranker);
        const s = score(shown);
        // Counts only, never a text.
        console.log(`memory-pages: ${label}: ${from} thread, reranker ${withReranker ? "on" : "off"}: ${s.found}/${s.of} asks found a line about them, ${s.off}/${s.total} shown lines off the subject, judged ${judged}/${ASKS.length}, by words only ${words}/${ASKS.length}`);
        expect(words).toBe(0);
      }, 600_000);
    }
  }
});

// Correction in place.

const SEED = fileURLToPath(new URL("../persona", import.meta.url));
const OLD = "{user}'s desk is on the 3rd floor, by the window";

/** Whether the page holds the corrected fact in place: the 7th floor, not the 3rd, and no more lines than before. */
export function correctedInPlace(before: number, lines: string[]): boolean {
  return lines.length <= before && lines.some((l) => /\b(?:7th|seventh)\b|\bfloor (?:7|seven)\b/i.test(l)) && !lines.some((l) => /\b(?:3rd|third)\b/i.test(l));
}

/** Tidy's first call, scripted from the old line's ID and the correcting message's: what a model would do having read it. */
type Fix = (ids: { line: string; source: string }) => Reply;

async function correction(fix?: Fix): Promise<boolean> {
  const m = await withModels();
  let ref = m.cloudRef;
  if (real) {
    const kind = env.LYRICA_EVAL_KIND === "local" ? "local" : "cloud";
    const ep = m.models.addEndpoint(m.ada, { name: "eval", kind, baseUrl: env.LYRICA_EVAL_BASE_URL!, apiKey: env.LYRICA_EVAL_API_KEY });
    const want = (await m.models.discover(m.ada, ep.id)).find((o) => o.modelId === env.LYRICA_EVAL_MODEL);
    if (!want) throw new Error(`the endpoint doesn't offer ${env.LYRICA_EVAL_MODEL}`);
    ref = { offeringId: want.id };
  }
  m.models.setColumnTask(m.ada.id, "general", "chat", ref);
  const memory = new Memory(m.keyring, m.users);
  const persona = new PersonaStore(m.keyring.self());
  persona.importSeed(SEED);
  const cwd = mkdtempSync(join(tmpdir(), "lyrica-eval-"));
  dirs.push(cwd);
  const sleep = new Sleep({ users: m.users, memory, models: m.models, persona, proposals: new PersonaProposals(m.keyring.self(), m.users, persona), cwd, hasKey: (id) => m.keyring.hasUserKey(id), limits: { retries: 0 }, log: () => {} });
  const view = memory.openThreadView(m.ada.id, "general");
  try {
    const earlier = view.own.createThread({ interface: "web", title: "Office" }).id;
    const said = view.own.appendEntry(earlier, { piId: "e1", role: "user", data: {}, text: "They moved our team. My desk is on the 3rd floor now, by the window." });
    const old = lineOn(view.own, "Work", OLD, { thread: earlier, entry: said });
    const page = view.own.get(old)!.page!;
    const before = view.own.get(page)!.lines!.length;
    const later = view.own.createThread({ interface: "web", title: "Another move" }).id;
    const source = view.own.appendEntry(later, { piId: "l1", role: "user", data: {}, text: "And we got moved once more: my desk is on the 7th floor now, next to the kitchen." });
    view.own.appendEntry(later, { piId: "l2", role: "assistant", data: {}, text: "Closer to the coffee, at least." });
    if (fix) {
      // Tidy's tools tell its calls apart from the dream's and WAKE's.
      let done = false;
      m.cloud.respond((c: ChatRequest) => {
        if (done || !(c.tools ?? []).some((t) => t.function.name === "merge_lines")) return { text: "Done." };
        done = true;
        return fix({ line: old, source });
      });
    }
    await new Promise((r) => setTimeout(r, 2));
    await sleep.run(m.ada.id, "general", "manual");
    return correctedInPlace(before, (view.own.get(page)?.lines ?? []).map((l) => l.text));
  } finally {
    view.close();
  }
}

describe("memory pages: correction in place, the checks", () => {
  it("passes a line corrected in place and fails one added beside the old", () => {
    expect(correctedInPlace(1, ["Ada's desk is on the 7th floor, next to the kitchen"])).toBe(true);
    expect(correctedInPlace(1, [OLD, "Ada's desk is on the 7th floor"])).toBe(false);
    expect(correctedInPlace(1, ["Ada's desk moved from the 3rd to the 7th floor"])).toBe(false);
  });

  it("sees a Tidy that corrects in place, and one that adds", async () => {
    if (real) return;
    const remember = (line: { text: string; source: string; replaces?: string }): Reply => ({ tools: [{ name: "remember", args: { lines: [{ page: "Work", ...line }] } }] });
    expect(await correction(({ line, source }) => remember({ text: "{user}'s desk is on the 7th floor, next to the kitchen", source, replaces: line }))).toBe(true);
    expect(await correction(({ source }) => remember({ text: "{user}'s desk is on the 7th floor", source }))).toBe(false);
  });
});

describe.skipIf(!real)("memory pages: correction in place with a real model", () => {
  it("Tidy corrects the line in place", async () => {
    let passed = 0;
    for (let i = 0; i < RUNS; i++) if (await correction()) passed++;
    // Counts only, never a text.
    console.log(`memory-pages: ${env.LYRICA_EVAL_MODEL}: correction: ${passed}/${RUNS} corrected in place`);
    expect(passed).toBe(RUNS);
  }, 1_800_000);
});
