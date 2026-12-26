import { describe, expect, it } from "vitest";
import { Memory, Users, type Db, type PoolStore } from "../src/index.ts";
import { freshKeyring, lineOn, profile } from "./helpers.ts";

// The search indexes (docs/memory.md, "Search"): lines and messages in their own FTS5 tables, each row found by
// `search_rows`. What a deletion takes leaves the index at once (secure-delete), a line search reads only lines, and
// the embedder's queue follows the model.

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Al"), { admin: true });
  await users.authenticate("ada", "pw");
  const memory = new Memory(keyring, users);
  return { memory, ada, me: `user:${ada.id}` as const, view: memory.openThreadView(ada.id, "general") };
}

const dbOf = (store: PoolStore) => (store as unknown as { db: Db }).db;
const msg = (piId: string, text: string, role = "user") => ({ piId, role, data: { type: "message", message: { role, content: [{ type: "text", text }] } }, text });

/** Whether `word` is anywhere in the index's stored segments or its copy of the text. */
function inIndex(db: Db, word: string): boolean {
  const bytes = Buffer.from(word);
  return ["search_lines", "search_entries"].some((t) =>
    (db.prepare(`SELECT block FROM ${t}_data`).all() as { block: Buffer | null }[]).some((r) => r.block?.includes(bytes))
    || (db.prepare(`SELECT c1 FROM ${t}_content`).all() as { c1: string }[]).some((r) => r.c1.includes(word)));
}

describe("search indexes", () => {
  it("drops a deleted line's, a forgotten thread's and a rewound message's words from the index at once", async () => {
    const { memory, ada, me, view } = await setup();
    const own = view.own;
    const db = dbOf(own);
    // Words in other rows too, so the index keeps segments to look through.
    const other = own.createThread({ interface: "cli" }).id;
    for (let i = 0; i < 50; i++) own.appendEntry(other, msg(`o${i}`, `the harbour boat number ${i}`));
    const gone = own.createThread({ interface: "cli" }).id;
    own.appendEntry(gone, msg("g1", "the vaultcode is quokkamarble"));
    const kept = own.createThread({ interface: "cli" }).id;
    own.appendEntry(kept, msg("k1", "first message"));
    own.appendEntry(kept, msg("k2", "rewound away: platypusorbit"));
    const line = lineOn(own, "Gate", "the gate code is wombatlantern", { thread: other });
    for (const w of ["quokkamarble", "platypusorbit", "wombatlantern"]) expect(inIndex(db, w)).toBe(true);

    const owner = memory.openOwnerView(ada.id);
    try {
      owner.general.deleteLine(line, me);
      owner.general.forgetThread(gone, me);
      owner.general.truncateThread(kept, 2, me);
    } finally {
      owner.close();
    }
    for (const w of ["quokkamarble", "platypusorbit", "wombatlantern"]) expect(inIndex(db, w)).toBe(false);
    expect(own.search("harbour boat", { limit: 3 })).toHaveLength(3);
    expect(db.prepare("SELECT count(*) AS n FROM search_rows").get()).toEqual({ n: 51 });
    view.close();
  });

  it("finds a word inside a clause of a script written without spaces, and accents typed apart", async () => {
    const { view } = await setup();
    const own = view.own;
    const thread = own.createThread({ interface: "cli" }).id;
    const texts = ["我昨天在上海买了一只黑色的猫。", "東京でラーメンを食べました", "เมื่อวานฉันกินข้าวผัด", "고양이가 자고 있다", "Meine iPhone手机 is new", "my re\u0301sume\u0301 is ready", "nothing about any of it"];
    texts.forEach((t, i) => own.appendEntry(thread, msg(`m${i}`, t)));
    const line = lineOn(own, "旅行", "明年去京都看樱花", { thread });
    const said = (q: string) => own.searchMessages(q, { limit: 9 }).map((h) => texts.indexOf(h.text));
    const recalled = (q: string) => own.search(q, { kinds: ["entry"], limit: 9 }).map((h) => Number(h.id.split("#")[1]) - 1);
    for (const [q, i] of [["上海", 0], ["猫", 0], ["ラーメン", 1], ["ข้าว", 2], ["고양이", 3], ["手机", 4], ["iphone", 4], ["re\u0301sume\u0301", 5], ["résumé", 5]] as const) {
      expect([q, said(q)]).toEqual([q, [i]]);
      expect([q, recalled(q)]).toEqual([q, [i]]);
    }
    // A question finds what it is about, by its words and not by its particles.
    expect(recalled("我的猫是什么颜色？")).toEqual([0]);
    expect(own.search("京都什么时候去？", { kinds: ["line"] }).map((h) => h.id)).toEqual([line]);
    // Not two characters that only happen to be in the same message.
    expect(said("海天")).toEqual([]);
    // An Embeddings model reads the line as it was written.
    expect(own.unembedded("m", 99).find((r) => r.id === line)?.text).toBe("旅行: 明年去京都看樱花");
    view.close();
  });

  it("finds a line however many messages match the words better", async () => {
    const { view } = await setup();
    const own = view.own;
    // 2,500 short messages that say the word over and over, which BM25 ranks far above one long line that says it once.
    const thread = own.createThread({ interface: "cli" }).id;
    dbOf(own).transaction(() => { for (let i = 0; i < 2500; i++) own.appendEntry(thread, msg(`m${i}`, "kayak kayak kayak")); })();
    const line = lineOn(own, "Trips", `${"we went along the river in the north for many days with friends and ".repeat(5)}kayak`, { thread });
    expect(own.search("kayak", { kinds: ["line"], limit: 8 }).map((h) => h.id)).toEqual([line]);
    // Both kinds: each index ranks its own rows, and the lists merge by score.
    const both = own.search("kayak", { limit: 8 });
    expect(both).toHaveLength(8);
    expect(both.every((h, i) => i === 0 || h.score <= both[i - 1]!.score)).toBe(true);
    view.close();
  });

  it("queues for the embedder what a model hasn't been through, and starts over when the model changes", async () => {
    const { view } = await setup();
    const own = view.own;
    const thread = own.createThread({ interface: "cli" }).id;
    own.appendEntry(thread, msg("a", "the boat is blue"));
    own.appendEntry(thread, msg("b", "the sail is red"));
    const line = lineOn(own, "Boat", "the boat is called Puffin", { thread });
    const vec = Float32Array.from([1, 0, 0]);
    const put = (model: string) => own.putVectors(model, own.unembedded(model, 10).map((p) => ({ id: p.id, kind: p.kind, vec, seen: p.seen, row: p.row })));

    expect(own.unembedded("a", 10)).toHaveLength(3);
    put("a");
    expect(own.unembedded("a", 10)).toEqual([]);
    expect(own.vectorCount("a")).toEqual({ done: 3, refused: 0, left: 0 });
    // A rewritten line waits again; nothing else does.
    own.edit(line, { text: "the boat is called Tern" }, "lyrica");
    expect(own.unembedded("a", 10).map((p) => p.id)).toEqual([line]);
    put("a");
    // Another model: everything waits for it, and the first model's vectors go when it stores its own.
    expect(own.unembedded("b", 10)).toHaveLength(3);
    put("b");
    expect(own.vectorCount("b")).toEqual({ done: 3, refused: 0, left: 0 });
    expect(own.vectorCount("a")).toEqual({ done: 0, refused: 0, left: 3 });
    // An item rewritten while the model worked gets no vector, and stays queued.
    own.edit(line, { text: "the boat is called Gull" }, "lyrica");
    const [stale] = own.unembedded("b", 10);
    own.edit(line, { text: "the boat is called Skua" }, "lyrica");
    own.putVectors("b", [{ id: stale!.id, kind: stale!.kind, vec, seen: stale!.seen, row: stale!.row }]);
    expect(own.unembedded("b", 10).map((p) => p.id)).toEqual([line]);
    // Back to the first model before the other got through: what the other never reached waits too, its vector being gone.
    put("a");
    own.putVectors("b", own.unembedded("b", 1).map((p) => ({ id: p.id, kind: p.kind, vec, seen: p.seen, row: p.row })));
    expect(own.unembedded("a", 10)).toHaveLength(3);
    // A pool that lost a vector and still names its model: the item waits again.
    put("a");
    dbOf(own).prepare("DELETE FROM vectors WHERE id = ?").run(line);
    own.requeueLostVectors();
    expect(own.unembedded("a", 10).map((p) => p.id)).toEqual([line]);
    view.close();
  });
});
