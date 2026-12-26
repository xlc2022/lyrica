import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../src/drafts.ts";

/** A lyricad that keeps one draft, answers after `delay` ms, and fails the next requests as told. */
function lyricad(stored = "") {
  const s = { stored, delay: 0, fail: [] as (number | "down")[], saves: [] as string[] };
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    await new Promise((r) => setTimeout(r, s.delay));
    const failing = s.fail.shift();
    if (failing === "down") throw new TypeError("fetch failed");
    if (failing) return new Response(JSON.stringify({ error: "refused" }), { status: failing });
    if (init.method === "PUT") { s.stored = (JSON.parse(init.body as string) as { text: string }).text; s.saves.push(s.stored); }
    return new Response(JSON.stringify({ text: s.stored }));
  });
  return s;
}

let n = 0;
let base = "";
beforeEach(() => { vi.useFakeTimers(); base = `/api/u/ada/threads/general/${++n}`; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("a thread's unsent text", () => {
  it("puts the stored text above what was typed before it arrived, and saves both", async () => {
    const s = lyricad("from yesterday");
    s.delay = 500;
    const d = draftOf(base);
    d.subscribe(() => {});
    d.set("typed at once");
    await pass(400);
    expect(s.saves).toEqual([]);
    await pass(2000);
    expect(d.text).toBe("from yesterday\ntyped at once");
    expect(s.stored).toBe(d.text);
  });

  it("never saves over a stored text it couldn't load, says so, and loads it once it can", async () => {
    const s = lyricad("from yesterday");
    s.fail = ["down", 503];
    const d = draftOf(base);
    d.subscribe(() => {});
    d.set("typed");
    await pass(1500);
    expect(d.problem).toMatch(/^This thread's unsent text didn't load: /);
    expect(s.stored).toBe("from yesterday");
    await pass(20_000);
    expect(d.problem).toBe("");
    expect(s.stored).toBe("from yesterday\ntyped");
  });

  it("tries a failed save again, after the thread is left too", async () => {
    const s = lyricad();
    const d = draftOf(base);
    const leave = d.subscribe(() => {});
    await pass(0);
    s.fail = ["down", "down"];
    d.set("a thought");
    leave();
    await pass(0);
    expect(s.stored).toBe("");
    await pass(20_000);
    expect(s.stored).toBe("a thought");
    // Saved and left: the next box loads it afresh.
    expect(draftOf(base)).not.toBe(d);
  });

  it("lets go of text that is refused for good once the thread is left, as after a logout", async () => {
    const s = lyricad();
    const d = draftOf(base);
    const leave = d.subscribe(() => {});
    await pass(0);
    s.fail = [401];
    d.set("a thought");
    leave();
    await pass(60_000);
    expect(s.saves).toEqual([]);
    expect(draftOf(base)).not.toBe(d);
  });

  it("gives a refused send's text back above what was typed meanwhile, in every box and after leaving", async () => {
    const s = lyricad("hello");
    const d = draftOf(base);
    const seen: string[] = [];
    d.subscribe(() => seen.push(d.text));
    const leave = d.subscribe(() => {});
    await pass(0);
    let refuse!: (ok: boolean) => void;
    const sent = d.send("hello", (stored) => { expect(stored).toBe("hello"); return new Promise((r) => { refuse = r; }); });
    await pass(0);
    expect(seen.at(-1)).toBe("");
    d.set("next");
    leave();
    refuse(false);
    await sent;
    expect(seen.at(-1)).toBe("hello\n\nnext");
    await pass(2000);
    expect(s.stored).toBe("hello\n\nnext");
  });
});
