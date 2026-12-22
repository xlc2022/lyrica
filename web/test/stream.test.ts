// The stored messages a thread's view shows after a reload (web/src/stream.ts): none missing, none that are gone.
import { describe, expect, it } from "vitest";
import type { Message, MessagePage } from "../src/api.ts";
import { pagesBackTo, withNewest } from "../src/stream.ts";

const message = (n: number): Message => ({ id: `e:t#${n}`, n, createdAt: "2026-10-09T10:00:00Z", role: "user", parts: [{ type: "text", text: `message ${n}` }] });
/** lyricad's messages route over the stored entries `stored`, fifty to a page. */
const route = (stored: number[]) => async (query: string): Promise<MessagePage> => {
  const q = new URLSearchParams(query);
  const before = Number(q.get("before") ?? Infinity), limit = Number(q.get("limit") ?? 50);
  const all = stored.filter((n) => n < before);
  return { messages: all.slice(-limit).map(message), hasMore: all.length > limit };
};
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const reload = async (shown: number[], stored: number[]) => withNewest(shown.map(message), await pagesBackTo(route(stored), shown.at(-1))).map((m) => m.n);

describe("the messages shown after a reload", () => {
  it("have no gap when more than a page was stored since", async () => {
    expect(await reload([1, 2], range(1, 400))).toEqual(range(1, 400));
    expect(await reload(range(300, 350), range(1, 500))).toEqual(range(251, 500));
  });

  it("drop those removed on another device while the view was away", async () => {
    expect(await reload(range(1, 80), [...range(1, 60), 81, 82])).toEqual([...range(1, 60), 81, 82]);
    expect(await reload(range(1, 80), [81])).toEqual([81]);
    expect(await reload(range(1, 80), [])).toEqual([]);
  });

  it("start with the newest page alone", async () => {
    expect(await reload([], range(1, 120))).toEqual(range(71, 120));
  });
});
