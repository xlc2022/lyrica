import { describe, expect, it } from "vitest";
import { Memory, scopeOf, searchView, wordsOnlyPools } from "../src/index.ts";
import { forgetVectors } from "../src/store/vector-cache.ts";
import { fakeEmbed } from "./fake-embed.ts";
import { lineOn, withModels } from "./helpers.ts";

// A private thread searches its own pool and general memory (docs/memory.md, "Search"). Each pool's vectors come from
// its own Embeddings model, so the query is embedded once for each, in the thread's context; and the two pools' hits
// are ranked together, not each pool's first hit level with the other's. Made-up vectors and texts.

async function embedder(m: Awaited<ReturnType<typeof withModels>>, name: string, kind: "local" | "cloud", id: string) {
  const server = await fakeEmbed({ label: name, models: [{ id }] });
  const ep = m.models.addEndpoint(m.ada, { name, kind, baseUrl: server.baseUrl });
  const found = await m.models.discover(m.ada, ep.id);
  return { server, ref: { offeringId: m.models.setCapabilities(m.ada, found[0]!.id, { embedding: true }).id } };
}

describe("a query's vectors", () => {
  it("come from each pool's own index model, each asked once, and a private thread never asks a cloud one", async () => {
    const m = await withModels();
    const a = await embedder(m, "gpu-a", "local", "embed-a");
    const b = await embedder(m, "gpu-b", "local", "embed-b");
    const api = await embedder(m, "api", "cloud", "embed-cloud");
    const priv = m.ctx({ pool: "private", localOnly: true });

    // Two local models: one request to each, each pool with its own model's vector.
    m.models.setColumnTask(m.ada.id, "private", "embedding", [a.ref]);
    m.models.setColumnTask(m.ada.id, "general", "embedding", [b.ref]);
    const two = await m.models.queryVectors(priv, "the railway station", ["private", "general"]);
    expect(two.private?.model).toBe("embed-a");
    expect(two.general?.model).toBe("embed-b");
    expect([a.server.heard.length, b.server.heard.length]).toEqual([1, 1]);

    // One model for both: asked once.
    m.models.setColumnTask(m.ada.id, "general", "embedding", [a.ref]);
    const one = await m.models.queryVectors(priv, "the railway station", ["private", "general"]);
    expect([one.private?.model, one.general?.model]).toEqual(["embed-a", "embed-a"]);
    expect(a.server.heard.length).toBe(2);

    // General memory indexed by a cloud model: a private or local-only thread searches it by words alone, and its
    // words never reach the cloud model; a thread allowed the cloud gets its vector.
    m.models.setColumnTask(m.ada.id, "general", "embedding", [api.ref]);
    for (const ctx of [priv, m.ctx({ localOnly: true })]) {
      const v = await m.models.queryVectors(ctx, "a quiet diagnosis", ["private", "general"]);
      expect(v.general).toBeUndefined();
    }
    expect(api.server.heard).toEqual([]);
    expect((await m.models.queryVectors(m.ctx(), "the railway station", ["general"])).general?.model).toBe("embed-cloud");
  });
});

describe("a search across pools", () => {
  it("ranks a strong general hit above a weak private one, and says which pool had no vector", async () => {
    const m = await withModels();
    const memory = new Memory(m.keyring, m.users);
    const general = memory.openThreadView(m.ada.id, "general");
    const view = memory.openThreadView(m.ada.id, "private");
    try {
      const thread = view.own.createThread({ interface: "cli" }).id;
      // The private pool holds one line, far from the query; general memory holds one close to it, among others.
      const weak = lineOn(view.own, "Pots", "the blue pot is chipped", { thread });
      const elsewhere = general.own.createThread({ interface: "cli" }).id;
      const strong = lineOn(general.own, "Trips", "the old railway station has a clock tower", { thread: elsewhere });
      const others = Array.from({ length: 5 }, (_, i) => lineOn(general.own, "Trips", `trip note ${i}`, { thread: elsewhere }));
      view.own.putVectors("m", [{ id: weak, kind: "line", vec: Float32Array.from([0.55, 0.835, 0]) }]);
      general.own.putVectors("m", [
        { id: strong, kind: "line", vec: Float32Array.from([0.98, 0.2, 0]) },
        ...others.map((id) => ({ id, kind: "line" as const, vec: Float32Array.from([0.6, 0, 0.8]) })),
      ]);
      const at = scopeOf(view, thread);
      const vector = { model: "m", values: Float32Array.from([1, 0, 0]) };
      const ids = searchView(at, "zzz", { kinds: ["line"], limit: 7, vectors: { private: vector, general: vector } }).map((h) => h.id);
      // Each pool fused alone, both first hits scored the same and the private one came first, ahead of nearer lines.
      expect(ids).toEqual([`general/${strong}`, ...others.map((id) => `general/${id}`), weak]);
      expect(wordsOnlyPools(at, { private: vector, general: vector })).toEqual([]);
      expect(wordsOnlyPools(at, { private: vector })).toEqual(["general"]);
      // Without general's vector, its lines are still found by words.
      expect(searchView(at, "railway", { kinds: ["line"], vectors: { private: vector } }).map((h) => h.id)).toContain(`general/${strong}`);
    } finally {
      view.close();
      general.close();
      forgetVectors("/");
    }
  });
});
