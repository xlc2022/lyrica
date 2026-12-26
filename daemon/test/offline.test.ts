import { describe, expect, it } from "vitest";
import { fakeHost } from "../../core/test/fake-host.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { EndpointInfo, MessagePage, ThreadEvent, ThreadSummary } from "../src/api.ts";
import { Offline } from "@lyrica/core";
import { statusOf } from "../src/http.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

const is = (type: ThreadEvent["type"]) => (e: ThreadEvent) => e.type === type;

describe("every chat model offline", () => {
  it("keeps lyricad up, holds the message, says what was tried, and sends it once the machine is back", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 200 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;

    // The only machine goes off mid-conversation: the turn ends saying no model can be reached, and Pi doesn't keep retrying it.
    await model.stop();
    const started = Date.now();
    expect((await ada.post(`${path}/messages`, { text: "first" })).status).toBe(200);
    await stream.until(is("turn_end"));
    expect(Date.now() - started).toBeLessThan(6_000);
    const offline = stream.events.find((e) => e.event.type === "offline")?.event;
    expect(offline).toEqual({ type: "offline", task: "chat", tried: [{ label: "gpu/qwen3.8-27b", reason: "gpu is down" }] });
    // Now known to be off: a new message waits. It holds no update back, and it can be deleted.
    const beforeDelete = stream.events.length;
    await ada.post(`${path}/messages`, { text: "discard this" });
    await stream.until(is("offline"), beforeDelete);
    const held = stream.events.map(({ event }) => event).findLast((e) => e.type === "queue")!.queued[0]!;
    expect(dm.d.busy()).toEqual([]);
    expect((await ada.del(`${path}/queue/${enc(held.id)}`)).status).toBe(200);

    // The next message can still wait for a model, without being sent or stored yet.
    const from = stream.events.length;
    expect((await ada.post(`${path}/messages`, { text: "second" })).status).toBe(200);
    // The turn is over for a view that opened as it began: it doesn't show the agent working while the message waits.
    await stream.until(is("turn_end"), from);
    expect(stream.events.slice(from).some((e) => e.event.type === "offline")).toBe(true);
    const after = stream.events.slice(from).map((e) => e.event);
    expect(after.map((e) => e.type)).not.toContain("turn_start");
    expect(after.filter((e) => e.type === "queue").map((e) => (e as Extract<ThreadEvent, { type: "queue" }>).queued.map((q) => q.text))).toContainEqual(["second"]);
    expect((await ada.get(`/api/state`)).status).toBe(200);
    // A view that opens now hears why it waits.
    const late = ada.events(`${path}/events`);
    await late.until(is("hello"));
    expect(late.events.map(({ event }) => event).find((e) => e.type === "hello")).toMatchObject({ offline: { task: "chat", tried: [{ label: "gpu/qwen3.8-27b" }] } });
    late.close();

    // The machine comes back: the waiting message goes by itself, and is answered.
    const waiting = stream.events.length;
    const back = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    back.reply({ text: "Back now." });
    await stream.until(is("turn_end"), waiting);
    expect(back.requests.at(-1)!.messages.some((m) => JSON.stringify(m.content).includes("second"))).toBe(true);
    expect(JSON.stringify(back.requests.at(-1)!.messages)).not.toContain("discard this");
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.at(-1)!.parts.find((p) => p.type === "text")).toEqual({ type: "text", text: "Back now." });
    stream.close();
  });

  it("does not let Delete remove a daemon-generated Sleep opening held for a model", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 60_000 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    await model.stop();
    const root = `/api/u/${rt.ada.id}`;
    const warmup = (await ada.post<ThreadSummary>(`${root}/threads`, { pool: "general", title: "t" })).body;
    const warmupPath = `${root}/threads/general/${enc(warmup.id)}`;
    const warmupStream = ada.events(`${warmupPath}/events`);
    await warmupStream.ready;
    await ada.post(`${warmupPath}/messages`, { text: "Hello" });
    await warmupStream.until(is("offline"));
    warmupStream.close();
    const owner = dm.d.services!.memory.openOwnerView(rt.ada.id);
    let item: string;
    try {
      const run = owner.general.startSleepRun("manual", new Date().toISOString());
      item = owner.general.addItem(run, { kind: "thought", text: "Ask about the harbour" });
    } finally { owner.close(); }

    const opened = await ada.post<ThreadSummary>(`${root}/sleep/general/items/${enc(item)}/chat`);
    expect(opened.status).toBe(200);
    const path = `${root}/threads/general/${enc(opened.body.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.until((e) => e.type === "hello" && e.queued.length === 1);
    const first = stream.events.map(({ event }) => event).find((e) => e.type === "hello")!.queued[0]!;
    expect((await ada.del(`${path}/queue/${enc(first.id)}`)).status).toBe(409);
    expect(first.generated).toBe(true);

    const from = stream.events.length;
    await ada.post(`${path}/messages`, { text: "A follow-up" });
    await stream.until((e) => e.type === "queue" && e.queued.some((q) => q.text.includes("A follow-up")), from);
    const bundle = stream.events.map(({ event }) => event).findLast((e) => e.type === "queue")!.queued[0]!;
    expect((await ada.del(`${path}/queue/${enc(bundle.id)}`)).status).toBe(409);
    expect(bundle.generated).toBe(true);
    stream.close();
  });

  it("keeps a wake that comes while offline as a wake, sends it once the machine is back, and drops it on stop", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 200 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await model.stop();
    await ada.post(`${path}/messages`, { text: "first" });
    await stream.until(is("turn_end"));
    const host = dm.d.services!.host.get(rt.ada.id, "general", thread.id);

    // A wake while offline waits; it is no message of the person's.
    let from = stream.events.length;
    await host.wakeChild("A background command ended.");
    await stream.until(is("turn_end"), from);
    expect(stream.events.slice(from).map((e) => e.event)).toContainEqual({ type: "queue", queued: [] });
    from = stream.events.length;
    const back = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    back.reply({ text: "Seen." });
    await stream.until(is("turn_end"), from);
    expect(JSON.stringify(back.requests.at(-1)!.messages)).toContain("A background command ended.");
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(JSON.stringify(page.messages.filter((m) => m.role === "user"))).not.toContain("A background command ended.");

    // Held again, then stopped: the wake doesn't go later.
    await back.stop();
    from = stream.events.length;
    await host.wakeChild("Another command ended.");
    await stream.until(is("offline"), from);
    expect((await ada.post(`${path}/stop`)).status).toBe(200);
    const again = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    await new Promise((r) => setTimeout(r, 800));
    expect(again.requests.some((r) => JSON.stringify(r.messages).includes("Another command ended."))).toBe(false);
    await again.stop();
    stream.close();
  });

  it("answers a message that waited after a restart, which it holds back no longer", async () => {
    const rt = await runtime();
    const first = await daemon(rt, { offlineRetryMs: 60_000 });
    await browser(first.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(first.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await model.stop();
    first.d.services!.models.reportDown(first.d.services!.models.endpoints(rt.ada.id)[0]!.id);
    await ada.post(`${path}/messages`, { text: "what did we decide?" });
    await stream.until(is("turn_end"));
    expect(first.d.busy()).toEqual([]);
    stream.close();
    await first.stop();

    const back = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    back.reply({ text: "The blue one." });
    const again = await daemon(rt);
    await browser(again.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada2 = await login(again.base, "ada", "pw");
    const view = ada2.events(`${path}/events`);
    await view.ready;
    again.d.services!.wakeups.tick();
    await view.until(is("turn_end"));
    expect(JSON.stringify(back.requests.at(-1)!.messages)).toContain("what did we decide?");
    view.close();
  });

  it.each([
    { allow: true, says: undefined, told: "The person allowed the call" },
    { allow: false, says: "carry on then", told: "The person declined the call" },
  ])("keeps the answer to a held request until a model can hear it ($told)", async ({ allow, says, told }) => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 200, permissionMs: 300 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    await ada.patch(`${path}/settings`, { mode: "ask" });
    const call = { tools: [{ name: "bash", args: { command: "echo hi" } }] };
    model.reply(call, { text: "Waiting for you." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("turn_end"));
    const request = stream.events.find((e) => e.event.type === "permission")!.event as { requestId: string };

    // Answered while the only machine is known to be off.
    await model.stop();
    dm.d.services!.models.reportDown(dm.d.services!.models.endpoints(rt.ada.id)[0]!.id);
    let from = stream.events.length;
    await ada.post(`${path}/permissions/${request.requestId}`, { allow });
    await stream.until(is("turn_end"), from);
    if (says) {
      from = stream.events.length;
      await ada.post(`${path}/messages`, { text: says });
      await stream.until(is("turn_end"), from);
    }
    from = stream.events.length;
    const back = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    if (allow) back.reply(call, { text: "Done." }); else back.reply({ text: "Fine." });
    await stream.until(is("turn_end"), from);
    const heard = JSON.stringify(back.requests[0]!.messages);
    expect(heard).toContain(told);
    if (says) expect(heard).toContain(says);
    // A yes still lets that one call through, with no second card.
    expect(stream.events.slice(from).some((e) => e.event.type === "permission")).toBe(false);
    expect(stream.events.slice(from).some((e) => e.event.type === "tool_end")).toBe(allow);
    expect(dm.d.services!.workspace.settings(rt.ada.id).held(thread.id)).toBeUndefined();
    stream.close();
  });

  it("starts nothing in a paused project when the machine is back, and sends what waits once it resumes", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 100 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const root = `/api/u/${rt.ada.id}/threads`;
    const { host } = dm.d.services!;
    const project = (await ada.post<ThreadSummary>(root, { pool: "general", title: "Rack", project: true })).body;
    await ada.post(`${root}/general/${enc(project.id)}/messages`, { text: "mount the rack" });
    await host.get(rt.ada.id, "general", project.id).settled();
    const n = (await ada.get<MessagePage>(`${root}/general/${enc(project.id)}/messages`)).body.messages[0]!.n;
    const child = (await ada.post<ThreadSummary>(`${root}/general/${enc(project.id)}/messages/${n}/thread`, { title: "Rack" })).body;
    await host.get(rt.ada.id, "general", child.id).settled();
    await model.stop();
    const path = `${root}/general/${enc(child.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "HELD-MARK" });
    await stream.until(is("offline"));

    expect((await ada.patch(`${root}/general/${enc(project.id)}`, { paused: true })).status).toBe(200);
    const back = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }], port: model.port });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(back.requests).toHaveLength(0);
    await ada.patch(`${root}/general/${enc(project.id)}`, { paused: false });
    await expect.poll(() => JSON.stringify(back.requests)).toContain("HELD-MARK");
    stream.close();
  });

  it("answers an offline title, sleep and HTTP call without crashing", async () => {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 60_000 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const model = await fakeOpenAI({ label: "gpu", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    await model.stop();
    // A new thread has no title yet, so its first turn asks the (offline) title model too.
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "hello?" });
    await stream.until(is("turn_end"));
    await ada.post(`${path}/messages`, { text: "anyone?" });
    await stream.until(is("offline"), stream.events.findIndex((e) => e.event.type === "turn_end") + 1);
    // Sleep is skipped with a plain reason.
    const sleep = await ada.post<{ error: string }>(`/api/u/${rt.ada.id}/sleep/general`, {});
    expect(sleep.status).toBe(409);
    expect(sleep.body.error).toMatch(/can be reached now/);
    // Stop drops the waiting message, and the daemon still answers.
    expect((await ada.post(`${path}/stop`)).status).toBe(200);
    expect((await ada.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(200);
    stream.close();
  });

  it("answers an offline call 502, since 503 sends the web UI to unlock", () => {
    expect(statusOf(new Offline("chat", []))).toBe(502);
  });

  it("answers a system error 500, so its server path isn't sent as a reason", () => {
    expect(statusOf(new Error("expected a name"))).toBe(400);
    expect(statusOf(Object.assign(new Error("ENOENT: no such file or directory, open '/srv/x'"), { errno: -2, code: "ENOENT", syscall: "open" }))).toBe(500);
  });
});

describe("a model host that refuses a chat", () => {
  async function setup() {
    const rt = await runtime();
    const dm = await daemon(rt, { offlineRetryMs: 60_000 });
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const pair = async (name: string) => {
      const host = await fakeHost({ name });
      const ep = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/hosts`, { name, addresses: [host.address], code: host.newCode() })).body;
      return { host, offeringId: ep.models[0]!.id };
    };
    const first = await pair("first");
    const second = await pair("second");
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const use = (...ids: string[]) => ada.put(`/api/u/${rt.ada.id}/columns/general/chat`, { models: ids.map((offeringId) => ({ offeringId })) });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    const send = async (text: string) => {
      const from = stream.events.length;
      expect((await ada.post(`${path}/messages`, { text })).status).toBe(200);
      await stream.until(is("turn_end"), from);
      return stream.events.slice(from).map((e) => e.event);
    };
    const last = async () => (await ada.get<MessagePage>(`${path}/messages`)).body.messages.at(-1)!.parts.find((p) => p.type === "text");
    return { first, second, use, send, last, stream };
  }

  it.each([[503, "paused"], [401, "unpaired"], [503, "model_unavailable"], [507, "too_big"]] as const)("gets the reply from the next model in the list (%i %s)", async (status, code) => {
    const s = await setup();
    await s.use(s.first.offeringId, s.second.offeringId);
    s.first.host.refuse("/v1/chat/completions", { status, code, message: "The host refuses it." });
    await s.send("hello");
    expect(await s.last()).toEqual({ type: "text", text: "ok from second" });
    s.stream.close();
  });

  it("says at once why a model that never fits can't answer, when no other can", async () => {
    const s = await setup();
    await s.use(s.first.offeringId);
    s.first.host.refuse("/v1/chat/completions", { status: 507, code: "too_big", message: "It needs 40 GiB and the GPU has 24 GiB." });
    const events = await s.send("hello");
    expect(events.filter((e) => e.type === "error")).toEqual([{ type: "error", reply: true, message: "The model couldn't load: It needs 40 GiB and the GPU has 24 GiB." }]);
    expect(events.some((e) => e.type === "offline")).toBe(false);
    expect(s.first.host.refused).toBe(1);
    s.stream.close();
  });
});
