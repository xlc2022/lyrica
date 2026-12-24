import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { LlamaCpp, Vllm } from "../src/backends.ts";
import { ggufBytes } from "../src/gguf.ts";
import { TEXT_STARTERS } from "../src/text-starters.ts";
import { defaultGpu, usesMtp, validate } from "../src/placement.ts";
import { Runtime } from "../src/runtime.ts";
import { Scheduler } from "../src/scheduler.ts";
import { FakeBackend, FakeGpus, fakeLlamaRouter } from "./fakes.ts";
import { quietLog, startHost } from "./helpers.ts";
import { Folders, MARKER, foldersFromEnv } from "../src/folders.ts";

/** A main folder and two extras at <root>/extra/1 and /2, as install.sh mounts them; the second's drive isn't mounted. */
function drives() {
  const root = mkdtempSync(join(tmpdir(), "lyrica-folders-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const main = join(root, "main");
  for (const d of [main, join(root, "extra", "1", "lyrica"), join(root, "extra", "2")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "extra", "1", "lyrica", MARKER), "/mnt/nvme2/models\n");
  const folders = foldersFromEnv({ MODELS_DIR: main, MODELS_HOST_PATH: "/srv/models", MODELS_EXTRA: "nvme2=/mnt/nvme2/models:nvme3=/mnt/nvme3/models" }, join(root, "extra"));
  const put = (dir: string, path: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), path);
  };
  return { root, main, folders, put };
}

it("reads the folders from .env's settings in order, the main one first", () => {
  const { folders, root } = drives();
  expect(folders.list.map((f) => [f.name, f.dir, f.hostPath])).toEqual([
    ["Main", join(root, "main"), "/srv/models"],
    ["nvme2", join(root, "extra", "1"), "/mnt/nvme2/models"],
    ["nvme3", join(root, "extra", "2"), "/mnt/nvme3/models"],
  ]);
  expect(() => foldersFromEnv({ MODELS_EXTRA: "Bad=/x" })).toThrow("isn't name=/path");
  expect(foldersFromEnv({ MODELS_EXTRA: "a=/x", MODELS_EXTRA_SET_BY: "nixos" }).setBy).toBe("nixos");
});

it("resolves an ID in whichever folder holds it, first folder first, and never in a folder whose drive isn't mounted", () => {
  const { folders, root, main, put } = drives();
  put(join(root, "extra", "1"), "big/model.gguf");
  put(join(root, "extra", "2"), "gone/model.gguf");
  put(main, "both.gguf");
  put(join(root, "extra", "1"), "both.gguf");
  expect(folders.resolve("big/model.gguf")).toBe(join(root, "extra", "1", "big/model.gguf"));
  expect(folders.hostPath("big/model.gguf")).toBe("/mnt/nvme2/models/big/model.gguf");
  expect(folders.resolve("both.gguf")).toBe(join(main, "both.gguf"));
  // nvme3 has no marker: its empty mount point is not read, even with a file in it.
  expect(folders.readable.map((f) => f.name)).toEqual(["Main", "nvme2"]);
  expect(folders.resolve("gone/model.gguf")).toBe(join(main, "gone/model.gguf"));

  const objects = folders.scan((dir) => (dir === main ? [{ id: "both.gguf" }] : dir.endsWith("1") ? [{ id: "big/model.gguf" }, { id: "both.gguf" }] : [{ id: "gone/model.gguf" }]), (x) => x.id);
  expect(objects.items).toEqual([{ id: "both.gguf", folder: "Main" }, { id: "big/model.gguf", folder: "nvme2" }]);
  expect(objects.duplicates).toEqual([{ path: "both.gguf", folders: ["Main", "nvme2"] }]);
});

it("reports each folder's space, a drive that isn't mounted, and folders on one file system once in the total", () => {
  const { folders } = drives();
  const status = folders.status();
  expect(status.map((s) => s.name)).toEqual(["Main", "nvme2", "nvme3"]);
  expect(status[2]).toEqual({ name: "nvme3", path: "/mnt/nvme3/models", free: null, size: null, unmounted: true });
  // Main and nvme2 are on one test file system: one disk number, counted once.
  expect(status[0]!.disk).toBe(1);
  expect(status[1]!.disk).toBe(1);
  // Other processes write to the same disk between the two reads: near one folder's free space, far from twice it.
  expect(Math.abs(folders.totalFree()! - status[0]!.free!)).toBeLessThan(256 * 2 ** 20);
  expect(new Folders([{ name: "Main", dir: "/nonexistent-models", hostPath: "/x" }]).status()[0]).toMatchObject({ free: null });
});

it("uses the main folder by itself only where the brief says: free space, Koharu's files and the defaults", () => {
  // Any other use of modelsDir would read one folder and miss a model on another drive
  // (docs/briefs/models-folders.md, "One resolve"): an ID becomes a path only through Folders.resolve.
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const allowed = [
    /^main\.ts: (const modelsDir = |  modelsDir,$|  modelsHostPath: |host\.runtime = new Runtime\(|host\.images = new Images\()/,
    /^server\.ts: (  modelsDir: string;|    return this\.runtime\?\.folders \?\? |      const s = statfsSync\(this\.opts\.modelsDir\))/,
    /^runtime\.ts: (  constructor\(|    this\.folders = o\.folders \?\? )/,
    /^images\.ts: .*(private readonly modelsDir|modelsDir: string; serving|this\.modelsDir = o\.modelsDir|koharu)/i,
  ];
  const uses = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && f !== "folders.ts")
    .flatMap((f) => readFileSync(join(src, f), "utf8").split("\n").map((l) => `${f}: ${l}`))
    .filter((l) => /modelsDir/.test(l) && !/^\S+: \s*(\/\/|\*|\/\*\*)/.test(l));
  expect(uses.filter((l) => !allowed.some((a) => a.test(l)))).toEqual([]);
});

it("serves a model on an extra drive from there, under the same ID, and lists the duplicate", async () => {
  const { folders, root, main } = drives();
  const chat = (dir: string, id: string) => {
    mkdirSync(join(dir, id, ".."), { recursive: true });
    writeFileSync(join(dir, id), ggufBytes({ "general.architecture": "qwen3", "qwen3.context_length": 8192, "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": "{% if tools %}{% endif %}" }));
  };
  const extra = join(root, "extra", "1");
  chat(extra, "chat/Big-Q4_K_M.gguf");
  chat(main, "chat/Both-Q4_K_M.gguf");
  chat(extra, "chat/Both-Q4_K_M.gguf");
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const router = await fakeLlamaRouter("loaded", { serving });
  onTestFinished(() => void router.server.close());
  const h = await startHost({ modelsDir: main, folders });
  onTestFinished(() => h.host.close());
  const llamacpp = new LlamaCpp({ url: router.url, serving, models: (id) => folders.resolve(id), device: (i) => `CUDA${i}` });
  const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: (id) => folders.resolve(id) });
  const scheduler = new Scheduler({ monitor: new FakeGpus([24]), backends: { llamacpp, vllm }, state: h.host.state, log: quietLog });
  h.host.runtime = new Runtime({ scheduler, modelsDir: main, folders, state: h.host.state, log: quietLog });
  await h.host.runtime.start();

  const big = h.host.runtime.models.find((m) => m.id === "chat/Big-Q4_K_M.gguf")!;
  expect(h.host.runtime.describe(big)).toMatchObject({ id: "chat/Big-Q4_K_M.gguf", folder: "nvme2" });
  await scheduler.loadNow(big);
  expect(readFileSync(join(serving, "llamacpp.ini"), "utf8")).toContain(`[chat/Big-Q4_K_M.gguf]\nmodel = ${extra}/chat/Big-Q4_K_M.gguf\n`);

  const status = await h.host.status();
  expect(status.modelsFolders.map((f) => [f.name, f.unmounted ?? false])).toEqual([["Main", false], ["nvme2", false], ["nvme3", true]]);
  expect(status.duplicates).toEqual([{ path: "chat/Both-Q4_K_M.gguf", folders: ["Main", "nvme2"] }]);
  expect(h.host.runtime.models.filter((m) => m.id === "chat/Both-Q4_K_M.gguf").map((m) => h.host.runtime!.describe(m).folder)).toEqual(["Main"]);

  const pending = h.host.runtime.scan();
  rmSync(join(extra, "lyrica", MARKER));
  await pending;
  expect(h.host.runtime.duplicates).toEqual([]);
  expect(h.host.runtime.models.map((m) => m.id)).toEqual(["chat/Both-Q4_K_M.gguf"]);
});

it("pairs a vLLM assistant across drives only once its indexed shards are present and keeps an opt-out across rescans", async () => {
  const { folders, main, put } = drives();
  const extra = folders.list[1]!.dir;
  const starter = TEXT_STARTERS.find((s) => s.id === "muse-glimmer-1.5-30b-nvfp4")!;
  const model = starter.model, draft = starter.draft!.path;
  put(main, model + "/model.safetensors");
  writeFileSync(join(main, model, "config.json"), JSON.stringify({ architectures: ["MuseGlimmerForConditionalGeneration"], hidden_size: 6656, num_hidden_layers: 52 }));
  put(extra, draft + "/model.safetensors");
  writeFileSync(join(extra, draft, "config.json"), JSON.stringify({ architectures: ["DFlash2DraftModel"], hidden_size: 6656, dflash_config: { block_size: 16 } }));
  writeFileSync(join(extra, draft, "model.safetensors.index.json"), JSON.stringify({ weight_map: { a: "model.safetensors", b: "second.safetensors" } }));
  const h = await startHost({ modelsDir: main, folders });
  onTestFinished(() => h.host.close());
  const monitor = new FakeGpus([48]);
  const scheduler = new Scheduler({ monitor, backends: { llamacpp: new FakeBackend(monitor), vllm: new FakeBackend(monitor) }, state: h.host.state, log: quietLog });
  const runtime = new Runtime({ scheduler, modelsDir: main, folders, state: h.host.state, log: quietLog });
  h.host.runtime = runtime;
  const scan = async () => { await runtime.scan(); return runtime.models.find((m) => m.id === model)!; };
  const quant = starter.draft!.files!.find((f) => f.path === "hf_quant_config.json")!;
  expect((await scan()).missingDraftBytes).toBe(quant.size);
  put(extra, draft + "/" + quant.path);
  expect((await scan()).mtp).toBeUndefined();
  put(extra, draft + "/second.safetensors");
  const complete = await scan();
  expect(complete).toMatchObject({ mtp: draft, draftTokens: 15 });
  const gpus = await monitor.read();
  const saved = validate(complete, { placement: { mode: "auto" }, mtp: false }, gpus, defaultGpu);
  rmSync(join(extra, draft, "second.safetensors"));
  const partial = await scan();
  expect(partial.mtp).toBeUndefined();
  expect(() => validate(partial, { ...saved, mtp: true }, gpus, defaultGpu)).toThrow();
  const edited = validate(partial, { ...saved, contextLength: 8192 }, gpus, defaultGpu);
  put(extra, draft + "/second.safetensors");
  expect(usesMtp(await scan(), edited)).toBe(false);
});
