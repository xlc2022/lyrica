import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { Browser } from "@lyrica/core";
import { fakeHost } from "../../core/test/fake-host.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { fakeProxmox, TOKEN as PVE_TOKEN } from "../../core/test/fake-proxmox.ts";
import type { CallInfo, EndpointInfo, MachineInfo, MachineProbe, MemoryDetail, MessagePage, PermissionRequest, ThreadEvent, ThreadTombstone, ThreadSettings, ThreadSummary, UploadResponse, DraftInfo } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime, type sse } from "./helpers.ts";
import { homeRunnable } from "../../core/test/tools.ts";

/** An unlocked lyricad, Ada logged in, a local model, and one general thread. */
async function setup(opts: Parameters<typeof daemon>[1] = {}, title: string | null = "test thread") {
  const rt = await runtime();
  const dm = await daemon(rt, opts);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  await localModel(ada, rt.ada.id, model.baseUrl);
  const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", ...(title ? { title } : {}) })).body;
  const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
  return { rt, ...dm, ada, model, thread, path };
}

const KEY = `SHA256:${"A".repeat(43)}`;
const is = (type: ThreadEvent["type"]) => (e: ThreadEvent) => e.type === type;

async function waiting(stream: ReturnType<typeof sse>, length: number) {
  await stream.until((e) => e.type === "queue" && e.queued.length === length);
  return stream.events.map(({ event }) => event).findLast((e) => e.type === "queue")!.queued;
}

describe("a conversation", () => {
  it("reserves a browser handover for one viewer of this thread and keeps input and frames out of chat", async () => {
    const { ada, model, path, base, logs } = await setup({ permissionMs: 5_000 });
    const origin = "https://shop.example";
    const events: unknown[] = [];
    const handover = vi.spyOn(Browser.prototype, "handover").mockImplementation(async (offer) => offer(origin, async (input) => {
      events.push(...input);
      return { origin, image: "private-frame", width: 900, height: 500 };
    }, new AbortController().signal));
    const stream = ada.events(`${path}/events`);
    try {
      await stream.ready;
      model.reply({ tools: [{ name: "browse", args: { action: "handover" } }] }, { text: "Done." });
      await ada.post(`${path}/messages`, { text: "Let me sign in" });
      await stream.until(is("permission"));
      const p = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
      expect(p.browserSite).toBe(origin);
      const card = `${path}/permissions/${p.requestId}`;
      const url = card + "/browser";
      const viewer = "a".repeat(32);
      const open = { action: "view", viewer, events: [] };
      expect((await browser(base).post(url, open)).status).toBe(401);
      expect((await ada.post(card, { allow: true })).status).not.toBe(200);
      expect((await ada.post(url, { viewer, action: "resume" })).status).toBe(409);
      expect((await ada.post(url, open)).body).toMatchObject({ origin, image: "private-frame" });
      expect((await ada.post(url, { ...open, viewer: "b".repeat(32) })).status).toBe(409);
      expect((await ada.post(url, { ...open, events: [{ kind: "open" }] })).status).toBe(400);
      const typing = { kind: "text", text: "private-input" };
      expect((await ada.post(url, { ...open, events: [typing] })).status).toBe(200);
      expect(events).toEqual([typing]);
      expect((await ada.post(url, { viewer, action: "resume" })).status).toBe(200);
      await stream.until(is("turn_end"));
      expect((await ada.post(url, open)).status).toBe(404);
      expect(JSON.stringify([model.requests, stream.events, logs])).not.toMatch(/private-input|private-frame/);
    } finally { handover.mockRestore(); stream.close(); }
  });

  it("streams a reply, stores it, and still has it after a restart", async () => {
    const { rt, ada, model, path, stop } = await setup();
    model.reply({ text: "Hello, Ada." });
    await ada.post(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "newer" });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const sent = await ada.post(`${path}/messages`, { text: "hi there" });
    expect(sent.body).toEqual({ queued: false });
    await stream.until(is("turn_end"));
    const types = stream.events.map((e) => e.event.type);
    expect(types).toEqual(expect.arrayContaining(["hello", "turn_start", "message_start", "text", "usage", "turn_end"]));
    expect(stream.events.filter((e) => e.event.type === "text").map((e) => (e.event as { delta: string }).delta).join("")).toBe("Hello, Ada.");
    stream.close();

    // The thread with recent activity comes first, ahead of a newer, quiet one.
    const list = (await ada.get<ThreadSummary[]>(`/api/u/${rt.ada.id}/threads`)).body;
    expect(list.map((x) => x.title)).toEqual(["test thread", "newer"]);
    expect(list[0]!.updatedAt > list[0]!.createdAt).toBe(true);

    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.map((m) => [m.role, m.parts.find((p) => p.type === "text")])).toEqual([
      ["user", { type: "text", text: "hi there" }],
      ["assistant", { type: "text", text: "Hello, Ada." }],
    ]);

    await stop();
    const again = await daemon(rt);
    await browser(again.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada2 = await login(again.base, "ada", "pw");
    const after = (await ada2.get<MessagePage>(`${path}/messages`)).body;
    expect(after.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("stores the user's message while the model hangs, and only once after it finishes", async () => {
    const { ada, model, path } = await setup();
    let finish!: (reply: { text: string }) => void;
    let started!: () => void;
    const called = new Promise<void>((resolve) => { started = resolve; });
    model.reply(() => new Promise<{ text: string }>((resolve) => {
      finish = resolve;
      started();
    }));
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    try {
      expect((await ada.post(`${path}/messages`, { text: "keep this message" })).body).toEqual({ queued: false });
      await called;
      expect(stream.events.some((e) => e.event.type === "turn_end")).toBe(false);
      const before = (await ada.get<MessagePage>(`${path}/messages`)).body;
      expect(before.messages.map((m) => [m.role, m.parts])).toEqual([
        ["user", [{ type: "text", text: "keep this message" }]],
      ]);
      finish({ text: "Done." });
      await stream.until(is("turn_end"));
      const after = (await ada.get<MessagePage>(`${path}/messages`)).body;
      expect(after.messages.filter((m) => m.role === "user")).toEqual(before.messages);
      expect(after.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    } finally {
      finish?.({ text: "Done." });
      stream.close();
    }
  });

  it("keeps the user's message through a crash mid-turn, once, and never re-sends it by itself", async () => {
    const { rt, ada, model, path, stop } = await setup();
    let started!: () => void;
    const called = new Promise<void>((resolve) => { started = resolve; });
    // The model never answers: lyricad stops in the middle of the agent's turn.
    model.reply(() => { started(); return new Promise<{ text: string }>(() => {}); });
    expect((await ada.post(`${path}/messages`, { text: "keep this through a crash" })).body).toEqual({ queued: false });
    await called;
    const asked = model.requests.length;
    await stop();
    const again = await daemon(rt);
    await browser(again.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada2 = await login(again.base, "ada", "pw");
    const after = (await ada2.get<MessagePage>(`${path}/messages`)).body;
    // Stopping mid-turn may leave an aborted, empty reply; the person's message is there exactly once.
    expect(after.messages.filter((m) => m.role === "user").map((m) => m.parts)).toEqual([[{ type: "text", text: "keep this through a crash" }]]);
    // No automatic re-send: the person retries it.
    await new Promise((r) => setTimeout(r, 300));
    expect(model.requests.length).toBe(asked);
    await again.stop();
  });

  it("titles a thread after the first exchange, with the title model", async () => {
    const { ada, model, path } = await setup({}, null);
    model.reply({ text: "Sure." }, { text: "Planning the garden" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "let's plan the garden" });
    await stream.until(is("title"));
    expect(stream.events.find((e) => e.event.type === "title")!.event).toEqual({ type: "title", title: "Planning the garden" });
    expect((await ada.get<ThreadSummary>(path)).body.title).toBe("Planning the garden");
    stream.close();
  });

  it("titles a thread whose session closes while the title model works, after a settings change in the turn", async () => {
    const { ada, model, path } = await setup({}, null);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    // A settings change during the turn closes its session right after it ends, while the title is still asked for.
    model.reply(async () => {
      expect((await ada.patch(`${path}/settings`, { webSearch: false })).status).toBe(200);
      return { text: "Sure." };
    }, async () => { await held; return { text: "Planning the garden" }; });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "let's plan the garden" });
    await stream.until(is("turn_end"));
    await new Promise((r) => setTimeout(r, 100));
    release();
    await stream.until(is("title"));
    expect((await ada.get<ThreadSummary>(path)).body.title).toBe("Planning the garden");
    stream.close();
  });

  it("shows a rename in open views as it is stored, trimmed", async () => {
    const { ada, path } = await setup();
    const stream = ada.events(`${path}/events`);
    await ada.patch(path, { title: "  Plan " });
    await stream.until(is("title"));
    expect(stream.events.find((e) => e.event.type === "title")!.event).toEqual({ type: "title", title: "Plan" });
    expect((await ada.get<ThreadSummary>(path)).body.title).toBe("Plan");
    stream.close();
  });

  it("replays missed events to a stream that reconnects with Last-Event-ID", async () => {
    const { ada, model, path } = await setup();
    model.reply({ text: "one" });
    const first = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "first" });
    await first.until(is("turn_end"));
    const turnStart = first.events.find((e) => e.event.type === "turn_start")!;
    first.close();

    // Reconnecting from the turn's start gets the rest of that turn back.
    const again = ada.events(`${path}/events`, turnStart.id);
    await again.until(is("hello"));
    const replayed = again.events.map((e) => e.event.type);
    // A request's live counts go only to the views open at the time: they are never replayed.
    expect(replayed.slice(0, replayed.indexOf("hello"))).toEqual(first.events.slice(first.events.indexOf(turnStart) + 1).map((e) => e.event.type).filter((t) => t !== "live_call"));
    expect(first.events.some((e) => e.event.type === "live_call")).toBe(true);
    again.close();

    // An ID from another run of lyricad can't be replayed: the stream says reset.
    const stale = ada.events(`${path}/events`, "deadbeef-3");
    await stale.until(is("hello"));
    expect(stale.events[0]!.event.type).toBe("reset");
    stale.close();
  });

  it("sends a view that opens mid-message the message so far, its reasoning first", async () => {
    const { ada, model, path } = await setup();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    model.reply({ deltas: [{ reasoning_content: "First I " }, { reasoning_content: "weigh it." }, { content: "The answer" }], hold });
    const first = ada.events(`${path}/events`);
    await first.ready;
    try {
      await ada.post(`${path}/messages`, { text: "think about it" });
      await first.until((e) => e.type === "text");
      // The person opens another thread and comes back: a new stream, with no Last-Event-ID.
      const back = ada.events(`${path}/events`);
      await back.until(is("hello"));
      expect(back.events.map((e) => e.event)).toEqual([
        expect.objectContaining({ type: "message_start" }),
        { type: "thinking", delta: "First I weigh it." },
        { type: "text", delta: "The answer" },
        expect.objectContaining({ type: "hello", busy: true }),
      ]);
      // A stream that reconnects with Last-Event-ID gets the missed events instead, not the message twice.
      const resumed = ada.events(`${path}/events`, back.events[0]!.id);
      await resumed.until(is("hello"));
      expect(resumed.events.map((e) => e.event.type)).toEqual(["hello"]);
      resumed.close();
      release();
      await back.until(is("turn_end"));
      back.close();
      // Once the turn has ended, a new view starts from the stored messages alone.
      const later = ada.events(`${path}/events`);
      await later.until(is("hello"));
      expect(later.events.map((e) => e.event.type)).toEqual(["hello"]);
      later.close();
    } finally {
      release();
      first.close();
    }
  });

  it("queues a message sent during a turn and runs it next", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "true" } }] }, { text: "done" }, { text: "second answer" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "run it" });
    await stream.until(is("permission"));
    // The turn is waiting on a permission: a new message waits as a follow-up.
    expect((await ada.post(`${path}/messages`, { text: "and then this" })).body).toEqual({ queued: true });
    const request = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string };
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until((e) => e.type === "text" && e.delta === "second answer");
    await stream.until(is("turn_end"), stream.events.findIndex((e) => e.event.type === "text" && (e.event as { delta: string }).delta === "second answer"));
    const users = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.parts[0])).toEqual([{ type: "text", text: "run it" }, { type: "text", text: "and then this" }]);
    stream.close();
  });

  it("edits a queued follow-up where it waits, and says so once it has gone", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "true" } }] }, { text: "done" }, { text: "second answer" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "run it" });
    await stream.until(is("permission"));
    expect((await ada.post(`${path}/messages`, { text: "and then this" })).body).toEqual({ queued: true });
    expect((await ada.post(`${path}/messages`, { text: "and a third" })).body).toEqual({ queued: true });

    const [first, second] = await waiting(stream, 2);
    // The edit takes the text's place in the queue: its order, and how it goes, are untouched.
    const edited = await ada.put<{ ok: boolean }>(`${path}/queue/0`, { text: "and then that", id: first!.id });
    expect(edited.status).toBe(200);
    expect(edited.body).toEqual({ ok: true });
    await stream.until((e) => e.type === "queue" && e.queued[0]?.text === "and then that");
    expect(stream.events.map((e) => e.event)).toContainEqual({ type: "queue", queued: [{ ...first, text: "and then that" }, second] });
    // The id must still name the one at that place: another's id, or one that went, edits nothing by mistake.
    expect((await ada.put(`${path}/queue/0`, { text: "no", id: "no-such-id" })).status).toBe(409);
    expect((await ada.put(`${path}/queue/1`, { text: "no", id: first!.id })).status).toBe(409);
    // Empty and marked text are refused, as on a send.
    expect((await ada.put(`${path}/queue/1`, { text: "   ", id: second!.id })).status).toBe(400);
    expect((await ada.put(`${path}/queue/1`, { text: "[From t:abc]\n\nhello", id: second!.id })).status).toBe(400);

    const request = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string };
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until((e) => e.type === "text" && e.delta === "second answer");
    await stream.until(is("turn_end"), stream.events.findIndex((e) => e.event.type === "text" && (e.event as { delta: string }).delta === "second answer"));
    // What went is the edited text, in its place, once: the queue's follow-ups go together as the next turn.
    const users = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.parts[0])).toEqual([{ type: "text", text: "run it" }, { type: "text", text: "and then that\n\nand a third" }]);
    // Delivery won the race: a late edit says so, and nothing is sent again or rewritten.
    expect((await ada.put(`${path}/queue/0`, { text: "late", id: first!.id })).status).toBe(409);
    expect((await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user")).toHaveLength(2);
    stream.close();
  });

  it("an edit of a waiting message lands on the message, not on an identical text that took its place", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "true" } }] }, { text: "done" }, { text: "second answer" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "run it" });
    await stream.until(is("permission"));
    expect((await ada.post(`${path}/messages`, { text: "and then this" })).body).toEqual({ queued: true });
    expect((await ada.post(`${path}/messages`, { text: "and then this" })).body).toEqual({ queued: true });
    const [first, second] = await waiting(stream, 2);

    // The first of the two identical texts goes into the running turn: the second takes its place in the queue.
    expect((await ada.post(`${path}/queue/0/steer`, { id: first!.id })).status).toBe(200);
    await stream.until((e) => e.type === "queue" && "steered" in e);
    // An edit opened on the first, saved now, finds no message of its own at that place: it says so, and the second is untouched.
    expect((await ada.put(`${path}/queue/0`, { text: "edited", id: first!.id })).status).toBe(409);
    // The second, by its id, edits where it now waits.
    expect((await ada.put(`${path}/queue/0`, { text: "edited", id: second!.id })).status).toBe(200);
    await stream.until((e) => e.type === "queue" && e.queued[0]?.text === "edited");
    expect(stream.events.map((e) => e.event)).toContainEqual({ type: "queue", queued: [{ ...second, text: "edited" }] });

    const request = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string };
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until((e) => e.type === "text" && e.delta === "second answer");
    await stream.until(is("turn_end"), stream.events.findIndex((e) => e.event.type === "text" && (e.event as { delta: string }).delta === "second answer"));
    // The steered first went once; the edited second went where it waited, once.
    const users = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.parts[0])).toEqual([{ type: "text", text: "run it" }, { type: "text", text: "and then this" }, { type: "text", text: "edited" }]);
    stream.close();
  });

  it("deletes only the named waiting message, even after a row shifts or identical text goes first", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "true" } }] }, { text: "done" }, { text: "second answer" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "run it" });
    await stream.until(is("permission"));
    for (const text of ["same text", "same text", "discard this", "last one"]) {
      expect((await ada.post(`${path}/messages`, { text })).body).toEqual({ queued: true });
    }
    const [first, second, discard, last] = await waiting(stream, 4);

    expect((await ada.post(`${path}/queue/0/steer`, { id: first!.id })).status).toBe(200);
    expect((await ada.del(`${path}/queue/${enc(first!.id)}`)).status).toBe(409);
    expect(await ada.del(`${path}/queue/${enc(discard!.id)}`)).toMatchObject({ status: 200, body: { ok: true } });
    await stream.until((e) => e.type === "queue" && e.deleted === true);
    expect(stream.events.map(({ event }) => event)).toContainEqual({ type: "queue", queued: [second, last], deleted: true });

    const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until((e) => e.type === "text" && e.delta === "second answer");
    await stream.until(is("turn_end"), stream.events.findIndex(({ event }) => event.type === "text" && event.delta === "second answer"));
    expect((await ada.del(`${path}/queue/${enc(second!.id)}`)).status).toBe(409);
    const users = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user");
    expect(users.map((m) => m.parts[0])).toEqual([{ type: "text", text: "run it" }, { type: "text", text: "same text" }, { type: "text", text: "same text\n\nlast one" }]);
    stream.close();
  });
});

describe("Stop while Steer now reads an image", () => {
  it("keeps the message in the thread, and starts no turn with it", async () => {
    const { rt, d, ada, model, path, thread } = await setup();
    let answer!: () => void;
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    model.respond(async () => { await answering; return { text: "Late." }; });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "first" });
    await expect.poll(() => model.requests.length).toBe(1);
    await ada.post(`${path}/messages`, { text: "look\n/home/lyrica/garden.png" });
    const [follow] = await waiting(stream, 1);
    // A model that sees, and an image that takes its time.
    const hosted = d.services!.host.get(rt.ada.id, "general", thread.id) as unknown as { opened: { session: { model: { input: string[] } } }; attachFiles: unknown };
    hosted.opened.session.model.input = ["text", "image"];
    let fail!: (err: Error) => void;
    const reading = new Promise<never>((_, reject) => { fail = reject; });
    const read = vi.fn(() => reading);
    hosted.attachFiles = { read };
    const steered = ada.post(`${path}/queue/0/steer`, { id: follow!.id });
    await expect.poll(() => read.mock.calls.length).toBe(1);
    await ada.post(`${path}/stop`);
    await stream.until((e) => e.type === "turn_end" && e.aborted);
    fail(new Error("gone"));
    answer();
    await steered;
    await d.services!.host.get(rt.ada.id, "general", thread.id).settled();
    expect(model.requests).toHaveLength(1);
    const users = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user");
    expect(JSON.stringify(users.at(-1)!.parts)).toContain("garden.png");
    stream.close();
  });
});

describe("a turn that hasn't reached its model", () => {
  it("ends at Stop while its session opens or its context is gathered: nothing is sent, and the message stays in the thread", async () => {
    const { rt, d, ada, model, thread, path } = await setup();
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const host = d.services!.host.get(rt.ada.id, "general", thread.id);
    // Opening: a session has yet to exist.
    const sending = host.send("stopped while opening");
    await host.stop(true);
    await sending;
    await host.settled();
    expect(model.requests).toHaveLength(0);
    // Just as the turn starts, when the button appears.
    const emit = host as unknown as { emit(e: ThreadEvent): void };
    const real = emit.emit.bind(host);
    emit.emit = (e) => { real(e); if (e.type === "turn_start") void host.stop(true); };
    await ada.post(`${path}/messages`, { text: "stopped as it began" });
    await host.settled();
    emit.emit = real;
    expect(model.requests).toHaveLength(0);
    const users = async () => (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter((m) => m.role === "user").map((m) => m.parts[0]);
    expect(await users()).toEqual([{ type: "text", text: "stopped while opening" }, { type: "text", text: "stopped as it began" }]);
    model.reply({ text: "Answered." });
    await ada.post(`${path}/messages`, { text: "go on" });
    await host.settled();
    expect(model.requests).toHaveLength(1);
    stream.close();
  });

  it("puts a follow-up back in the queue when no model is set for its turn, and sends it with the next message", async () => {
    const { rt, d, ada, model, thread, path } = await setup();
    const column = `/api/u/${rt.ada.id}/columns/general/chat`;
    const offeringId = d.services!.models.resolve("chat", d.services!.models.callContext(rt.ada.id, "general", thread.id)).ref.offeringId;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    model.reply({ text: "slow answer", slowMs: 800 });
    await ada.post(`${path}/messages`, { text: "first" });
    await stream.until(is("text"));
    await ada.post(`${path}/messages`, { text: "the follow-up" });
    await ada.put(column, { model: null });
    const from = stream.events.length;
    await stream.until(is("error"), from);
    const host = d.services!.host.get(rt.ada.id, "general", thread.id);
    await host.settled();
    expect(stream.events.map(({ event }) => event).findLast((e) => e.type === "queue")!.queued).toMatchObject([{ text: "the follow-up" }]);
    await ada.put(column, { model: { offeringId } });
    await ada.post(`${path}/messages`, { text: "the next one" });
    await host.settled();
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("the follow-up\\n\\nthe next one");
    stream.close();
  });
});

describe("idle threads", () => {
  it("are dropped with their event buffer; a stream that comes back is told to reset", async () => {
    const { rt, d, thread, ada, model, path } = await setup({ idleMs: 200 });
    model.reply({ text: "hi" });
    const first = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "hello" });
    await first.until(is("turn_end"));
    const last = first.events.at(-1)!.id;
    first.close();
    await new Promise((r) => setTimeout(r, 600));
    const again = ada.events(`${path}/events`, last);
    await again.until(is("hello"));
    expect(again.events[0]!.event.type).toBe("reset");
    again.close();
    // The thread's new stream goes past the old event's number: the ID is still not one of its own.
    const n = Number(last.split("-")[1]);
    const host = d.services!.host.get(rt.ada.id, "general", thread.id);
    for (let i = 0; i <= n; i++) host.publish({ type: "settings" });
    const later = ada.events(`${path}/events`, last);
    await later.until(is("hello"));
    expect(later.events[0]!.event.type).toBe("reset");
    later.close();
  });
});

describe("permission prompts", () => {
  it("in an ask mode, bash waits for approval, and deny stops it", async () => {
    const { ada, model, path } = await setup();
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "I won't, then." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "run echo" });
    await stream.until(is("permission"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string; tool: string; args: unknown };
    expect(request).toMatchObject({ tool: "bash", args: { command: "echo hi" } });
    // Waiting: the model hasn't been asked again yet.
    expect(model.requests).toHaveLength(1);
    // A view that opens now sees the call so far (its arguments as written, then as run) and the waiting request.
    const late = ada.events(`${path}/events`);
    await late.until(is("hello"));
    expect(late.events.map((e) => e.event.type)).toEqual(["message_start", "tool_call", "tool_args", "tool_start", "hello"]);
    expect((late.events.at(-1)!.event as { permissions: unknown[] }).permissions).toHaveLength(1);
    late.close();

    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until(is("turn_end"));
    expect(stream.events.find((e) => e.event.type === "permission_end")!.event).toMatchObject({ allowed: false, reason: "answered" });
    expect(stream.events.find((e) => e.event.type === "tool_end")!.event).toMatchObject({ name: "bash", isError: true });
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("Not approved");
    // Answering again is refused: it's no longer waiting.
    expect((await ada.post(`${path}/permissions/${request.requestId}`, { allow: true })).status).toBe(404);
    stream.close();
  });

  it("holds a request nobody answers during the turn, and the person's later yes runs that same call once, without asking", async () => {
    const { rt, ada, model, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    // bash, not write: write checks the encrypted home is mounted before it asks, and a sandbox without FUSE has none.
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting for you." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("turn_end"));
    // No clock on the card: it stays, marked held, and nothing ended it.
    const asked = stream.events.filter((e) => e.event.type === "permission").map((e) => e.event as PermissionRequest);
    expect(asked[0]!.expiresAt).toBeUndefined();
    expect(asked.at(-1)).toMatchObject({ tool: "bash", args: { command: "echo hi" }, held: true });
    expect(stream.events.some((e) => e.event.type === "permission_end")).toBe(false);
    // The agent's result says it waits on the person, and to end the turn.
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("stays on the person's card");
    // A view that opens now, and Notifications, still show it.
    const late = ada.events(`${path}/events`);
    await late.until(is("hello"));
    expect((late.events.at(-1)!.event as { permissions: PermissionRequest[] }).permissions).toMatchObject([{ requestId: asked[0]!.requestId, held: true }]);
    late.close();
    const listed = (await ada.get<{ items: { id: string }[] }>(`/api/u/${rt.ada.id}/notifications`)).body.items;
    expect(listed.map((n) => n.id)).toContain(`permission:${asked[0]!.requestId}`);

    // The yes wakes the agent; it makes the same call again, and it runs with no new card.
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Done." });
    const from = stream.events.length;
    expect((await ada.post(`${path}/permissions/${asked[0]!.requestId}`, { allow: true })).status).toBe(200);
    await stream.until(is("turn_end"), from);
    expect(stream.events.slice(from).find((e) => e.event.type === "permission_end")!.event).toMatchObject({ allowed: true, reason: "answered" });
    expect(stream.events.slice(from).some((e) => e.event.type === "permission")).toBe(false);
    expect(JSON.stringify(model.requests[2]!.messages)).toContain("The person allowed the call that was waiting for them");
    expect(stream.events.slice(from).some((e) => e.event.type === "tool_end")).toBe(true);
    stream.close();
  });

  it("ends a yes the agent doesn't use with the turn that told it, and the person's Stop takes an unused one", async () => {
    const { ada, model, path, thread, d, rt } = await setup({ permissionMs: 300 });
    const settings = () => d.services!.workspace.settings(rt.ada.id);
    await ada.patch(`${path}/settings`, { mode: "ask" });
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting for you." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("turn_end"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    // Woken by the yes, the agent doesn't make the call: the grant ends with that turn.
    model.reply({ text: "Never mind." });
    const from = stream.events.length;
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: true });
    await stream.until(is("turn_end"), from);
    expect(settings().held(thread.id)).toBeUndefined();
    // A grant left in the thread goes with the person's Stop.
    settings().grantHeld(thread.id, "key");
    await ada.post(`${path}/stop`);
    expect(settings().held(thread.id)).toBeUndefined();
    stream.close();
  });

  it("keeps a held request across a restart, and Stop takes it away; a yes a crash left goes", async () => {
    const { rt, d, ada, model, path, stop } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting for you." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("turn_end"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    stream.close();
    d.services!.workspace.settings(rt.ada.id).grantHeld("cut-off", "key");

    await stop();
    const again = await daemon(rt, { permissionMs: 300 });
    await browser(again.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada2 = await login(again.base, "ada", "pw");
    expect(again.d.services!.workspace.settings(rt.ada.id).held("cut-off")).toBeUndefined();
    const view = ada2.events(`${path}/events`);
    await view.until(is("hello"));
    expect((view.events.at(-1)!.event as { permissions: PermissionRequest[] }).permissions).toMatchObject([{ requestId: request.requestId, held: true }]);
    await ada2.post(`${path}/stop`);
    await view.until(is("permission_end"));
    expect(view.events.find((e) => e.event.type === "permission_end")!.event).toMatchObject({ allowed: false, reason: "stopped" });
    expect((await ada2.post(`${path}/permissions/${request.requestId}`, { allow: true })).status).toBe(404);
    view.close();
    await again.stop();
  });

  it("a command that waits with a long sleep goes back to the agent before anyone is asked", async () => {
    const { ada, model, path } = await setup();
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "sleep 200; cat /workspace/scratch/run.log" } }] });
    model.reply({ text: "ok" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "go" });
    await stream.until(is("turn_end"));
    expect(stream.events.some((e) => e.event.type === "permission")).toBe(false);
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("Not run: this sleeps 3 min");
    stream.close();
  });

  it("Stop aborts the turn and denies a waiting request", async () => {
    const { ada, model, path } = await setup();
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "sleep 30" } }] });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "go" });
    await stream.until(is("permission"));
    await ada.post(`${path}/stop`);
    await stream.until(is("turn_end"));
    expect(stream.events.find((e) => e.event.type === "permission_end")!.event).toMatchObject({ allowed: false, reason: "stopped" });
    stream.close();
  });
});

describe("machines", () => {
  it("are added after a test and a confirmed host key, and a suspect command asks until allowed in the thread", async () => {
    const { rt, ada, model, path } = await setup({ permissionMs: 5_000 });
    const u = `/api/u/${rt.ada.id}/machines`;
    // Nothing listens there: the test still gives a key and its setup steps, and nothing is saved.
    const probe = (await ada.post<MachineProbe>(`${u}/probe`, { name: "nas", address: "lyrica@127.0.0.1:1" })).body;
    expect(probe).toMatchObject({ login: false, offNetwork: false });
    expect(probe.setup).toContain("/etc/ssh/authorized_keys/lyrica");
    expect((await ada.get<MachineInfo[]>(u)).body).toEqual([]);
    expect((await ada.post(u, { name: "nas", address: "lyrica@127.0.0.1:1", pool: "general", draft: "nope", hostKey: KEY })).status).toBe(400);
    const added = (await ada.post<MachineInfo>(u, { name: "nas", address: "lyrica@127.0.0.1:1", root: "/srv", pool: "general", draft: probe.draft, hostKey: KEY })).body;
    expect(added).toMatchObject({ name: "nas", address: "lyrica@127.0.0.1:1", pool: "general", limit: "ask", hostKey: KEY });
    expect(added.keyLine).toMatch(/^restrict/);
    expect(added.asUser).toBeUndefined();
    // On the user's own account the setup needs no root, and the row says so.
    const own = (await ada.post<MachineProbe>(`${u}/probe`, { name: "laptop", address: "ada@127.0.0.1:1", asUser: true })).body;
    expect(own.setup).toContain(">> ~/.ssh/authorized_keys");
    expect((await ada.post<MachineInfo>(u, { name: "laptop", address: "ada@127.0.0.1:1", pool: "private", draft: own.draft, hostKey: KEY, asUser: true })).body).toMatchObject({ name: "laptop", asUser: true, limit: "ask" });
    await ada.patch(`${u}/nas`, { limit: "auto" });
    expect((await ada.patch(`${path}/settings`, { machines: ["nas"] })).status).toBe(200);
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.machines).toEqual(["nas"]);

    model.reply({ tools: [{ name: "bash", args: { command: "sudo reboot", machine: "nas" } }] }, { text: "it didn't connect" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "restart it" });
    await stream.until(is("permission"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    // The thread's first call on nas, and a suspect one: Allow in this thread allows both, nas and that command.
    expect(request).toMatchObject({ tool: "bash", machine: "nas", firstUse: true, suspect: true, warning: "This shuts the machine down or restarts it." });
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: true, allowInThread: true });
    await stream.until(is("turn_end"));
    // The same command in the same thread no longer asks; it runs (and fails to connect, with no fallback).
    model.reply({ tools: [{ name: "bash", args: { command: "sudo reboot", machine: "nas" } }] }, { text: "again" });
    const again = ada.events(`${path}/events`);
    await again.until(is("hello"));
    await ada.post(`${path}/messages`, { text: "once more" });
    await again.until(is("turn_end"));
    expect(again.events.some((e) => e.event.type === "permission")).toBe(false);
    expect(again.events.find((e) => e.event.type === "tool_end")!.event).toMatchObject({ name: "bash", isError: true });
    stream.close();
    again.close();
  });

  it("refuses Allow in this thread for a request that isn't a suspect command", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    model.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "ok" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "go" });
    await stream.until(is("permission"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    expect((await ada.post(`${path}/permissions/${request.requestId}`, { allow: true, allowInThread: true })).status).toBe(400);
    await ada.post(`${path}/permissions/${request.requestId}`, { allow: false });
    await stream.until(is("turn_end"));
    stream.close();
  });
});

describe("a Proxmox machine", () => {
  it("is added with its token, which never shows, and a reboot asks until allowed in that thread and no other", async () => {
    const pve = await fakeProxmox();
    try {
      const { rt, ada, model, path, logs } = await setup({ permissionMs: 5_000 });
      const u = `/api/u/${rt.ada.id}/machines`;
      const probe = (await ada.post<MachineProbe>(`${u}/probe`, { kind: "proxmox", name: "pve", address: pve.address })).body;
      expect(probe).toMatchObject({ fingerprint: pve.fingerprint, login: false });
      expect(probe.draft).toBeUndefined();
      const added = await ada.post<MachineInfo>(u, { kind: "proxmox", name: "pve", address: pve.address, token: PVE_TOKEN, hostKey: pve.fingerprint, pool: "general", limit: "auto" });
      expect(added.body).toMatchObject({ name: "pve", kind: "proxmox", address: pve.address, tokenId: "lyrica@pve!agent", limit: "auto", hostKey: pve.fingerprint });
      await ada.patch(`${path}/settings`, { machines: ["pve"] });
      const other = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "other" })).body;
      const otherPath = `/api/u/${rt.ada.id}/threads/general/${enc(other.id)}`;
      await ada.patch(`${otherPath}/settings`, { machines: ["pve"] });

      const reboot = { tools: [{ name: "proxmox", args: { machine: "pve", action: "reboot", vm: "101" } }] };
      model.reply(reboot, { text: "rebooting" });
      const stream = ada.events(`${path}/events`);
      await ada.post(`${path}/messages`, { text: "reboot web" });
      await stream.until(is("permission"));
      const request = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
      expect(request).toMatchObject({ tool: "proxmox", machine: "pve", suspect: true, warning: "This restarts the VM: everything running in it stops." });
      expect(request.cwd).toBeUndefined();
      await ada.post(`${path}/permissions/${request.requestId}`, { allow: true, allowInThread: true });
      await stream.until(is("turn_end"));
      expect(pve.requests.map((r) => r.line)).toContain("POST /api2/json/nodes/pve1/qemu/101/status/reboot");

      // The same reboot in the same thread runs without asking.
      model.reply(reboot, { text: "again" });
      const again = ada.events(`${path}/events`);
      await again.until(is("hello"));
      await ada.post(`${path}/messages`, { text: "once more" });
      await again.until(is("turn_end"));
      expect(again.events.some((e) => e.event.type === "permission")).toBe(false);

      // In another thread it still asks.
      model.reply(reboot, { text: "not allowed here" });
      const elsewhere = ada.events(`${otherPath}/events`);
      await elsewhere.until(is("hello"));
      await ada.post(`${otherPath}/messages`, { text: "reboot web" });
      await elsewhere.until(is("permission"));
      const asked = elsewhere.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
      await ada.post(`${otherPath}/permissions/${asked.requestId}`, { allow: false });
      await elsewhere.until(is("turn_end"));

      // The token's secret is nowhere the agent, the API or the log can show.
      const secret = PVE_TOKEN.split("=")[1]!;
      const shown = JSON.stringify([
        (await ada.get(u)).body, (await ada.get(`${path}/messages`)).body, (await ada.get(`${otherPath}/messages`)).body,
        stream.events, again.events, elsewhere.events, logs, model.requests,
      ]);
      expect(shown).toContain("Asked pve1 to reboot 101 web");
      expect(shown).not.toContain(secret);

      // Its row says how the agent's last call went, and a token on Ada's own Proxmox user is marked as Ada's account.
      expect((await ada.get<MachineInfo[]>(u)).body).toEqual([expect.objectContaining({ name: "pve", state: { kind: "online", since: expect.any(String) } })]);
      const OWN = "ada@pam!lyrica=7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
      pve.tokens.push(OWN);
      const mine = await ada.post<MachineInfo>(u, { kind: "proxmox", name: "pve-mine", address: pve.address, token: OWN, hostKey: pve.fingerprint, pool: "general", asUser: true, user: "ada@pam" });
      expect(mine.body).toMatchObject({ name: "pve-mine", tokenId: "ada@pam!lyrica", asUser: true });
      expect(mine.body.state).toBeUndefined();
      // A private machine whose address leaves the operator's network is refused, and the refusal is its row's state until Ada confirms it.
      await ada.patch(`${u}/pve-mine`, { pool: "private", address: "https://192.0.2.7:8006" });
      const refused = await ada.post<{ error: string }>(`${u}/pve-mine/key`, { hostKey: pve.fingerprint });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/192.0.2.7 now resolves outside your network/);
      expect((await ada.get<MachineInfo[]>(u)).body.find((m) => m.name === "pve-mine")).toMatchObject({ offNetwork: false, state: { kind: "offNetwork" } });
      const confirmed = (await ada.post<MachineInfo>(`${u}/pve-mine/confirm-off-network`, {})).body;
      expect(confirmed.offNetwork).toBe(true);
      expect(confirmed.state).toBeUndefined();
      stream.close();
      again.close();
      elsewhere.close();
    } finally {
      await pve.close();
    }
  });
});

describe("modes and switches", () => {
  it("shows a plan as a request any view can answer; approving it switches the mode and the agent carries on", async () => {
    const { ada, model, path } = await setup({ permissionMs: 5_000 });
    await ada.patch(`${path}/settings`, { mode: "plan" });
    model.reply({ tools: [{ name: "propose_plan", args: { plan: "1. Run the tests" } }] }, { tools: [{ name: "bash", args: { command: "npm test" } }] }, { text: "ok" });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "plan it" });
    await stream.until(is("permission"));
    const offered = (n: number) => model.requests[n]!.tools!.map((t) => t.function.name);
    expect(offered(0)).toContain("propose_plan");
    expect(offered(0)).not.toContain("bash");
    const plan = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string; tool: string; args: unknown };
    expect(plan).toMatchObject({ tool: "propose_plan", args: { plan: "1. Run the tests" } });
    // Approving needs a mode to go ahead in.
    expect((await ada.post(`${path}/permissions/${plan.requestId}`, { allow: true })).status).toBe(400);
    await ada.post(`${path}/permissions/${plan.requestId}`, { allow: true, mode: "acceptEdits" });
    await stream.until(is("settings"));
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.mode).toBe("acceptEdits");
    // In the same turn, bash is on offer again, and asks, as Accept edits does.
    await stream.until((e) => e.type === "permission" && e.tool === "bash");
    expect(offered(1)).toContain("bash");
    expect(offered(1)).not.toContain("propose_plan");
    const bash = stream.events.filter((e) => e.event.type === "permission").at(-1)!.event as { requestId: string };
    await ada.post(`${path}/permissions/${bash.requestId}`, { allow: false });
    await stream.until(is("turn_end"));
    stream.close();
  });

  it("shows the new mode as soon as a plan held past its turn is approved", async () => {
    const { ada, model, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "plan" });
    model.reply({ tools: [{ name: "propose_plan", args: { plan: "1. Run the tests" } }] }, { text: "Waiting for you." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "plan it" });
    await stream.until(is("turn_end"));
    const plan = stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    model.respond(async () => { await held; return { text: "On it." }; });
    const from = stream.events.length;
    await ada.post(`${path}/permissions/${plan.requestId}`, { allow: true, mode: "auto" });
    await stream.until(is("settings"), from, 3000);
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.mode).toBe("auto");
    release();
    await stream.until(is("turn_end"), from);
    stream.close();
  });

  it("starts new threads in the user's default mode, and keeps the switches in the thread's settings", async () => {
    const { rt, ada, path } = await setup();
    expect((await ada.get(`/api/u/${rt.ada.id}/mode`)).body).toEqual({ mode: "auto", bypass: false });
    expect((await ada.put(`/api/u/${rt.ada.id}/mode`, { mode: "ask" })).body).toEqual({ mode: "ask", bypass: false });
    expect((await ada.put(`/api/u/${rt.ada.id}/mode`, { mode: "ask-changes" })).status).toBe(400);
    // Bypass permissions only with Allow bypass on.
    expect((await ada.put(`/api/u/${rt.ada.id}/mode`, { mode: "bypass" })).status).toBe(400);
    expect((await ada.put(`/api/u/${rt.ada.id}/mode`, { bypass: true })).body).toEqual({ mode: "ask", bypass: true });
    expect((await ada.put(`/api/u/${rt.ada.id}/mode`, { bypass: false })).body).toEqual({ mode: "ask", bypass: false });
    const fresh = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).body;
    expect((await ada.get<ThreadSettings>(`/api/u/${rt.ada.id}/threads/general/${enc(fresh.id)}/settings`)).body.mode).toBe("ask");
    // A thread made before keeps its mode.
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body).toMatchObject({ mode: "auto", webSearch: true, images: true });
    expect((await ada.patch<ThreadSettings>(`${path}/settings`, { webSearch: false })).body).toMatchObject({ webSearch: false, images: true });
    expect((await ada.patch(`${path}/settings`, { images: "no" })).status).toBe(400);
  });
});

describe("the thread's model", () => {
  it("lets a supported thread follow, override and restore the user's refusal ablation default", async () => {
    const { rt, ada, path } = await setup();
    const base = `/api/u/${rt.ada.id}`;
    const host = await fakeHost({ name: "lyrica-maya", models: [{ id: "ds/model.gguf", kind: "chat", ablate: true }] });
    const ep = (await ada.post<EndpointInfo>(`${base}/hosts`, { name: "box", addresses: [host.address], code: host.newCode() })).body;
    const change = async (body: object) => (await ada.patch<ThreadSettings>(`${path}/settings`, body)).body.ablate;
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.ablate).toBeUndefined();
    expect(await change({ models: { chat: { offeringId: ep.models[0]!.id } } })).toEqual({ value: null, default: true });
    expect(await change({ ablate: true })).toEqual({ value: true, default: true });
    const defaults = `${base}/offerings/${ep.models[0]!.id}/settings`;
    expect((await ada.put(defaults, { scope: "mine", values: { ablate: false } })).status).toBe(200);
    expect((await ada.put(defaults, { scope: "shared", values: { ablate: true } })).status).toBe(400);
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.ablate).toEqual({ value: true, default: false });
    expect(await change({ ablate: null })).toEqual({ value: null, default: false });
    expect((await ada.patch(`${path}/settings`, { ablate: "on" })).status).toBe(400);
    expect(await change({ models: { chat: null } })).toBeUndefined();
    await host.stop();
  });

  it("offers the LoRAs its host model loads, keeps this thread's strengths for that model only, and refuses another file", async () => {
    const { rt, ada, path } = await setup();
    const host = await fakeHost({ name: "lyrica-loras", models: [{ id: "z/qwen4-Q4.gguf", kind: "chat", loras: [{ file: "loras/a.gguf", strength: 0.6 }, { file: "loras/b.gguf", strength: 1 }] }] });
    const ep = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/hosts`, { name: "box", addresses: [host.address], code: host.newCode() })).body;
    const offeringId = ep.models[0]!.id;
    expect((await ada.get<ThreadSettings>(`${path}/settings`)).body.loras).toBeUndefined();
    const on = (await ada.patch<ThreadSettings>(`${path}/settings`, { models: { chat: { offeringId } } })).body;
    expect(on.loras).toEqual([{ file: "loras/a.gguf", strength: null, modelStrength: 0.6 }, { file: "loras/b.gguf", strength: null, modelStrength: 1 }]);
    const set = (await ada.patch<ThreadSettings>(`${path}/settings`, { loras: [{ file: "loras/a.gguf", strength: 0 }] })).body;
    expect(set.loras![0]).toEqual({ file: "loras/a.gguf", strength: 0, modelStrength: 0.6 });
    expect((await ada.patch(`${path}/settings`, { loras: [{ file: "loras/c.gguf", strength: 1 }] })).status).toBe(400);
    // Another conversation model drops them: back on this one, it has the model's own again.
    expect((await ada.patch<ThreadSettings>(`${path}/settings`, { models: { chat: null } })).body.loras).toBeUndefined();
    expect((await ada.patch<ThreadSettings>(`${path}/settings`, { models: { chat: { offeringId } } })).body.loras![0]!.strength).toBeNull();
    await host.stop();
  });

  it("shows the profile, the thinking levels on offer and which model answered; recent calls hold no prompt text", async () => {
    const { rt, ada, model, path, thread } = await setup();
    model.reply({ text: "A reply about Miso." });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "tell me about Miso the cat" });
    await stream.until(is("turn_end"));
    stream.close();
    const settings = (await ada.get<ThreadSettings>(`${path}/settings`)).body;
    expect(settings).toMatchObject({ profile: "Custom", preset: null, thinking: "medium", thinkingSet: false, thinkingLevels: ["off"], answered: { label: "gpu/qwen3.8-27b", kind: "local", task: "chat" } });
    const calls = (await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body;
    expect(calls[0]).toMatchObject({ threadId: thread.id, label: "gpu/qwen3.8-27b" });
    expect(JSON.stringify(calls)).not.toMatch(/Miso/);

    expect((await ada.patch<ThreadSettings>(`${path}/settings`, { thinking: "high", preset: "builtin.cloud" })).body).toMatchObject({ thinking: "high", thinkingSet: true, profile: "Cloud", preset: "builtin.cloud" });
    const priv = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "private" })).body;
    const privPath = `/api/u/${rt.ada.id}/threads/private/${enc(priv.id)}/settings`;
    expect((await ada.patch(privPath, { preset: "builtin.cloud" })).status).toBe(400);
    expect((await ada.get<ThreadSettings>(privPath)).body.profile).toBe("Custom");
    // Forgetting the thread takes its call records with it.
    await ada.del(path);
    expect((await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body.filter((c) => c.threadId === thread.id)).toEqual([]);
  });
});

describe("deleting a thread and keeping its memories", () => {
  it("keeps a line that cites it, links it as deleted, and serves a text-free tombstone", async () => {
    const { rt, ada, model, path, thread } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    model.reply({ text: "Hello." });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "hi" });
    await stream.until(is("turn_end"));
    stream.close();
    const page = (await ada.post<MemoryDetail>(`${u}/memory/general/pages`, { title: "Tea", summary: "", text: `- {user} likes tea [t:${thread.id}]` })).body;
    const note = { item: page.item.lines![0]! };
    expect((await ada.get(`${path}/tombstone`)).status).toBe(404);
    expect((await ada.del(path, { keepMemories: true })).status).toBe(200);
    expect((await ada.get(path)).status).toBe(404);
    const detail = (await ada.get<MemoryDetail>(`${u}/memory/general/${enc(note.item.id)}`)).body;
    expect(detail.links[`t:${thread.id}`]).toMatchObject({ kind: "thread", snippet: "", deleted: true });
    expect(detail.links[`t:${thread.id}`]!.title).toBeUndefined();
    const tomb = (await ada.get<ThreadTombstone>(`${path}/tombstone`)).body;
    expect(tomb).toMatchObject({ id: `t:${thread.id}`, memories: [{ id: note.item.id }] });
    expect(JSON.stringify(tomb)).not.toContain("test thread");
  });
});

describe("a machine that goes away", () => {
  it("marks its endpoint down when a turn can't reach it, and sends Pi's retry to the next model in the list", async () => {
    const { rt, ada, model, path } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    const away = await fakeOpenAI({ label: "away", models: [{ id: "big" }] });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "blackwell", kind: "local", baseUrl: away.baseUrl })).body;
    const gpu = (await ada.get<EndpointInfo[]>(`${u}/endpoints`)).body.find((e) => e.name === "gpu")!;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId: ep.models[0]!.id }, { offeringId: gpu.models[0]!.id }] });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const turn = async (text: string) => {
      const ends = stream.events.filter((e) => e.event.type === "turn_end").length;
      await ada.post(`${path}/messages`, { text });
      await stream.until((e) => e.type === "turn_end" && stream.events.filter((x) => x.event.type === "turn_end").length > ends);
    };
    await turn("first");
    expect(away.requests).toHaveLength(1);
    await away.stop();
    // Pi's retry goes to the next model in the list, so this very turn is answered.
    await turn("second");
    expect(model.requests).toHaveLength(1);
    const calls = (await ada.get<CallInfo[]>(`${u}/models/calls`)).body;
    expect(calls[0]).toMatchObject({ label: "gpu/qwen3.8-27b", fallback: expect.stringContaining("blackwell is down") });
    stream.close();
  });
});

describe("a model with no known context window", () => {
  it("holds the message on a question until the window is set, then sends it; Not now keeps it waiting", async () => {
    const { rt, ada, path } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    const quiet = await fakeOpenAI({ label: "quiet", models: [{ id: "quiet-model" }], noContext: true });
    quiet.reply({ text: "Done." });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "quiet", kind: "local", baseUrl: quiet.baseUrl })).body;
    const offeringId = ep.models[0]!.id;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId }] });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const asked = () => stream.events.map(({ event }) => event).filter((e) => e.type === "context_unknown" && e.ask).length;
    // Nothing is sent: the message waits, and the question names the model.
    await ada.post(`${path}/messages`, { text: "tidy the intro" });
    await stream.until((e) => e.type === "context_unknown" && !!e.ask);
    expect(stream.events.map(({ event }) => event).findLast((e) => e.type === "context_unknown")).toEqual({ type: "context_unknown", ask: { offeringId, model: "quiet-model", canSet: true } });
    expect(quiet.requests).toHaveLength(0);
    expect(await waiting(stream, 1)).toMatchObject([{ text: "tidy the intro" }]);
    // Not now: the message stays, and so does the question, dismissed.
    expect((await ada.post(`${path}/context`, {})).status).toBe(200);
    await stream.until((e) => e.type === "context_unknown" && !!e.ask?.dismissed);
    expect(quiet.requests).toHaveLength(0);
    // The next message asks again, and both wait.
    await ada.post(`${path}/messages`, { text: "and the outro" });
    await stream.until(() => asked() === 2);
    expect((await ada.post(`${path}/context`, { contextWindow: 0 })).status).toBe(400);
    expect((await ada.post(`${path}/context`, { contextWindow: 10_000_001 })).status).toBe(400);
    // Save: the window is the model's, set by hand, and the waiting messages go in one turn.
    expect((await ada.post(`${path}/context`, { contextWindow: 262_144 })).status).toBe(200);
    await stream.until((e) => e.type === "context_unknown" && e.answered === 262_144);
    await stream.until(is("turn_end"), stream.events.findIndex(({ event }) => event.type === "context_unknown" && !!event.answered));
    expect(quiet.requests).toHaveLength(1);
    expect(JSON.stringify(quiet.requests[0]!.messages)).toContain("and the outro");
    expect((await ada.get<{ contextWindow: { value: number; source: string } }>(`${u}/offerings/${offeringId}/settings`)).body.contextWindow).toEqual({ value: 262_144, source: "hand" });
  });

  it("sends the message at once when another model is picked for the thread", async () => {
    const { rt, ada, model, path } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    const quiet = await fakeOpenAI({ label: "quiet", models: [{ id: "quiet-model" }], noContext: true });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "quiet", kind: "local", baseUrl: quiet.baseUrl })).body;
    const gpu = (await ada.get<EndpointInfo[]>(`${u}/endpoints`)).body.find((e) => e.id !== ep.id && e.models.some((m) => m.modelId === "qwen3.8-27b"))!;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId: ep.models[0]!.id }] });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "tidy the intro" });
    await stream.until((e) => e.type === "context_unknown" && !!e.ask);
    model.reply({ text: "Tidied." });
    const from = stream.events.length;
    expect((await ada.patch(`${path}/settings`, { models: { chat: { offeringId: gpu.models[0]!.id } } })).status).toBe(200);
    await stream.until((e) => e.type === "text" && e.delta === "Tidied.", from);
    expect(quiet.requests).toHaveLength(0);
    stream.close();
  });

  it("sends a wake the question held, as a wake, once the window is set", async () => {
    const { rt, ada, path, d, thread } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    const quiet = await fakeOpenAI({ label: "quiet", models: [{ id: "quiet-model" }], noContext: true });
    quiet.reply({ text: "Seen." });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "quiet", kind: "local", baseUrl: quiet.baseUrl })).body;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId: ep.models[0]!.id }] });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await d.services!.host.get(rt.ada.id, "general", thread.id).wakeChild("A background command ended.");
    await stream.until((e) => e.type === "context_unknown" && !!e.ask);
    expect(quiet.requests).toHaveLength(0);
    await stream.until(is("turn_end"));
    const from = stream.events.length;
    expect((await ada.post(`${path}/context`, { contextWindow: 32_768 })).status).toBe(200);
    await stream.until(is("turn_end"), from);
    expect(JSON.stringify(quiet.requests.at(-1)!.messages)).toContain("A background command ended.");
    // A wake, not a message of the person's.
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(JSON.stringify(page.messages.filter((m) => m.role === "user"))).not.toContain("A background command ended.");
  });

  it("keeps the message and the question with the page closed past the idle time", async () => {
    const { rt, ada, d, path } = await setup({ idleMs: 100 });
    const u = `/api/u/${rt.ada.id}`;
    const quiet = await fakeOpenAI({ label: "quiet", models: [{ id: "quiet-model" }], noContext: true });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "quiet", kind: "local", baseUrl: quiet.baseUrl })).body;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId: ep.models[0]!.id }] });
    await ada.post(`${path}/messages`, { text: "tidy the intro" });
    await new Promise((r) => setTimeout(r, 400));
    // The question waits for a person, who may be away for days: it holds no update back.
    expect(d.busy()).toEqual([]);
    const stream = ada.events(`${path}/events`);
    await stream.until(is("hello"));
    expect(stream.events[0]!.event).toMatchObject({ busy: false, queued: [{ text: "tidy the intro" }], contextAsk: { model: "quiet-model" } });
    stream.close();
  });
});

describe("a machine that dies mid-reply", () => {
  it("falls back for the rest of the turn and the next, and records one call per turn", async () => {
    const { rt, ada, model, path } = await setup();
    const u = `/api/u/${rt.ada.id}`;
    // A server that starts its answer, then its machine goes: the socket resets mid-stream and nothing listens after.
    let chats = 0;
    const dying = createServer((req, res) => {
      if (req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ object: "list", data: [{ id: "big", meta: { n_ctx: 32768 } }] })); }
      chats++;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (content: string) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "big", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
        chunk("Once ");
        chunk("upon ");
        setTimeout(() => { dying.close(); res.socket?.resetAndDestroy(); }, 50);
      });
    });
    await new Promise<void>((r) => dying.listen(0, "127.0.0.1", r));
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "blackwell", kind: "local", baseUrl: `http://127.0.0.1:${(dying.address() as { port: number }).port}/v1` })).body;
    const gpu = (await ada.get<EndpointInfo[]>(`${u}/endpoints`)).body.find((e) => e.name === "gpu")!;
    await ada.put(`${u}/columns/general/chat`, { models: [{ offeringId: ep.models[0]!.id }, { offeringId: gpu.models[0]!.id }] });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const turn = async (text: string) => {
      const ends = stream.events.filter((e) => e.event.type === "turn_end").length;
      await ada.post(`${path}/messages`, { text });
      await stream.until((e) => e.type === "turn_end" && stream.events.filter((x) => x.event.type === "turn_end").length > ends, 0, 20_000);
    };
    const t = Date.now();
    await turn("tell me a story");
    // Pi's first retry, two seconds on, already goes to the next model.
    expect(Date.now() - t).toBeLessThan(4000);
    expect(chats).toBe(1);
    expect(model.requests).toHaveLength(1);
    await turn("and another");
    expect(chats).toBe(1);
    expect(model.requests).toHaveLength(2);
    const calls = (await ada.get<CallInfo[]>(`${u}/models/calls`)).body.filter((c) => c.task === "chat");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ label: "gpu/qwen3.8-27b", fallback: expect.stringContaining("blackwell is down") });
    stream.close();
  }, 30_000);
});

describe("errors and logs", () => {
  it("reports a refused model in plain words, on the stream and in the response", async () => {
    const { ada, path, rt } = await setup();
    await ada.put(`/api/u/${rt.ada.id}/columns/general/chat`, { model: null });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const sent = await ada.post<{ error: string }>(`${path}/messages`, { text: "hello?" });
    expect(sent.status).toBe(400);
    expect(sent.body.error).toMatch(/no model is set for Conversation/i);
    await stream.until(is("error"));
    stream.close();
  });

  it("logs method, route, status and timing, and never message text", async () => {
    const { ada, model, path, logs, rt } = await setup();
    const marker = "MARKER-7f3a9c";
    model.reply({ text: `reply ${marker}` });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: `please say ${marker}` });
    await stream.until(is("turn_end"));
    stream.close();
    await ada.get(`${path}/messages`);
    await ada.get(`/api/u/${rt.ada.id}/memory/search?q=${marker}`);
    expect(logs.some((l) => /^POST \/api\/u\/:userId\/threads\/:pool\/:threadId\/messages 200 \d+ms$/.test(l))).toBe(true);
    expect(logs.join("\n")).not.toContain(marker);
    expect(logs.join("\n")).not.toContain("hello");
  });
});


describe.skipIf(!homeRunnable)("uploads", () => {
  it("saves a file into uploads/, where the agent's read can open it", async () => {
    const { ada, model, path } = await setup();
    const up = await ada.call<UploadResponse>("POST", `${path}/uploads?name=notes.txt`, Buffer.from("seed list: tomatoes"), { "content-type": "application/octet-stream" });
    expect(up.body).toEqual({ path: "/workspace/uploads/notes.txt" });
    model.reply({ tools: [{ name: "read", args: { path: up.body.path } }] }, { text: "Tomatoes." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "what did I upload?" });
    await stream.until(is("turn_end"));
    expect(stream.events.find((e) => e.event.type === "tool_end")!.event).toMatchObject({ name: "read", isError: false, result: expect.stringContaining("tomatoes") });
    stream.close();
    // Names are cleaned, not refused, and a name already taken gets a suffix instead of overwriting.
    const up2 = async (name: string) =>
      (await ada.call<UploadResponse>("POST", `${path}/uploads?name=${enc(name)}`, Buffer.from("x"), { "content-type": "application/octet-stream" })).body.path;
    expect(await up2("notes.txt")).toBe("/workspace/uploads/notes-2.txt");
    // A message names it by path, so nothing in the name ends one.
    expect(await up2("Ada's résumé (1).pdf")).toBe("/workspace/uploads/Ada-s-résumé-1.pdf");
    expect(await up2("../../etc/passwd")).toBe("/workspace/uploads/passwd");
  });
});

// Composer drafts survive a reload: one per thread, in the thread's encrypted
// pool database, never in the browser (AGENTS.md, "No plaintext memory").

describe("drafts", () => {
  it("keeps the composer's text, clears it when sent, refuses an oversize one, and is the owner's alone", async () => {
    const rt = await runtime();
    const dm = await daemon(rt);
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "Garden" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;

    expect((await ada.get<DraftInfo>(`${path}/draft`)).body).toEqual({ text: "" });
    const kept = (await ada.put<DraftInfo>(`${path}/draft`, { text: "what should I plant" })).body;
    expect(kept.text).toBe("what should I plant");
    expect(kept.updatedAt).toBeTruthy();
    expect((await ada.get<DraftInfo>(`${path}/draft`)).body).toEqual(kept);

    // Too long is refused and the kept one stays.
    expect((await ada.put(`${path}/draft`, { text: "x".repeat(64 * 1024 + 1) })).status).toBe(413);
    expect((await ada.get<DraftInfo>(`${path}/draft`)).body.text).toBe("what should I plant");
    // Someone else can't read it.
    const sam = await login(dm.base, "sam", "pw2");
    expect((await sam.get(`${path}/draft`)).status).toBe(401);

    // Sending clears what the box had saved, and shows the message in every open view.
    model.reply({ text: "Tulips." }, { text: "In May." });
    const from = stream.events.length;
    expect((await ada.post(`${path}/messages`, { text: "what should I plant?", draft: "what should I plant" })).status).toBe(200);
    await stream.until((e) => e.type === "turn_end", from);
    expect(stream.events.slice(from).filter((e) => e.event.type === "received").map((e) => e.event)).toEqual([{ type: "received", text: "what should I plant?" }]);
    expect((await ada.get<DraftInfo>(`${path}/draft`)).body).toEqual({ text: "" });

    // Text saved elsewhere meanwhile stays.
    await ada.put(`${path}/draft`, { text: "written on the phone" });
    const again = stream.events.length;
    expect((await ada.post(`${path}/messages`, { text: "when?", draft: "whe" })).status).toBe(200);
    await stream.until((e) => e.type === "turn_end", again);
    expect((await ada.get<DraftInfo>(`${path}/draft`)).body.text).toBe("written on the phone");

    // Empty text clears it too.
    await ada.put(`${path}/draft`, { text: "next" });
    expect((await ada.put<DraftInfo>(`${path}/draft`, { text: "" })).body).toEqual({ text: "" });
  });
});
