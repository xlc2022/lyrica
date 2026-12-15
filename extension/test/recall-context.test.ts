import { describe, expect, it } from "vitest";
import { memorySections } from "../src/index.ts";
import { withMemory } from "./helpers.ts";

const say = (own: Parameters<typeof memorySections>[0]["own"], thread: string, role: string, text: string) =>
  own.appendEntry(thread, { piId: `${role}-${Math.random()}`, role, data: { type: "message", message: { role, content: [{ type: "text", text }] } }, text });

describe("a recalled message in context", () => {
  it("names its thread and, when short, what it answered, for the agent and for the reranker", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const old = view.own.createThread({ interface: "cli", title: "Board  rebuild" }).id;
    say(view.own, old, "user", "Did the isopropyl get all the old thermal paste off the board?");
    const reply = say(view.own, old, "assistant", "Yes, it is completely clean.");
    say(view.own, old, "user", `The case is completely clean as well, and ${"the fans spin quietly again ".repeat(6)}`);
    const ctx = { threadId, user: { id: m.user.id, profile: m.user.profile }, folders: [] };

    const recall = (await memorySections(view, "is the kitchen completely clean now", ctx)).recall ?? "";
    expect(recall).toContain(`[${reply}] (entry by you, `);
    expect(recall).toMatch(/thread "Board rebuild"\) Yes, it is completely clean\. \(replying to Ada: "Did the isopropyl get all the old thermal paste off the board\?"\)/);
    // A longer message stands on its own: only its thread comes along.
    expect(recall).toMatch(/thread "Board rebuild"\) The case is completely clean as well[^\n(]*again$/m);

    const heard: string[][] = [];
    await memorySections(view, "is the kitchen completely clean now", { ...ctx, rerank: async (_m, texts) => { heard.push(texts); return texts.map(() => 0.9); } });
    expect(heard[0]).toContain("Thread: Board rebuild\nReplying to: Did the isopropyl get all the old thermal paste off the board?\nYes, it is completely clean.");
  });

  it("leaves out the user's short messages, which direct their own thread, found by words or by meaning", async () => {
    const m = await withMemory();
    const { view, threadId } = m.thread();
    const old = view.own.createThread({ interface: "cli", title: "Rebuild the release binaries" }).id;
    say(view.own, old, "assistant", "The release build is running in the background.");
    const bare = say(view.own, old, "user", "Continue");
    const notice = say(view.own, old, "user", "Your job was accidentally killed.");
    const long = say(view.own, old, "user", `Your job was accidentally killed while ${"the release binaries were still linking on the build machine ".repeat(2)}`);
    const model = "embed";
    const near = new Float32Array([1, 0]);
    view.own.putVectors(model, [bare, notice, long].map((id) => ({ id, kind: "entry" as const, vec: near })));
    const ctx = { threadId, user: { id: m.user.id, profile: m.user.profile }, folders: [], embed: async () => ({ model, values: near }) };

    const recall = (await memorySections(view, "your job was accidentally killed, continue", ctx)).recall ?? "";
    expect(recall).toContain(`[${long}]`);
    expect(recall).not.toContain(`[${bare}]`);
    expect(recall).not.toContain(`[${notice}]`);
    // Looked up on purpose, they are still there.
    expect(view.own.search("Continue").map((h) => h.id)).toContain(bare);
  });
});
