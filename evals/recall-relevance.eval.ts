import { Memory, searchView, Users, VECTOR_FLOOR, type PoolView } from "@lyrica/core";
import { describe, expect, it } from "vitest";
import { freshKeyring, profile } from "../core/test/helpers.ts";
import { embedAt, queryText, type EmbedTarget } from "../core/src/models/embed.ts";
import { coverage, queryTerms } from "../core/src/store/refs.ts";

// Scenario: the first message of a new thread, and what automatic recall brings up for it
// (docs/briefs/recall-bar.md). A made-up memory of notes and past messages on eight subjects,
// and first messages that are about one of them, about none, or long and about several things.
// Expected: what comes up is about the message, and a message her memory holds nothing about
// brings up nothing.
//
// Scripted, recall works on words alone. With LYRICA_EVAL_EMBED_URL (ending in /v1) and
// LYRICA_EVAL_EMBED_MODEL (and LYRICA_EVAL_EMBED_KEY), a real embedding model joins in, and the
// eval prints what the constants in core/src/store/pool.ts are set from: the model's cosine for
// pairs that belong together and pairs that don't, and how recall did with the bar and without.

const real = !!process.env.LYRICA_EVAL_EMBED_URL && !!process.env.LYRICA_EVAL_EMBED_MODEL;

/** The memory: `key: text`. A key's first part is its subject; `m` marks a past message, the rest are notes. */
const MEMORY: Record<string, string> = {
  "food.1": "{user} doesn't like cilantro",
  "food.2": "{user}'s favourite recipe is mushroom risotto",
  "food.3": "{user} is trying to eat less sugar on weekdays",
  "food.m1": "I burnt the lasagne again, the oven runs hotter than its dial says",
  "garden.1": "{user} grows thyme and basil on the balcony",
  "garden.2": "The tomato seedlings go outside after the last frost, mid May",
  "garden.m1": "Something has been eating the leaves of my basil, small holes everywhere",
  "travel.1": "{user}'s sister Sam lives in Lisbon",
  "travel.2": "{user} gets seasick on ferries and prefers trains",
  "travel.3": "{user}'s passport runs out in August 2027",
  "travel.m1": "We got back from Porto on Sunday, the flight was delayed three hours",
  "work.1": "{user} leads the billing team and has a planning meeting every Monday",
  "work.2": "{user} is preparing a talk on database migrations for the autumn conference",
  "work.m1": "My manager wants the quarterly report a week early this time",
  "health.1": "{user} has physiotherapy for a knee injury on Thursdays",
  "health.2": "{user} sleeps badly after coffee later than two in the afternoon",
  "health.m1": "I ran five kilometres this morning without the knee hurting",
  "pets.1": "{user}'s cat is called Miso and is afraid of the vacuum cleaner",
  "pets.2": "Miso's vet appointment for vaccinations is each March",
  "pets.m1": "Miso knocked a glass off the kitchen counter again last night",
  "film.1": "{user} loves slow cinema, especially Kelly Reichardt",
  "film.2": "{user} found the last superhero film they saw exhausting",
  "film.m1": "We watched Paterson on Friday and I keep thinking about it",
  "home.1": "The plumber said the kitchen pipe would last until Monday",
  "home.2": "{user} wants to repaint the hallway a warm white",
  "home.3": "The landlord's name is Mr Okafor and the rent is due on the first",
  "home.m1": "The washing machine is making that grinding noise again",
  "code.1": "{user} prefers small pull requests with one change each",
  "code.2": "{user}'s side project is a recipe manager written in Rust",
  "code.m1": "The tests pass on my machine and fail in CI, something about time zones",
};

/** First messages, and the memories each is about. Any other memory coming up is off the subject. */
const ASKS: { ask: string; want: string[] }[] = [
  { ask: "What should I cook for dinner tonight?", want: ["food.1", "food.2", "food.3"] },
  { ask: "Can you suggest a film for a quiet evening?", want: ["film.1", "film.2", "film.m1"] },
  { ask: "My basil looks sick, what could it be?", want: ["garden.1", "garden.m1"] },
  { ask: "How do I get from Lisbon to Porto?", want: ["travel.1", "travel.2", "travel.m1"] },
  { ask: "Miso has been scratching a lot lately", want: ["pets.1", "pets.2", "pets.m1"] },
  { ask: "Is it too late in the day for an espresso?", want: ["health.2"] },
  { ask: "Help me outline my conference talk", want: ["work.2"] },
  { ask: "The CI run is red again", want: ["code.m1"] },
  { ask: "I'm planning a trip to Lisbon in March with my sister and would love help with a five day itinerary: museums, seafood, a day in Sintra, somewhere with a kitchen, flying back Monday",
    want: ["travel.1", "travel.2", "travel.3", "food.1"] },
  { ask: "I'd like to get back into running without making my knee worse, and to plan it around work, which is busiest at the start of the week",
    want: ["health.1", "health.m1", "work.1"] },
  // Her memory holds nothing about these.
  { ask: "Can you explain how a transformer neural network works?", want: [] },
  { ask: "What is the capital of Mongolia?", want: [] },
  { ask: "Write a limerick about a lighthouse keeper", want: [] },
  { ask: "How do I convert a string to an integer in Python?", want: [] },
  { ask: "What caused the fall of the Western Roman Empire?", want: [] },
];

const MODEL = process.env.LYRICA_EVAL_EMBED_MODEL ?? "none";
const target: EmbedTarget = { fetch, baseUrl: process.env.LYRICA_EVAL_EMBED_URL ?? "", apiKey: process.env.LYRICA_EVAL_EMBED_KEY, modelId: MODEL, name: "eval" };

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  const view = new Memory(keyring, users).openThreadView(ada.id, "general");
  const thread = view.own.createThread({ interface: "web" }).id;
  const keys = new Map<string, string>();
  for (const [key, text] of Object.entries(MEMORY)) {
    // Each past message is its own thread, as messages on different days would be.
    if (key.includes(".m")) {
      const past = view.own.createThread({ interface: "web" }).id;
      keys.set(view.own.appendEntry(past, { piId: key, role: "user", data: { type: "message", message: { role: "user", content: [{ type: "text", text }] } }, text }), key);
    } else keys.set(view.own.addNotes([{ text }], { author: "lyrica", thread })[0]!, key);
  }
  return { view, keys };
}

/** Embeds the memory as lyricad's embedder would: each item by the text `unembedded` gives. */
async function embedMemory(view: PoolView): Promise<void> {
  for (;;) {
    const pending = view.own.unembedded(MODEL, 32);
    if (!pending.length) return;
    const texts = pending.filter((p) => p.text);
    const vectors = await embedAt(target, texts.map((p) => p.text));
    view.own.putVectors(MODEL, pending.map((p) => ({ id: p.id, kind: p.kind, vec: vectors[texts.indexOf(p)], seen: p.seen, row: p.row })));
  }
}

const cosine = (a: Float32Array, b: Float32Array) => {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; x += a[i]! * a[i]!; y += b[i]! * b[i]!; }
  return dot / Math.sqrt(x * y);
};
const spread = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(2);
  return `n ${s.length}: least ${at(0)}, a tenth below ${at(0.1)}, middle ${at(0.5)}, a tenth above ${at(0.9)}, most ${s.at(-1)!.toFixed(2)}`;
};

describe("recall on a new thread's first message", () => {
  it("brings up what the message is about, and nothing for a message her memory holds nothing about", async () => {
    const { view, keys } = await setup();
    const vectors = new Map<string, Float32Array>();
    if (real) {
      await embedMemory(view);
      for (const { ask } of ASKS) vectors.set(ask, (await embedAt(target, [queryText(ask)]))[0]!);
      // What the bar's numbers are set from: how the model scores a message against what it is about, and against the rest.
      const texts = Object.values(MEMORY), memory = await embedAt(target, texts);
      const about: number[] = [], rest: number[] = [];
      for (const { ask, want } of ASKS) Object.keys(MEMORY).forEach((key, i) => (want.includes(key) ? about : rest).push(cosine(vectors.get(ask)!, memory[i]!)));
      // Every pair worth weighing, so the numbers can be tried on paper: message, memory, cosine, share of the message's words held.
      const terms = (ask: string) => queryTerms(ask, new Map());
      console.log(ASKS.map(({ ask, want }, n) => `[pairs] ${n} ${Object.keys(MEMORY).map((key, i) => ({ key, cos: cosine(vectors.get(ask)!, memory[i]!), held: coverage(texts[i]!, terms(ask)) }))
        .filter((p) => p.cos >= 0.3 || p.held > 0).map((p) => `${want.includes(p.key) ? "+" : "-"}${p.key}:${p.cos.toFixed(2)}:${p.held.toFixed(2)}`).join(" ")}`).join("\n"));
      console.log(`[recall] ${MODEL}, cosine of a message and a memory\n  it is about:   ${spread(about)}\n  it isn't about: ${spread(rest)}\n  floor ${VECTOR_FLOOR}: ${rest.filter((c) => c >= VECTOR_FLOOR).length} of ${rest.length} unrelated pairs are at or above it`);
    }
    const run = (bar: boolean) => {
      let shown = 0, right = 0, wanted = 0, quiet = 0;
      const lines: string[] = [];
      for (const { ask, want } of ASKS) {
        const vector = vectors.get(ask);
        const got = searchView(view, ask, { current: true, said: true, minWords: 2, limit: 5, bar, ...(vector ? { vector: { model: MODEL, values: vector } } : {}) }).map((h) => keys.get(h.id)!);
        shown += got.length; right += got.filter((k) => want.includes(k)).length; wanted += want.length;
        if (!want.length && !got.length) quiet++;
        lines.push(`  ${got.map((k) => (want.includes(k) ? k : `(${k})`)).join(" ") || "nothing"}  <- ${ask.slice(0, 60)}`);
      }
      return { shown, right, wanted, quiet, lines };
    };
    const off = ASKS.filter((a) => !a.want.length).length;
    const say = (name: string, r: ReturnType<typeof run>) =>
      `[recall] ${name}: ${r.right} of ${r.shown} shown were about the message; ${r.right} of ${r.wanted} wanted came up; ${r.quiet} of ${off} off-subject messages brought up nothing\n${r.lines.join("\n")}`;
    const without = run(false), withBar = run(true);
    console.log(`${say("without the bar (five slots)", without)}\n${say("with the bar", withBar)}\n(a key in brackets is off the subject)`);
    // A message her memory holds nothing about brings up nothing, and with a model most of what is shown is about the message.
    expect(withBar.quiet).toBe(off);
    if (real) expect(withBar.right / Math.max(1, withBar.shown)).toBeGreaterThanOrEqual(0.8);
  }, 120_000);
});
