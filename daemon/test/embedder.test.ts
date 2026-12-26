import { describe, expect, it } from "vitest";
import { Memory } from "@lyrica/core";
import { fakeEmbed, toyVector } from "../../core/test/fake-embed.ts";
import { lineOn, withModels } from "../../core/test/helpers.ts";
import { Embedder } from "../src/embedder.ts";

describe("the embedder", () => {
  it("embeds each pool's unvectored memories with its own Embeddings model, marks what has no words, and rests when there is nothing or no model", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const server = await fakeEmbed();
    const ep = models.addEndpoint(ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const found = await models.discover(ada, ep.id);
    const ref = { offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id };
    // Only the general column has a model: the private pool stays keyword-only.
    models.setColumnTask(ada.id, "general", "embedding", [ref]);
    const general = memory.openThreadView(ada.id, "general");
    const thread = general.own.createThread({ interface: "cli" });
    const said = general.own.appendEntry(thread.id, { piId: "p1", role: "user", data: { type: "message", message: { role: "user", content: "what should I cook tonight?" } }, text: "what should I cook tonight?" });
    // A tool result is indexed but has no spoken words: it is marked skipped without a call.
    general.own.appendEntry(thread.id, { piId: "p2", role: "toolResult", data: { type: "message" }, text: "bash: ok" });
    const note = lineOn(general.own, "Food", "{user} doesn't like cilantro", { thread: thread.id, entry: said });
    const priv = memory.openThreadView(ada.id, "private");
    const pt = priv.own.createThread({ interface: "cli" });
    lineOn(priv.own, "Health", "{user} has a quiet diagnosis", { thread: pt.id, entry: priv.own.appendEntry(pt.id, { piId: "q1", role: "user", data: { type: "message" }, text: "private" }) });
    const logs: string[] = [];
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: (l) => logs.push(l) });
    await embedder.tick();
    expect(server.heard).toHaveLength(1);
    expect(server.heard[0]!.input.sort()).toEqual(["doesn't like cilantro", "what should I cook tonight?"].map((t) => expect.stringContaining(t)));
    expect(general.own.vectorCount("Qwen3-Embedding-0.6B-Q8_0.gguf")).toEqual({ done: 3, refused: 0, left: 0 });
    expect(general.own.nearest("Qwen3-Embedding-0.6B-Q8_0.gguf", Float32Array.from([1, 0, 0, 0]), 5).map((n) => n.id).sort()).toEqual([note, said].sort());
    expect(general.own.unembedded("Qwen3-Embedding-0.6B-Q8_0.gguf", 5)).toEqual([]);
    // Private memory never went anywhere: no model is set for it, and nothing private was in any request.
    expect(priv.own.vectorCount("Qwen3-Embedding-0.6B-Q8_0.gguf").done).toBe(0);
    expect(JSON.stringify(server.heard)).not.toMatch(/diagnosis/);
    // Resting: a new line waits for the minute to pass; a later tick picks it up.
    lineOn(general.own, "Food", "{user} grows thyme on the balcony", { thread: thread.id, entry: said });
    await embedder.tick();
    expect(server.heard).toHaveLength(1);
    await embedder.tick(Date.now() + 61_000);
    expect(server.heard).toHaveLength(2);
    expect(logs).toEqual([]);
    general.close();
    priv.close();
  });

  it("keeps a local-only thread's words away from a cloud embedding model, and embeds them once the model is local", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const add = async (name: string, kind: "cloud" | "local") => {
      const server = await fakeEmbed({ label: name });
      const ep = models.addEndpoint(ada, { name, kind, baseUrl: server.baseUrl });
      const found = await models.discover(ada, ep.id);
      return { server, ref: { offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id } };
    };
    const cloud = await add("api", "cloud");
    const local = await add("cpu", "local");
    models.setColumnTask(ada.id, "general", "embedding", [cloud.ref]);
    const general = memory.openThreadView(ada.id, "general");
    const open = general.own.createThread({ interface: "cli" });
    const quiet = general.own.createThread({ interface: "cli" });
    models.setLocalOnly(ada.id, "general", quiet.id, true);
    const message = (thread: string, text: string, piId: string) => general.own.appendEntry(thread, { piId, role: "user", data: { type: "message", message: { role: "user", content: text } }, text });
    message(open.id, "what should I cook tonight?", "a1");
    const secret = message(quiet.id, "the quiet diagnosis came back", "b1");
    // A line saved there cites its message, so it stays out too.
    const noted = lineOn(general.own, "Health", "{user} got a quiet diagnosis", { thread: quiet.id, entry: secret });
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    await embedder.tick();
    expect(cloud.server.heard).toHaveLength(1);
    expect(JSON.stringify(cloud.server.heard)).not.toMatch(/diagnosis/);
    expect(general.own.unembedded("Qwen3-Embedding-0.6B-Q8_0.gguf", 10).map((p) => p.id).sort()).toEqual([secret, noted].sort());
    // The list now resolves to a local copy of the same model: the local-only thread's words may go to it.
    models.setColumnTask(ada.id, "general", "embedding", [local.ref]);
    await embedder.tick(Date.now() + 61_000);
    expect(local.server.heard.flatMap((h) => h.input).sort()).toEqual([expect.stringContaining("got a quiet diagnosis"), "the quiet diagnosis came back"]);
    expect(cloud.server.heard).toHaveLength(1);
    expect(general.own.unembedded("Qwen3-Embedding-0.6B-Q8_0.gguf", 10)).toEqual([]);
    general.close();
  });

  it("rechecks local-only before retrying a refused cloud batch and leaves restricted text for a local model", async () => {
    const { models, ada, users, keyring } = await withModels();
    const memory = new Memory(keyring, users);
    const view = memory.openThreadView(ada.id, "general");
    const add = async (kind: "local" | "cloud") => {
      const server = await fakeEmbed();
      const ep = models.addEndpoint(ada, { name: kind, kind, baseUrl: server.baseUrl });
      const [offering] = await models.discover(ada, ep.id);
      models.setColumnTask(ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(ada, offering!.id, { embedding: true }).id }]);
      return server;
    };
    const cloud = await add("cloud");
    const message = (text: string) => {
      const t = view.own.createThread({ interface: "cli" });
      view.own.appendEntry(t.id, { piId: "p1", role: "user", data: { type: "message", message: { role: "user", content: text } }, text });
      return t.id;
    };
    const quiet = message("keep here");
    message("still open");
    cloud.refuse(() => {
      models.setLocalOnly(ada.id, "general", quiet, true);
      cloud.refuse(undefined);
      return true;
    });
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    await embedder.pool(ada.id, "general");
    expect(cloud.heard.map((h) => h.input)).toEqual([["still open"]]);
    const local = await add("local");
    await embedder.pool(ada.id, "general");
    expect(local.heard.map((h) => h.input)).toEqual([["keep here"]]);
    view.close();
  });

  it("marks an item the model refuses as refused, counted for Status, instead of retrying the same batch forever", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const server = await fakeEmbed();
    const ep = models.addEndpoint(ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const found = await models.discover(ada, ep.id);
    models.setColumnTask(ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id }]);
    const general = memory.openThreadView(ada.id, "general");
    const t = general.own.createThread({ interface: "cli" });
    const said = general.own.appendEntry(t.id, { piId: "p1", role: "user", data: { type: "message", message: { role: "user", content: "what should I cook tonight?" } }, text: "what should I cook tonight?" });
    const bad = lineOn(general.own, "Notes", "{user} said REFUSE-ME once", { thread: t.id, entry: said });
    server.refuse((text) => /REFUSE-ME/.test(text));
    const logs: string[] = [];
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: (l) => logs.push(l) });
    await embedder.tick();
    expect(general.own.unembedded("Qwen3-Embedding-0.6B-Q8_0.gguf", 10)).toEqual([]);
    expect(general.own.nearest("Qwen3-Embedding-0.6B-Q8_0.gguf", Float32Array.from([1, 0, 0, 0]), 5).map((n) => n.id)).toEqual([said]);
    expect(general.own.nearest("Qwen3-Embedding-0.6B-Q8_0.gguf", Float32Array.from([0, 0, 0, 1]), 5).map((n) => n.id)).not.toContain(bad);
    expect(logs).toEqual(["embedding general memory: 1 of 2 refused by the model, counted in Status"]);
    // Counted apart from what had nothing to embed: the refused note, not the message.
    expect(general.own.vectorCount("Qwen3-Embedding-0.6B-Q8_0.gguf")).toMatchObject({ refused: 1 });
    expect(JSON.stringify(logs)).not.toMatch(/REFUSE-ME|cook/);
    general.close();
  });
  it("keeps memories waiting while the server doesn't have the model, and embeds them once it does", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const server = await fakeEmbed();
    const ep = models.addEndpoint(ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const [found] = await models.discover(ada, ep.id);
    models.setColumnTask(ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(ada, found!.id, { embedding: true }).id }]);
    const general = memory.openThreadView(ada.id, "general");
    const t = general.own.createThread({ interface: "cli" });
    general.own.appendEntry(t.id, { piId: "p1", role: "user", data: { type: "message", message: { role: "user", content: "what should I cook tonight?" } }, text: "what should I cook tonight?" });
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    server.failWith(404);
    await embedder.tick();
    expect(general.own.vectorCount(found!.modelId)).toEqual({ done: 0, refused: 0, left: 1 });
    server.failWith(undefined);
    await embedder.tick(Date.now() + 61_000);
    expect(general.own.vectorCount(found!.modelId)).toEqual({ done: 1, refused: 0, left: 0 });
    general.close();
  });

  it("stores no vector for a memory deleted or rewritten while the model was working", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    let during = () => {};
    const server = await fakeEmbed({ vectorFor: (text) => { during(); during = () => {}; return toyVector(text); } });
    const ep = models.addEndpoint(ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const found = await models.discover(ada, ep.id);
    models.setColumnTask(ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id }]);
    const general = memory.openThreadView(ada.id, "general");
    const t = general.own.createThread({ interface: "cli" });
    const said = general.own.appendEntry(t.id, { piId: "p1", role: "user", data: { type: "message" }, text: "notes" });
    const [gone, kept, changed] = ["{user} doesn't like cilantro", "{user} likes mushroom risotto", "{user} grows thyme on the balcony"].map((text) => lineOn(general.own, "Notes", text, { thread: t.id, entry: said }));
    const owner = memory.openOwnerView(ada.id);
    // While the batch is with the model, one line is deleted and the newest rewritten to be about trains: its new
    // index row gets the same row number back, so only its text tells the two apart.
    during = () => { owner.general.delete(gone!, `user:${ada.id}`); general.own.addLine("p:notes", "{user} likes the railway station", { author: "lyrica", thread: t.id, replaces: changed! }); };
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    await embedder.tick();
    const model = "Qwen3-Embedding-0.6B-Q8_0.gguf";
    // The deleted line has no vector; the rewritten one waits for its new text; the untouched one has its vector.
    expect(general.own.nearest(model, Float32Array.from([1, 0, 0, 0]), 10).map((n) => n.id)).toEqual([kept]);
    expect(general.own.unembedded(model, 10).map((p) => p.id)).toEqual([changed]);
    expect(general.own.vectorCount(model)).toEqual({ done: 2, refused: 0, left: 1 });
    await embedder.tick(Date.now() + 61_000);
    expect(general.own.nearest(model, Float32Array.from([0, 1, 0, 0]), 10).map((n) => n.id)).toEqual([changed]);
    general.close();
  });
  it("never sends a local-only thread's words to a cloud model after the local embedder in the list, and keeps the local model's vectors while it is away", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const add = async (name: string, kind: "cloud" | "local", id: string) => {
      const server = await fakeEmbed({ label: name, models: [{ id }] });
      const ep = models.addEndpoint(ada, { name, kind, baseUrl: server.baseUrl });
      const found = await models.discover(ada, ep.id);
      return { server, ref: { offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id } };
    };
    // A local embedder first, a cloud one after it: the list resolves to the local one.
    const local = await add("cpu", "local", "local-embed");
    const cloud = await add("api", "cloud", "cloud-embed");
    models.setColumnTask(ada.id, "general", "embedding", [local.ref, cloud.ref]);
    const general = memory.openThreadView(ada.id, "general");
    const open = general.own.createThread({ interface: "cli" });
    const quiet = general.own.createThread({ interface: "cli" });
    models.setLocalOnly(ada.id, "general", quiet.id, true);
    const message = (thread: string, text: string, piId: string) => general.own.appendEntry(thread, { piId, role: "user", data: { type: "message", message: { role: "user", content: text } }, text });
    message(open.id, "what should I cook tonight?", "a1");
    message(quiet.id, "the first quiet diagnosis", "b1");
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    await embedder.tick();
    expect(general.own.vectorCount("local-embed")).toMatchObject({ done: 2, left: 0 });
    // The local embedder goes away with new words waiting, a local-only thread's among them.
    message(open.id, "a recipe for mushroom soup", "a2");
    const later = message(quiet.id, "the second quiet diagnosis", "b2");
    await local.server.stop();
    await embedder.tick(Date.now() + 61_000);
    // Again at once, while the local endpoint is still marked down.
    await embedder.tick(Date.now() + 122_000);
    expect(JSON.stringify(cloud.server.heard)).not.toMatch(/diagnosis/);
    // Nothing went to the cloud model at all: its vectors would replace the local model's whole index.
    expect(cloud.server.heard).toEqual([]);
    expect(general.own.vectorCount("local-embed")).toMatchObject({ done: 2, refused: 0 });
    expect(general.own.unembedded("local-embed", 10).map((p) => p.id)).toContain(later);
    general.close();
  });

  it("drains multiple batches in one tick when a pool has a backlog", async () => {
    const m = await withModels();
    const { models, ada, users, keyring } = m;
    const memory = new Memory(keyring, users);
    const server = await fakeEmbed();
    const ep = models.addEndpoint(ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const found = await models.discover(ada, ep.id);
    models.setColumnTask(ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(ada, found[0]!.id, { embedding: true }).id }]);
    const general = memory.openThreadView(ada.id, "general");
    const t = general.own.createThread({ interface: "cli" });
    for (let i = 0; i < 70; i++) {
      general.own.appendEntry(t.id, { piId: `p${i}`, role: "user", data: { type: "message", message: { role: "user", content: `message number ${i} about cooking` } }, text: `message number ${i} about cooking` });
    }
    const embedder = new Embedder({ users, memory, models, hasKey: (id) => keyring.hasUserKey(id), log: () => {} });
    await embedder.tick();
    // 70 items take 3 batches (32 + 32 + 6), all drained in a single tick.
    expect(server.heard).toHaveLength(3);
    expect(general.own.vectorCount("Qwen3-Embedding-0.6B-Q8_0.gguf")).toEqual({ done: 70, refused: 0, left: 0 });
    general.close();
  });
});
