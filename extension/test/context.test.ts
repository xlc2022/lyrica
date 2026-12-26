import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { speeds } from "@lyrica/core";
import { ContextMeter, contextLines, keepRecentFor, linesFor, prepareLine, reserveFor, statusLine, timedReply, type Section } from "../src/index.ts";

const section = (name: Section["name"], chars: number): Section => ({ name, text: "x".repeat(chars), budget: chars, truncated: false, place: "system" });

/** A meter that has measured one turn of `tokens` in a `window`. */
function measured(tokens: number, window = 32_768) {
  const meter = new ContextMeter();
  meter.setPrompt([section("persona", 4000), section("topics", 2000), section("about", 1200), section("wake", 800), section("recall", 1600), section("time", 60)], 3000);
  meter.measure(tokens, window, 5000, speeds({ promptTokens: tokens, outputTokens: 380, window, ttftMs: 2000, genMs: 10_000, processed: 4200 }));
  return meter;
}

describe("the context breakdown", () => {
  it("scales the estimated parts to the measured total, then adds the reserve and free space to fill the window", () => {
    for (const tokens of [3000, 9000, 20_001]) {
      const r = measured(tokens).report()!;
      const used = r.parts.filter((p) => p.name !== "reserve" && p.name !== "free").reduce((a, p) => a + p.tokens, 0);
      expect(used).toBe(tokens);
      expect(r.parts.reduce((a, p) => a + p.tokens, 0)).toBe(r.window);
      expect(r.parts.map((p) => p.name)).toEqual(["persona", "about", "memory", "pinned", "recall", "tools", "conversation", "reserve", "free"]);
      expect(r.parts.find((p) => p.name === "pinned")!.tokens).toBe(0);
    }
    // Pinned messages count as their own part.
    const pinned = new ContextMeter();
    pinned.setPrompt([section("persona", 4000), section("pinned", 2400)], 0);
    pinned.measure(undefined, 32_768, 1000);
    expect(pinned.report()!.parts.find((p) => p.name === "pinned")!.tokens).toBe(600);
    const r = measured(9000).report()!;
    expect(r).toMatchObject({ tokens: 9000, window: 32_768, percent: 27, reserve: reserveFor(32_768), free: 32_768 - 9000 - reserveFor(32_768) });
    // Persona and topics outweigh the page about the user, as their sizes say.
    const part = (n: string) => r.parts.find((p) => p.name === n)!.tokens;
    expect(part("persona")).toBeGreaterThan(part("about"));
  });

  it("puts Pi's own compaction past the 90% line, and keeps a quarter of the window", () => {
    expect(reserveFor(131_072) / 131_072).toBeCloseTo(0.08, 2);
    // At least 5,120 from 20k up: pi-ai keeps 4,096 spare when it sizes a reply, so a reply always gets 1,024.
    expect(reserveFor(32_768)).toBe(5120);
    expect(reserveFor(16_384)).toBe(1311);
    expect(reserveFor(1_000_000)).toBe(16_384);
    expect(keepRecentFor(8192)).toBe(2048);
  });
});

describe("the agent's context lines", () => {
  it("are numbers only, and the 75% and 90% lines appear at those points and not before", () => {
    expect(statusLine(measured(21_000).report()!)).toBe("Context 64% of 32k · 6.6k free · 38 tok/s · 2.1k tok/s prompt");
    // What the thread has used so far, so the agent can say what a change cost.
    expect(statusLine(measured(21_000).report()!, 3_420_000)).toMatch(/ · 3\.4M tokens used in this thread$/);
    expect(statusLine(measured(21_000).report()!, 950)).toMatch(/ · 950 tokens used in this thread$/);
    const line = (pct: number) => prepareLine(measured(Math.round((pct / 100) * 131_072), 131_072).report()!);
    expect(line(74)).toBeUndefined();
    expect(line(75)).toMatch(/^Your context is filling up\. Finish the current step, save what matters with remember, then call threads with action "compact" and a summary/);
    expect(line(89)).toMatch(/filling up/);
    expect(line(90)).toMatch(/^Your context is nearly full\. Compact now/);
    // Nothing below 60%: each turn's line stays in the conversation, and there is nothing to act on yet.
    expect(contextLines(measured(10_000))).toBe("");
    expect(contextLines(measured(19_000))).toBe("");
    expect(contextLines(measured(21_000))).not.toMatch(/\n/);
    expect(contextLines(measured(30_000)).split("\n")).toHaveLength(2);
    // Before a session's first measured turn, nothing: the tokens used are in each sandbox command's LYRICA_TOKENS_USED.
    expect(contextLines(new ContextMeter())).toBe("");
    const resumed = new ContextMeter();
    resumed.spent = () => 12_600_000;
    expect(contextLines(resumed)).toBe("");
    // Measured on a small window, then moved to a model with more room: weighed against the window it has now.
    expect(contextLines(measured(30_000), 262_144)).toBe("");
  });

  it("follow Pi's edge on small windows, so the agent hears before Pi compacts", () => {
    expect(linesFor(131_072)).toEqual({ prepare: 75, compact: 90 });
    // 32k: the 5,120 floor puts Pi's edge at 84.4%.
    expect(linesFor(32_768)).toEqual({ prepare: 67.4, compact: 82.4 });
    expect(linesFor(1_000_000)).toEqual({ prepare: 75, compact: 90 });
    // 8k: the 1,024 floor puts Pi's edge at 87.5%.
    expect(linesFor(8192)).toEqual({ prepare: 70.5, compact: 85.5 });
    const line = (pct: number) => prepareLine(measured(Math.round((pct / 100) * 8192), 8192).report()!);
    expect(line(70)).toBeUndefined();
    expect(line(70.5)).toMatch(/filling up/);
    expect(line(85)).toMatch(/filling up/);
    expect(line(85.5)).toMatch(/Compact now/);
    expect(linesFor(8192).compact).toBeLessThan(100 - (reserveFor(8192) / 8192) * 100);
  });

  it("estimate the total after a compaction until the next response measures it", () => {
    const meter = measured(28_000);
    meter.compacted(6000);
    const r = meter.report()!;
    expect(r.tokens).toBe(6000);
    expect(r.parts.filter((p) => p.name !== "reserve" && p.name !== "free").reduce((a, p) => a + p.tokens, 0)).toBe(6000);
    expect(prepareLine(r)).toBeUndefined();
  });

  it("hand each turn's pace over once, for its call record", () => {
    const meter = measured(9000);
    expect(meter.takePace()).toMatchObject({ outputTokens: 380, tokPerSec: 38, promptTokPerSec: 2100 });
    expect(meter.takePace()).toBeUndefined();
    expect(meter.report()!.pace).toMatchObject({ tokPerSec: 38 });
  });
});

describe("every request's reads", () => {
  it("includes cached reads on every request while context remains the last prompt", async () => {
    const { registerContext } = await import("../src/context.ts");
    const handlers = new Map<string, (...args: any[]) => any>();
    const pi = { on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) };
    const meter = new ContextMeter();
    registerContext(pi as any, meter);
    handlers.get("agent_start")!();
    for (const usage of [{ input: 10, cacheRead: 20, cacheWrite: 5, output: 3 }, { input: 5, cacheRead: 40, cacheWrite: 2, output: 4 }]) {
      handlers.get("before_provider_request")!();
      handlers.get("message_end")!({ message: { role: "assistant", usage } });
    }
    handlers.get("agent_end")!({}, { model: { contextWindow: 1000 }, getContextUsage: () => ({ tokens: 47 }), sessionManager: { getEntries: () => [], getLeafId: () => null, getBranch: () => [{ type: "compaction" }, { type: "message" }, { type: "compaction" }] } });
    expect(meter.takePace()).toMatchObject({ promptTokens: 47, readTokens: 82, outputTokens: 7, processed: 22 });
    // The total is what is left after the branch's compactions, and the report says how many there were.
    expect(meter.report()).toMatchObject({ tokens: 47, compactions: 2 });
  });

  it("leaves out a request refused before it read anything, so a failing turn records no call of zero tokens", async () => {
    const { registerContext } = await import("../src/context.ts");
    const handlers = new Map<string, (...args: any[]) => any>();
    const meter = new ContextMeter();
    registerContext({ on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) } as any, meter);
    const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    const ctx = { model: { contextWindow: 1000 }, getContextUsage: () => undefined, sessionManager: { getEntries: () => [], getLeafId: () => null, getBranch: () => [] } };
    handlers.get("agent_start")!();
    handlers.get("before_provider_request")!();
    handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", usage: zero } });
    handlers.get("agent_end")!({}, ctx);
    expect(meter.takePace()).toBeUndefined();
    // One that had read its prompt still counts.
    handlers.get("agent_start")!();
    handlers.get("before_provider_request")!();
    handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", usage: { ...zero, input: 30, output: 2 } } });
    handlers.get("agent_end")!({}, ctx);
    expect(meter.takePace()).toMatchObject({ promptTokens: 30, outputTokens: 2 });
  });
});


describe("requested compaction at Pi’s threshold", () => {
  it("waits for the host, without deferring overflow recovery or ordinary automatic compaction", async () => {
    const { registerContext } = await import("../src/context.ts");
    const handlers = new Map<string, (...args: any[]) => any>();
    const meter = new ContextMeter();
    registerContext({ on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) } as any, meter);
    const compact = handlers.get("session_before_compact")!;
    expect(compact({ reason: "threshold" })).toBeUndefined();
    for (const pending of [{ summary: "The agent's summary" }, { notes: "The agent's notes" }]) {
      meter.pending = pending;
      expect(compact({ reason: "threshold" })).toEqual({ cancel: true });
      expect(meter.pending).toBe(pending);
      expect(compact({ reason: "overflow" })).toBeUndefined();
      expect(compact({ reason: "manual" })).toBeUndefined();
    }
  });

  it("estimates what's left from the agent's prompt, the kept messages and the summary, not from the measured total", async () => {
    const { registerContext } = await import("../src/context.ts");
    const handlers = new Map<string, (...args: any[]) => any>();
    const meter = new ContextMeter();
    registerContext({ on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) } as any, meter);
    meter.setPrompt([], 4000);
    meter.measure(219_000, 272_000, 0);
    const say = (id: string, parentId: string | null, text: string) => ({ type: "message", id, parentId, timestamp: new Date(0).toISOString(), message: { role: "user", content: [{ type: "text", text }], timestamp: 0 } });
    // The agent's prompt and tools, as Pi keeps them in the session: they are counted in their own parts.
    const system = { type: "message", id: "s", parentId: null, timestamp: new Date(0).toISOString(), message: { role: "system", content: [{ type: "text", text: "s".repeat(20_000) }], timestamp: 0 } };
    const old = say("a", "s", "x".repeat(40_000));
    const kept = say("b", "a", "y".repeat(8_000));
    const ctx = { sessionManager: { getEntries: () => [system, old, kept], getLeafId: () => "b" } };
    meter.running = { summary: "z".repeat(400) };
    const r = handlers.get("session_before_compact")!({ reason: "manual", preparation: { messagesToSummarize: [old.message], turnPrefixMessages: [], firstKeptEntryId: "b", tokensBefore: 219_000 } }, ctx);
    // Tools 1000, the kept message 2000, the summary 100: the measured total's unseen tokens (a model's reasoning) don't stay behind.
    expect(r.compaction.details.after).toBe(1000 + 2000 + 100);
  });
});

describe("timedReply", () => {
  const reply = (stopReason: AssistantMessage["stopReason"]) => ({ role: "assistant", content: [{ type: "text", text: "A title" }], stopReason, timestamp: 0,
    usage: { input: 900, output: 60, cacheRead: 100, cacheWrite: 0, totalTokens: 1060, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) as unknown as AssistantMessage;
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("measures a one-shot request as a turn: wait to the first token, then generation", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    try {
      const stream = createAssistantMessageEventStream();
      const done = timedReply(stream, 8192);
      vi.setSystemTime(300);
      stream.push({ type: "text_delta", contentIndex: 0, delta: "A", partial: reply("stop") });
      await tick();
      vi.setSystemTime(1300);
      stream.push({ type: "done", reason: "stop", message: reply("stop") } as never);
      stream.end(reply("stop"));
      const { pace } = await done;
      expect(pace).toMatchObject({ promptTokens: 1000, outputTokens: 60, ttftMs: 300, genMs: 1000, processed: 900, tokPerSec: 60, promptTokPerSec: 3000 });
    } finally { vi.useRealTimers(); }
  });

  it("gives no pace for a failed request", async () => {
    const stream = createAssistantMessageEventStream();
    const done = timedReply(stream, 8192);
    stream.end(reply("error"));
    expect((await done).pace).toBeUndefined();
  });
});
