// The watcher counts only the person's own words as a trigger: markers the system writes (a wake-up, a routine,
// another thread's message, a look) are not them (docs/delegation.md, Watching threads).
import { describe, expect, it, vi } from "vitest";
import { Watcher } from "../src/watch.ts";

function watcher(last: string) {
  const wanted = vi.fn(() => false);
  const view = { own: { projectOf: () => "p", getThread: () => ({ unlogged: false, subagent: false }), lastEntry: () => ({ text: last }) }, close: () => {} };
  const w = new Watcher({ memory: { openThreadView: () => view } as never, wanted } as never);
  return { w, wanted };
}

describe("watcher triggers", () => {
  it.each([
    ["Check the DNS again.", true],
    ["[Wake-up, set 2026-10-12T05:15:00Z]\n\nlook again", false],
    ["[Routine, Daily at 08:00]\n\nInspect the build queue.", false],
  ])("a user entry %j counts as the person's: %s", (text, theirs) => {
    const { w, wanted } = watcher(text);
    w.turnEnded("u", "general", "t");
    expect(wanted.mock.calls.length > 0).toBe(theirs);
    w.close();
  });
});

describe("a person's Stop in a project chat", () => {
  it("holds the project's looks until the person writes in it again", () => {
    const wanted = vi.fn(() => true);
    let last = "[Message from the project chat]";
    const view = { own: { projectOf: () => "p", getThread: () => ({ unlogged: false, subagent: false }), lastEntry: () => ({ text: last }) }, close: () => {} };
    const w = new Watcher({ memory: { openThreadView: () => view } as never, wanted, restricted: () => false, delayMs: 60_000 } as never);
    w.stopped("u", "general", "p");
    w.failed("u", "general", "p", "hud");
    expect(wanted).not.toHaveBeenCalled();
    // The stopped turn was the person's, and it ends after Stop: still held.
    last = "Build the HUD.";
    w.turnEnded("u", "general", "p");
    w.failed("u", "general", "p", "hud");
    expect(wanted).not.toHaveBeenCalled();
    // The person writes in one of the project's threads: looks may come again.
    w.wrote("u", "general", "hud");
    w.failed("u", "general", "p", "renderer");
    expect(wanted).toHaveBeenCalled();
    w.close();
  });
});

// A look says a failure or a wait only while it still holds: a thread working again or an approval answered drops
// its line, and a raise built on one that changed during the call is kept unsaid (docs/delegation.md, Watching threads).
describe("a look checks the threads' state before it says anything", () => {
  function looking() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const busy = new Set<string>();
    const approvals = new Map<string, { requestId: string; tool: string; args: unknown }[]>();
    const sends: string[] = [];
    const stored: string[] = [];
    const own = {
      projectOf: () => "p", getThread: (id: string) => ({ id, title: id === "p" ? "Garden" : "Beds", unlogged: false, subagent: false }),
      lastEntry: () => ({ text: "Dig." }), entryPage: () => ({ entries: [] }), mainPageOf: () => undefined,
    };
    const host = {
      busy: (_u: string, _p: string, t: string) => busy.has(t), draining: false,
      approvals: (_u: string, _p: string, t: string) => approvals.get(t) ?? [],
      get: () => ({ send: async (text: string) => { sends.push(text); } }),
    };
    const w = new Watcher({
      memory: { openThreadView: () => ({ own, close: () => {} }) } as never, host: () => host as never, name: () => "Ada",
      wanted: () => true, restricted: () => false, threads: () => ({ open: ["beds"] }), tell: async () => {},
      store: (_u: string, _p: string, _project: string, content: string) => { stored.push(content); }, log: () => {}, delayMs: 100,
    } as never);
    const ask = vi.spyOn(w as unknown as { ask: (u: string, p: string, project: string, prompt: string) => Promise<string> }, "ask");
    const done = () => { vi.useRealTimers(); w.close(); };
    return { w, busy, approvals, sends, stored, ask, done };
  }

  it("drops a failure once the thread is working again", async () => {
    const s = looking();
    s.ask.mockResolvedValue(JSON.stringify({ tell: [], raise: "Beds stopped with an error." }));
    s.w.failed("u", "general", "p", "beds", "boom");
    // The project chat messaged it, and it works again: nothing is left to say, so no call at all.
    s.w.turnStarted("u", "general", "beds");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.sends).toEqual([]);
    s.done();
  });

  it("names the approval a thread waits for, and says nothing once it is answered", async () => {
    const s = looking();
    s.ask.mockResolvedValue(JSON.stringify({ tell: [], raise: "Beds waits on the merge." }));
    s.approvals.set("beds", [{ requestId: "r1", tool: "bash", args: { command: "cd /workspace/repos/beds && gh pr merge 7 --merge" } }]);
    s.w.waiting("u", "general", "p", "beds");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask.mock.calls[0]![3]).toContain("- It is waiting for the person to approve: bash: gh pr merge #7.");
    expect(s.sends).toEqual(['In [t:beds]: it is waiting for an approval: bash: gh pr merge #7.\n\nTold no thread.\nRaised: "Beds waits on the merge."']);
    // A later wait whose card the person answered before the look: no line, no call.
    s.w.turnStarted("u", "general", "beds");
    s.w.waiting("u", "general", "p", "beds");
    s.approvals.delete("beds");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).toHaveBeenCalledTimes(1);
    s.done();
  });

  it("keeps a raise unsaid when the failure it was built on changed during the call", async () => {
    const s = looking();
    s.ask.mockImplementation(async () => {
      s.w.turnStarted("u", "general", "beds");
      return JSON.stringify({ tell: [], raise: "Beds stopped with an error and nothing is moving." });
    });
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.sends).toEqual([]);
    // It told no thread, and its raise no longer holds: nothing is kept.
    expect(s.stored).toEqual([]);
    s.done();
  });

  it("tries a failed look once more, and says why it failed twice until one succeeds", async () => {
    const s = looking();
    s.ask.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(JSON.stringify({ tell: [], raise: "Beds stopped." }));
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.sends).toHaveLength(1);
    expect(s.w.failure("u", "general", "p")).toBeUndefined();
    s.ask.mockResolvedValueOnce("Nothing to do.").mockRejectedValueOnce(new Error("No model answered."));
    s.w.turnStarted("u", "general", "beds");
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).toHaveBeenCalledTimes(4);
    expect(s.w.failure("u", "general", "p")).toEqual({ at: expect.any(String), reason: "No model answered." });
    s.ask.mockResolvedValueOnce(JSON.stringify({ tell: [] }));
    s.w.turnStarted("u", "general", "beds");
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.w.failure("u", "general", "p")).toBeUndefined();
    s.done();
  });

  it("says nothing when the person stopped the chat during the call", async () => {
    const s = looking();
    s.ask.mockImplementation(async () => {
      s.w.stopped("u", "general", "p");
      return JSON.stringify({ tell: [], raise: "Beds stopped with an error." });
    });
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.sends).toEqual([]);
    s.done();
  });

  it("keeps no look that told no thread and raised nothing", async () => {
    const s = looking();
    s.ask.mockResolvedValue(JSON.stringify({ tell: [] }));
    s.w.failed("u", "general", "p", "beds", "boom");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.stored).toEqual([]);
    expect(s.sends).toEqual([]);
    s.done();
  });
});
