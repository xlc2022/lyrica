import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/log.ts";
import { enginesFromEnv, serversOf, type EngineId } from "../src/engines.ts";
import { HostError } from "../src/http.ts";
import { Scheduler, type Priority, type QueuePhase } from "../src/scheduler.ts";
import { sizes, usesMtp, usesVision } from "../src/placement.ts";
import { StateFile } from "../src/state.ts";
import { FakeBackend, FakeGpus, GIB, textModel } from "./fakes.ts";
import { until } from "../../core/test/tools.ts";

type Srv = "llamacpp" | "vllm" | "images";
function setup(totals = [24], opts: { waitLimits?: Record<Priority, number>; dir?: string; servers?: Srv[]; installed?: ReadonlySet<EngineId>; gpuBackend?: "rocm" | "vulkan"; sharedMemory?: Srv[]; log?: Logger; disk?: () => number; quietMs?: number; computeCap?: (i: number) => number | undefined; minCompute?: Partial<Record<Srv, number>> } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "lyrica-sched-"));
  const gpus = new FakeGpus(totals);
  const llamacpp = new FakeBackend(gpus);
  const vllm = new FakeBackend(gpus);
  const state = new StateFile(dir);
  const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm }, state, log: opts.log ?? (() => {}), waitLimits: opts.waitLimits, servers: opts.servers, installed: opts.installed, gpuBackend: opts.gpuBackend, sharedMemory: opts.sharedMemory, disk: opts.disk, quietMs: opts.quietMs, computeCap: opts.computeCap, minCompute: opts.minCompute });
  return { dir, gpus, llamacpp, vllm, state, scheduler };
}

/** The server says it unloaded at once, but its process lets go of the memory `ms` later. */
function freesLate(backend: FakeBackend, gpus: FakeGpus, ms: number) {
  backend.unload = async (model) => {
    backend.calls.push(`unload ${model.id}`);
    gpus.loaded.set(`${model.id} (exiting)`, gpus.loaded.get(model.id)!);
    gpus.loaded.delete(model.id);
    setTimeout(() => gpus.loaded.delete(`${model.id} (exiting)`), ms);
  };
}

/** Starts a request that holds the model until `release` is called. */
function hold(s: Scheduler, model: ReturnType<typeof textModel>, priority: Priority = "chat") {
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  const started = new Promise<void>((ok, fail) => {
    s.run(model, priority, () => {
      ok();
      return done;
    }).catch(fail);
  });
  return { started, release };
}

describe("the GPU queue", () => {
  it("says which engine a model needs when it isn't installed, and loads the rest", async () => {
    const installed = enginesFromEnv("comfyui,newer");
    const { scheduler, vllm } = setup([24], { installed, servers: serversOf(installed) as Srv[] });
    await expect(scheduler.run(textModel("safetensors", 10, { server: "vllm" }), "chat", async () => "x"))
      .rejects.toMatchObject({ status: 503, code: "model_unavailable", message: "vLLM isn't installed on this host. Install it under Engines, on the host's dashboard or its card in Lyrica." });
    expect(vllm.calls.filter((c) => c.startsWith("load"))).toEqual([]);
    expect(await scheduler.run(textModel("gguf", 10), "chat", async () => "x")).toBe("x");
    expect(scheduler.servers).toEqual(["llamacpp", "images"]);
  });

  it("lets an explicit Load wait for the whole load and logs a load that fails", async () => {
    const logged: { event: string; fields: Record<string, unknown> }[] = [];
    const { scheduler, llamacpp } = setup([24], { waitLimits: { chat: 20, image: 20, background: 20 }, log: (event, fields = {}) => logged.push({ event, fields }) });
    // A chat request gives up after its wait; Load (and Pin) wait for the load itself.
    llamacpp.loadMs = 80;
    await expect(scheduler.run(textModel("slow", 10), "chat", async () => "x")).rejects.toMatchObject({ code: "busy", message: "The GPU is busy with a chat model." });
    await scheduler.loadNow(textModel("m", 10));
    expect(scheduler.placement("m")?.state).toBe("loaded");
    await expect(scheduler.loadNow(textModel("huge", 100))).rejects.toMatchObject({ code: "too_big" });
    const failed = logged.find((l) => l.event === "load failed");
    expect(failed?.fields).toMatchObject({ model: "huge", code: "too_big" });
    expect(String(failed?.fields.message)).toContain("GB");
  });


  it("starts a request for a loaded model without reading the GPUs, but never ahead of one waiting for its room", async () => {
    const { scheduler, gpus, llamacpp } = setup([24], { quietMs: 20 });
    const a = textModel("a", 14), b = textModel("b", 14);
    await scheduler.run(a, "chat", async () => {});
    await scheduler.run(a, "chat", async () => {});
    let reads = 0;
    const read = gpus.read.bind(gpus);
    gpus.read = () => (reads++, read());
    await scheduler.run(a, "chat", async () => {});
    expect(reads).toBe(0);
    const first = hold(scheduler, a);
    await first.started;
    const order: string[] = [];
    const waiting = scheduler.run(b, "chat", async () => void order.push("b"));
    const later = scheduler.run(a, "background", async () => void order.push("a"));
    first.release();
    await Promise.all([waiting, later]);
    expect(order).toEqual(["b", "a"]);
    expect(llamacpp.calls).toEqual(["load a@0", "unload a", "load b@0", "unload b", "load a@0"]);
  });

  it("reports how much of a loading model has been read from disk", async () => {
    let diskRead = 7 * GIB; // the disk's running total when the host starts
    const { scheduler, llamacpp } = setup([48], { disk: () => diskRead });
    llamacpp.loadMs = 150;
    const m = textModel("m", 10, { mmproj: "mm.gguf", mmprojSize: 2 * GIB });
    const loading = scheduler.loadNow(m);
    await until(() => scheduler.placement("m")?.state === "loading");
    diskRead += 3 * GIB;
    expect(scheduler.placement("m")?.loading).toEqual({ read: 3 * GIB, of: 12 * GIB });
    const gpu = async () => (await scheduler.status())[0] as { models: Record<string, unknown>[] };
    expect((await gpu()).models[0]).toMatchObject({ id: "m", state: "loading", loading: { read: 3 * GIB, of: 12 * GIB } });
    diskRead += 20 * GIB; // other reading from the same disk can't take it past the model
    expect(scheduler.placement("m")?.loading).toEqual({ read: 12 * GIB, of: 12 * GIB });
    await loading;
    expect(scheduler.placement("m")).toEqual({ state: "loaded", gpus: [0] });
    expect((await gpu()).models[0]).not.toHaveProperty("loading");
  });

  it("stops a load on Unload, frees its GPU and ends the requests waiting for it", async () => {
    const logged: string[] = [];
    const { scheduler, llamacpp, gpus } = setup([24], { log: (event) => logged.push(event) });
    llamacpp.loadMs = 10_000;
    const m = textModel("m", 10);
    const load = scheduler.loadNow(m).catch((e) => e);
    await until(() => scheduler.placement("m")?.state === "loading");
    const chat = scheduler.run(m, "chat", async () => "x").catch((e) => e);
    await scheduler.unloadNow("m");
    expect(await load).toMatchObject({ code: "load_cancelled", message: "The model's load was cancelled." });
    expect(await chat).toMatchObject({ code: "load_cancelled" });
    expect(scheduler.placement("m")).toBeNull();
    expect(gpus.loaded.size).toBe(0);
    expect(llamacpp.calls).toEqual(["load m@0", "stopped m"]);
    expect(logged).toContain("load cancelled");
    expect(logged).not.toContain("load failed");
    // The next Load starts afresh.
    llamacpp.loadMs = 0;
    await scheduler.loadNow(m);
    expect(scheduler.placement("m")?.state).toBe("loaded");
  });

  it("loads a model again for a request that arrives while it is being unloaded", async () => {
    const { scheduler, llamacpp, gpus } = setup([24], { quietMs: 20 });
    const m = textModel("m", 10);
    await scheduler.loadNow(m);
    const unload = llamacpp.unload.bind(llamacpp);
    llamacpp.unload = async (model) => {
      await new Promise((r) => setTimeout(r, 50));
      await unload(model);
    };
    const unloading = scheduler.unloadNow("m");
    const served = scheduler.run(m, "chat", async () => {
      await new Promise((r) => setTimeout(r, 100));
      return gpus.loaded.has("m");
    });
    await unloading;
    expect(await served).toBe(true);
    expect(llamacpp.calls).toEqual(["load m@0", "unload m", "load m@0"]);
  });

  it("unloads a model whose server can't stop mid-load once it has loaded", async () => {
    const { scheduler, llamacpp, gpus } = setup();
    llamacpp.loadMs = 100;
    llamacpp.stoppable = false;
    const load = scheduler.loadNow(textModel("m", 10)).catch((e) => e);
    await until(() => scheduler.placement("m")?.state === "loading");
    await scheduler.unloadNow("m");
    expect(await load).toMatchObject({ code: "load_cancelled" });
    expect(scheduler.placement("m")).toBeNull();
    expect(gpus.loaded.size).toBe(0);
    expect(llamacpp.calls).toEqual(["load m@0", "unload m"]);
  });

  it("leaves a model unloaded when Unload stops its reload", async () => {
    // The reload waits quietMs after its unload before loading again; the 2 s default equals until's timeout.
    const { scheduler, llamacpp, gpus } = setup([24], { quietMs: 50 });
    const m = textModel("m", 10);
    await scheduler.loadNow(m);
    llamacpp.loadMs = 10_000;
    const reload = scheduler.reload(m).catch((e) => e);
    await until(() => llamacpp.calls.filter((c) => c.startsWith("load")).length === 2);
    await scheduler.unloadNow("m");
    expect(await reload).toMatchObject({ code: "load_cancelled" });
    expect(scheduler.placement("m")).toBeNull();
    expect(gpus.loaded.size).toBe(0);
    // No restoring of the previous instance.
    expect(llamacpp.calls.filter((c) => c.startsWith("load"))).toHaveLength(2);
  });

  it("reloads a model at the automatic context it had, not one sized or measured while its old instance still held the GPU", async () => {
    for (const measuring of [false, true]) {
      const { scheduler, gpus, llamacpp } = setup([24]);
      await scheduler.start([]);
      // llama.cpp's own measurement, where the server gives one: about what the planner expects.
      if (measuring) llamacpp.measurements = (_m, at) => Object.fromEntries(at.gpus.map((g) => [g, { bytes: Math.round(at.need[g]! * 0.95), extra: GIB }]));
      // 256 KB of f16 KV cache a token: 1 GB per 4096 tokens.
      const chat = textModel("chat", 4, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
      await scheduler.loadNow(chat);
      const before = scheduler.served(chat).contextLength!;
      // The old instance's memory is still shown for a while after it unloads, as a real server's is.
      const held = new Map(gpus.loaded);
      let gone = 0;
      const read = gpus.read.bind(gpus);
      gpus.read = async () => {
        if (!gpus.loaded.has("chat") && !gone) gone = Date.now();
        const lingering = !gpus.loaded.has("chat") && Date.now() - gone < 300;
        return (await read()).map((g) => ({ ...g, used: g.used + (lingering ? [...held.values()].reduce((n, l) => n + (l[g.index] ?? 0), 0) : 0) }));
      };
      await scheduler.reload(chat);
      expect(scheduler.placement("chat")?.state).toBe("loaded");
      expect(scheduler.served(chat).contextLength).toBe(before);
    }
  }, 15_000);

  it("shrinks an automatic context to what llama.cpp measures, rather than refusing the context it picked", async () => {
    // A 16 GB card with an embedding model staying: llama.cpp's buffers come to 2 GB more than the planner's allowance.
    const { scheduler, gpus, llamacpp } = setup([16]);
    await scheduler.start([]);
    llamacpp.measurements = (m, at, s) => Object.fromEntries(at.gpus.map((g) => {
      const { weights, kv } = sizes(m, s);
      return [g, { bytes: weights + kv + 2 * GIB, extra: kv + 2 * GIB }];
    }));
    await scheduler.loadNow(textModel("embed", 1, { kind: "embedding", contextLength: 8192 }));
    // 256 KB of f16 KV cache a token: 1 GB per 4096 tokens, so the context is what the room sets.
    const chat = textModel("chat", 3, { contextLength: 262144, kvPerToken: 2 * 64 * 8 * 128 });
    const picked = scheduler.served(chat).contextLength!;
    await scheduler.loadNow(chat);
    expect(scheduler.placement("chat")?.state).toBe("loaded");
    expect(scheduler.served(chat).contextLength).toBeLessThan(picked);
    expect(gpus.on("chat")).toEqual([0]);
  });

  it("keeps the serving instance when reload cannot fit", async () => {
    const { scheduler, llamacpp } = setup();
    await scheduler.start([]);
    const m = textModel("m", 10, { contextLength: 1048576 });
    await scheduler.pin(m, true);
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 1048576 });
    await expect(scheduler.reload(m)).rejects.toMatchObject({ code: "too_big" });
    expect(scheduler.placement(m.id)?.state).toBe("loaded");
    expect(llamacpp.calls).toEqual(["load m@0"]);
    await scheduler.run(m, "chat", async () => {});
  });

  it("restores previous settings when the replacement load fails", async () => {
    const { scheduler, llamacpp, state, dir } = setup();
    await scheduler.start([]);
    const m = textModel("m", 4, { contextLength: 32768 });
    await scheduler.loadNow(m);
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 16384 });
    const load = llamacpp.load.bind(llamacpp);
    const contexts: (number | undefined)[] = [];
    let first = true;
    llamacpp.load = async (model, at, settings?: { contextLength?: number }) => {
      contexts.push(settings?.contextLength);
      if (first) {
        first = false;
        throw new HostError(503, "model_unavailable", "load failed");
      }
      await load(model, at);
    };
    await expect(scheduler.reload(m)).rejects.toMatchObject({ code: "model_unavailable" });
    // Restored with no saved context: served at the largest that fits, its trained 32768.
    expect(contexts).toEqual([16384, 32768]);
    expect(scheduler.placement(m.id)?.state).toBe("loaded");
    expect(scheduler.settings(m)).toEqual({ placement: { mode: "auto" } });
    expect(new StateFile(dir).get().models[m.id]).toEqual(state.get().models[m.id]);
    await scheduler.unloadNow(m.id);
    await scheduler.loadNow(m);
    expect(contexts).toEqual([16384, 32768, 32768]);
  });

  it("reports the replacement error when restoring also fails", async () => {
    const events: Array<[string, Record<string, unknown> | undefined]> = [];
    const { scheduler, llamacpp } = setup([24], { log: (event, fields) => void events.push([event, fields]) });
    await scheduler.start([]);
    const m = textModel("m", 4);
    await scheduler.loadNow(m);
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 16384 });
    const original = new HostError(503, "model_unavailable", "replacement failed");
    let attempts = 0;
    llamacpp.load = async () => {
      throw ++attempts === 1 ? original : new Error("restore failed");
    };
    await expect(scheduler.reload(m)).rejects.toBe(original);
    expect(attempts).toBe(2);
    expect(scheduler.settings(m)).toEqual({ placement: { mode: "auto" } });
    expect(events).toContainEqual(["restore failed", { model: "m", error: "Error", message: "restore failed" }]);
  });

  it("validates against other programs, subtracting the host's loaded models", async () => {
    const { scheduler } = setup();
    await scheduler.start([]);
    await scheduler.loadNow(textModel("m", 10));
    expect((await scheduler.validationGpus(textModel("a", 1)))[0]!.used).toBe(GIB);
  });

  it("serves chat, then images, then background work", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    const big = textModel("big", 12);
    const holder = hold(scheduler, big);
    await holder.started;
    // Each needs the big model gone first, so they queue.
    const order: string[] = [];
    const want = (id: string, p: Priority) => scheduler.run(textModel(id, 12), p, async () => void order.push(id));
    const jobs = [want("background", "background"), want("image", "image"), want("chat", "chat")];
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    holder.release();
    await Promise.all(jobs);
    expect(order).toEqual(["chat", "image", "background"]);
  });

  it("unloads idle models least recently used first, never pinned or busy ones", async () => {
    const { scheduler, llamacpp, state } = setup([24]);
    await scheduler.start([]);
    const pinned = textModel("pinned", 4);
    await scheduler.pin(pinned, true);
    const busy = hold(scheduler, textModel("busy", 4));
    await busy.started;
    await scheduler.run(textModel("older", 4), "chat", async () => {});
    await scheduler.run(textModel("newer", 4), "chat", async () => {});
    // 24 GB, 1 GB baseline and 0.5 GB kept free; 4 models of about 5.2 GB: a 5 GB model needs one gone.
    await scheduler.run(textModel("next", 5), "chat", async () => {});
    expect(llamacpp.calls.filter((c) => c.startsWith("unload"))).toEqual(["unload older"]);
    expect(state.get().pins).toEqual(["pinned"]);
    busy.release();
  });

  it("waits for an unloaded model's memory to come back before loading the next", async () => {
    const { scheduler, llamacpp, gpus } = setup([24]);
    await scheduler.start([]);
    await scheduler.run(textModel("first", 14), "chat", async () => {});
    freesLate(llamacpp, gpus, 600);
    await scheduler.run(textModel("second", 14), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load first@0", "unload first", "load second@0"]);
  });

  it("uses an idle GPU while another releases memory when the full context fits", async () => {
    const { scheduler, llamacpp, gpus } = setup([24, 24]);
    await scheduler.start([]);
    const old = textModel("old", 19);
    scheduler.saveSettings(old, { placement: { mode: "gpus", gpus: [0] } });
    await scheduler.loadNow(old);
    freesLate(llamacpp, gpus, 600);
    await scheduler.unloadNow(old.id);
    await scheduler.run(textModel("small", 8), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load old@0", "unload old", "load small@1"]);
  });

  it("gives Strata the Muse Glimmer files a V100-class card holds, on that card, unloading what is there", async () => {
    const gpus = new FakeGpus([24, 16], 0);
    const llamacpp = new FakeBackend(gpus), strata = new FakeBackend(gpus);
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), strata }, state: new StateFile(mkdtempSync(join(tmpdir(), "lyrica-"))), log: () => {},
      computeCap: (i) => (i === 1 ? 7.0 : 8.6), quietMs: 20 });
    await scheduler.start([]);
    const muse = (id: string, gb: number) => scheduler.withEngine(textModel(id, gb, { architecture: "muse-glimmer", contextLength: 1_048_576, kvPerToken: 6656 }));
    // A larger quant doesn't fit whole, so it stays llama.cpp's; so does every other architecture.
    expect(muse("q8", 28).engine).toBeUndefined();
    expect(scheduler.withEngine(textModel("other", 8)).engine).toBeUndefined();
    const m = muse("iq3", 9);
    expect(m.engine).toBe("strata");
    expect(scheduler.gpusOf(m).map((g) => g.index)).toEqual([1]);
    const other = textModel("other", 8);
    scheduler.saveSettings(other, { placement: { mode: "gpus", gpus: [1] } });
    await scheduler.run(other, "chat", async () => {});
    await scheduler.run(m, "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load other@1", "unload other"]);
    expect(strata.calls).toEqual(["load iq3@1"]);
  });

  it("turns Strata's Vision on by itself on a 32 GB card, not on a 16 GB one", async () => {
    for (const [gb, on] of [[16, false], [32, true]] as const) {
      const gpus = new FakeGpus([gb], 0);
      const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp: new FakeBackend(gpus), vllm: new FakeBackend(gpus), strata: new FakeBackend(gpus) },
        state: new StateFile(mkdtempSync(join(tmpdir(), "lyrica-"))), log: () => {}, computeCap: () => 7.0, quietMs: 20 });
      await scheduler.start([]);
      const m = scheduler.withEngine(textModel("iq3", 9, { architecture: "muse-glimmer", contextLength: 1_048_576, kvPerToken: 6656, mmproj: "mmproj.gguf", mmprojSize: GIB, mtp: "dflash.gguf", mtpSize: GIB }));
      expect(scheduler.visionByDefault(m)).toBe(on);
      const served = scheduler.served(m);
      expect([usesVision(m, served), usesMtp(m, served), served.visionDevice]).toEqual([on, true, on ? "gpu" : undefined]);
      // Loaded, it fills its card, and the switch still shows the same default.
      await scheduler.run(m, "chat", async () => {});
      expect([scheduler.visionByDefault(m), scheduler.served(m).visionDevice]).toEqual([on, on ? "gpu" : undefined]);
      await scheduler.unloadNow(m.id);
      // Turned on where it doesn't fit, the processor reads them; turned off, nothing does.
      scheduler.saveSettings(m, { placement: { mode: "auto" }, vision: !on });
      expect([usesVision(m, scheduler.served(m)), scheduler.served(m).visionDevice]).toEqual([!on, undefined]);
    }
  });

  it("keeps Strata alone on a 32 GB card, also once it was measured to take less than all of it", async () => {
    const gpus = new FakeGpus([32], 0);
    const llamacpp = new FakeBackend(gpus), strata = new FakeBackend(gpus);
    // Loaded, it takes 20 GiB of the 31.5 it asks for.
    strata.takes = 20 * GIB;
    const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-")));
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), strata }, state, log: () => {}, computeCap: () => 7.0, quietMs: 20 });
    await scheduler.start([]);
    const m = scheduler.withEngine(textModel("iq3", 9, { architecture: "muse-glimmer", contextLength: 1_048_576, kvPerToken: 6656 }));
    const small = textModel("small", 2), rerank = textModel("rerank", 1, { kind: "rerank" });
    await scheduler.run(m, "chat", async () => {});
    expect(Object.values(state.get().vram)).toEqual([{ 0: 20 * GIB }]);
    // 11 GiB read as free, and the small model still takes Strata's place; then Strata takes the small model's.
    await scheduler.run(small, "chat", async () => {});
    expect([strata.calls, llamacpp.calls]).toEqual([["load iq3@0", "unload iq3"], ["load small@0"]]);
    await scheduler.run(m, "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load small@0", "unload small"]);
    // A reranker never takes a chat model's place, and a pinned Strata model isn't unloaded.
    await expect(scheduler.run(rerank, "chat", async () => {})).rejects.toThrow("There is no room for the reranker");
    await scheduler.pin(m, true);
    await expect(scheduler.run(small, "chat", async () => {})).rejects.toThrow("Strata runs a model alone on its GPU, and the one on GPU 0 is pinned.");
    expect(strata.calls).toEqual(["load iq3@0", "unload iq3", "load iq3@0"]);
  });

  it("gives a Muse Glimmer file back to llama.cpp while the V100 beside another GPU is excluded", async () => {
    const gpus = new FakeGpus([24, 16], 0);
    const llamacpp = new FakeBackend(gpus), strata = new FakeBackend(gpus), state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-")));
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), strata }, state, log: () => {}, computeCap: (i) => (i === 1 ? 7.0 : 8.6), quietMs: 20 });
    const scanned = textModel("iq3", 9, { architecture: "muse-glimmer", contextLength: 1_048_576, kvPerToken: 6656 });
    // Nothing is Strata's until the GPUs have been read.
    expect(scheduler.withEngine(scanned).engine).toBeUndefined();
    await scheduler.start([]);
    const on = scheduler.strataOrLlama(scanned);
    expect([on.engine, scheduler.strataGpus]).toEqual(["strata", [1]]);
    await scheduler.run(on, "chat", async () => {});
    await scheduler.setGpu(1, { ...scheduler.gpuSettings(1), excluded: true });
    const off = scheduler.strataOrLlama(on);
    expect(off).toEqual(scanned);
    await scheduler.run(off, "chat", async () => {});
    expect([strata.calls, llamacpp.calls]).toEqual([["load iq3@1", "unload iq3"], ["load iq3@0"]]);
    // It stays where it is while it is loaded.
    await scheduler.setGpu(1, { ...scheduler.gpuSettings(1), excluded: false });
    expect(scheduler.strataOrLlama(off).engine).toBeUndefined();
    await scheduler.unloadNow("iq3");
    expect(scheduler.strataOrLlama(off).engine).toBe("strata");
  });

  it("sizes Nano's slots and cache with the drafting mode of the selected GPUs", async () => {
    const { scheduler } = setup([48, 96]);
    await scheduler.start([]);
    const nano = textModel("nano", 36, { engine: "maya", architecture: "nemochonk", builtInMtp: true, contextLength: 1_048_576 });
    expect(scheduler.served(nano).parallel).toBe(1);
    const placement = { mode: "gpus" as const, gpus: [0] };
    scheduler.saveSettings(nano, { placement });
    const auto = scheduler.served(nano);
    expect(auto).toMatchObject({ mtp: false, parallel: 2 });
    expect(auto.contextLength).toBeGreaterThanOrEqual(262_144);
    expect(scheduler.settings(nano).mtp).toBeUndefined();
    scheduler.saveSettings(nano, { placement, mtp: false });
    expect(scheduler.served(nano)).toEqual(auto);
    scheduler.saveSettings(nano, { placement, mtp: true });
    expect(scheduler.served(nano)).toMatchObject({ mtp: true, parallel: 1 });
  });

  it("sizes the automatic context and unloads only what it must when an unloaded model's memory comes back late", async () => {
    // 256 KB of f16 KV cache a token: 1 GB per 4096 tokens.
    const chat = textModel("chat", 4, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
    const contexts = [];
    for (const ms of [0, 600]) {
      const { scheduler, llamacpp, gpus } = setup([24]);
      await scheduler.start([]);
      await scheduler.run(textModel("dictation", 8, { kind: "transcribe" }), "chat", async () => {});
      freesLate(llamacpp, gpus, ms);
      await scheduler.run(chat, "chat", async () => {});
      contexts.push(scheduler.served(chat).contextLength);
    }
    expect(contexts[1]).toBe(contexts[0]);

    const { scheduler, llamacpp, gpus } = setup([24]);
    await scheduler.start([]);
    for (const id of ["a", "b"]) await scheduler.run(textModel(id, 8), "chat", async () => {});
    freesLate(llamacpp, gpus, 600);
    await scheduler.run(textModel("c", 8), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load a@0", "load b@0", "unload a", "load c@0"]);
  });

  it("loads once late memory is back, without waiting for a busy model it doesn't need gone", async () => {
    const { scheduler, llamacpp, gpus } = setup([24], { quietMs: 50 });
    await scheduler.start([]);
    const busy = hold(scheduler, textModel("busy", 8));
    await busy.started;
    await scheduler.run(textModel("idle", 8), "chat", async () => {});
    freesLate(llamacpp, gpus, 500);
    await scheduler.run(textModel("next", 8), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load busy@0", "load idle@0", "unload idle", "load next@0"]);
    busy.release();
  });

  it("starts requests for a loaded model while another loads on a different GPU", async () => {
    const { scheduler, llamacpp } = setup([24, 24]);
    await scheduler.start([]);
    const ready = textModel("ready", 14);
    await scheduler.run(ready, "chat", async () => {});
    llamacpp.loadMs = 400;
    let loaded = false;
    const loading = scheduler.run(textModel("slow", 14), "chat", async () => void (loaded = true));
    // One already queued when the load begins, and one that comes during it.
    await scheduler.run(ready, "background", async () => {});
    await until(() => scheduler.placement("slow") !== null);
    await scheduler.run(ready, "chat", async () => {});
    expect(loaded).toBe(false);
    await loading;
    expect(llamacpp.calls).toEqual(["load ready@0", "load slow@1"]);
  });

  it("waits while an unloaded model frees its memory in steps, as ComfyUI does", async () => {
    const { scheduler, llamacpp, gpus } = setup([24]);
    await scheduler.start([]);
    await scheduler.run(textModel("edit", 18), "chat", async () => {});
    // The server answers before it frees anything; then most goes, and the rest is held a while longer.
    llamacpp.unload = async (model) => {
      llamacpp.calls.push(`unload ${model.id}`);
      setTimeout(() => {
        gpus.loaded.delete(model.id);
        gpus.loaded.set(`${model.id} (freeing)`, { 0: 7 * GIB });
      }, 100);
      setTimeout(() => gpus.loaded.set(`${model.id} (freeing)`, { 0: 6 * GIB }), 400);
      setTimeout(() => gpus.loaded.delete(`${model.id} (freeing)`), 1000);
    };
    await scheduler.run(textModel("create", 16), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load edit@0", "unload edit", "load create@0"]);
  });

  it("waits for an unloaded model's memory to start coming back, however long ComfyUI takes to move it to RAM", async () => {
    const { scheduler, llamacpp, gpus } = setup([24], { quietMs: 50 });
    await scheduler.start([]);
    await scheduler.run(textModel("base", 18), "chat", async () => {});
    // Nothing falls until every model is off the GPU (ComfyUI's free_memory, then empty_cache): here 6 quiet times.
    llamacpp.unload = async (model) => {
      llamacpp.calls.push(`unload ${model.id}`);
      setTimeout(() => gpus.loaded.delete(model.id), 300);
    };
    await scheduler.run(textModel("turbo", 16), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load base@0", "unload base", "load turbo@0"]);
  });

  it("waits for a large model's memory when a small one's comes back first", async () => {
    const { scheduler, llamacpp, gpus } = setup([24], { quietMs: 50 });
    await scheduler.start([]);
    await scheduler.run(textModel("small", 2), "chat", async () => {});
    await scheduler.run(textModel("base", 14), "chat", async () => {});
    llamacpp.unload = async (model) => {
      llamacpp.calls.push(`unload ${model.id}`);
      setTimeout(() => gpus.loaded.delete(model.id), model.id === "small" ? 0 : 600);
    };
    await scheduler.run(textModel("next", 19), "chat", async () => {});
    expect(llamacpp.calls.slice(2)).toEqual(["unload small", "unload base", "load next@0"]);
  });

  it("keeps a small model that needn't go for a large one, the embedding model first of all", async () => {
    const { scheduler, llamacpp } = setup([24], { quietMs: 20 });
    await scheduler.start([]);
    await scheduler.run(textModel("embed", 1, { kind: "embedding" }), "chat", async () => {});
    await new Promise((r) => setTimeout(r, 5));
    await scheduler.run(textModel("chat", 16), "chat", async () => {});
    await scheduler.run(textModel("other", 12), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load embed@0", "load chat@0", "unload chat", "load other@0"]);
  });

  it("loads nothing on a GPU excluded while the model is measured, or while another unloads from it", async () => {
    const out = { servers: ["llamacpp" as const], keepFree: GIB / 2, excluded: true };
    const measuring = setup([16, 24]);
    let measured!: () => void;
    const held = new Promise<void>((r) => (measured = r));
    const measure = measuring.llamacpp.measure.bind(measuring.llamacpp);
    measuring.llamacpp.measurements = (_m, at) => Object.fromEntries(at.gpus.map((g) => [g, { bytes: at.need[g]!, extra: 0 }]));
    measuring.llamacpp.measure = async (...a) => (await held, measure(...a));
    await measuring.scheduler.start([]);
    const load = measuring.scheduler.loadNow(textModel("m", 20)).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    await measuring.scheduler.setGpu(1, out);
    measured();
    expect(await load).toMatchObject({ code: "too_big" });
    expect(measuring.gpus.loaded.size).toBe(0);

    const { scheduler, llamacpp, gpus } = setup([24, 16], { quietMs: 20 });
    await scheduler.start([]);
    await scheduler.loadNow(textModel("a", 18));
    const unload = llamacpp.unload.bind(llamacpp);
    llamacpp.unload = async (m) => (await new Promise((r) => setTimeout(r, 50)), unload(m));
    const excluded = scheduler.setGpu(0, out);
    await scheduler.run(textModel("b", 3), "chat", async () => {});
    await excluded;
    expect(gpus.on("b")).toEqual([1]);

    // One that couldn't be unloaded keeps its GPU, and the setting it had.
    llamacpp.unload = async () => { throw new Error("no answer"); };
    await expect(scheduler.setGpu(1, out)).rejects.toThrow("no answer");
    expect(scheduler.gpuSettings(1).excluded).toBe(false);
  });

  it("forgets what a model took when its settings change while it loads or answers", async () => {
    const { scheduler, llamacpp, state } = setup([24]);
    await scheduler.start([]);
    const m = textModel("m", 8);
    const at = (contextLength: number) => scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength });
    llamacpp.loadMs = 30;
    const loading = scheduler.run(m, "chat", async () => {});
    await until(() => scheduler.placement("m")?.state === "loading");
    at(4096);
    await loading;
    expect(state.get().vram).toEqual({});
    await scheduler.unloadNow("m");
    await scheduler.run(m, "chat", async () => at(2048));
    expect(state.get().vram).toEqual({});
  });

  it("fails at once with a plain reason when a model can never fit", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    await scheduler.pin(textModel("pinned", 10), true);
    const err = await scheduler.run(textModel("huge", 15), "chat", async () => {}).catch((e) => e);
    expect(err.code).toBe("too_big");
    expect(err.message).toMatch(/needs about 16\.8 GB on GPU 0; it has 24\.0 GB, of which 11\.5 GB is pinned and 1\.0 GB is used by other programs and 0\.5 GB is kept free/);
  });

  it("says what the GPU is busy with when the wait runs out", async () => {
    const { scheduler } = setup([24], { waitLimits: { chat: 50, image: 50, background: 50 } });
    await scheduler.start([]);
    const holder = hold(scheduler, textModel("chatting", 15));
    await holder.started;
    const err = await scheduler.run(textModel("other", 10), "chat", async () => {}).catch((e) => e);
    expect(err.code).toBe("busy");
    expect(err.message).toBe("The GPU is busy with a chat model.");
    holder.release();
  });

  it("keeps a request with its own wait limit past its priority's, saying what it waits for", async () => {
    const { scheduler } = setup([24], { waitLimits: { chat: 50, image: 50, background: 50 } });
    await scheduler.start([]);
    const holder = hold(scheduler, textModel("chatting", 15));
    await holder.started;
    const phases: QueuePhase[] = [];
    const abort = new AbortController();
    let ran = false;
    const waiting = scheduler.run(textModel("other", 10), "chat", async () => { ran = true; }, undefined, abort.signal, { waitLimit: 60_000, phase: (p) => phases.push(p) });
    await new Promise((r) => setTimeout(r, 150));
    expect(phases[0]).toEqual({ state: "waiting", busyWith: "a chat model" });
    holder.release();
    await waiting;
    expect(ran).toBe(true);
    expect(phases.at(-1)).toEqual({ state: "loading" });
  });

  it("takes a request with a long wait limit out of the queue when its client goes", async () => {
    const { scheduler, llamacpp } = setup([24]);
    await scheduler.start([]);
    const holder = hold(scheduler, textModel("chatting", 15));
    await holder.started;
    const abort = new AbortController();
    const waiting = scheduler.run(textModel("other", 10), "chat", async () => {}, undefined, abort.signal, { waitLimit: 60_000 }).catch((e) => e);
    abort.abort();
    expect((await waiting).code).toBe("cancelled");
    holder.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(llamacpp.calls).not.toContain("load other@0");
  });

  it("measures a model's VRAM on its first load", async () => {
    const { scheduler, state } = setup([24]);
    await scheduler.start([]);
    await scheduler.loadNow(textModel("m", 10));
    // Weights, a KV cache for its 8k context, and the server's buffers, measured on GPU 0.
    expect(state.get().vram["m@0~8192"]).toEqual({ 0: Math.round(10 * GIB * 1.05) + GIB / 2 + GIB / 2 });
  });

  it("measures a load or a job only when nothing else ran on its GPU meanwhile", async () => {
    const gpus = new FakeGpus([64, 24]);
    const llamacpp = new FakeBackend(gpus), comfyui = new FakeBackend(gpus);
    comfyui.load = async (model) => void gpus.loaded.set(model.id, { 0: GIB });
    const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-sched-")));
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), comfyui }, state, log: () => {} });
    await scheduler.start([]);
    const recipe = textModel("recipe:h3", 20, { kind: "image", server: "comfyui", format: "safetensors", contextLength: null });
    const chat = textModel("chat", 10, { contextLength: 8192 });
    llamacpp.loadMs = 60;
    // The recipe's memory arrives in the job, while the chat model loads beside it.
    let grown!: () => void;
    const loaded = new Promise<void>((r) => (grown = r));
    const image = scheduler.run(recipe, "image", () => scheduler.measuring(recipe, async () => {
      await until(() => scheduler.placement("chat")?.state === "loading");
      gpus.loaded.set(recipe.id, { 0: 22 * GIB });
      await loaded;
    }), 0);
    await until(() => scheduler.placement(recipe.id)?.state === "loaded");
    await scheduler.loadNow(chat);
    grown();
    await image;
    expect(state.get().vram).toEqual({});
    // Alone, each is measured.
    await scheduler.unloadNow("chat");
    await scheduler.run(recipe, "image", () => scheduler.measuring(recipe, async () => void gpus.loaded.set(recipe.id, { 0: 44 * GIB })), 0);
    await scheduler.loadNow(textModel("other", 10));
    expect(Object.keys(state.get().vram).map((k) => k.split("@")[0]).sort()).toEqual(["other", "recipe:h3"]);
  });

  it("gives a waiting chat its GPU between the jobs of a model that is never idle", async () => {
    const { scheduler } = setup([24], { quietMs: 20 });
    await scheduler.start([]);
    const image = textModel("image", 18, { kind: "image", contextLength: 0 }), chat = textModel("chat", 17);
    let stop = false, made = 0;
    // Two threads whose image jobs overlap without a gap.
    const thread = async (delay: number) => {
      await new Promise((r) => setTimeout(r, delay));
      while (!stop) await scheduler.run(image, "image", async () => { made++; await new Promise((r) => setTimeout(r, 40)); });
    };
    const threads = [thread(0), thread(20)];
    await until(() => made > 2);
    const before = made;
    let after = 0;
    await scheduler.run(chat, "chat", async () => void (after = made), undefined, undefined, { waitLimit: 1500 }).finally(() => (stop = true));
    expect(after - before).toBeLessThanOrEqual(1);
    await Promise.all(threads);
  });

  it("starts what gave way to a request as soon as that one is cancelled", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    const image = textModel("image", 18, { kind: "image", contextLength: 0 });
    const busy = hold(scheduler, image);
    await busy.started;
    const gone = new AbortController();
    const chat = scheduler.run(textModel("chat", 17), "chat", async () => {}, undefined, gone.signal).catch(() => "cancelled");
    let ran = false;
    const next = scheduler.run(image, "image", async () => void (ran = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toBe(false);
    gone.abort();
    expect(await chat).toBe("cancelled");
    await until(() => ran);
    busy.release();
    await next;
  });

  it("waits for a GPU held for an earlier request when the model would fit there, rather than calling it too big", async () => {
    const { scheduler, state } = setup([24, 24]);
    await scheduler.start([]);
    const only = (g: number) => state.update((s) => { for (const i of [0, 1]) s.gpuSettings[i] = { servers: ["llamacpp"], keepFree: GIB / 2, excluded: i !== g }; });
    only(1);
    await scheduler.pin(textModel("pinned", 18), true);
    only(0);
    const busy = hold(scheduler, textModel("busy", 18));
    await busy.started;
    state.update((s) => { s.gpuSettings = {}; });
    const ran: string[] = [];
    const first = scheduler.run(textModel("first", 15), "chat", async () => void ran.push("first"));
    const second = scheduler.run(textModel("second", 14), "chat", async () => void ran.push("second"));
    await new Promise((r) => setTimeout(r, 50));
    busy.release();
    await Promise.all([first, second]);
    expect(ran).toEqual(["first", "second"]);
  });

  it("lets a GPU whose settings were saved run a server installed since, but not one turned off there", async () => {
    const { scheduler, dir } = setup([24], { servers: ["llamacpp", "vllm"] });
    await scheduler.start([]);
    await scheduler.setGpu(0, { servers: ["llamacpp"], keepFree: GIB, excluded: false });
    const { scheduler: later } = setup([24], { dir });
    await later.start([]);
    expect(later.gpuSettings(0).servers).toContain("images");
    expect(later.gpuSettings(0).servers).not.toContain("vllm");
    // Turned off, then uninstalled and saved without it: still off when it comes back.
    await scheduler.setGpu(0, { servers: ["llamacpp"], keepFree: 0, excluded: false });
    const { scheduler: last } = setup([24], { dir });
    await last.start([]);
    expect(last.gpuSettings(0).servers).not.toContain("vllm");
  });

  it("loads and answers while the disk is too full to save what it measured", async () => {
    const lines: string[] = [];
    const { scheduler, dir, state } = setup([24], { log: (event) => lines.push(event) });
    await scheduler.start([]);
    // A folder in the way of the temporary file fails the write as a full disk does.
    mkdirSync(join(dir, "state.json.tmp"));
    expect(await scheduler.run(textModel("m", 10), "chat", async () => "x")).toBe("x");
    expect(scheduler.placement("m")?.state).toBe("loaded");
    expect(state.get().vram).toEqual({});
    expect(lines).toContain("measurement not saved");
  });

  it("remeasures first-use buffers so an idle model can be evicted for images", async () => {
    const { scheduler, state, gpus, llamacpp } = setup([24]);
    await scheduler.start([]);
    const chat = textModel("chat", 17);
    await scheduler.loadNow(chat);
    const initial = state.get().vram["chat@0~8192"]![0]!;
    await scheduler.run(chat, "chat", async () => {
      gpus.loaded.get("chat")![0] = initial + 1.9 * GIB;
    });
    expect(state.get().vram["chat@0~8192"]![0]).toBe(initial + 1.9 * GIB);
    // 21.7 GB fits with the real 1 GB baseline and 0.5 GB reserve,
    // but not if the chat server's 1.9 GB growth is treated as another program.
    const image = textModel("image", 21.2 / 1.1, { kind: "image", contextLength: 0 });
    await scheduler.run(image, "image", async () => {});
    expect(llamacpp.calls).toEqual(["load chat@0", "unload chat", "load image@0"]);
    expect(gpus.on("chat")).toEqual([]);
    expect(gpus.on("image")).toEqual([0]);
  });

  it("counts a loaded image recipe at its measurement, though ComfyUI takes its memory only during a job", async () => {
    // As on a 24 GB card: ComfyUI starts small and takes the recipe's 20 GB during each job, freeing most of it after.
    const gpus = new FakeGpus([24]);
    const llamacpp = new FakeBackend(gpus);
    const comfyui = new FakeBackend(gpus);
    comfyui.load = async (model) => {
      comfyui.calls.push(`load ${model.id}`);
      gpus.loaded.set(model.id, { 0: GIB / 2 });
    };
    const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-sched-")));
    state.update((s) => {
      s.vram["recipe:h3@0"] = { 0: 20 * GIB };
    });
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), comfyui }, state, log: () => {} });
    await scheduler.start([]);
    const recipe = textModel("recipe:h3", 16, { kind: "image", server: "comfyui", format: "safetensors", contextLength: null });
    const chat = textModel("chat", 17);
    let chatOnGpu: boolean | null = null;
    const job = () => scheduler.run(recipe, "image", async () => {
      chatOnGpu = gpus.on("chat").length > 0;
    });
    await job();
    // Loaded while the recipe sits idle between jobs: the recipe makes way, rather than the next job finding no room.
    await scheduler.loadNow(chat);
    expect(comfyui.calls).toEqual(["load recipe:h3", "unload recipe:h3"]);
    // The next job, with the chat model idle: the chat model makes way.
    await job();
    expect(chatOnGpu).toBe(false);
    expect(llamacpp.calls).toEqual(["load chat@0", "unload chat"]);
    // A chat request while a job runs waits for it, rather than loading beside it.
    const running = hold(scheduler, recipe, "image");
    await running.started;
    const asked = scheduler.loadNow(chat);
    await new Promise((r) => setTimeout(r, 50));
    expect(scheduler.placement("chat")).toBeNull();
    running.release();
    await asked;
    expect(scheduler.placement("recipe:h3")).toBeNull();
  });

  it("counts an image recipe at what its job took, not at ComfyUI's start, so a chat model can still unload it", async () => {
    // As on two 24 GB cards with a copy of a recipe on each: ComfyUI's start takes 0.7 GB, and each job, run side by
    // side, leaves 20 GB in place.
    for (const stale of [false, true]) {
      const gpus = new FakeGpus([24, 24]);
      const llamacpp = new FakeBackend(gpus);
      const comfyui = new FakeBackend(gpus);
      comfyui.load = async (model) => {
        comfyui.calls.push(`load ${model.id}`);
        gpus.loaded.set(model.id, { [model.id.endsWith("1") ? 1 : 0]: 0.7 * GIB });
      };
      const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-sched-")));
      // A host before this one saved ComfyUI's start as each copy's measurement.
      if (stale) state.update((s) => { s.vram["recipe:h3@gpu0@0"] = { 0: 0.7 * GIB }; s.vram["recipe:h3@gpu1@1"] = { 1: 0.7 * GIB }; });
      const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp, vllm: new FakeBackend(gpus), comfyui }, state, log: () => {} });
      await scheduler.start([]);
      const copies = [0, 1].map((g) => textModel(`recipe:h3@gpu${g}`, 16, { kind: "image", server: "comfyui", format: "safetensors", contextLength: null }));
      let both!: () => void;
      const together = new Promise<void>((ok) => { let n = 0; both = () => { if (++n === 2) ok(); }; });
      await Promise.all(copies.map((m, g) => scheduler.run(m, "image", () => scheduler.measuring(m, async () => {
        gpus.loaded.get(m.id)![g] = 20.7 * GIB;
        both();
        await together;
      }), g)));
      expect([state.get().vram["recipe:h3@gpu0@0"]![0], state.get().vram["recipe:h3@gpu1@1"]![1]].every((n) => n! >= 16 * GIB)).toBe(true);
      await scheduler.loadNow(textModel("chat", 12));
      expect(comfyui.calls).toContain("unload recipe:h3@gpu0");
      expect(gpus.on("chat")).toEqual([0]);
    }
  });

  it("stops ComfyUI before another server's model loads, so its leftovers don't take that model's memory", async () => {
    // As on mystria: an idle H3 copy on each card. /free answers before ComfyUI lets go, and its process keeps 3 GB
    // until it stops.
    const gpus = new FakeGpus([95.6, 95.6]);
    const comfyui = new FakeBackend(gpus);
    const released: boolean[] = [];
    comfyui.load = async (model) => { gpus.loaded.set(model.id, { [model.id.endsWith("1") ? 1 : 0]: 20 * GIB }); };
    comfyui.unload = async (model, release) => {
      released.push(!!release);
      const g = model.id.endsWith("1") ? 1 : 0;
      if (release) gpus.loaded.delete(model.id);
      else gpus.loaded.set(model.id, { [g]: 3 * GIB });
    };
    const vllm = new FakeBackend(gpus);
    const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-sched-")));
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp: new FakeBackend(gpus), vllm, comfyui }, state, log: () => {}, quietMs: 50 });
    await scheduler.start([]);
    for (const g of [0, 1]) await scheduler.run(textModel(`recipe:h3@gpu${g}`, 16, { kind: "image", server: "comfyui", format: "safetensors", contextLength: null }), "image", async () => {}, g);
    const glm = textModel("glm", 166, { server: "vllm", format: "safetensors", contextLength: 32_768, kvPerToken: 2 * 64 * 8 * 128 });
    await scheduler.loadNow(glm);
    expect(released).toEqual([true, true]);
    expect(vllm.placements.get("glm")).toMatchObject({ gpus: [0, 1] });
  });

  it("unloads idle recipes and plans again before calling an image model too big, as ComfyUI may hold more than they count", async () => {
    const gpus = new FakeGpus([24]);
    const comfyui = new FakeBackend(gpus);
    // Stopping ComfyUI (its last recipe unloaded) gives back all it held, a job it ran on after the host gave up included.
    comfyui.unload = async (model) => {
      comfyui.calls.push(`unload ${model.id}`);
      gpus.loaded.delete(model.id);
      gpus.loaded.delete("orphaned job");
    };
    const state = new StateFile(mkdtempSync(join(tmpdir(), "lyrica-sched-")));
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp: new FakeBackend(gpus), vllm: new FakeBackend(gpus), comfyui }, state, log: () => {}, quietMs: 50 });
    await scheduler.start([]);
    const recipe = (id: string, gb: number) => textModel(id, gb, { kind: "image", server: "comfyui", format: "safetensors", contextLength: null });
    // Its first job fails while ComfyUI is still loading parts, which go on taking memory after the host has given up.
    await scheduler.run(recipe("recipe:film", 15), "image", async () => {
      throw new Error("ComfyUI didn't answer.");
    }, 0).catch(() => {});
    gpus.loaded.set("orphaned job", { 0: 4 * GIB });
    await scheduler.run(recipe("recipe:turbo", 18.9), "image", async () => {}, 0);
    expect(comfyui.calls).toEqual(["load recipe:film@0", "unload recipe:film", "load recipe:turbo@0"]);
  });

  it("remeasures after a job that failed, so what the server kept can still be evicted", async () => {
    const { scheduler, state, gpus, llamacpp } = setup([24]);
    await scheduler.start([]);
    const chat = textModel("chat", 17);
    await scheduler.loadNow(chat);
    const initial = state.get().vram["chat@0~8192"]![0]!;
    // The job loads more, then breaks (a ComfyUI node that fails after loading its model).
    const failed = await scheduler.run(chat, "chat", async () => {
      gpus.loaded.get("chat")![0] = initial + 1.9 * GIB;
      throw new Error("a node failed");
    }).catch((e: Error) => e);
    expect((failed as Error).message).toBe("a node failed");
    expect(state.get().vram["chat@0~8192"]![0]).toBe(initial + 1.9 * GIB);
    const image = textModel("image", 21.2 / 1.1, { kind: "image", contextLength: 0 });
    await scheduler.run(image, "image", async () => {});
    expect(llamacpp.calls).toEqual(["load chat@0", "unload chat", "load image@0"]);
  });

  it("runs a model its measurement fits, though its estimate no longer would", async () => {
    const { scheduler, state } = setup([24]);
    await scheduler.start([]);
    const m = textModel("m", 10);
    await scheduler.loadNow(m);
    await scheduler.unloadNow("m");
    state.update((s) => {
      s.vram["m@0~8192"] = { 0: 4 * GIB };
    });
    await scheduler.setGpu(0, { ...scheduler.gpuSettings(0), keepFree: 13 * GIB });
    expect(scheduler.neverFits({ model: m })).toBeNull();
    await scheduler.run(m, "chat", async () => {});
  });

  it("sets aside a measurement over a GPU's room, so a load that took a whole card still fits", async () => {
    const { scheduler, state } = setup([24, 24]);
    await scheduler.start([]);
    const m = textModel("split", 30);
    await scheduler.loadNow(m);
    await scheduler.unloadNow("split");
    const key = Object.keys(state.get().vram).find((k) => k.startsWith("split@"))!;
    state.update((s) => {
      s.vram[key] = { 0: 26 * GIB, 1: 26 * GIB };
    });
    expect(scheduler.neverFits({ model: m })).toBeNull();
    await scheduler.run(m, "chat", async () => {});
  });

  it("explains a model too big for every way with the way that uses the most GPUs", async () => {
    const { scheduler } = setup([24, 24]);
    await scheduler.start([]);
    // About 63 GB alone on one GPU, about 32 GB each split over both: the split is the one worth explaining.
    expect(scheduler.neverFits({ model: textModel("huge", 60) })).toMatch(/needs about 3\d\.\d GB on GPU \d/);
  });

  it("keeps the larger first-use measurement across reloads without counting growth twice", async () => {
    const { scheduler, state, gpus } = setup();
    await scheduler.start([]);
    const m = textModel("m", 10);
    await scheduler.loadNow(m);
    const initial = state.get().vram["m@0~8192"]![0]!;
    const serve = () => scheduler.run(m, "chat", async () => {
      gpus.loaded.get("m")![0] = initial + GIB;
    });
    await serve();
    await scheduler.unloadNow("m");
    await scheduler.loadNow(m);
    await serve();
    expect(state.get().vram["m@0~8192"]![0]).toBe(initial + GIB);
  });

  it("does not attribute another model's request growth to the first model", async () => {
    const { scheduler, state, gpus } = setup();
    await scheduler.start([]);
    const a = textModel("a", 4);
    const b = textModel("b", 4);
    await scheduler.loadNow(a);
    await scheduler.loadNow(b);
    const initial = state.get().vram["a@0~8192"]![0]!;
    await scheduler.run(a, "chat", async () => {
      await scheduler.run(b, "chat", async () => {
        gpus.loaded.get("b")![0]! += GIB;
      });
    });
    expect(state.get().vram["a@0~8192"]![0]).toBe(initial);
  });

  it("reports the context a loaded model runs with, not one saved for its next load", async () => {
    const { scheduler } = setup();
    await scheduler.start([]);
    const m = textModel("m", 4, { contextLength: 131072 });
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 16384 });
    await scheduler.loadNow(m);
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 65536 });
    expect(scheduler.contextFor(m)).toBe(16384);
    await scheduler.reload(m);
    expect(scheduler.contextFor(m)).toBe(65536);
  });

  it("measures again after a model's settings change", async () => {
    const { scheduler, state } = setup([24]);
    await scheduler.start([]);
    const m = textModel("m", 10);
    await scheduler.loadNow(m);
    // With no context saved, the measurement names the automatic one.
    expect(state.get().vram["m@0~8192"]).toBeDefined();
    scheduler.saveSettings(m, { placement: { mode: "auto" }, contextLength: 16384 });
    expect(Object.keys(state.get().vram)).toEqual([]);
  });

  it("measures again when the automatic context moves, and sizes it around a pinned model", async () => {
    const { scheduler, state } = setup([24]);
    await scheduler.start([]);
    // 256 KB of f16 KV cache a token: 1 GB per 4096 tokens.
    const chat = textModel("chat", 4, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
    const contexts = () => Object.keys(state.get().vram).map((k) => Number(k.split("~")[1])).sort((a, b) => b - a);
    await scheduler.loadNow(chat);
    await scheduler.unloadNow("chat");
    // Keeping 4 GB free moves the automatic context, so it is measured again under its own name.
    await scheduler.setGpu(0, { ...scheduler.gpuSettings(0), keepFree: 4 * 1024 ** 3 });
    await scheduler.loadNow(chat);
    await scheduler.unloadNow("chat");
    // A pinned model is never unloaded, so the automatic context leaves room for it, and both load.
    await scheduler.pin(textModel("pinned", 8, { contextLength: 4096 }), true);
    await scheduler.loadNow(chat);
    expect([scheduler.placement("pinned")?.state, scheduler.placement("chat")?.state]).toEqual(["loaded", "loaded"]);
    const [alone, keepFree, besidePin] = contexts().filter((c) => c > 4096);
    expect(alone).toBeGreaterThan(keepFree!);
    expect(keepFree).toBeGreaterThan(besidePin!);
  });

  it("sizes the automatic context around a loaded embedding model, so the two don't swap on every turn", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    const chat = textModel("chat", 4, { contextLength: 131072, kvPerToken: 2 * 64 * 8 * 128 });
    const embed = textModel("embed", 2, { kind: "embedding", contextLength: 4096 });
    // Alone, the chat model's context fills the GPU.
    await scheduler.loadNow(chat);
    const alone = scheduler.served(chat).contextLength!;
    // The embedding model needs room, so the chat model goes once; loaded again, it leaves the embedding model its room.
    await scheduler.loadNow(embed);
    await scheduler.loadNow(chat);
    expect([scheduler.placement("embed")?.state, scheduler.placement("chat")?.state]).toEqual(["loaded", "loaded"]);
    expect(scheduler.served(chat).contextLength!).toBeLessThan(alone);
  });

  it("never unloads a chat model for a reranker's request, only for the operator's own load", async () => {
    const { scheduler, llamacpp } = setup([24]);
    await scheduler.start([]);
    const chat = textModel("chat", 20);
    const judge = textModel("judge", 5, { kind: "rerank", contextLength: 8192 });
    await scheduler.loadNow(chat);
    // Recall would ask on every turn: the request is refused, the chat model stays, and Lyrica goes on without it.
    await expect(scheduler.run(judge, "chat", async () => {})).rejects.toMatchObject({ status: 503, code: "model_unavailable" });
    expect(llamacpp.calls).toEqual(["load chat@0"]);
    // Load or Pin is the operator's choice, and a loaded reranker then answers requests.
    await scheduler.loadNow(judge);
    await scheduler.run(judge, "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load chat@0", "unload chat", "load judge@0"]);
  });

  it("on Auto, uses a GPU with room before unloading anything from a bigger one", async () => {
    const { scheduler, llamacpp } = setup([48, 24]);
    await scheduler.start([]);
    await scheduler.loadNow(textModel("big", 40));
    await scheduler.run(textModel("small", 8), "chat", async () => {});
    expect(llamacpp.calls).toEqual(["load big@0", "load small@1"]);
  });

  it("runs two vLLM models side by side on one GPU, within their memory shares", async () => {
    const { scheduler, vllm, state } = setup([80, 24]);
    await scheduler.start([]);
    const models = ["a", "b", "c"].map((id) => textModel(id, 10, { server: "vllm", format: "safetensors" }));
    for (const m of models) scheduler.saveSettings(m, { placement: { mode: "gpus", gpus: [0] }, memoryShare: 0.4 });
    await scheduler.loadNow(models[0]!);
    await scheduler.loadNow(models[1]!);
    expect(vllm.calls).toEqual(["load a@0", "load b@0"]);
    expect(vllm.placements.get("b")!.share).toBe(0.4);
    // A third doesn't fit beside them: the least recently used goes.
    await scheduler.loadNow(models[2]!);
    expect(vllm.calls).toEqual(["load a@0", "load b@0", "unload a", "load c@0"]);
    void state;
  });

  it("splits a model too big for one GPU over two, only when both have room, and frees both", async () => {
    const { scheduler, gpus, llamacpp } = setup([24, 24]);
    await scheduler.start([]);
    const small = textModel("small", 10);
    scheduler.saveSettings(small, { placement: { mode: "gpus", gpus: [1] } });
    const holder = hold(scheduler, small);
    await holder.started;
    const big = textModel("big", 30);
    let ran = false;
    const split = scheduler.run(big, "chat", async () => void (ran = true));
    await new Promise((r) => setTimeout(r, 30));
    // GPU 0 has room but GPU 1 doesn't while the small model is busy: it waits for both.
    expect(ran).toBe(false);
    expect(gpus.on("big")).toEqual([]);
    holder.release();
    await split;
    expect(gpus.on("big")).toEqual([0, 1]);
    // Split by what each has free once the small model is gone, in whole GiB: the same on both.
    expect(llamacpp.placements.get("big")!.split).toEqual([22, 22]);
    expect(llamacpp.calls).toEqual(["load small@1", "unload small", "load big@0+1"]);
    await scheduler.unloadNow("big");
    expect(gpus.on("big")).toEqual([]);
  });

  it("refuses a model that needs remote code", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    const err = await scheduler.run(textModel("x", 1, { server: "vllm", remoteCode: true }), "chat", async () => {}).catch((e) => e);
    expect(err.code).toBe("refused");
  });
});

describe("pause", () => {
  it("finishes the current job, unloads everything, and refuses work", async () => {
    const { scheduler, gpus } = setup([24]);
    await scheduler.start([]);
    const holder = hold(scheduler, textModel("a", 4));
    await holder.started;
    const queued = scheduler.run(textModel("b", 30), "chat", async () => {}).catch((e) => e);
    await scheduler.pause();
    expect(scheduler.runState).toBe("pausing");
    expect((await queued).code).toBe("paused");
    expect((await scheduler.run(textModel("c", 1), "chat", async () => {}).catch((e) => e)).code).toBe("paused");
    expect(gpus.loaded.size).toBe(1);
    holder.release();
    await until(() => scheduler.runState === "paused");
    expect(gpus.loaded.size).toBe(0);
    expect(scheduler.problems).toEqual([]);
  });

  it("survives a restart, and resume loads the pinned models again", async () => {
    const first = setup([24]);
    await first.scheduler.start([]);
    const pinned = textModel("pinned", 2);
    await first.scheduler.pin(pinned, true);
    await first.scheduler.pause();
    await until(() => first.scheduler.runState === "paused");

    const again = setup([24], { dir: first.dir });
    await again.scheduler.start([pinned]);
    expect(again.scheduler.runState).toBe("paused");
    expect(again.gpus.loaded.size).toBe(0);
    expect((await again.scheduler.run(pinned, "chat", async () => {}).catch((e) => e)).code).toBe("paused");
    await again.scheduler.resume([pinned]);
    await new Promise((r) => setTimeout(r, 20));
    expect(again.scheduler.runState).toBe("running");
    expect([...again.gpus.loaded.keys()]).toEqual(["pinned"]);
  });

  it("holds requests while it starts, until the old servers' memory is known, and refuses them when it was paused", async () => {
    const starting = (dir?: string) => {
      const x = setup([24], { quietMs: 20, dir });
      x.gpus.loaded.set("old", { 0: 18 * GIB });
      x.llamacpp.reset = async () => {};
      x.vllm.reset = async () => {
        await new Promise((r) => setTimeout(r, 50));
        x.gpus.loaded.delete("old");
      };
      return { ...x, started: x.scheduler.start([]) };
    };
    const a = starting();
    expect(await a.scheduler.run(textModel("m", 12), "chat", async () => "ran")).toBe("ran");
    await a.started;
    await a.scheduler.pause();
    await until(() => a.scheduler.runState === "paused");

    const b = starting(a.dir);
    await expect(b.scheduler.run(textModel("m", 12), "chat", async () => "ran")).rejects.toMatchObject({ code: "paused" });
    await b.started;
    expect(b.gpus.loaded.size).toBe(0);
  });

  it("lets a load in progress finish, then unloads it: paused means nothing in VRAM", async () => {
    const { scheduler, gpus, llamacpp } = setup([24]);
    await scheduler.start([]);
    llamacpp.loadMs = 100;
    const loading = scheduler.run(textModel("slow", 4), "chat", async () => {}).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    await scheduler.pause();
    await until(() => scheduler.runState === "paused");
    await loading;
    expect(gpus.loaded.size).toBe(0);
  });

  it("says so when pausing couldn't free a GPU", async () => {
    const { scheduler, llamacpp } = setup([24]);
    await scheduler.start([]);
    await scheduler.loadNow(textModel("stuck", 4));
    llamacpp.unload = async () => {
      throw new Error("no");
    };
    llamacpp.reset = async () => {
      throw new Error("llama.cpp couldn't unload 1 model.");
    };
    await scheduler.pause();
    await until(() => scheduler.runState === "paused");
    expect(scheduler.problems).toEqual(["GPU 0: couldn't unload stuck; it may still hold memory.", "llamacpp: llama.cpp couldn't unload 1 model."]);
  });

  it("answers Resume and Restart once running, before the pins are loaded, and a pause then still unloads them", async () => {
    const { scheduler, gpus, llamacpp } = setup([24]);
    await scheduler.start([]);
    const pinned = textModel("pinned", 2);
    await scheduler.pin(pinned, true);
    for (const back of ["resume", "restart"] as const) {
      if (back === "resume") {
        await scheduler.pause();
        await until(() => scheduler.runState === "paused");
      }
      llamacpp.loadMs = 150;
      const asked = Date.now();
      await scheduler[back]([pinned]);
      expect(Date.now() - asked).toBeLessThan(140);
      expect(scheduler.runState).toBe("running");
      expect(scheduler.placement("pinned")?.state).not.toBe("loaded");
      await until(() => scheduler.placement("pinned")?.state === "loaded");
    }
    void scheduler.restart([pinned]);
    await scheduler.pause();
    await until(() => scheduler.runState === "paused");
    expect(gpus.loaded.size).toBe(0);
  });

  it("ends paused when Pause is the last thing asked for, whatever is still queued", async () => {
    const { scheduler, state } = setup();
    const busy = hold(scheduler, textModel("m", 10));
    await busy.started;
    await scheduler.pause();
    const resumed = scheduler.resume([]);
    await scheduler.pause();
    busy.release();
    await resumed;
    expect(scheduler.runState).toBe("paused");
    expect(state.get().paused).toBe(true);
  });

  it("runs a pause and a quick resume one after the other", async () => {
    const { scheduler, gpus } = setup([24]);
    await scheduler.start([]);
    const pinned = textModel("pinned", 2);
    await scheduler.pin(pinned, true);
    await scheduler.pause();
    await scheduler.resume([pinned]);
    await until(() => gpus.loaded.has("pinned"));
    expect(scheduler.runState).toBe("running");
  });
});

describe("pause during a restart", () => {
  it("wins: the host ends paused with nothing loaded", async () => {
    const { scheduler, gpus, llamacpp } = setup([24]);
    await scheduler.start([]);
    const pinned = textModel("pinned", 2);
    await scheduler.pin(pinned, true);
    llamacpp.loadMs = 50;
    const restarting = scheduler.restart([pinned]);
    await scheduler.pause();
    await restarting;
    await until(() => scheduler.runState === "paused");
    await new Promise((r) => setTimeout(r, 100));
    expect(scheduler.runState).toBe("paused");
    expect(gpus.loaded.size).toBe(0);
    expect((await scheduler.run(pinned, "chat", async () => {}).catch((e) => e)).code).toBe("paused");
  });
});

describe("requests", () => {
  it("drops a queued request whose client has gone, without loading its model", async () => {
    const { scheduler, llamacpp } = setup([24]);
    await scheduler.start([]);
    const holder = hold(scheduler, textModel("big", 15));
    await holder.started;
    const abort = new AbortController();
    const gone = scheduler.run(textModel("other", 10), "chat", async () => {}, undefined, abort.signal).catch((e) => e);
    abort.abort();
    expect((await gone).code).toBe("cancelled");
    holder.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(llamacpp.calls).not.toContain("load other@0");
  });

  it("refuses a vLLM model too big for its GPU", async () => {
    const { scheduler } = setup([24]);
    await scheduler.start([]);
    const err = await scheduler.run(textModel("huge", 30, { server: "vllm" }), "chat", async () => {}).catch((e) => e);
    expect(err.code).toBe("too_big");
  });

  it("puts nothing on a GPU that is left out or doesn't allow the server", async () => {
    const { scheduler, gpus } = setup([24, 24]);
    await scheduler.start([]);
    await scheduler.setGpu(0, { servers: ["llamacpp"], keepFree: GIB / 2, excluded: true });
    await scheduler.setGpu(1, { servers: ["images"], keepFree: GIB / 2, excluded: false });
    const err = await scheduler.run(textModel("m", 4), "chat", async () => {}).catch((e) => e);
    expect(err.message).toBe("No GPU allows llama.cpp for this model.");
    await scheduler.setGpu(1, { servers: ["llamacpp"], keepFree: GIB / 2, excluded: false });
    await scheduler.loadNow(textModel("m", 4));
    expect(gpus.on("m")).toEqual([1]);
  });

  it("leaves an integrated GPU out beside a discrete one, until it's included", async () => {
    const { scheduler, gpus } = setup([16, 32]);
    gpus.gpus[1]!.integrated = true;
    await scheduler.start([]);
    expect(scheduler.gpuSettings(1).excluded).toBe(true);
    expect(scheduler.gpuSettings(0).excluded).toBe(false);
    // 20 GB fits only on the integrated GPU, which is left out.
    expect((await scheduler.run(textModel("big", 20), "chat", async () => {}).catch((e) => e)).code).toBe("too_big");
    await scheduler.setGpu(1, { servers: ["llamacpp"], keepFree: GIB / 2, excluded: false });
    await scheduler.loadNow(textModel("big", 20));
    expect(gpus.on("big")).toEqual([1]);
  });

  it("on ROCm, plans an integrated GPU's shared memory only for llama.cpp with unified memory", async () => {
    // A 780M alone: a 2 GB carve-out and 30 GB of shared memory.
    const { scheduler, gpus } = setup([32], { gpuBackend: "rocm", sharedMemory: ["llamacpp"] });
    Object.assign(gpus.gpus[0]!, { integrated: true, used: 0, carveOut: { total: 2 * GIB, used: 0 } });
    await scheduler.start([]);
    expect(scheduler.gpuSettings(0).servers).toEqual(["llamacpp"]);
    await scheduler.loadNow(textModel("m", 10));
    expect(gpus.on("m")).toEqual([0]);
    // vLLM, allowed by hand, sees the carve-out only.
    await scheduler.setGpu(0, { servers: ["llamacpp", "vllm"], keepFree: GIB / 2, excluded: false });
    const err = await scheduler.run(textModel("v", 4, { server: "vllm", format: "safetensors" }), "chat", async () => {}).catch((e) => e);
    expect(err.code).toBe("too_big");
    expect(scheduler.gpusFor("vllm")[0]!.total).toBe(2 * GIB);
    // Without unified memory, llama.cpp sees the carve-out only too.
    const plain = setup([32], { gpuBackend: "rocm" });
    Object.assign(plain.gpus.gpus[0]!, { integrated: true, used: 0, carveOut: { total: 2 * GIB, used: 0 } });
    await plain.scheduler.start([]);
    expect((await plain.scheduler.run(textModel("m", 10), "chat", async () => {}).catch((e) => e)).code).toBe("too_big");
  });

  it("never puts vLLM on a CMP 100-210, whose sm_70 its PyTorch has no kernels for", async () => {
    const { scheduler, gpus } = setup([16, 24]);
    gpus.gpus[0]!.pciId = "10de:1df4";
    await scheduler.start([]);
    expect(scheduler.gpuSettings(0).servers).toEqual(["llamacpp", "images", "speech"]);
    // Not even when allowed by hand.
    await scheduler.setGpu(0, { servers: ["llamacpp", "vllm", "images", "speech"], keepFree: GIB / 2, excluded: false });
    expect(scheduler.gpuSettings(0).servers).toEqual(["llamacpp", "images", "speech"]);
    expect(scheduler.gpuSettings(1).servers).toContain("vllm");
    // Its other PCI ID too.
    const other = setup([16]);
    other.gpus.gpus[0]!.pciId = "10de:1d84";
    await other.scheduler.start([]);
    expect(other.scheduler.gpuSettings(0).servers).not.toContain("vllm");
    const v = textModel("v", 4, { server: "vllm", format: "safetensors" });
    await scheduler.loadNow(v);
    expect(gpus.on("v")).toEqual([1]);
    // With the other GPU closed to it, the reason names the card.
    await scheduler.setGpu(1, { servers: ["llamacpp"], keepFree: GIB / 2, excluded: false });
    const err = await scheduler.run(textModel("w", 4, { server: "vllm", format: "safetensors" }), "chat", async () => {}).catch((e) => e);
    expect(err.message).toBe("vLLM needs a GPU of compute capability 7.5 or newer, and no other GPU here allows it.");
  });

  it("keeps each server off GPUs older than its image's kernels, and sizes the context without them", async () => {
    // A Pascal card (6.1) beside a Blackwell one (12.0).
    const minCompute = { llamacpp: 5.0, vllm: 7.5, images: 7.5, speech: 7.5 };
    const { scheduler, gpus } = setup([24, 24], { computeCap: (i) => (i === 0 ? 6.1 : 12.0), minCompute });
    gpus.gpus.forEach((g) => (g.used = 0));
    await scheduler.start([]);
    expect(scheduler.gpuSettings(0).servers).toEqual(["llamacpp"]);
    expect(scheduler.gpuSettings(1).servers).toEqual(["llamacpp", "vllm", "images", "speech"]);
    // llama.cpp spreads over both, so its context counts the old card's memory; vLLM's counts the new card's alone.
    const kv = 2 * 64 * 8 * 128;
    const llama = textModel("l", 20, { contextLength: 131072, kvPerToken: kv });
    const v = textModel("v", 20, { server: "vllm", format: "safetensors", contextLength: 131072, kvPerToken: kv });
    expect(scheduler.served(llama).contextLength!).toBeGreaterThan(65536);
    expect(scheduler.served(v).contextLength!).toBeLessThan(32768);
  });

  it("keeps Headless Koharu off a GPU older than 7.5 even where images may run there (a CMP beside sd.cpp)", async () => {
    // Images allowed on 7.0 (sd.cpp's CMP build); Koharu's libtorch needs 7.5.
    const minCompute = { llamacpp: 5.0, vllm: 7.5, images: 7.0, speech: 7.5 };
    const k = textModel("koharu", 2, { server: "koharu", format: "safetensors" });
    const old = setup([16], { computeCap: () => 7.0, minCompute });
    await old.scheduler.start([]);
    expect(old.scheduler.gpuSettings(0).servers).toContain("images");
    expect(old.scheduler.neverFits({ model: k })).toBe("Headless Koharu needs a GPU of compute capability 7.5 or newer, and none here is.");
    const mixed = setup([16, 24], { computeCap: (i) => (i === 0 ? 7.0 : 8.6), minCompute });
    await mixed.scheduler.start([]);
    expect(mixed.scheduler.neverFits({ model: k })).toBeNull();
  });

  it("on a Vulkan host, offers llama.cpp only", async () => {
    const { scheduler } = setup([24], { servers: ["llamacpp"] });
    await scheduler.start([]);
    expect(scheduler.gpuSettings(0).servers).toEqual(["llamacpp"]);
    const err = await scheduler.run(textModel("v", 4, { server: "vllm", format: "safetensors" }), "chat", async () => {}).catch((e) => e);
    expect(err.message).toBe("No GPU allows vLLM for this model.");
    await scheduler.loadNow(textModel("m", 4));
  });
});

