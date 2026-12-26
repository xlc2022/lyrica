import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { EndpointInfo, MessagePage, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

async function setup() {
  const rt = await runtime();
  const { base, d } = await daemon(rt);
  await browser(base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(base, "ada", "pw");
  const uid = rt.ada.id, u = `/api/u/${uid}`;
  const local = await fakeOpenAI({ label: "local", models: [{ id: "local" }] });
  const cloud = await fakeOpenAI({ label: "cloud", models: [{ id: "cloud" }] });
  const localRef = await localModel(ada, uid, local.baseUrl, "local");
  const remote = await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "remote", kind: "cloud", baseUrl: cloud.baseUrl });
  expect(remote.status).toBe(200);
  const cloudRef = { offeringId: remote.body.models[0]!.id };
  const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Synthetic thread" })).body;
  const path = `${u}/threads/general/${enc(thread.id)}`;
  const save = async (ref: typeof localRef, localOnly = false) => expect((await ada.patch(`${path}/settings`, { models: { chat: ref }, ...(localOnly ? { localOnly } : {}) })).status).toBe(200);
  await save(cloudRef);
  const say = async (text: string) => expect((await ada.post(`${path}/messages`, { text })).status).toBe(200);
  const { models, host } = d.services!;
  const idle = () => expect.poll(() => host.busy(uid, "general", thread.id)).toBe(false);
  const calls = () => models.recentCalls(uid, { threadId: thread.id }).map(c => c.offeringId);
  const sent = async () => (await ada.get<MessagePage>(`${path}/messages`)).body.messages.filter(m => m.role === "user");
  return { ada, user: rt.ada, path, u, local, cloud, localRef, cloudRef, cloudId: remote.body.id, models, save, say, idle, calls, sent };
}

it("uses the copy's name in settings and old replies but sends the provider's model ID", async () => {
  const { ada, path, u, cloud, cloudRef, say, idle } = await setup();
  const rename = (displayName: unknown) => ada.put(`${u}/offerings/${cloudRef.offeringId}/display-name`, { displayName });
  expect((await rename({})).status).toBe(400);
  expect((await rename("Research")).status).toBe(200);
  expect((await ada.get(`${path}/settings`)).body).toMatchObject({ models: { chat: { modelId: "cloud", name: "Research" } } });
  await say("Check the fixture");
  await idle();
  expect(cloud.requests[0]).toMatchObject({ model: "cloud" });
  const answer = async () => (await ada.get<MessagePage>(`${path}/messages`)).body.messages.find((m) => m.role === "assistant");
  expect(await answer()).toMatchObject({ model: "cloud", modelDisplayName: "Research" });
  expect((await rename(null)).status).toBe(200);
  expect((await answer())?.modelDisplayName).toBeUndefined();
});

it.each(["model preparation", "provider preparation"])("uses a model saved during %s for the pending turn", async (stage) => {
  const s = await setup();
  let release!: () => void, entered = false;
  const gate = new Promise<void>(done => { release = done; });
  const pause = async () => { entered = true; await gate; };
  const refresh = s.models.refreshServed.bind(s.models);
  const auth = ModelRuntime.prototype.getAuth;
  const block = stage === "model preparation"
    ? vi.spyOn(s.models, "refreshServed").mockImplementation(async (user, id) => {
      if (id === s.cloudRef.offeringId) await pause();
      return refresh(user, id);
    })
    : vi.spyOn(ModelRuntime.prototype, "getAuth").mockImplementation(async function (this: ModelRuntime, model, options) {
      // The model object and request signal come from ModelRuntime.prepareRequest, not the preliminary key checks.
      if (typeof model !== "string" && model.provider === s.cloudId && options?.signal) await pause();
      return auth.call(this, model, options);
    });
  try {
    await s.say("Check the fixture");
    await expect.poll(() => entered).toBe(true);
    expect(s.calls()).toEqual([]);
    // A save can also narrow the runtime itself, not merely change its selected model.
    await s.save(s.localRef, stage === "provider preparation");
    release();
    await s.idle();
    expect(s.cloud.requests).toHaveLength(0);
    expect(s.local.requests).toHaveLength(1);
    expect(JSON.stringify(s.local.requests[0]!.messages)).toContain("Check the fixture");
    expect(s.calls()).toEqual([s.localRef.offeringId]);
    expect(await s.sent()).toHaveLength(1);
  } finally {
    release();
    block.mockRestore();
  }
});

it("does not replay a turn already sent when a model is saved", async () => {
  const s = await setup();
  let release!: () => void;
  const hold = new Promise<void>(done => { release = done; });
  s.cloud.reply(async () => {
    await hold;
    return { tools: [{ name: "recall", args: { query: "synthetic fixture" } }] };
  }, { text: "Cloud reply" });
  try {
    await s.say("First request");
    await expect.poll(() => s.cloud.requests.length).toBe(1);
    await s.save(s.localRef);
    release();
    await s.idle();
    expect(s.cloud.requests).toHaveLength(2);
    expect(s.cloud.requests[1]!.messages.filter(m => m.role === "tool")).toHaveLength(1);
    expect(s.local.requests).toHaveLength(0);
    expect(s.calls()).toEqual([s.cloudRef.offeringId]);
    expect(await s.sent()).toHaveLength(1);
    await s.say("Next request");
    await s.idle();
    expect(s.cloud.requests).toHaveLength(2);
    expect(s.local.requests).toHaveLength(1);
    expect(JSON.stringify(s.local.requests[0]!.messages)).toContain("Cloud reply");
    expect(s.calls()).toEqual([s.localRef.offeringId, s.cloudRef.offeringId]);
    expect(await s.sent()).toHaveLength(2);
  } finally {
    release();
  }
});

it("runs an open thread on a model added after it opened, at the address its endpoint has now", async () => {
  const s = await setup();
  await s.say("Check the fixture");
  await s.idle();
  const later = await fakeOpenAI({ label: "later", models: [{ id: "later" }] });
  const added = (await s.ada.post<EndpointInfo>(`${s.u}/endpoints`, { name: "later", kind: "local", baseUrl: later.baseUrl })).body;
  await s.save({ offeringId: added.models[0]!.id });
  await s.say("Check it again");
  await s.idle();
  expect(later.requests).toHaveLength(1);

  const moved = await fakeOpenAI({ label: "moved", models: [{ id: "later" }] });
  expect((await s.ada.patch(`${s.u}/endpoints/${added.id}`, { baseUrl: moved.baseUrl })).status).toBe(200);
  await s.say("And once more");
  await s.idle();
  expect([later.requests.length, moved.requests.length]).toEqual([1, 1]);
});

it("branches a thread without its switched-off models", async () => {
  const s = await setup();
  await s.say("Check the fixture");
  await s.idle();
  expect((await s.ada.patch(`${s.path}/settings`, { models: { chat: [s.cloudRef, s.localRef], title: s.cloudRef } })).status).toBe(200);
  s.models.setDisabled(s.user, [s.cloudRef.offeringId], true);
  const branch = await s.ada.post<ThreadSummary>(`${s.path}/messages/1/branch`, {});
  expect(branch.status).toBe(200);
  expect(s.models.callContext(s.user.id, "general", branch.body.id).overrides).toEqual({ chat: [s.localRef] });
});
