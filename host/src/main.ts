// host-api's entry point, run in its container.
import { foldersFromEnv } from "./folders.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diskReads } from "./disk.ts";
import { LlamaCpp, Vllm } from "./backends.ts";
import { Comfy, ComfyGpus } from "./comfy.ts";
import { Downloads } from "./downloads.ts";
import { Images } from "./images.ts";
import { RecipeBook } from "./recipes.ts";
import { loadStarters, STARTERS_DIR } from "./starters.ts";
import { loadTemplates } from "./templates.ts";
import { Workflows } from "./workflows.ts";
import { amdMonitor, isCmp, noGpus, nvidiaComputeCaps, nvidiaMonitor } from "./gpus.ts";
import { stdoutLog } from "./log.ts";
import { Runtime } from "./runtime.ts";
import { enginesFromEnv, serversOf } from "./engines.ts";
import { MODEL_COMPUTE, Scheduler } from "./scheduler.ts";
import { SdCpp } from "./sdcpp.ts";
import { WhisperCpp } from "./whispercpp.ts";
import { Speech } from "./speech.ts";
import { Koharu } from "./koharu.ts";
import { Host } from "./server.ts";

/** Docker's gateway on our default route: where the published loopback port arrives from. */
function defaultGateway(): string[] {
  for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
    const [, dest, gw] = line.trim().split(/\s+/);
    if (dest === "00000000" && gw) return [Buffer.from(gw, "hex").reverse().join(".")];
  }
  return [];
}

const env = process.env;
const name = env.HOST_NAME || "lyrica-host";
const modelsDir = env.MODELS_DIR || "/models";
// Every models folder, read as one (folders.ts): the main one, then install.sh's --models-extra.
const folders = foldersFromEnv(env);
const modelAt = (id: string) => folders.resolve(id);
const serving = env.SERVING_DIR || "/serving";
const vendor = env.GPU_VENDOR || "none";
// How the model servers reach the GPUs: CUDA, ROCm, or Vulkan (llama.cpp only,
// for AMD GPUs that ROCm doesn't support).
const backend = vendor === "nvidia" ? "cuda" : vendor === "amd" ? (env.GPU_BACKEND === "vulkan" ? "vulkan" : "rocm") : null;

// The engines install.sh was asked for that this machine can run.
const engines = enginesFromEnv(env.ENGINES);

const host = new Host({
  dataDir: env.DATA_DIR || "/data",
  name,
  version: env.HOST_VERSION || "dev",
  commit: env.HOST_COMMIT || undefined,
  updateDir: env.UPDATE_DIR || "/update",
  names: [name, ...(env.HOST_NAMES ?? "").split(",")].map((n) => n.trim()).filter(Boolean),
  tailnetName: env.TAILNET_NAME || undefined,
  localPeers: env.LOCAL_PEERS ? env.LOCAL_PEERS.split(",") : defaultGateway(),
  apiLanPort: Number(env.API_LAN_PORT || 7237),
  modelsDir,
  modelsHostPath: env.MODELS_HOST_PATH || modelsDir,
  folders,
  log: stdoutLog,
});

// A ComfyUI per image GPU (COMFY_GPU, one or a list such as 0,1), each on the next port up (host/comfyui/gate.py).
const comfyGpus = [...new Set((env.COMFY_GPU || "0").split(",").map((g) => Number(g.trim())).filter((g) => Number.isInteger(g) && g >= 0))];
const comfyUrl = new URL(env.COMFYUI_URL || "http://comfyui:8188");
const comfyStatus = env.COMFYUI_STATUS || "/comfyui-status";
const comfy = new ComfyGpus(new Map((comfyGpus.length ? comfyGpus : [0]).map((gpu, place) => {
  const url = new URL(comfyUrl);
  url.port = String(Number(comfyUrl.port || 80) + place);
  const base = url.toString().replace(/\/$/, "");
  return [gpu, new Comfy(base, undefined, undefined, { state: join(serving, `comfyui-${gpu}.json`), status: join(comfyStatus, `comfyui-${gpu}.json`) })];
})));
const nvidiaGpus = vendor === "nvidia" ? await nvidiaMonitor.read().catch(() => []) : [];
// On a CMP 100-210, install.sh adds stable-diffusion.cpp, which makes the images in ComfyUI's place.
const sdcpp = env.SDCPP_URL
  ? new SdCpp(env.SDCPP_URL, { serving, status: env.SDCPP_STATUS || "/sdcpp-status/sdcpp.json" }, nvidiaGpus.find((g) => g.index === (comfyGpus[0] ?? 0))?.total ?? 0)
  : null;
// whisper.cpp, for dictation: also on a CMP 100-210, where vLLM can't run.
const whispercpp = env.WHISPER_URL ? new WhisperCpp(env.WHISPER_URL, { serving, status: env.WHISPER_STATUS || "/whisper-status/whisper.json", models: modelAt }) : null;
const cmpGpus = new Set(nvidiaGpus.filter((g) => isCmp(g.pciId)).map((g) => g.index));
const computeCaps = vendor === "nvidia" ? await nvidiaComputeCaps() : new Map<number, number>();
// nvidia-smi can fail while the machine starts: ask again until it answers, so a V100 isn't taken for a card Strata can't use.
if (vendor === "nvidia" && !computeCaps.size) {
  const again = setInterval(async () => {
    for (const [index, cap] of await nvidiaComputeCaps()) computeCaps.set(index, cap);
    if (computeCaps.size) clearInterval(again);
  }, 60_000);
  again.unref();
}
// The oldest compute capability each server's image has kernels for. llama.cpp's CUDA 12.8 image builds
// 5.0 and up (its ggml-cuda CMakeLists; on a CMP, install.sh builds it for this host's cards). vLLM v0.32.0
// builds 7.5 and up (torch_cuda_arch_list), as does ComfyUI's CUDA 13.0 PyTorch, CUDA 13 having dropped
// older cards; stable-diffusion.cpp in its place is built for the CMP (70-real). The speech server's cuDNN 9.27
// supports 7.5 and up (cuDNN's support matrix); beside a CMP, or where no card is
// newer than Volta, install.sh takes the image with one that has Volta's (engines.sh, volta_speech). The capabilities can come late.
// Headless Koharu's libtorch (CUDA 13.2) runs on 7.5 and up (MODEL_COMPUTE): with no such card, or without
// the engine, host-api neither lists it nor its starter.
const koharuHere = engines.has("koharu") && (!computeCaps.size || [...computeCaps.values()].some((c) => c >= MODEL_COMPUTE.koharu!));
const minCompute = { llamacpp: 5.0, vllm: 7.5, images: sdcpp ? 7.0 : 7.5, get speech() { return cmpGpus.size || (computeCaps.size && ![...computeCaps.values()].some((c) => c >= 7.5)) ? 7.0 : 7.5; } };
const gpuMonitor = vendor === "nvidia" ? nvidiaMonitor : vendor === "amd" ? amdMonitor("/sys", { order: backend === "vulkan" ? "pci" : "kfd" }) : noGpus;
const scheduler = new Scheduler({
  // Without the models folder's own device, loads show no progress, and the log says why at start.
  disk: diskReads(folders.list.map((f) => f.dir), undefined, (reason) => stdoutLog("no load progress", { reason })) ?? undefined,
  monitor: gpuMonitor,
  gpuBackend: backend,
  ...(vendor === "nvidia" ? { computeCap: (i: number) => computeCaps.get(i), minCompute } : {}),
  installed: engines,
  offers: (id) => host.engineChoice.offers(id),
  servers: serversOf(engines),
  // The speech server runs on an NVIDIA GPU, and on the CPU anywhere else
  // (its ONNX runtime has no ROCm or Vulkan build).
  cpuServers: backend !== "cuda" && engines.has("kokoro") ? ["speech"] : [],
  // llama.cpp can use an integrated GPU's shared memory on Vulkan, or on ROCm
  // when install.sh turned on unified memory (an APU without a discrete GPU).
  sharedMemory: backend === "vulkan" || (backend === "rocm" && env.LLAMA_UNIFIED_MEMORY === "1") ? ["llamacpp"] : [],
  backends: {
    llamacpp: new LlamaCpp({ url: env.LLAMACPP_URL || "http://llamacpp:8080", serving, models: modelAt, device: (i) => `${backend === "vulkan" ? "Vulkan" : backend === "rocm" ? "ROCm" : "CUDA"}${i}`, cmp: (i) => cmpGpus.has(i), log: stdoutLog, gpus: () => gpuMonitor.read() }),
    vllm: new Vllm({ url: env.VLLM_URL || "http://vllm:{port}", serving, models: modelAt, allowance: () => host.state.get().systemRam }),
    // DeepSeek V4.1 Flash's GGUFs, on the engine maya (compose.maya.yaml). A first start builds the
    // model's pack (about a minute) and reads its experts into the GPUs and RAM, so it gets an hour.
    ...(engines.has("maya") ? { maya: new Vllm({ url: env.MAYA_URL || "http://maya:{port}", serving, models: modelAt, engine: "maya", loadTimeoutMs: 60 * 60_000 }) } : {}),
    // Muse Glimmer on a V100-class card (compose.strata.yaml).
    ...(engines.has("strata") ? { strata: new Vllm({ url: env.STRATA_URL || "http://strata:{port}", serving, models: modelAt, engine: "strata" }) } : {}),
    ...(sdcpp || engines.has("comfyui") ? { comfyui: sdcpp ?? comfy } : {}),
    // Qwen3-TTS voices: their own server, on NVIDIA GPUs only (compose.nvidia.yaml).
    speech: new Speech({ ...(engines.has("kokoro") ? { url: env.SPEECH_URL || "http://speech:8000" } : {}), ...(engines.has("qwen-tts") ? { qwenUrl: env.SPEECH_QWEN_URL || "http://speech-qwen:8000" } : {}), models: modelAt }),
    ...(whispercpp ? { whispercpp } : {}),
    // Headless Koharu (host/koharu/): NVIDIA GPUs only, its libtorch being a CUDA build (compose.nvidia.yaml).
    ...(koharuHere ? { koharu: new Koharu({ url: env.KOHARU_URL || "http://koharu:8090" }) } : {}),
  },
  state: host.state,
  log: stdoutLog,
});
host.runtime = new Runtime({ scheduler, modelsDir, folders, state: host.state, log: stdoutLog });

host.downloads = new Downloads({ url: env.FETCH_URL || "http://fetch:7300", runtime: host.runtime, log: stdoutLog, updates: host.updates });
const dataDir = env.DATA_DIR || "/data";
const templates = loadTemplates(new URL("../workflows/", import.meta.url).pathname);
// Custom workflows join the built-in templates (host/src/workflows.ts); each ComfyUI start refreshes the node list they're checked against.
const workflows = new Workflows(dataDir, templates);
for (const c of comfy.byGpu.values()) c.onNodes = (info) => workflows.saveNodes(info);
const book = new RecipeBook(dataDir, templates, loadStarters(STARTERS_DIR + "image/", templates));
host.images = new Images({ book, workflows, runtime: host.runtime, comfy, sdcpp, downloads: host.downloads, modelsDir, serving, log: stdoutLog, koharu: koharuHere, installed: !!sdcpp || engines.has("comfyui"), installable: (id) => host.installable.has(id) });
host.runtime.afterScan = (parts) => host.images!.publish(parts);
await host.downloads.start();
await host.runtime.start(() => host.listen(Number(env.TLS_PORT || 7443), Number(env.LOCAL_PORT || 7080), "0.0.0.0", Number(env.API_PORT || 7444)));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void host.close().then(() => process.exit(0)));
