// Clips made in the background: the agent's turn ends at once, and the thread hears of the clip, or why there is none.
import { describe, expect, it } from "vitest";
import { ClipJobs, type ClipThread } from "../src/clips.ts";
import type { ClipMade } from "@lyrica/extension";
import { fakeOpenAI, type ChatRequest } from "../../core/test/fake-openai.ts";
import type { MessagePage, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

const t: ClipThread = { userId: "ada", pool: "general", threadId: "web/a" };
const video = { type: "video" as const, path: "/workspace/videos/a.mp4", model: "workstation/Clip", width: 1280, height: 704, duration: 5, audio: false };

function jobs() {
  const heard: unknown[][] = [];
  const clips = new ClipJobs({ done: (th, made) => heard.push(["done", th, made]), failed: (th, m, stopped) => heard.push(["failed", th, m, !!stopped]),
    making: (th, m) => heard.push(["making", m.toolCallId, m.queued ?? false, m.progress ?? null]), made: (th, id) => heard.push(["made", id]), log: () => {} });
  return { clips, heard };
}
const settled = () => new Promise((r) => setTimeout(r, 0));

describe("clips made in the background", () => {
  it("tells the thread when a clip is made, or why it failed", async () => {
    const { clips, heard } = jobs();
    let finish!: (m: ClipMade) => void;
    let report!: (p: { queued: boolean; progress?: number }) => void;
    clips.start(t, (_, progress) => { report = progress; return new Promise((r) => { finish = r; }); }, "c1");
    clips.start(t, async () => { throw new Error("Video failed with workstation/Clip: out of memory"); }, "c2");
    expect(clips.count("ada", "general", "web/a")).toBe(2);
    await settled();
    expect(heard).toEqual([["making", "c1", false, null], ["making", "c2", false, null], ["failed", t, "Video failed with workstation/Clip: out of memory", false], ["made", "c2"]]);
    // Its placeholder follows the host's progress, and a view that opens now gets it.
    report({ queued: true });
    report({ queued: false, progress: 0.4 });
    expect(heard.slice(-2)).toEqual([["making", "c1", true, null], ["making", "c1", false, 0.4]]);
    expect(clips.making("ada", "general", "web/a")).toEqual([{ toolCallId: "c1", startedAt: expect.any(String), progress: 0.4 }]);
    finish({ text: "The clip is ready.", video });
    await settled();
    expect(heard.slice(-2)).toEqual([["done", t, { text: "The clip is ready.", video }], ["made", "c1"]]);
    expect(clips.count("ada", "general", "web/a")).toBe(0);
    expect(clips.making("ada", "general", "web/a")).toEqual([]);
  });

  it("stops a user's clips on Lock, aborting the host call, and says they stopped", async () => {
    const { clips, heard } = jobs();
    const signals: AbortSignal[] = [];
    const pending = (signal: AbortSignal) => { signals.push(signal); return new Promise<ClipMade>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))); };
    clips.start(t, pending, "c1");
    clips.start({ ...t, userId: "sam" }, pending, "c2");
    clips.stop("Lyrica locked", "ada");
    await settled();
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(heard.filter((h) => h[0] === "failed" || h[0] === "made")).toEqual([["failed", t, "Lyrica locked", true], ["made", "c1"]]);
    expect(clips.count("sam", "general", "web/a")).toBe(1);
  });
});

describe("a clip made in the background, through lyricad", () => {
  it("shows in the thread as the agent's and wakes the idle thread to say it's ready", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { jobWakeMs: 300 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const asked: string[] = [];
    model.respond((c: ChatRequest) => { asked.push(JSON.stringify(c.messages)); return { text: "Your clip is ready." }; });
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "Fox" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const from = stream.events.length;
    dm.d.services!.clips.start({ userId: rt.ada.id, pool: "general", threadId: thread.id },
      async () => ({ text: "The clip is ready. Made with Clip on workstation: 5.0 s at 1280×704. Saved /workspace/videos/a.mp4.", video, args: { action: "video", prompt: "A fox" } }), "c1");
    await stream.until((e) => e.type === "turn_end", from);
    // Its placeholder showed while it was made, and went when it arrived.
    expect(stream.events.slice(from).map((e) => e.event.type).filter((x) => x === "making" || x === "made")).toEqual(["making", "made"]);
    expect(stream.events.slice(from)).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "notice", status: "clip", video }) }));
    expect(asked.at(-1)).toContain("Saved /workspace/videos/a.mp4.");
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    // The clip keeps its call's marker, with the prompt it was made from.
    expect(page.messages.map((m) => [m.role, m.parts.map((p) => p.type)])).toEqual([["assistant", ["tool", "video"]], ["assistant", ["text"]]]);
    expect(page.messages[0]!.parts[0]).toMatchObject({ name: "image", toolCallId: "c1:made", args: { action: "video", prompt: "A fox" } });
  });
});

describe("a forgotten thread's clip", () => {
  it("stops before it is saved, so nothing is written into the forgotten folder", async () => {
    const rt = await runtime();
    const dm = await daemon(rt);
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "Fox" })).body;
    const other = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "Cat" })).body;
    const signals: AbortSignal[] = [];
    let saved = 0;
    // As the image tool's job does: wait for the host, then save only if not stopped.
    let answer!: () => void;
    const host = new Promise<void>((r) => { answer = r; });
    const make = async (signal: AbortSignal): Promise<ClipMade> => { signals.push(signal); await host; signal.throwIfAborted(); saved++; return { text: "ready", video }; };
    const clips = dm.d.services!.clips;
    clips.start({ userId: rt.ada.id, pool: "general", threadId: thread.id }, make, "c1");
    clips.start({ userId: rt.ada.id, pool: "general", threadId: other.id }, make, "c2");
    expect((await ada.del(`/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`)).status).toBe(200);
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    answer();
    await settled();
    expect(saved).toBe(1);
    expect(clips.count(rt.ada.id, "general", thread.id)).toBe(0);
  });
});
