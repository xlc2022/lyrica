import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Comfy, ComfyGpus, imageSize, mp4Seconds, mp4Sound, mp4Video, samplingProgress, samplingTime } from "../src/comfy.ts";
import { clipPlan, Images, inputImage, recipeSize, videoValues } from "../src/images.ts";
import { ggufBytes } from "../src/gguf.ts";
import { scanParts, type Part } from "../src/parts.ts";
import { present, RecipeBook, type Recipe } from "../src/recipes.ts";
import { loadStarters } from "../src/starters.ts";
import { Runtime } from "../src/runtime.ts";
import { Scheduler } from "../src/scheduler.ts";
import { fill, loadTemplates } from "../src/templates.ts";
import { SdCpp, sdcppArgs, sdcppJob, sdcppUnused } from "../src/sdcpp.ts";
import { FakeBackend, FakeGpus, MP4, PNG, fakeComfy, fakeSdServer, safetensors } from "./fakes.ts";
import { call, lyrica, pair, startHost } from "./helpers.ts";

const host = new URL("..", import.meta.url).pathname;
const TEMPLATES = loadTemplates(new URL("../workflows/", import.meta.url).pathname);
const STARTERS = loadStarters(new URL("../starters/image/", import.meta.url).pathname);
const MARKER = "violet-anchovy-5531";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

// Headers that look like each kind of part.
const Z_DIFFUSION = safetensors({ "cap_embedder.0.weight": {}, "noise_refiner.0.attention.qkv.weight": {}, "layers.0.attention.qkv.weight": {} });
const QWEN3 = safetensors({ "model.layers.0.self_attn.q_proj.weight": {}, "model.layers.0.self_attn.q_norm.weight": {} });
const QWEN25VL = safetensors({ "model.layers.0.self_attn.q_proj.weight": {}, "visual.blocks.0.attn.qkv.weight": {} });
const KREA2_DIFFUSION = safetensors({ "txtfusion.projector.weight": {}, "first.weight": {}, "blocks.0.attn.wq.weight": {} });
const QWEN3VL = safetensors({ "model.language_model.layers.0.self_attn.q_proj.weight": {}, "model.language_model.layers.0.self_attn.q_norm.weight": {}, "model.visual.blocks.0.attn.qkv.weight": {}, "model.visual.merger.linear_fc2.weight": {} });
const QWEN3VL_8B = safetensors({ "model.language_model.layers.0.self_attn.q_proj.weight": { dtype: "I8" }, "model.visual.merger.linear_fc2.weight": { shape: [4096, 4608], dtype: "I8" } });
const QI21_DIFFUSION = safetensors({ "txt_in.text_norm.weight": {}, "modulation.1.weight": {}, "transformer_blocks.0.attn.norm_q.weight": {}, "img_in.weight": {}, "transformer_blocks.0.img_mlp.gate_up.weight": {} });
const QWEN_VAE = safetensors({ "decoder.conv1.weight": {}, "encoder.conv1.weight": {}, "decoder.upsamples.0.residual.0.gamma": {}, "decoder.head.2.weight": { shape: [3, 96, 3, 3, 3] } });
const QI21_VAE = safetensors({ "decoder.conv1.weight": {}, "encoder.conv1.weight": {}, "decoder.upsamples.0.upsamples.0.residual.2.weight": {}, "decoder.head.2.weight": { shape: [4, 256, 1, 3, 3] } });
const KREA2_LORA = safetensors({ "diffusion_model.blocks.0.attn.wq.lora_A.weight": {}, "diffusion_model.blocks.0.attn.wq.lora_B.weight": {} });
const FLUX_VAE = safetensors({ "decoder.conv_in.weight": { shape: [512, 16, 3, 3] }, "encoder.conv_in.weight": { shape: [128, 3, 3, 3] } });
const SDXL_VAE = safetensors({ "decoder.conv_in.weight": { shape: [512, 4, 3, 3] }, "encoder.conv_in.weight": { shape: [128, 3, 3, 3] } });
const Z_LORA = safetensors({ "diffusion_model.layers.0.attention.qkv.lora_A.weight": {}, "diffusion_model.layers.0.attention.qkv.lora_B.weight": {} });
const FLUX_CKPT = safetensors({ "model.diffusion_model.double_blocks.0.img_attn.qkv.weight": {}, "vae.decoder.conv_in.weight": {}, "text_encoders.t5xxl.x": {} });
const SD15_CKPT = safetensors({ "model.diffusion_model.input_blocks.0.0.weight": {}, "first_stage_model.decoder.conv_in.weight": {}, "cond_stage_model.transformer.x": {} });
const CLIP_L = safetensors({ "text_model.embeddings.token_embedding.weight": { shape: [49408, 768], dtype: "F16" } });
const T5 = safetensors({ "encoder.block.0.layer.0.SelfAttention.q.weight": { dtype: "F8_E4M3" } });
// Video parts, by the keys ComfyUI's own detection reads.
const wan = (channels: number, dim: number) => safetensors({ "head.modulation": { shape: [1, 6, dim] }, "patch_embedding.weight": { shape: [dim, channels, 1, 2, 2] }, "blocks.0.ffn.0.weight": {} });
const WAN_5B = wan(48, 3072);
// Wan 2.2 5B's FastWan LoRA, which its starter runs with: 3072 wide.
const WAN_T2V = wan(16, 5120);
const WAN_I2V = wan(36, 5120);
// Wan GGUF experts. QuantStack's carry three keys of metadata and the 5-D patch embedding as it is;
// ComfyUI-GGUF's converter flattens it to fit four dimensions and records its true shape.
const WAN_GGUF_META = { "general.architecture": "wan", "general.quantization_version": 2, "general.file_type": 17 };
const wanGguf = (channels: number, flattened = false) => ggufBytes(
  flattened ? { ...WAN_GGUF_META, "comfy.gguf.orig_shape.patch_embedding.weight": [5120, channels, 1, 2, 2] } : WAN_GGUF_META,
  { "head.modulation": [1, 6, 5120], "patch_embedding.weight": flattened ? [5120 * channels * 2, 2] : [5120, channels, 1, 2, 2], "blocks.0.ffn.0.weight": [13824, 5120] });
// SCAIL-2 is Wan 2.1 I2V 14B with pose and mask patch embeddings; it needs CLIP ViT-H's image half and SAM 3.1.
const SCAIL2 = safetensors({ "head.modulation": { shape: [1, 6, 5120] }, "patch_embedding.weight": { shape: [5120, 20, 1, 2, 2] }, "patch_embedding_pose.weight": { shape: [5120, 20, 1, 2, 2] }, "img_emb.proj.0.weight": {} });
const CLIP_VISION_H = safetensors({ "vision_model.embeddings.patch_embedding.weight": {}, "vision_model.encoder.layers.0.self_attn.q_proj.weight": {}, "vision_model.encoder.layers.31.self_attn.q_proj.weight": {}, "visual_projection.weight": {} });
const SAM3 = safetensors({ "detector.backbone.language_backbone.encoder.ln_final.weight": {}, "detector.transformer.x": {}, "tracker.model.x": {} });
/** An MP4's top-level boxes as a clip of `seconds` has them: ftyp, mdat, then moov with its movie header (version 0 or 1). */
function mp4(seconds: number, version: 0 | 1 = 0): Buffer {
  const box = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(version ? 112 : 100);
  mvhd[0] = version;
  if (version) {
    mvhd.writeUInt32BE(1000, 20);
    mvhd.writeBigUInt64BE(BigInt(seconds * 1000), 24);
  } else {
    mvhd.writeUInt32BE(600, 12);
    mvhd.writeUInt32BE(seconds * 600, 16);
  }
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0", "latin1")), box("mdat", Buffer.alloc(64)), box("moov", box("mvhd", mvhd))]);
}
/**
 * A clip with a video track: its size, frame count and frame rate in tkhd, mdhd and stts, as an encoder writes them;
 * `pad` bytes of mdat make it as large as a real one. `runs` gives stts's runs of [frames, ticks] (512 ticks a frame).
 */
function clip(width: number, height: number, frames: number, fps: number, pad = 0, runs: [number, number][] = [[frames, 512]]): Buffer {
  const box = (type: string, ...body: Buffer[]) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.reduce((n, b) => n + b.length, 0), 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, ...body]);
  };
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(width << 16, 76);
  tkhd.writeUInt32BE(height << 16, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(fps * 512, 12);
  mdhd.writeUInt32BE(runs.reduce((n, [count, ticks]) => n + count * ticks, 0), 16);
  const hdlr = (kind: string) => { const b = Buffer.alloc(24); b.write(kind, 8, "latin1"); return b; };
  const stts = Buffer.alloc(8 + runs.length * 8);
  stts.writeUInt32BE(runs.length, 4);
  runs.forEach(([count, ticks], i) => { stts.writeUInt32BE(count, 8 + i * 8); stts.writeUInt32BE(ticks, 12 + i * 8); });
  const sound = box("trak", box("tkhd", Buffer.alloc(84)), box("mdia", box("mdhd", Buffer.alloc(24)), box("hdlr", hdlr("soun"))));
  const video = box("trak", box("tkhd", tkhd), box("mdia", box("mdhd", mdhd), box("hdlr", hdlr("vide")), box("minf", box("stbl", box("stts", stts)))));
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(600, 12);
  mvhd.writeUInt32BE(Math.round(frames / fps * 600), 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\x02\0", "latin1")), ...pad ? [box("mdat", Buffer.alloc(pad))] : [], box("moov", box("mvhd", mvhd), sound, video)]);
}
// Comfy-Org's RIFE 4.26 for ComfyUI's own frame interpolation nodes.
const RIFE = safetensors({ "blocks.0.conv0.0.0.weight": {}, "blocks.0.lastconv.0.weight": {}, "encode.cnn0.weight": {}, "encode.cnn3.weight": { shape: [16, 4, 4, 4] } });
const WAN_LORA = safetensors({ "diffusion_model.blocks.0.cross_attn.k.lora_A.weight": {}, "diffusion_model.blocks.0.cross_attn.k.lora_B.weight": {} });
const UMT5 = safetensors({ "encoder.block.0.layer.0.SelfAttention.q.weight": { dtype: "F8_E4M3" }, "shared.weight": { shape: [256384, 4096] } });
const WAN22_VAE = safetensors({ "decoder.conv1.weight": { shape: [1024, 48, 3, 3, 3] }, "encoder.conv1.weight": {}, "decoder.upsamples.0.upsamples.0.residual.2.weight": {} });
const LTX2 = safetensors({ "model.diffusion_model.adaln_single.emb.timestep_embedder.linear_1.bias": {}, "model.diffusion_model.audio_adaln_single.linear.weight": {} });
const GEMMA4_12B = safetensors({ "model.layers.0.post_feedforward_layernorm.weight": {}, "model.layers.0.self_attn.q_proj.weight": { dtype: "I8" }, "model.layers.47.self_attn.q_norm.weight": {} });
const LTX2_VAE = safetensors({ "decoder.up_blocks.0.res_blocks.0.conv1.conv.weight": {}, "encoder.conv_in.conv.weight": {} });
const LTX2_AUDIO_VAE = safetensors({ "vocoder.resblocks.0.convs1.0.weight": {}, "decoder.conv_in.weight": {} });
const H3 = safetensors({ "video_patch_proj.weight": { dtype: "I8" }, "audio_patch_proj.weight": {}, "blocks.0.attn.to_q.weight": {} });
const H3_LORA = safetensors({ "diffusion_model.blocks.0.attn.to_q.lora_A.weight": {}, "diffusion_model.blocks.0.attn.to_q.lora_B.weight": {} });
const QWEN3VL_32B = safetensors({ "model.language_model.layers.0.self_attn.q_proj.weight": { dtype: "U8" }, "model.language_model.layers.0.self_attn.q_norm.weight": {}, "model.language_model.layers.63.self_attn.q_proj.weight": { dtype: "U8" } });
const H3_VAE = safetensors({ "decoder.transformer_blocks.0.scale1": {}, "encoder.down.5.block.0.conv1.weight": { dtype: "I8" } });
const H3_AUDIO_VAE = safetensors({ "pre_block.attn.zero_k_bias": { dtype: "F32" } });
const PH3 = safetensors({ "video_patch_proj.weight": { dtype: "I8" }, "audio_patch_proj.weight": {}, "adaln_t_table": { dtype: "F32", shape: [4097, 16] } });
// A w6a8 repack of H3 (Comfy-Org's Turbo, Singularity's r2) has a timestep table too, 8 wide.
const H3_W6A8 = safetensors({ "model.diffusion_model.video_patch_proj.weight": { dtype: "I8" }, "model.diffusion_model.audio_patch_proj.weight": {}, "model.diffusion_model.adaln_t_table": { dtype: "F32", shape: [1025, 8] } });
const PH3_TE = safetensors({ "model.language_model.layers.0.self_attn.q_proj.weight": { dtype: "I8" }, "model.visual.merger.linear_fc2.weight": { shape: [2560, 4096] }, "text_connector.proj.weight": {} });
const H3_IMAGE = safetensors({ "video_patch_proj.weight": { dtype: "I8" }, "adaln_t_table": { dtype: "F32" } });
const H3_IMAGE_VAE = safetensors({ "decoder.transformer_blocks.0.scale1": {}, "encoder.down.5.block.0.conv1.weight": {}, "decoder.proj_out.weight": { shape: [768, 1024] }, "decoder.x_embedder.weight": { shape: [1024, 24] } });
// An H3 LoRA whose name doesn't say so (fal's, Pika's): attention as one qkv_proj, and the token refiner.
const H3_LORA_UNNAMED = safetensors({ "diffusion_model.blocks.0.attn.qkv_proj.lora_A.weight": {}, "diffusion_model.token_refiner.blocks.0.attn.qkv_proj.lora_A.weight": {} });
const PH3_VAE = safetensors({ "decoder.transformer_blocks.0.scale1": {}, "encoder.down.5.block.0.conv1.weight": { dtype: "I8" }, "decoder.proj_out.weight": { shape: [768, 1024] } });

function folder(files: Record<string, Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-img-"));
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
  return dir;
}

const Z = "lyrica/huggingface/Comfy-Org/z_image_turbo/split_files";

describe("parts", () => {
  it("tells each part's role, slot, architecture and precision from its header", () => {
    const dir = folder({
      "a/z.safetensors": Z_DIFFUSION, "a/qwen3.safetensors": QWEN3, "a/qwen25vl.safetensors": QWEN25VL, "a/ae.safetensors": FLUX_VAE,
      "a/sdxl_vae.safetensors": SDXL_VAE, "a/style.safetensors": Z_LORA, "a/flux-ckpt.safetensors": FLUX_CKPT, "a/clip_l.safetensors": CLIP_L,
      "a/t5.safetensors": T5, "a/seedvr2_ema_3b_fp16.safetensors": safetensors({ x: { dtype: "F16" } }), "a/ema_vae_fp16.safetensors": safetensors({ y: {} }),
      "a/krea2.safetensors": KREA2_DIFFUSION, "a/qwen3vl.safetensors": QWEN3VL, "a/krea2-style.safetensors": KREA2_LORA,
      "a/qi21.safetensors": QI21_DIFFUSION, "a/qwen3vl-8b.safetensors": QWEN3VL_8B, "a/qwen_vae.safetensors": QWEN_VAE, "a/qi21_vae.safetensors": QI21_VAE,
      "a/krea2-q5.gguf": ggufBytes({ "general.architecture": "krea2", "general.file_type": 16 }),
      "a/qwen3vl-4b.gguf": ggufBytes({ "general.architecture": "qwen3vl", "qwen3vl.embedding_length": 2560, "tokenizer.ggml.model": "gpt2", "general.file_type": 7 }),
      "a/qwen3vl-8b.gguf": ggufBytes({ "general.architecture": "qwen3vl", "qwen3vl.embedding_length": 4096, "tokenizer.ggml.model": "gpt2" }),
    });
    const got = Object.fromEntries(scanParts(dir).map((p) => [p.file.slice(2), [p.role, p.slot, p.arch, p.precision]]));
    expect(got).toEqual({
      "ae.safetensors": ["vae", null, "flux", "bf16"],
      "clip_l.safetensors": ["text_encoder", "clip_l", "clip_l", "fp16"],
      "ema_vae_fp16.safetensors": ["vae", null, "seedvr2", "bf16"],
      "flux-ckpt.safetensors": ["checkpoint", null, "flux", "bf16"],
      "qwen25vl.safetensors": ["text_encoder", "qwen2.5vl", "qwen2.5vl", "bf16"],
      "qwen3.safetensors": ["text_encoder", "qwen3", "qwen3", "bf16"],
      "sdxl_vae.safetensors": ["vae", null, "sdxl", "bf16"],
      "seedvr2_ema_3b_fp16.safetensors": ["upscaler", null, "seedvr2", "fp16"],
      "style.safetensors": ["lora", null, "z-image", "bf16"],
      "t5.safetensors": ["text_encoder", "t5", "t5", "fp8"],
      "krea2.safetensors": ["diffusion", null, "krea2", "bf16"],
      "qwen3vl.safetensors": ["text_encoder", "qwen3vl", "qwen3vl", "bf16"],
      "krea2-style.safetensors": ["lora", null, "krea2", "bf16"],
      "krea2-q5.gguf": ["diffusion", null, "krea2", "Q5_K_S"],
      "qi21.safetensors": ["diffusion", null, "qwen-image-2.1", "bf16"],
      // Qwen-Image 2.1's encoder is the 8B, apart from Krea 2's 4B.
      "qwen3vl-8b.safetensors": ["text_encoder", "qwen3vl_8b", "qwen3vl", "int8"],
      "qwen_vae.safetensors": ["vae", null, "qwen-image", "bf16"],
      "qi21_vae.safetensors": ["vae", null, "qwen-image-2.1", "bf16"],
      // Qwen3-VL 4B is Krea 2's encoder; other text models aren't image parts.
      "qwen3vl-4b.gguf": ["text_encoder", "qwen3vl", "qwen3vl", "Q8_0"],
      "z.safetensors": ["diffusion", null, "z-image", "bf16"],
    });
  });
});

describe("FLUX klein parts", () => {
  it("tells klein 4B from 9B by its text input, FLUX.2's VAE by its 32 channels and Qwen3 8B by its width, and proposes no FLUX.2 klein", () => {
    const klein = (txt: number) => safetensors({ "double_blocks.0.img_attn.qkv.weight": {}, "single_blocks.0.linear1.weight": {}, "double_stream_modulation_img.lin.weight": {}, "txt_in.weight": { shape: [3072, txt] } });
    const qwen3 = (width: number) => safetensors({ "model.layers.0.self_attn.q_proj.weight": {}, "model.layers.0.self_attn.q_norm.weight": {}, "model.embed_tokens.weight": { shape: [151936, width] } });
    const dir = folder({
      "flux-2-klein-4b-fp8.safetensors": klein(7680), "flux-2-klein-9b-fp8.safetensors": klein(12288),
      "flux2-vae.safetensors": safetensors({ "decoder.conv_in.weight": { shape: [512, 32, 3, 3] }, "encoder.conv_in.weight": { shape: [128, 3, 3, 3] } }),
      "qwen_3_4b.safetensors": qwen3(2560), "qwen_3_8b_fp8mixed.safetensors": qwen3(4096), "ae.safetensors": FLUX_VAE,
      "flux3-image-klein-int8-convrot.safetensors": safetensors({ "early_stream_modulations.image.lin.weight": {}, "content_mode_blocks.image.0.attn.qkv.weight": {}, "single_blocks.0.linear1.weight": {} }),
    });
    expect(Object.fromEntries(scanParts(dir).map((p) => [p.file, [p.role, p.slot, p.arch]]))).toEqual({
      "flux-2-klein-4b-fp8.safetensors": ["diffusion", null, "flux2-klein-4b"],
      "flux-2-klein-9b-fp8.safetensors": ["diffusion", null, "flux2-klein-9b"],
      "flux3-image-klein-int8-convrot.safetensors": ["diffusion", null, "flux3-klein"],
      "flux2-vae.safetensors": ["vae", null, "flux2"],
      "ae.safetensors": ["vae", null, "flux"],
      "qwen_3_4b.safetensors": ["text_encoder", "qwen3", "qwen3"],
      "qwen_3_8b_fp8mixed.safetensors": ["text_encoder", "qwen3_8b", "qwen3"],
    });
    // FLUX.2 klein has no template here: its files are told apart from FLUX.1's, so none is proposed as FLUX.1.
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    b.propose(scanParts(dir));
    expect(b.all().filter((x) => x.parts.some((q) => q.file?.startsWith("flux-2-klein")))).toEqual([]);
  });

  it("lets ComfyUI load every node of our own that its image copies in", () => {
    const docker = readFileSync(new URL("../comfyui/Dockerfile", import.meta.url), "utf8");
    const allowed = docker.slice(docker.indexOf("--whitelist-custom-nodes"));
    for (const [, node] of docker.matchAll(/^COPY host\/comfyui\/\S+ \S+\/custom_nodes\/(\S+)$/gm)) expect(allowed).toContain(`"${node}"`);
  });

  it("puts APG and FreSca on Qwen-Image 2.1's model path only when a recipe sets them", () => {
    const t = TEMPLATES.get("qwen-image-2.1")!;
    const p = (role: Recipe["parts"][number]["role"], file: string, slot: string | null = null) => ({ role, slot, file, added: false });
    const parts = [p("diffusion", "q.safetensors"), p("text_encoder", "e.safetensors", "qwen3vl_8b"), p("vae", "v.safetensors")];
    const base = { prompt: "x", negativePrompt: "", seed: 1, steps: 25, cfg: 3, sampler: "euler", scheduler: "simple", count: 1, width: 1024, height: 1024,
      apgNormThreshold: 5, apgMomentum: 0, frescaLow: 1, frescaCutoff: 20 };
    const plain = fill(t, parts, [], base);
    expect(Object.keys(plain)).not.toContain("apg");
    expect(plain.guider!.inputs.model).toEqual(["cache", 0]);
    const both = fill(t, parts, [], { ...base, apg: 1, apgNormThreshold: 10, apgMomentum: 0.3, fresca: 2, frescaCutoff: 8 });
    expect(both.apg!.inputs).toMatchObject({ model: ["cache", 0], eta: 1, norm_threshold: 10, momentum: 0.3 });
    expect(both.fresca!.inputs).toMatchObject({ model: ["apg", 0], scale_low: 1, scale_high: 2, freq_cutoff: 8 });
    expect(both.guider!.inputs.model).toEqual(["fresca", 0]);
    expect(fill(t, parts, [], { ...base, fresca: 2 }).fresca!.inputs.model).toEqual(["cache", 0]);
  });
});

describe("MOSS-Image parts", () => {
  it("tells MOSS-Image, its Qwen3.5 9B encoder and its edit LoRA apart, so create and edit each find their parts", () => {
    const dir = folder({
      "moss_image_sft_int8_convrot.safetensors": safetensors({ "shared_block_modulation.weight": {}, "video_embedder.weight": {}, "layers.0.k_norm.weight": {} }),
      "qwen3.5_9b_w4a8_gptq.safetensors": safetensors({ "model.language_model.layers.0.linear_attn.in_proj_qkv.weight": {}, "model.language_model.embed_tokens.weight": { shape: [248320, 4096] }, "mtp.layers.0.self_attn.q_proj.weight": {} }),
      "moss_image_edit_lora_rank_64_bf16.safetensors": safetensors({ "layers.0.proj.ffn_up_gate.lora_A": {}, "layers.0.proj.ffn_up_gate.lora_B": {} }),
      "flux2-vae_small.safetensors": safetensors({ "decoder.conv_in.weight": { shape: [384, 32, 3, 3] }, "encoder.conv_in.weight": { shape: [128, 3, 3, 3] } }),
    });
    const parts = scanParts(dir);
    expect(Object.fromEntries(parts.map((p) => [p.file, [p.role, p.slot, p.arch]]))).toEqual({
      "moss_image_sft_int8_convrot.safetensors": ["diffusion", null, "moss-image"],
      "qwen3.5_9b_w4a8_gptq.safetensors": ["text_encoder", "qwen3.5_9b", "qwen3.5"],
      "moss_image_edit_lora_rank_64_bf16.safetensors": ["lora", "edit", "moss-image"],
      "flux2-vae_small.safetensors": ["vae", null, "flux2"],
    });
    // The edit starter's recipe runs the LoRA on the model; the create one doesn't take it.
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const files = new Map(parts.map((p) => [p.file, p.file]));
    const have = (p: { path: string }) => files.get(p.path.split("/").pop()!) ?? null;
    const edit = b.fromStarter(STARTERS.find((s) => s.id === "moss-image-edit")!, have).recipe;
    const create = b.fromStarter(STARTERS.find((s) => s.id === "moss-image")!, have).recipe;
    expect(b.ready(edit, new Set(parts.map((p) => p.file)))).toBe(true);
    expect(b.ready(create, new Set(parts.map((p) => p.file)))).toBe(true);
    const job = fill(TEMPLATES.get("moss-image-edit")!, present(edit, new Set(parts.map((p) => p.file))), [], { prompt: "x", negativePrompt: "", seed: 1, steps: 30, cfg: 4, sampler: "euler", scheduler: "normal", count: 1, image: "in.png" });
    const inherited = fill(TEMPLATES.get("moss-image-edit")!, present(edit, new Set(parts.map(p => p.file))), [],
      { ...edit.defaults, prompt: "A garden", seed: 1, count: 1, image: "in.png" });
    expect(b.describe(edit, new Set(files.keys()))).toMatchObject({
      negativePrompt: { value: inherited.neg!.inputs.prompt, source: "starter" },
    });
    expect(inherited.neg!.inputs.prompt).toBe(edit.defaults.negativePrompt);
    expect(inherited.neg!.inputs.prompt).not.toMatch(/nsfw/i);
    expect(job.neg!.inputs.prompt).toBe("");
    expect(job.lora_edit!.inputs).toMatchObject({ lora_name: "moss_image_edit_lora_rank_64_bf16.safetensors" });
    expect(job.skip!.inputs.model).toEqual(["lora_edit", 0]);
    expect(create.parts.some((p) => p.role === "lora")).toBe(false);
  });
});

describe("video parts", () => {
  it("tells video models, their experts, encoders and audio VAEs apart, so no image recipe takes them", () => {
    const dir = folder({
      "v/wan2.2_ti2v_5B_fp16.safetensors": WAN_5B, "v/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors": WAN_T2V,
      "v/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors": WAN_T2V, "v/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors": WAN_I2V,
      "v/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors": WAN_LORA, "v/umt5_xxl_fp8_e4m3fn_scaled.safetensors": UMT5,
      "v/wan2.2_vae.safetensors": WAN22_VAE, "v/wan_2.1_vae.safetensors": QWEN_VAE,
      "v/ltx-2.5-22b-distilled.safetensors": LTX2, "v/gemma4-12b-with-proj.safetensors": GEMMA4_12B, "v/ltx-2.5-video-vae-bf16.safetensors": LTX2_VAE,
      "v/ltx-2.5-audio-vae-bf16.safetensors": LTX2_AUDIO_VAE, "v/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors": safetensors({ "res_blocks.0.conv1.weight": {} }),
      "v/minimax_h3_fl2va_pruned_int8_convrot.safetensors": H3, "v/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors": H3_LORA,
      "v/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors": QWEN3VL_32B, "v/minimax_h3_video_vae_int8_convrot.safetensors": H3_VAE,
      "v/minimax_h3_audio_vae_fp32.safetensors": H3_AUDIO_VAE, "v/rife_v4.26.safetensors": RIFE,
      "v/minimax_h3_ref2va_pruned_int8_convrot.safetensors": H3, "v/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors": H3_LORA,
      "v/minimax_h3_vfx_edit_v1.0_r128.safetensors": H3_LORA,
      "v/p-h3-image_int8_convrot.safetensors": PH3, "v/p-h3-image_text_encoder_int8_convrot.safetensors": PH3_TE, "v/p-h3-image_vae_int8_convrot.safetensors": PH3_VAE,
      "v/minimax_h3_image_pruned_w4a8.safetensors": H3_IMAGE, "v/minimax_h3_image_vae_fp16.safetensors": H3_IMAGE_VAE,
      "v/minimax_h3_fl2va_pruned_w6a8.safetensors": H3_W6A8, "v/Minimax-h3_Singularity_ref2va_v2_pruned_w6a8_r2.safetensors": H3_W6A8,
      "v/h3-realism-people-t2v-i2v-r2v.safetensors": H3_LORA_UNNAMED, "v/pika_h3_flex_turbo_4step_fl2va.safetensors": H3_LORA_UNNAMED,
      "v/Wan2.2-T2V-A14B-HighNoise-Q5_K_M.gguf": wanGguf(16), "v/Wan2.2-I2V-A14B-LowNoise-Q5_K_M.gguf": wanGguf(36, true),
      "v/wan2.1_14B_SCAIL_2_int8_convrot.safetensors": SCAIL2, "v/wan2.1_SCAIL_2_DPO_lora_bf16.safetensors": WAN_LORA,
      "v/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors": WAN_LORA, "v/clip_vision_h.safetensors": CLIP_VISION_H,
      "v/sam3.1_multiplex_fp16.safetensors": SAM3,
    });
    const got = Object.fromEntries(scanParts(dir).map((p) => [p.file.slice(2), [p.role, p.slot, p.arch]]));
    expect(got).toEqual({
      "wan2.2_ti2v_5B_fp16.safetensors": ["diffusion", null, "wan2.2-5b"],
      // The 14B's two experts share their layout, so the name says which is which.
      "wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors": ["diffusion", "high", "wan2.2-t2v-14b"],
      "wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors": ["diffusion", "low", "wan2.2-t2v-14b"],
      "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors": ["diffusion", "high", "wan2.2-i2v-14b"],
      "wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors": ["lora", "high", "wan"],
      // UMT5 isn't FLUX's T5, Gemma 4 isn't Qwen3, and the 32B isn't Krea 2's Qwen3-VL.
      "umt5_xxl_fp8_e4m3fn_scaled.safetensors": ["text_encoder", "umt5", "umt5"],
      "gemma4-12b-with-proj.safetensors": ["text_encoder", "gemma4_12b", "gemma4"],
      "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors": ["text_encoder", "qwen3vl_32b", "qwen3vl"],
      "wan2.2_vae.safetensors": ["vae", null, "wan2.2"],
      "wan_2.1_vae.safetensors": ["vae", null, "qwen-image"],
      "rife_v4.26.safetensors": ["interpolator", null, "rife"],
      "ltx-2.5-22b-distilled.safetensors": ["diffusion", null, "ltx2"],
      "ltx-2.5-video-vae-bf16.safetensors": ["vae", null, "ltx2"],
      "ltx-2.5-audio-vae-bf16.safetensors": ["vae", "audio", "ltx2"],
      "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors": ["latent_upscaler", null, "ltx2"],
      "minimax_h3_fl2va_pruned_int8_convrot.safetensors": ["diffusion", null, "minimax-h3"],
      // Their timestep table is 8 wide, P-H3-Image's 16.
      "minimax_h3_fl2va_pruned_w6a8.safetensors": ["diffusion", null, "minimax-h3"],
      "Minimax-h3_Singularity_ref2va_v2_pruned_w6a8_r2.safetensors": ["diffusion", null, "minimax-h3-ref2va"],
      "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors": ["lora", "speed", "minimax-h3"],
      "minimax_h3_video_vae_int8_convrot.safetensors": ["vae", null, "minimax-h3"],
      "minimax_h3_audio_vae_fp32.safetensors": ["vae", "audio", "minimax-h3"],
      // H3's ref2va checkpoint has fl2va's keys: its name, and its speed LoRA's, say which; the VFX Edit LoRA is an edit.
      "minimax_h3_ref2va_pruned_int8_convrot.safetensors": ["diffusion", null, "minimax-h3-ref2va"],
      "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors": ["lora", "speed", "minimax-h3-ref2va"],
      "minimax_h3_vfx_edit_v1.0_r128.safetensors": ["lora", "edit", "minimax-h3"],
      // P-H3-Image: H3's keys with a timestep table, a Qwen3-VL 4B with a text connector, and a single-frame decoder.
      "p-h3-image_int8_convrot.safetensors": ["diffusion", null, "p-h3-image"],
      "p-h3-image_text_encoder_int8_convrot.safetensors": ["text_encoder", "ph3", "qwen3vl"],
      "p-h3-image_vae_int8_convrot.safetensors": ["vae", null, "p-h3-image"],
      // MiniMax-H3-Image: the timestep table and no audio stream; its decoder is 1024 wide inside, P-H3-Image's 2048.
      "minimax_h3_image_pruned_w4a8.safetensors": ["diffusion", null, "minimax-h3-image"],
      "minimax_h3_image_vae_fp16.safetensors": ["vae", null, "minimax-h3-image"],
      // H3 LoRAs whose names don't say H3, by their keys; a speed one by its name.
      "h3-realism-people-t2v-i2v-r2v.safetensors": ["lora", null, "minimax-h3"],
      "pika_h3_flex_turbo_4step_fl2va.safetensors": ["lora", "speed", "minimax-h3"],
      // A GGUF expert is told by the same tensors.
      "Wan2.2-T2V-A14B-HighNoise-Q5_K_M.gguf": ["diffusion", "high", "wan2.2-t2v-14b"],
      "Wan2.2-I2V-A14B-LowNoise-Q5_K_M.gguf": ["diffusion", "low", "wan2.2-i2v-14b"],
      // SCAIL-2 by its pose embedding, not as a Wan I2V model; CLIP ViT-H's image half isn't a text encoder.
      "wan2.1_14B_SCAIL_2_int8_convrot.safetensors": ["diffusion", null, "scail2"],
      "wan2.1_SCAIL_2_DPO_lora_bf16.safetensors": ["lora", "dpo", "wan"],
      "lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors": ["lora", "speed", "wan"],
      "clip_vision_h.safetensors": ["clip_vision", null, "clip-vision-h"],
      "sam3.1_multiplex_fp16.safetensors": ["segmenter", null, "sam3"],
    });
  });

  it("proposes one recipe for a model's two experts, with the LoRAs of its own mode", () => {
    const R = "lyrica/huggingface/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/split_files";
    const dir = folder({
      [`${R}/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors`]: WAN_T2V, [`${R}/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors`]: WAN_T2V,
      [`${R}/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors`]: WAN_LORA, [`${R}/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors`]: WAN_LORA,
      [`${R}/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`]: WAN_LORA, [`${R}/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`]: WAN_LORA,
      [`${R}/vae/wan_2.1_vae.safetensors`]: QWEN_VAE, "other/umt5.safetensors": UMT5,
    });
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const parts = scanParts(dir);
    expect(b.propose(parts)).toBe(1);
    const r = b.all()[0]!;
    expect(r).toMatchObject({ template: "wan22-t2v-14b", does: ["video"], defaults: { steps: 4, shift: 5, duration: 5 } });
    const file = (role: string, slot: string) => r.parts.find((p) => p.role === role && p.slot === slot)?.file;
    expect(file("diffusion", "high")).toMatch(/t2v_high_noise/);
    expect(file("diffusion", "low")).toMatch(/t2v_low_noise/);
    expect(file("lora", "high")).toMatch(/t2v_lightx2v_4steps_lora_v1.1_high/);
    expect(file("lora", "low")).toMatch(/t2v_lightx2v_4steps_lora_v1.1_low/);
    expect(b.ready(r, new Set(parts.map((p) => p.file)))).toBe(true);
    // A Wan 2.1 or 2.2 14B LoRA fits it; one made for an expert goes onto that expert when the template is filled.
    const high = parts.find((p) => p.role === "lora" && /i2v.*high/.test(p.file))!.file;
    expect(b.patch(r.id, { op: "addLora", file: high, strength: 0.5 }, parts).loras).toEqual([{ file: high, strength: 0.5 }]);
  });

  it("puts a request's LoRA onto both experts, or onto the one it was made for", () => {
    const p = (role: Recipe["parts"][number]["role"], file: string, slot: string | null = null) => ({ role, slot, file, added: false });
    const wan14 = STARTERS.find((s) => s.id === "wan2.2-t2v-14b")!;
    const values = { negativePrompt: "", ...wan14.defaults, prompt: "x", seed: 3, width: 832, height: 480, ...videoValues(TEMPLATES.get("wan22-t2v-14b")!.video!, 5, 832, 480, 4) };
    const wf = fill(TEMPLATES.get("wan22-t2v-14b")!, [
      p("diffusion", "high.safetensors", "high"), p("diffusion", "low.safetensors", "low"), p("lora", "lh.safetensors", "high"), p("lora", "ll.safetensors", "low"),
      p("text_encoder", "umt5.safetensors", "umt5"), p("vae", "vae.safetensors"),
    ], [{ file: "style.safetensors", strength: 0.7 }, { file: "detail_high_noise.safetensors", strength: 0.4, slot: "high" }], values);
    // After each expert's speed LoRA: the style on both, the high-noise one on the high expert only.
    expect(wf.lora_0_high!.inputs).toEqual({ model: ["lora_high", 0], lora_name: "style.safetensors", strength_model: 0.7 });
    expect(wf.lora_0_low!.inputs).toEqual({ model: ["lora_low", 0], lora_name: "style.safetensors", strength_model: 0.7 });
    expect(wf.lora_1_high!.inputs).toEqual({ model: ["lora_0_high", 0], lora_name: "detail_high_noise.safetensors", strength_model: 0.4 });
    expect(wf.lora_1_low).toBeUndefined();
    expect(wf.shift_high!.inputs.model).toEqual(["lora_1_high", 0]);
    expect(wf.shift_low!.inputs.model).toEqual(["lora_0_low", 0]);
  });

  it("tells a Wan 2.2 5B LoRA from a 14B one by its width, and a Qwen-Image 2.1 LoRA by its metadata or name", () => {
    const wan = (width: number) => safetensors({ "diffusion_model.blocks.0.self_attn.q.lora_down.weight": { shape: [16, width] }, "diffusion_model.blocks.0.self_attn.q.lora_up.weight": { shape: [width, 16] } });
    const qwen = { "transformer_blocks.0.attn.to_q.lora_A.weight": {}, "transformer_blocks.0.img_mod.1.lora_A.weight": {} };
    const dir = folder({
      "w5.safetensors": wan(3072), "w14.safetensors": wan(5120),
      "q21.safetensors": safetensors(qwen, { ss_base_model_version: "qwen_image_2" }), "q1.safetensors": safetensors(qwen, { ss_base_model_version: "qwen_image" }),
      "my_qwen-image-2.1_style.safetensors": safetensors(qwen), "film_qwen21_r64.safetensors": safetensors(qwen),
    });
    const arch = Object.fromEntries(scanParts(dir).map((p) => [p.file, [p.role, p.arch]]));
    expect(arch).toEqual({
      "w5.safetensors": ["lora", "wan2.2-5b"], "w14.safetensors": ["lora", "wan"],
      "q21.safetensors": ["lora", "qwen-image-2.1"], "q1.safetensors": ["lora", "qwen-image"], "my_qwen-image-2.1_style.safetensors": ["lora", "qwen-image-2.1"],
      "film_qwen21_r64.safetensors": ["lora", "qwen-image-2.1"],
    });
  });

  it("fills the video templates: two experts with their LoRAs, audio VAEs, and a first frame only when given", () => {
    const p = (role: Recipe["parts"][number]["role"], file: string, slot: string | null = null) => ({ role, slot, file, added: false });
    const at = (spec: string, duration: number, width: number, height: number, steps = 4) => videoValues(TEMPLATES.get(spec)!.video!, duration, width, height, steps);
    const wan14 = STARTERS.find((s) => s.id === "wan2.2-t2v-14b")!;
    const t2v = fill(TEMPLATES.get("wan22-t2v-14b")!, [
      p("diffusion", "high.safetensors", "high"), p("diffusion", "low.safetensors", "low"), p("lora", "lh.safetensors", "high"), p("lora", "ll.safetensors", "low"),
      p("text_encoder", "umt5.safetensors", "umt5"), p("vae", "vae.safetensors"),
    ], [], { negativePrompt: "", ...wan14.defaults, prompt: "x", seed: 3, width: 1280, height: 720, ...at("wan22-t2v-14b", 5, 1280, 720) });
    expect(t2v.lora_high!.inputs).toEqual({ model: ["load_model_high", 0], lora_name: "lh.safetensors", strength_model: 1 });
    expect(t2v.shift_high!.inputs.model).toEqual(["lora_high", 0]);
    expect(t2v.shift_low!.inputs.model).toEqual(["lora_low", 0]);
    // The high-noise expert takes the first half of the steps, the low-noise one the rest.
    expect(t2v.high!.inputs).toMatchObject({ steps: 4, start_at_step: 0, end_at_step: 2, noise_seed: 3, return_with_leftover_noise: "enable" });
    expect(t2v.low!.inputs).toMatchObject({ start_at_step: 2, latent_image: ["high", 0], add_noise: "disable" });
    // Wan 2.2 14B: 5 seconds at 16 fps is 81 frames.
    expect(t2v.latent!.inputs).toEqual({ width: 1280, height: 720, length: 81, batch_size: 1 });
    expect(t2v.save).toEqual({ class_type: "SaveVideoWebsocket", inputs: { video: ["video", 0] } });
    expect(JSON.stringify(t2v)).not.toContain("$");
    // Without an interpolator the clip is the model's 16 fps; with one, each gap gains a frame: 161 frames at 32 fps.
    expect(t2v.video!.inputs).toEqual({ images: ["decode", 0], fps: 16 });
    expect(Object.keys(t2v)).not.toContain("interpolate");
    const doubled = videoValues(TEMPLATES.get("wan22-t2v-14b")!.video!, 5, 1280, 720, 4, 2);
    expect(doubled).toMatchObject({ frames: 81, clipFrames: 161, fps: 32, multiplier: 2 });
    const smooth = fill(TEMPLATES.get("wan22-t2v-14b")!, [
      p("diffusion", "high.safetensors", "high"), p("diffusion", "low.safetensors", "low"), p("lora", "lh.safetensors", "high"), p("lora", "ll.safetensors", "low"),
      p("text_encoder", "umt5.safetensors", "umt5"), p("vae", "vae.safetensors"), p("interpolator", "rife.safetensors"),
    ], [], { negativePrompt: "", ...wan14.defaults, prompt: "x", seed: 3, width: 1280, height: 720, ...doubled });
    expect(smooth.load_interpolator).toEqual({ class_type: "FrameInterpolationModelLoader", inputs: { model_name: "rife.safetensors" } });
    expect(smooth.interpolate!.inputs).toEqual({ interp_model: ["load_interpolator", 0], images: ["decode", 0], multiplier: 2 });
    expect(smooth.video!.inputs).toEqual({ images: ["interpolate", 0], fps: 32 });
    expect(smooth.latent!.inputs.length).toBe(81);

    const ltxParts = [p("diffusion", "ltx.safetensors"), p("text_encoder", "gemma.safetensors", "gemma4_12b"), p("vae", "v.safetensors"), p("vae", "a.safetensors", "audio"), p("latent_upscaler", "up.safetensors")];
    const ltx = STARTERS.find((s) => s.id === "ltx-2.5-distilled")!;
    const ltxValues = { negativePrompt: "", steps: 1, ...ltx.defaults, prompt: "x", seed: 1, width: 1280, height: 704, ...at("ltx2", 5, 1280, 704) };
    const fromText = fill(TEMPLATES.get("ltx2")!, ltxParts, [], ltxValues);
    // It samples at half size, upscales the latent twice over, then refines; the audio has its own VAE.
    expect(fromText.empty!.inputs).toEqual({ width: 640, height: 352, length: 121, batch_size: 1 });
    expect(fromText.av!.inputs.video_latent).toEqual(["empty", 0]);
    expect(fromText.upscale!.inputs).toEqual({ samples: ["split", 0], upscale_model: ["load_latent_upscaler", 0], vae: ["load_vae", 0] });
    expect(fromText.sound!.inputs.audio_vae).toEqual(["load_vae_audio", 0]);
    expect(fromText.video!.inputs).toEqual({ images: ["decode", 0], fps: 24, audio: ["sound", 0] });
    expect(Object.keys(fromText)).not.toContain("load");
    expect(JSON.stringify(fromText)).not.toContain("$");
    const fromImage = fill(TEMPLATES.get("ltx2")!, ltxParts, [], { ...ltxValues, image: "lyrica-image.png" });
    expect(fromImage.first!.inputs).toMatchObject({ image: ["prep", 0], latent: ["empty", 0], strength: 0.7 });
    expect(fromImage.av!.inputs.video_latent).toEqual(["first", 0]);
    expect(fromImage.av_full!.inputs.video_latent).toEqual(["again", 0]);

    const h3 = STARTERS.find((s) => s.id === "minimax-h3-turbo")!;
    const turbo = fill(TEMPLATES.get("minimax-h3")!, [
      p("diffusion", "h3.safetensors"), p("lora", "turbo.safetensors", "speed"), p("text_encoder", "vl.safetensors", "qwen3vl_32b"),
      p("vae", "v.safetensors"), p("vae", "a.safetensors", "audio"),
    ], [], { negativePrompt: "", ...h3.defaults, prompt: "x", seed: 1, width: 1344, height: 768, ...at("minimax-h3", 5, 1344, 768, 8) });
    // The speed LoRA goes onto the one model; H3's frames come in 17s plus 5: 124 for 5 seconds at 24 fps.
    expect(turbo.guide!.inputs.model).toEqual(["lora_speed", 0]);
    expect(turbo.load_clip!.inputs).toEqual({ clip_name: "vl.safetensors", type: "minimax" });
    expect(turbo.cond!.inputs).toMatchObject({ length: 124, width: 1344 });
    expect(turbo.cond!.inputs).not.toHaveProperty("first_frame");
    expect(turbo.sound!.inputs.vae).toEqual(["load_vae_audio", 0]);
    expect(JSON.stringify(turbo)).not.toContain("$");
    // H3's ref2va checkpoints (Singularity) make clips too: a text clip from no references, and an image anchored as
    // the first frame by a guide, as the clip editor anchors its clip.
    const sing = STARTERS.find((s) => s.id === "singularity-h3-v2")!;
    const refParts = [p("diffusion", "s.safetensors"), p("lora", "turbo.safetensors", "speed"), p("text_encoder", "vl.safetensors", "qwen3vl_32b"),
      p("vae", "v.safetensors"), p("vae", "a.safetensors", "audio")];
    const refText = fill(TEMPLATES.get("minimax-h3-ref2va")!, refParts, [], { negativePrompt: "", ...sing.defaults, prompt: "x", seed: 1, width: 1344, height: 768, ...at("minimax-h3-ref2va", 5, 1344, 768, 4) });
    expect(refText.cond!.class_type).toBe("MiniMaxH3ReferenceToVideo");
    expect(refText.cond!.inputs).toMatchObject({ length: 124, width: 1344, height: 768, audio_vae: ["load_vae_audio", 0] });
    expect(Object.keys(refText)).not.toContain("anchor");
    expect(refText.guide!.inputs).toEqual({ model: ["lora_speed", 0], conditioning: ["cond", 0] });
    expect(JSON.stringify(refText)).not.toContain("$");
    const refImage = fill(TEMPLATES.get("minimax-h3-ref2va")!, refParts, [], { negativePrompt: "", ...sing.defaults, prompt: "x", seed: 1, width: 1344, height: 768, image: "lyrica-image.png", ...at("minimax-h3-ref2va", 5, 1344, 768, 4) });
    expect(refImage.anchor!.inputs).toEqual({ positive: ["cond", 0], vae: ["load_vae", 0], latent: ["cond", 1], image: ["load", 0], frame_idx: 0 });
    expect(refImage.guide!.inputs.conditioning).toEqual(["anchor", 0]);
    expect(refImage.sample!.inputs.latent_image).toEqual(["cond", 1]);
    // fal's Realism People LoRA, a part of the Realism starters, goes on after the speed LoRA.
    const withFal = fill(TEMPLATES.get("minimax-h3-ref2va")!, [...refParts, p("lora", "fal.safetensors", "realism")], [], { negativePrompt: "", ...sing.defaults, prompt: "x", seed: 1, width: 1344, height: 768, ...at("minimax-h3-ref2va", 5, 1344, 768, 4) });
    // Measured on mystria: at full strength it puts a frizzy halo round her hair on ref2va, and smears faces on fl2va.
    expect(withFal.lora_realism!.inputs).toMatchObject({ model: ["lora_speed", 0], lora_name: "fal.safetensors", strength_model: 0.5 });
    expect(TEMPLATES.get("minimax-h3")!.parts.find((q) => q.slot === "realism")!.strength).toBe(0.7);
    // Singularity's speed LoRA at 0.7 over 6 steps, as its repository's renders: 4 steps at 1 melts a running dog's legs.
    expect(withFal.lora_speed!.inputs.strength_model).toBe(0.7);
    expect(sing.defaults.steps).toBe(6);
    expect(withFal.guide!.inputs.model).toEqual(["lora_realism", 0]);
    // Its trigger word starts the prompt, once; without the LoRA the prompt is as asked.
    expect(withFal.cond!.inputs.prompt).toBe("r34l1sm x");
    expect(fill(TEMPLATES.get("minimax-h3-ref2va")!, [...refParts, p("lora", "fal.safetensors", "realism")], [], { negativePrompt: "", ...sing.defaults, prompt: "r34l1sm x", seed: 1, width: 1344, height: 768, ...at("minimax-h3-ref2va", 5, 1344, 768, 4) }).cond!.inputs.prompt).toBe("r34l1sm x");
    expect(refText.cond!.inputs.prompt).toBe("x");
    expect(STARTERS.find((s) => s.id === "singularity-h3-v2-realism")!.parts.find((q) => q.slot === "realism")).toMatchObject({ repo: "fal/MiniMax-H3-Realism-People-LoRA" });
    expect(STARTERS.find((s) => s.id === "singularity-h3-v2")!.parts.some((q) => q.slot === "realism")).toBe(false);

    // A template that needs a part the recipe lacks says so.
    expect(() => fill(TEMPLATES.get("minimax-h3")!, [p("diffusion", "h3.safetensors"), p("vae", "v.safetensors")], [], { ...h3.defaults, prompt: "x", seed: 1, width: 1344, height: 768, ...at("minimax-h3", 5, 1344, 768) })).toThrow(/nothing for \$clip/);
  });

  it("times clips on each model's frame grid, up to its longest", () => {
    const frames = (t: string, d: number) => videoValues(TEMPLATES.get(t)!.video!, d, 1280, 704, 20).frames;
    expect(frames("wan22-i2v-14b", 3)).toBe(49);
    expect(frames("ltx2", 10)).toBe(241);
    expect(frames("minimax-h3", 15)).toBe(362);
    expect(frames("minimax-h3", 1)).toBe(39);
    for (const t of [...TEMPLATES.values()].filter((t) => t.does.some((a) => a === "video" || a === "animate"))) {
      expect(t.video, t.name).toBeDefined();
      expect(t.workflow.save!.class_type, t.name).toBe("SaveVideoWebsocket");
    }
  });
});

describe("long videos", () => {
  const h3 = TEMPLATES.get("minimax-h3")!;
  const frames = (plan: number[]) => plan.map((s) => Number(videoValues(h3.video!, s, 1344, 768, 8).frames));

  it("chains H3 clips of at most 15 seconds, each next one starting from the last 22 frames", () => {
    expect(h3.continuation).toMatchObject({ overlap: 22, clipSeconds: 15 });
    expect(TEMPLATES.has("minimax-h3-continue")).toBe(false);
    // H3's ref2va checkpoints (Singularity) chain the same way, from references rather than a first frame.
    const ref = TEMPLATES.get("minimax-h3-ref2va")!;
    expect(ref.continuation).toMatchObject({ overlap: 22, clipSeconds: 15, promptPrefix: h3.continuation!.promptPrefix });
    expect(ref.continuation!.workflow.cond!.class_type).toBe("MiniMaxH3ReferenceToVideo");
    expect(ref.continuation!.workflow.anchor!.inputs).toMatchObject({ image: ["tail", 0], audio: ["tail", 1], frame_idx: 0 });
    // Up to H3's longest clip is one clip, with no join to cut at; past it near-equal clips, whose new frames cover what was asked.
    expect(clipPlan(h3.video!, h3.continuation, 15)).toEqual([15]);
    for (const seconds of [16, 30, 60]) {
      const made = frames(clipPlan(h3.video!, h3.continuation, seconds));
      expect(Math.max(...made), `${seconds} s`).toBeLessThanOrEqual(362);
      const added = made[0]! + made.slice(1).reduce((n, f) => n + f - 22, 0);
      // At most one frame step (17) over what was asked, as one clip rounds: 16 s was 413 frames (17.2 s) before.
      expect(added, `${seconds} s`).toBeGreaterThanOrEqual(seconds * 24);
      expect(added, `${seconds} s`).toBeLessThan(seconds * 24 + 17);
    }
    expect(clipPlan(h3.video!, h3.continuation, 16)).toHaveLength(2);
    expect(clipPlan(h3.video!, h3.continuation, 60)).toHaveLength(5);
    // Extending, every clip is a continuation; without one, a template makes one clip.
    const added = frames(clipPlan(h3.video!, h3.continuation, 4, true));
    expect(added).toHaveLength(1);
    expect(added[0]! - 22).toBeGreaterThanOrEqual(96);
    expect(clipPlan(TEMPLATES.get("wan22-t2v-14b")!.video!, undefined, 8)).toEqual([8]);
  });

  it("fills the continuation: the clip so far's tail anchors frame 0 and is the prompt's first frame, and the new clip joins on after its overlap", () => {
    const p = (role: Recipe["parts"][number]["role"], file: string, slot: string | null = null) => ({ role, slot, file, added: false });
    const starter = STARTERS.find((s) => s.id === "minimax-h3-turbo")!;
    const next = fill({ ...h3, workflow: h3.continuation!.workflow }, [
      p("diffusion", "h3.safetensors"), p("lora", "turbo.safetensors", "speed"), p("text_encoder", "vl.safetensors", "qwen3vl_32b"),
      p("vae", "v.safetensors"), p("vae", "a.safetensors", "audio"),
    ], [], { negativePrompt: "", ...starter.defaults, prompt: "x", seed: 2, width: 1344, height: 768, overlap: 22, keep: 1, previous: "lyrica-previous.mp4", ...videoValues(h3.video!, 6, 1344, 768, 8) });
    expect(next.previous!.inputs).toEqual({ file: "lyrica-previous.mp4" });
    expect(next.tail!.inputs).toEqual({ video: ["previous", 0], frames: 22 });
    // The text encoder sees the frame the clip starts from, so the prompt reads against the clip so far, not the
    // still an animate began with: without it, the second clip of an animated still drifted back to the still's shot.
    expect(next.cond!.inputs.first_frame).toEqual(["tail", 0]);
    expect(next.anchor!.inputs).toEqual({ positive: ["cond", 0], vae: ["load_vae", 0], audio_vae: ["load_vae_audio", 0], latent: ["cond", 1], image: ["tail", 0], audio: ["tail", 1], frame_idx: 0 });
    expect(next.guide!.inputs.conditioning).toEqual(["anchor", 0]);
    expect(next.join!.inputs).toEqual({ previous: ["previous", 0], images: ["decode", 0], audio: ["sound", 0], fps: 24, overlap: 22, keep: 1 });
    expect(next.save!.inputs.video).toEqual(["join", 0]);
    expect(JSON.stringify(next)).not.toContain("$");
  });

  it("reads a clip's size, frame count and frame rate from its video track, and whether it has sound", () => {
    expect(mp4Video(clip(1344, 768, 192, 24))).toEqual({ width: 1344, height: 768, frames: 192, fps: 24 });
    expect(mp4Video(mp4(3))).toBeNull();
    // A phone held upright stores its frames lying down and turns them with the track's matrix: [0, 1, -1, 0] is 90°.
    const upright = clip(1920, 1080, 48, 24);
    const matrix = upright.lastIndexOf("tkhd") + 4 + 40;
    [0, 65536, 0, -65536, 0].forEach((v, i) => upright.writeInt32BE(v, matrix + i * 4));
    expect(mp4Video(upright)).toMatchObject({ width: 1080, height: 1920 });
    // Where two joined clips meet, a frame held twice as long: still 24 fps, not 125 frames over 126 frames' time.
    expect(mp4Video(clip(1344, 768, 125, 24, 0, [[62, 512], [1, 1024], [62, 512]]))?.fps).toBe(24);
    // Frame times alternating by a tick average to the true rate.
    expect(mp4Video(clip(1344, 768, 120, 24, 0, [[40, 511], [40, 512], [40, 513]]))?.fps).toBe(24);
    expect([mp4Sound(clip(1344, 768, 192, 24)), mp4Sound(mp4(3))]).toEqual([true, false]);
    // A version 1 media header too short for its 64-bit duration is no clip, not an error.
    const v1 = clip(1344, 768, 192, 24);
    const at = v1.lastIndexOf("mdhd");
    v1[at + 4] = 1;
    expect(mp4Video(v1)).toBeNull();
    expect(mp4Video(PNG)).toBeNull();
  });
});

describe("recipes", () => {
  function book(dir = mkdtempSync(join(tmpdir(), "lyrica-book-"))) {
    return new RecipeBook(dir, TEMPLATES, STARTERS);
  }

  it("reads an older recipe as both and persists its create tier without changing its parts", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-book-"));
    const b = book(dir);
    b.fromStarter(STARTERS[0]!, () => null);
    const old = b.all()[0]!;
    delete old.useFor;
    b.save();
    const reopened = book(dir);
    expect(reopened.get(old.id).useFor).toBe("both");
    writeFileSync(join(dir, "recipes.json"), JSON.stringify([{ ...old, useFor: "slow" }]));
    expect(book(dir).get(old.id).useFor).toBe("both");
    for (const useFor of ["fast", "quality", "both"]) {
      reopened.patch(old.id, { op: "useFor", useFor }, []);
      expect(book(dir).get(old.id)).toMatchObject({ useFor, parts: old.parts, defaults: old.defaults });
    }
    expect(() => reopened.patch(old.id, { op: "useFor", useFor: "slow" }, [])).toThrow("useFor must be fast, quality or both");
    expect(book(dir).get(old.id).useFor).toBe("both");
  });

  it("keeps a small H3 file's limit on a clip's length when a scan found the file", () => {
    const small = STARTERS.find((s) => s.id === "minimax-h3-turbo-w6a8")!;
    const parts = small.parts.map((p) => ({ file: p.path, size: 1, format: "safetensors", role: p.role, slot: p.slot ?? null, arch: p.role === "diffusion" ? "minimax-h3" : null }) as Part);
    const b = book();
    b.propose(parts);
    expect(b.all()[0]).toMatchObject({ template: small.template, longestSeconds: small.longestSeconds });
  });

  it("proposes recipes from matching parts, lists missing ones, and leaves files without a template alone", () => {
    const dir = folder({
      [`${Z}/diffusion_models/z.safetensors`]: Z_DIFFUSION, [`${Z}/text_encoders/qwen_3_4b.safetensors`]: QWEN3,
      "shared/flux1-schnell-fp8.safetensors": FLUX_CKPT, "shared/sd15.safetensors": SD15_CKPT,
    });
    const b = book();
    const parts = scanParts(dir);
    expect(b.propose(parts)).toBe(1);
    const [z] = b.all();
    expect(z).toMatchObject({ state: "proposed", arch: "z-image", template: "z-image", does: ["create"], defaults: { steps: 8, sampler: "res_multistep" } });
    expect(z!.parts).toEqual([
      { role: "diffusion", slot: null, file: `${Z}/diffusion_models/z.safetensors`, added: false },
      { role: "text_encoder", slot: "qwen3", file: `${Z}/text_encoders/qwen_3_4b.safetensors`, added: false },
      { role: "vae", slot: null, file: null, added: false, missing: expect.objectContaining({ source: "huggingface", repo: "Comfy-Org/z_image_turbo", path: "split_files/vae/ae.safetensors" }) },
    ]);
    const files = new Set(parts.map((p) => p.file));
    expect(b.ready(z!, files)).toBe(false);
    // FLUX.1 and SD 1.5 checkpoints have no template here: they stay files. Once ignored, a proposal isn't made again.
    b.setState([z!.id], "ignored");
    expect(b.propose(parts)).toBe(0);
  });

  it("swaps a part only for one of the same role, slot and architecture, and adds LoRAs of its architecture", () => {
    const dir = folder({ "z.safetensors": Z_DIFFUSION, "q.safetensors": QWEN3, "q2.safetensors": QWEN3, "vl.safetensors": QWEN25VL, "ae.safetensors": FLUX_VAE, "sdxl_vae.safetensors": SDXL_VAE, "style.safetensors": Z_LORA });
    const b = book();
    const parts = scanParts(dir);
    b.propose(parts);
    const r = b.all()[0]!;
    expect(() => b.patch(r.id, { op: "swap", role: "text_encoder", slot: "qwen3", file: "vl.safetensors" }, parts)).toThrow("same role, slot and architecture");
    expect(() => b.patch(r.id, { op: "swap", role: "vae", file: "sdxl_vae.safetensors" }, parts)).toThrow("same role, slot and architecture");
    b.patch(r.id, { op: "swap", role: "text_encoder", slot: "qwen3", file: "q2.safetensors" }, parts);
    const copy = b.copy(r.id, "Z, styled");
    b.patch(copy.id, { op: "addLora", file: "style.safetensors", strength: 0.8 }, parts);
    expect(b.get(copy.id)).toMatchObject({ base: r.id, state: "proposed", loras: [{ file: "style.safetensors", strength: 0.8 }] });
    expect(b.get(r.id).loras).toEqual([]);
    expect(() => b.patch(r.id, { op: "addPart", role: "vae", file: "ae.safetensors" }, parts)).toThrow("checkpoint");
  });

  it("confirms and ignores each proposal on its own, and a retry is harmless", () => {
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const starter = STARTERS.find((s) => s.id === "z-image-turbo")!;
    const confirmed = b.fromStarter(starter, () => null).recipe;
    const proposal = b.copy(confirmed.id, "p");
    b.get(proposal.id).state = "proposed";
    const first = b.setState([proposal.id, confirmed.id, "missing"], "confirmed");
    expect(first.done.map((r) => r.id)).toEqual([proposal.id, confirmed.id]);
    expect(first.failed).toEqual([{ id: "missing", message: "No such recipe." }]);
    expect(b.setState([proposal.id], "confirmed")).toMatchObject({ done: [{ id: proposal.id, state: "confirmed" }], failed: [] });
    expect(b.setState([proposal.id], "ignored").failed[0]!.message).toBe("p isn't a proposal.");
  });

  it("downloads the missing parts of a scanned model when its starter is installed", () => {
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const starter = STARTERS.find((s) => s.id === "z-image-turbo")!;
    const main = starter.parts.find((p) => p.role === "diffusion")!;
    const file = `lyrica/${main.source}/${main.repo}/${main.path}`;
    b.propose([{ file, size: 1, format: "safetensors", role: "diffusion", arch: "z-image", slot: null } as Part]);
    b.setState([b.all()[0]!.id], "confirmed");
    const have = (p: (typeof starter.parts)[number]) => (p === main ? file : null);
    for (let i = 0; i < 2; i++) {
      const { recipe, toDownload } = b.fromStarter(starter, have);
      expect(recipe.id).toBe(b.all()[0]!.id);
      expect(recipe.parts.every((p) => p.file && !p.missing)).toBe(true);
      expect(toDownload.map((p) => p.role).sort()).toEqual(["text_encoder", "vae"]);
    }
  });

  it("adds a part a starter gained to its installed recipe, which stays ready at 16 fps until the part is here", () => {
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const starter = STARTERS.find((s) => s.id === "wan2.2-t2v-14b-q5")!;
    const before = { ...starter, parts: starter.parts.filter((p) => p.role !== "interpolator") };
    const { recipe } = b.fromStarter(before, () => null);
    const here = new Set(recipe.parts.map((p) => p.file!));
    expect(b.ready(recipe, here)).toBe(true);
    const again = b.fromStarter(starter, () => null);
    expect(again.recipe.id).toBe(recipe.id);
    expect(again.toDownload.map((p) => p.role)).toContain("interpolator");
    const rife = b.get(recipe.id).parts.find((p) => p.role === "interpolator")!.file!;
    expect(rife).toMatch(/rife_v4\.26\.safetensors$/);
    // Still downloading: ready, 16 fps, and the job's parts leave it out, so no interpolation node runs.
    expect(b.ready(b.get(recipe.id), here)).toBe(true);
    expect(b.describe(b.get(recipe.id), here)).toMatchObject({ ready: true, video: { fps: 16 } });
    const job = fill(TEMPLATES.get("wan22-t2v-14b")!, present(b.get(recipe.id), here), [], { negativePrompt: "", ...starter.defaults, prompt: "x", seed: 1, width: 1280, height: 720,
      ...videoValues(TEMPLATES.get("wan22-t2v-14b")!.video!, 5, 1280, 720, 4) });
    expect(Object.keys(job)).not.toContain("interpolate");
    // Once it's here, 32 fps.
    expect(b.describe(b.get(recipe.id), new Set([...here, rife]))).toMatchObject({ ready: true, video: { fps: 32 } });
  });

  it("puts a starter's settings back on a recipe made from it, and only on one", () => {
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const starter = STARTERS.find((s) => s.id === "z-image-turbo")!;
    const { recipe } = b.fromStarter(starter, () => null);
    b.patch(recipe.id, { op: "defaults", defaults: { steps: 12, width: 640, negativePrompt: "blurry" } }, []);
    expect(b.patch(recipe.id, { op: "starterDefaults" }, []).defaults).toEqual(starter.defaults);
    // A recipe made without its starter's speed LoRA gets the LoRA as a missing part with the starter's 8 steps, so it
    // waits for the download rather than running them without it.
    const h3 = STARTERS.find((s) => s.id === "minimax-h3-turbo")!;
    const old = b.fromStarter({ ...h3, parts: h3.parts.filter((p) => p.role !== "lora"), defaults: { ...h3.defaults, steps: 30, cfg: 5 } }, () => null).recipe;
    const reset = b.patch(old.id, { op: "starterDefaults" }, []);
    expect(reset.defaults).toMatchObject({ steps: 8, cfg: 1 });
    expect(reset.parts.find((p) => p.role === "lora")).toMatchObject({ slot: "speed", file: null, missing: { repo: "lightx2v/Minimax-h3-Turbo" } });
    expect(b.ready(reset, new Set(reset.parts.filter((p) => p.file).map((p) => p.file!)))).toBe(false);
    // A copy is its own recipe: it has no starter to go back to.
    const copy = b.copy(recipe.id, "mine");
    expect(() => b.patch(copy.id, { op: "starterDefaults" }, [])).toThrow(/wasn't made from a starter/);
  });

  it("proposes a scanned MiniMax-H3 with its starter's speed LoRA, missing until it's here", () => {
    const M = "lyrica/huggingface/Comfy-Org/MiniMax-H3";
    const dir = folder({
      [`${M}/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors`]: H3, [`${M}/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors`]: QWEN3VL_32B,
      [`${M}/vae/minimax_h3_video_vae_int8_convrot.safetensors`]: H3_VAE, [`${M}/vae/minimax_h3_audio_vae_fp32.safetensors`]: H3_AUDIO_VAE,
    });
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const parts = scanParts(dir);
    b.propose(parts);
    const r = b.all().find((x) => x.template === "minimax-h3")!;
    const lora = r.parts.find((p) => p.role === "lora")!;
    expect(lora).toMatchObject({ slot: "speed", file: null, missing: { repo: "lightx2v/Minimax-h3-Turbo" } });
    expect(b.ready(r, new Set(parts.map((p) => p.file)))).toBe(false);
  });

  it("installs a starter once, and checks defaults against the request ranges", () => {
    const b = new RecipeBook(mkdtempSync(join(tmpdir(), "lyrica-book-")), TEMPLATES, STARTERS);
    const starter = STARTERS.find((s) => s.id === "z-image-turbo")!;
    const first = b.fromStarter(starter, () => null);
    expect(first.toDownload).toHaveLength(3);
    const again = b.fromStarter(starter, (p) => (p.role === "vae" ? "here.safetensors" : null), (p) => p.role === "text_encoder");
    expect(again.recipe.id).toBe(first.recipe.id);
    expect(again.toDownload.map((p) => p.role)).toEqual(["diffusion"]);
    expect(b.all()).toHaveLength(1);
    const id = first.recipe.id;
    for (const bad of [{ steps: 0 }, { steps: 2.5 }, { width: 1000 }, { width: 2912 }, { cfg: 99 }, { colorMatch: "x" }, { sampler: "a b" }, { negativePrompt: 3 }]) {
      expect(() => b.patch(id, { op: "defaults", defaults: bad }, [])).toThrow();
    }
    // P-H3-Image's template takes sides up to 4096, for its native 8 megapixels.
    const ph3 = b.fromStarter(STARTERS.find((s) => s.id === "p-h3-image-w4a8")!, () => null).recipe;
    expect(() => b.patch(ph3.id, { op: "defaults", defaults: { width: 4096, height: 2048 } }, [])).not.toThrow();
    expect(() => b.patch(ph3.id, { op: "defaults", defaults: { width: 4112 } }, [])).toThrow();
    b.patch(id, { op: "defaults", defaults: { steps: 30, width: 768, sampler: "dpmpp_2m", colorMatch: "wavelet" } }, []);
    expect(b.get(id).defaults).toMatchObject({ steps: 30, width: 768, sampler: "dpmpp_2m" });
    // null takes a default away (a Krea 2 recipe's `enhance` or `refine`: its pass is left out); an unknown key is still refused.
    b.patch(id, { op: "defaults", defaults: { width: null } }, []);
    expect(b.get(id).defaults).not.toHaveProperty("width");
    expect(() => b.patch(id, { op: "defaults", defaults: { nonsense: null } }, [])).toThrow();
  });

  it("turns a recipe a scan made from a starter's files into the starter's, rather than adding a second", () => {
    const dir = folder({ [`${Z}/diffusion_models/z_image_turbo_bf16.safetensors`]: Z_DIFFUSION, [`${Z}/text_encoders/qwen_3_4b.safetensors`]: QWEN3 });
    const b = book();
    b.propose(scanParts(dir));
    const proposed = b.all()[0]!;
    const starter = STARTERS.find((s) => s.id === "z-image-turbo")!;
    const { recipe } = b.fromStarter(starter, () => null);
    expect(b.all()).toHaveLength(1);
    expect(recipe).toMatchObject({ id: proposed.id, name: "Z-Image Turbo", state: "confirmed", starter: "z-image-turbo" });
    // One already in use is kept as it is, and counts as the starter's.
    const c = book();
    c.propose(scanParts(dir));
    c.setState([c.all()[0]!.id], "confirmed");
    expect(c.fromStarter(starter, () => null).recipe).toMatchObject({ name: "z image turbo bf16", starter: "z-image-turbo" });
    expect(c.all()).toHaveLength(1);
  });

  it("keeps a scan's recipe that shares only the main file with a starter, and makes the starter its own", () => {
    const K = "lyrica/huggingface/Comfy-Org/Krea-2";
    const dir = folder({ [`${K}/diffusion_models/krea2_turbo_fp8_scaled.safetensors`]: KREA2_DIFFUSION, [`${K}/text_encoders/qwen3vl_4b_fp8_scaled.safetensors`]: QWEN3VL });
    const b = book();
    b.propose(scanParts(dir));
    b.setState([b.all()[0]!.id], "confirmed");
    const scanned = b.all()[0]!;
    // Turbo Uncensored has Turbo's diffusion model but its own (Civitai) encoder: a second recipe, and the encoder downloads.
    const { recipe, toDownload } = b.fromStarter(STARTERS.find((s) => s.id === "krea2-turbo-uncensored")!, () => null);
    expect(recipe.id).not.toBe(scanned.id);
    expect(b.get(scanned.id).starter).toBeNull();
    expect(toDownload.map((p) => p.source)).toContain("civitai");
    expect(b.all()).toHaveLength(2);
  });

  it("tags a starter's recipe fast or quality, and two starters on one model make two recipes", () => {
    const b = book();
    const quality = b.fromStarter(STARTERS.find((s) => s.id === "realism-stable-yogi-3")!, () => null).recipe;
    const fast = b.fromStarter(STARTERS.find((s) => s.id === "realism-stable-yogi-3-fast")!, () => null).recipe;
    expect([quality.useFor, fast.useFor]).toEqual(["quality", "fast"]);
    expect(fast.id).not.toBe(quality.id);
    expect(fast.parts.map((p) => p.file)).toEqual(quality.parts.map((p) => p.file));
    expect(b.fromStarter(STARTERS.find((s) => s.id === "z-image-turbo")!, () => null).recipe.useFor).toBe("both");
  });

  it("fills a template with loaders, LoRAs and values, and nothing else", () => {
    const t = TEMPLATES.get("z-image")!;
    const wf = fill(t, [
      { role: "diffusion", slot: null, file: "z.safetensors", added: false },
      { role: "text_encoder", slot: "qwen3", file: "q.gguf", added: false },
      { role: "vae", slot: null, file: "ae.safetensors", added: false },
    ], [{ file: "style.safetensors", strength: 0.8 }], { prompt: "a cat", negativePrompt: "", width: 1024, height: 768, count: 2, steps: 8, cfg: 1, seed: 7, sampler: "euler", scheduler: "simple", shift: 3 });
    expect(wf.load_model).toEqual({ class_type: "UNETLoader", inputs: { unet_name: "z.safetensors", weight_dtype: "default" } });
    expect(wf.load_clip).toEqual({ class_type: "CLIPLoaderGGUF", inputs: { clip_name: "q.gguf", type: "lumina2" } });
    expect(wf.lora_0).toEqual({ class_type: "LoraLoaderModelOnly", inputs: { model: ["load_model", 0], lora_name: "style.safetensors", strength_model: 0.8 } });
    expect(wf.shift!.inputs.model).toEqual(["lora_0", 0]);
    expect(wf.latent!.inputs).toEqual({ width: 1024, height: 768, batch_size: 2 });
    expect(JSON.stringify(wf)).not.toContain("$");

    const starter = STARTERS.find((s) => s.id === "qwen-image-2.1-turbo")!;
    const qi21Parts = [
      { role: "diffusion" as const, slot: null, file: "q.safetensors", added: false },
      { role: "text_encoder" as const, slot: "qwen3vl_8b", file: "vl.safetensors", added: false },
      { role: "vae" as const, slot: null, file: "v.safetensors", added: false },
    ];
    // One template creates on a new canvas and edits on the image's own.
    const qi21New = fill(TEMPLATES.get("qwen-image-2.1")!, qi21Parts, [], { negativePrompt: "", ...starter.defaults, prompt: "x", count: 1, seed: 1 });
    expect(qi21New.sample!.inputs.latent_image).toEqual(["canvas", 0]);
    expect(Object.keys(qi21New)).not.toContain("load");
    expect(qi21New.encode!.inputs).not.toHaveProperty("images.image_1");
    expect(JSON.stringify(qi21New)).not.toContain("$");
    // Turbo samples on its own sigmas; the base model, with none, on steps and a scheduler.
    expect(qi21New.sigmas!.class_type).toBe("ManualSigmas");
    expect(qi21New).not.toHaveProperty("scheduled");
    const qi21BaseStarter = STARTERS.find((s) => s.id === "qwen-image-2.1")!;
    const qi21Base = fill(TEMPLATES.get("qwen-image-2.1")!, qi21Parts, [], { negativePrompt: "", ...qi21BaseStarter.defaults, prompt: "x", count: 1, seed: 1 });
    expect(qi21Base).not.toHaveProperty("sigmas");
    expect(qi21Base.scheduled!.inputs).toEqual({ model: ["cache", 0], scheduler: "simple", steps: 25, denoise: 1 });
    // CFG 1 is one pass a step.
    expect(qi21Base.guider!.inputs).toMatchObject({ model: ["cache", 0], cfg: 1 });
    // Max Realism samples res_2s on beta.
    const qi21Real = fill(TEMPLATES.get("qwen-image-2.1")!, qi21Parts, [], { negativePrompt: "", ...STARTERS.find((s) => s.id === "qwen-image-2.1-max-realism")!.defaults, prompt: "x", count: 1, seed: 1 });
    expect(qi21Real.sampler!.inputs.sampler_name).toBe("res_2s");
    expect(qi21Real.scheduled!.inputs).toMatchObject({ scheduler: "beta", steps: 25 });
    expect(qi21Real.guider!.inputs).toMatchObject({ model: ["cache", 0], cfg: 1 });
    expect(JSON.stringify(qi21Real)).not.toContain("$");
    // Every 2.1 starter decodes with the texture-fix VAE.
    for (const st of STARTERS.filter((x) => x.template === "qwen-image-2.1")) expect(st.parts.find((x) => x.role === "vae")!.repo, st.id).toBe("madebyollin/texture-fix-vae-for-qwen-image-2.1");
    expect(qi21Base.sample!.inputs.sigmas).toEqual(["scheduled", 0]);
    expect(JSON.stringify(qi21Base)).not.toContain("$");
    const qi21 = fill(TEMPLATES.get("qwen-image-2.1")!, [
      { role: "diffusion", slot: null, file: "q.safetensors", added: false },
      { role: "text_encoder", slot: "qwen3vl_8b", file: "vl.safetensors", added: false },
      { role: "vae", slot: null, file: "v.safetensors", added: false },
    ], [], { negativePrompt: "", ...starter.defaults, prompt: "x", count: 2, seed: 1, image: "lyrica-image.png", reference1: "lyrica-ref.png", seen: 1, editSize: 3.5 });
    expect(qi21.load_clip).toEqual({ class_type: "CLIPLoader", inputs: { clip_name: "vl.safetensors", type: "qwen_image" } });
    expect(qi21.encode!.inputs).toMatchObject({ "images.image_1": ["sized", 0], "images.image_2": ["ref1_sized", 0], resolution: 0 });
    // The photo keeps the size the job worked out for it; a reference is scaled to a megapixel.
    expect(qi21.sized!.inputs).toMatchObject({ image: ["load", 0], megapixels: 3.5, resolution_steps: 32 });
    expect(qi21.ref1_sized!.inputs).toMatchObject({ image: ["ref1", 0], megapixels: 1 });
    expect(qi21.encode!.inputs).not.toHaveProperty("images.image_3");
    expect(qi21.sigmas!.inputs.sigmas).toMatch(/^1\.0, .*, 0$/);
    expect(qi21.batch!.inputs).toEqual({ samples: ["encode", 2], amount: 2 });
    expect(qi21.sample!.inputs.latent_image).toEqual(["batch", 0]);
    expect(qi21.save!.inputs.images).toEqual(["decode", 0]);
    expect(Object.keys(qi21)).not.toContain("inpaint");
    expect(JSON.stringify(qi21)).not.toContain("$");
    // A masked edit goes through LanPaint on the part of the image around the mask, and only the masked part goes back into the original.
    const qi21Masked = fill(TEMPLATES.get("qwen-image-2.1")!, qi21Parts, [], { negativePrompt: "", ...starter.defaults, prompt: "x", count: 2, seed: 1, image: "lyrica-image.png", mask: "lyrica-mask.png", seen: 1, maskMegapixels: 1.5, editSize: 3.5 });
    expect(qi21Masked.masked!.inputs).toMatchObject({ image: ["crop", 2], mask: ["crop", 1] });
    // The crop grows the mask a little once it is the image's size, so the old outline at its edge is redrawn too.
    expect(qi21Masked).not.toHaveProperty("grown");
    expect(qi21Masked.crop!.inputs).toEqual({ image: ["load", 0], mask: ["mask", 0], megapixels: 1.5, grow: 24 });
    expect(qi21Masked.batch!.inputs.samples).toEqual(["masked", 0]);
    expect(qi21Masked.inpaint!.class_type).toBe("LanPaint_SamplerCustomAdvanced");
    expect(qi21Masked.inpaint!.inputs).toMatchObject({ guider: ["guider", 0], sigmas: ["sigmas", 0], latent_image: ["batch", 0] });
    expect(qi21Masked.merged!.inputs).toMatchObject({ blend_overlap: 31, samples: ["inpaint", 0], image: ["originals", 0], mask: ["crop", 1] });
    expect(qi21Masked.pasted!.inputs).toMatchObject({ destination: ["whole", 0], source: ["merged", 0], x: ["crop", 3], y: ["crop", 4] });
    // The merge keeps as many images as the original has, so a batch repeats it.
    expect(qi21Masked.originals!.inputs).toEqual({ image: ["crop", 0], amount: 2 });
    expect(qi21Masked.whole!.inputs).toEqual({ image: ["load", 0], amount: 2 });
    expect(qi21Masked.save!.inputs.images).toEqual(["pasted", 0]);
    expect(qi21Masked.encode!.inputs["images.image_1"]).toEqual(["shown", 0]);
    expect(Object.keys(qi21Masked)).not.toContain("sized");
    expect(JSON.stringify(qi21Masked)).not.toContain("$");
    // Replacing the masked part: the encoder doesn't see the image, so the old object's shape doesn't come back.
    const qi21Replace = fill(TEMPLATES.get("qwen-image-2.1")!, qi21Parts, [], { negativePrompt: "", ...starter.defaults, prompt: "x", count: 1, seed: 1, image: "lyrica-image.png", mask: "lyrica-mask.png", maskMegapixels: 1.5 });
    expect(qi21Replace.encode!.inputs).not.toHaveProperty("images.image_1");
    expect(qi21Replace.masked!.inputs.image).toEqual(["crop", 2]);

    // FLUX.3 klein: references guide a create on the recipe's canvas; an edit's follow its image.
    const kleinParts = [
      { role: "diffusion" as const, slot: null, file: "k.safetensors", added: false },
      { role: "text_encoder" as const, slot: "qwen3vl", file: "te.safetensors", added: false },
      { role: "vae" as const, slot: null, file: "v.safetensors", added: false },
    ];
    const klein = (more: Record<string, string>) => fill(TEMPLATES.get("flux3-klein")!, kleinParts, [], { negativePrompt: "", ...STARTERS.find((s) => s.id === "flux3-klein")!.defaults, prompt: "x", count: 2, seed: 1, ...more });
    const kleinNew = klein({ reference1: "a.png", reference2: "b.png" });
    expect(kleinNew.guided!.inputs).toMatchObject({ positive: ["pos", 0], negative: ["neg", 0], "images.image0": ["ref1", 0], "images.image1": ["ref2", 0] });
    expect(kleinNew.guided!.inputs).not.toHaveProperty("images.image2");
    expect(kleinNew.sample!.inputs).toMatchObject({ positive: ["guided", 0], negative: ["guided", 1], latent_image: ["canvas", 0] });
    const kleinEdit = klein({ image: "i.png", reference1: "a.png" });
    expect(kleinEdit).not.toHaveProperty("guided");
    expect(kleinEdit.sample!.inputs).toMatchObject({ positive: ["refs", 0], negative: ["refs", 1], latent_image: ["batch", 0] });
    expect(klein({}).sample!.inputs).toMatchObject({ positive: ["pos", 0], negative: ["neg", 0], latent_image: ["canvas", 0] });

    // P-H3-Image: an edit at the image's own shape, scaled to 4 MP, with references after it; a create on the recipe's canvas
    // at its native 8 MP, past the 2048 other templates stop at.
    const ph3Starter = STARTERS.find((s) => s.id === "p-h3-image")!;
    const ph3Parts = [
      { role: "diffusion" as const, slot: null, file: "p.safetensors", added: false },
      { role: "text_encoder" as const, slot: "ph3", file: "te.safetensors", added: false },
      { role: "vae" as const, slot: null, file: "v.safetensors", added: false },
    ];
    const ph3Edit = fill(TEMPLATES.get("p-h3-image")!, ph3Parts, [], { negativePrompt: "", ...ph3Starter.defaults, prompt: "x", count: 1, seed: 1, image: "lyrica-image.png", reference1: "lyrica-ref.png", seen: 1 });
    expect(ph3Edit.load_clip).toEqual({ class_type: "CLIPLoader", inputs: { clip_name: "te.safetensors", type: "minimax" } });
    expect(ph3Edit.fit!.inputs).toMatchObject({ image: ["load", 0], megapixels: 4, resolution_steps: 32 });
    expect(ph3Edit.edit!.inputs).toMatchObject({ width: 0, height: 0, "images.image_1": ["fit", 0], "images.image_2": ["ref1", 0], vae: ["load_vae", 0] });
    expect(ph3Edit.edit!.inputs).not.toHaveProperty("images.image_3");
    expect(Object.keys(ph3Edit)).not.toContain("create");
    // Guidance-distilled: no CFG, the shift at 1/1 and Pruna's 8 sigmas.
    expect(ph3Edit.shift!.inputs).toEqual({ model: ["load_model", 0], shift_video: 1, shift_audio: 1 });
    expect(ph3Edit.guide!.inputs).toEqual({ model: ["shift", 0], conditioning: ["edit", 0] });
    expect(ph3Edit.sample!.inputs.latent_image).toEqual(["edit", 1]);
    expect(ph3Edit.sigmas!.inputs.sigmas).toMatch(/^1\.0, .*0\.528718, 0\.0$/);
    expect(JSON.stringify(ph3Edit)).not.toContain("$");
    const ph3New = fill(TEMPLATES.get("p-h3-image")!, ph3Parts, [], { negativePrompt: "", ...ph3Starter.defaults, prompt: "x", count: 1, seed: 1 });
    expect(ph3New.create!.inputs).toMatchObject({ width: 2912, height: 2912 });
    expect(ph3New.create!.inputs).not.toHaveProperty("images.image_1");
    expect(ph3New.sample!.inputs.latent_image).toEqual(["create", 1]);
    expect(Object.keys(ph3New)).not.toContain("load");
    expect(JSON.stringify(ph3New)).not.toContain("$");

    // MiniMax-H3-Image: P-H3-Image's shape on MiniMax's own conditioning node, with H3's 32B encoder, no shift, and its
    // 6 distilled steps on a scheduler; a create at 4096² (its card's 16 MP), an edit at the picture's own shape scaled to 16 MP.
    const h3iStarter = STARTERS.find((s) => s.id === "minimax-h3-image")!;
    const h3iParts = [
      { role: "diffusion" as const, slot: null, file: "i.safetensors", added: false },
      { role: "text_encoder" as const, slot: "qwen3vl_32b", file: "vl.safetensors", added: false },
      { role: "vae" as const, slot: null, file: "v.safetensors", added: false },
    ];
    const h3iEdit = fill(TEMPLATES.get("minimax-h3-image")!, h3iParts, [], { negativePrompt: "", ...h3iStarter.defaults, prompt: "x", count: 1, seed: 1, image: "lyrica-image.png", reference1: "lyrica-ref.png", seen: 1 });
    expect(h3iEdit.edit!.class_type).toBe("MiniMaxH3ImageConditioning");
    expect(h3iEdit.size).toEqual({ class_type: "GetImageSize", inputs: { image: ["fit", 0] } });
    expect(h3iEdit.edit!.inputs).toMatchObject({ width: ["size", 0], height: ["size", 1], "images.image_1": ["fit", 0], "images.image_2": ["ref1", 0], clip: ["load_clip", 0] });
    expect(h3iEdit.fit!.inputs).toMatchObject({ megapixels: 16 });
    expect(h3iEdit.guide!.inputs).toEqual({ model: ["load_model", 0], conditioning: ["edit", 0] });
    expect(h3iEdit.schedule!.inputs).toMatchObject({ steps: 6, scheduler: "simple" });
    expect(Object.keys(h3iEdit)).not.toContain("shift");
    expect(JSON.stringify(h3iEdit)).not.toContain("$");
    const h3iNew = fill(TEMPLATES.get("minimax-h3-image")!, h3iParts, [], { negativePrompt: "", ...h3iStarter.defaults, prompt: "x", count: 1, seed: 1 });
    expect(h3iNew.create!.inputs).toMatchObject({ width: 4096, height: 4096 });
    expect(h3iNew.sample!.inputs.latent_image).toEqual(["create", 1]);
    expect(JSON.stringify(h3iNew)).not.toContain("$");

    const krea = fill(TEMPLATES.get("krea2")!, [
      { role: "diffusion", slot: null, file: "k.safetensors", added: false },
      { role: "text_encoder", slot: "qwen3vl", file: "vl.safetensors", added: false },
      { role: "vae", slot: null, file: "v.safetensors", added: false },
    ], [], { prompt: "x", negativePrompt: "blurry", width: 1024, height: 1024, count: 1, steps: 28, cfg: 4.5, seed: 1, sampler: "euler", scheduler: "simple", shift: 2 });
    expect(krea.load_clip).toEqual({ class_type: "CLIPLoader", inputs: { clip_name: "vl.safetensors", type: "krea2" } });
    // Krea 2 (Raw) samples with real CFG, so the negative prompt is encoded; Turbo's CFG 1 skips it.
    expect(krea.neg!.inputs).toEqual({ text: "blurry", clip: ["load_clip", 0] });
    expect(JSON.stringify(krea)).not.toContain("$");
    // Plain Krea 2: the model as loaded, shifted, into one KSampler, decoded. Its shift is Flux's (mu), the
    // same at every size: the template's default, 1.15, is the model's own, so a recipe that sets none runs as before.
    expect(Object.keys(krea).filter((k) => !k.startsWith("load_"))).toEqual(["pos", "neg", "latent", "shift", "sample", "decode", "save"]);
    expect(krea.shift).toEqual({ class_type: "ModelSamplingFlux", inputs: { model: ["load_model", 0], max_shift: 2, base_shift: 2, width: 1024, height: 1024 } });
    expect(krea.sample!.inputs.model).toEqual(["shift", 0]);
    // Raw's shift follows the size, as Krea's sampling.py draws it: 0.5 at 256×256 to 1.15 at 1280×1280.
    const raw = fill(TEMPLATES.get("krea2")!, [
      { role: "diffusion", slot: null, file: "k.safetensors", added: false },
      { role: "text_encoder", slot: "qwen3vl", file: "vl.safetensors", added: false },
      { role: "vae", slot: null, file: "v.safetensors", added: false },
    ], [], { ...STARTERS.find((s) => s.id === "krea2-raw")!.defaults, prompt: "x", negativePrompt: "", width: 1280, height: 1280, count: 1, seed: 1 });
    expect(raw).not.toHaveProperty("shift");
    expect(raw.sample!.inputs).toMatchObject({ model: ["shift_by_size", 0], cfg: 4.5 });
    const line = raw.shift_by_size!.inputs as { max_shift: number; base_shift: number; width: number; height: number };
    // ComfyUI's ModelSamplingFlux.
    const slope = (line.max_shift - line.base_shift) / (4096 - 256);
    expect((line.width * line.height / 256) * slope + line.base_shift - slope * 256).toBeCloseTo(1.15, 10);
    expect(JSON.stringify(raw)).not.toContain("$");
    expect(TEMPLATES.get("krea2")!.defaults).toEqual({ shift: 1.15 });
    expect(krea.decode!.inputs.samples).toEqual(["sample", 0]);

    // The workflow the operator picked: the enhancer patches the model, and a second pass reworks the first's latent.
    const kreaParts = [
      { role: "diffusion" as const, slot: null, file: "k.safetensors", added: false },
      { role: "text_encoder" as const, slot: "qwen3vl", file: "vl.safetensors", added: false },
      { role: "vae" as const, slot: null, file: "v.safetensors", added: false },
    ];
    const starterOf = (id: string) => JSON.parse(readFileSync(new URL(`../starters/image/${id}.json`, import.meta.url), "utf8"));
    const base = { prompt: "x", negativePrompt: "", count: 1, seed: 1, shift: 1.15, refineSteps: 8, refineSampler: "res_2s", refineScheduler: "bong_tangent", refineEta: 0.9 };
    const tuned = fill(TEMPLATES.get("krea2")!, kreaParts, [{ file: "style.safetensors", strength: 0.8 }], { ...base, ...starterOf("krea2-turbo-uncensored").defaults });
    expect(tuned.enhance).toEqual({ class_type: "ComfyUI-Krea2T-Enhancer", inputs: { model: ["lora_0", 0], enabled: true, strength: 1.5, debug: false } });
    expect(tuned.shift!.inputs.model).toEqual(["enhance", 0]);
    expect(tuned.sample!.inputs.model).toEqual(["shift", 0]);
    expect(tuned.refine_rk).toMatchObject({
      class_type: "ClownsharKSampler_Beta",
      inputs: { model: ["shift", 0], latent_image: ["sample", 0], sampler_name: "res_2s", scheduler: "bong_tangent", eta: 0.9, steps: 8, denoise: 0.2 },
    });
    expect(tuned.decode!.inputs.samples).toEqual(["refine_rk", 0]);
    expect(tuned).not.toHaveProperty("sample_rk");
    // With `eta`, the first pass is RES4LYF's sampler instead of KSampler.
    const rk = fill(TEMPLATES.get("krea2")!, kreaParts, [], { ...base, steps: 8, cfg: 1, sampler: "res_2s", scheduler: "bong_tangent", eta: 0.7, width: 1024, height: 1024 });
    expect(rk).not.toHaveProperty("sample");
    expect(rk.sample_rk).toMatchObject({ class_type: "ClownsharKSampler_Beta", inputs: { model: ["shift", 0], eta: 0.7, sampler_name: "res_2s" } });
    expect(rk.decode!.inputs.samples).toEqual(["sample_rk", 0]);
  });

  it("sizes a recipe by its largest stage plus the VAE, as ComfyUI loads one stage at a time", () => {
    const GB = 1e9;
    const parts = [
      { file: "z.safetensors", size: 12.3 * GB }, { file: "qwen3.safetensors", size: 8 * GB },
      { file: "ae.safetensors", size: 0.3 * GB }, { file: "style.safetensors", size: 0.5 * GB },
    ];
    const z = {
      parts: [
        { role: "diffusion" as const, slot: null, file: "z.safetensors", added: false },
        { role: "text_encoder" as const, slot: "qwen3", file: "qwen3.safetensors", added: false },
        { role: "vae" as const, slot: null, file: "ae.safetensors", added: false },
      ],
      loras: [],
    };
    // Z-Image Turbo on a 16 GB card: 12.6 GB, not the 20.6 GB of every part at once.
    expect(recipeSize(z, parts)).toBeCloseTo(12.6 * GB);
    expect(recipeSize({ ...z, loras: [{ file: "style.safetensors", strength: 1 }] }, parts)).toBeCloseTo(13.1 * GB);
    // An encoder larger than the diffusion model sets the peak.
    expect(recipeSize(z, [...parts.slice(1), { file: "z.safetensors", size: 4 * GB }])).toBeCloseTo(8.3 * GB);
    // A video model's two experts run one after the other, each with its own LoRA; both VAEs stay.
    const sizes = [{ file: "h", size: 14 * GB }, { file: "l", size: 14 * GB }, { file: "lh", size: 0.6 * GB }, { file: "ll", size: 0.6 * GB },
      { file: "t", size: 6.7 * GB }, { file: "v", size: 0.3 * GB }, { file: "a", size: 0.1 * GB }];
    const wan = { loras: [], parts: [
      { role: "diffusion" as const, slot: "high", file: "h", added: false }, { role: "diffusion" as const, slot: "low", file: "l", added: false },
      { role: "lora" as const, slot: "high", file: "lh", added: false }, { role: "lora" as const, slot: "low", file: "ll", added: false },
      { role: "text_encoder" as const, slot: "umt5", file: "t", added: false }, { role: "vae" as const, slot: null, file: "v", added: false },
      { role: "vae" as const, slot: "audio", file: "a", added: false },
    ] };
    expect(recipeSize(wan, sizes)).toBeCloseTo(15 * GB);
  });
});

describe("ComfyUI jobs", () => {
  it("blanks the uploads and clears the history after a job", async () => {
    const fake = await fakeComfy();
    open.push(fake);
    const { pngs } = await new Comfy(fake.url).run({ image: PNG }, () => ({}));
    expect(pngs).toHaveLength(1);
    expect(fake.seen.uploads).toEqual(["lyrica-image.png", "lyrica-image.png"]);
    expect(fake.seen.uploadBodies[0]!.includes(PNG)).toBe(true);
    expect(fake.seen.uploadBodies[1]!.includes(PNG)).toBe(false);
    expect(fake.seen.historyCleared).toBe(1);
    expect(fake.seen.interrupted).toEqual([]);
  });

  it("joins a clip too long for one websocket message, and starts the next clip afresh", async () => {
    const fake = await fakeComfy({ pieces: true });
    open.push(fake);
    const comfy = new Comfy(fake.url);
    const make = () => comfy.runVideo({}, () => ({ save: { class_type: "SaveVideoWebsocket", inputs: {} } }), 10_000);
    for (const made of [await make(), await make()]) expect(made).toEqual({ video: MP4, poster: PNG });
  });

  it("says which nodes ComfyUI refused a workflow over, never an input's value", async () => {
    // A custom node that didn't load (RES4LYF on a read-only disk), and a bad input on another node.
    const fake = await fakeComfy({ refuse: () => ({
      error: { type: "missing_node_type", message: "Node 'secret words' not found.", extra_info: { node_id: "s", class_type: "ClownsharKSampler_Beta" } },
      node_errors: { pos: { errors: [{ details: "text: secret words" }], class_type: "CLIPTextEncode" } },
    }) });
    open.push(fake);
    const graph = { s: { class_type: "ClownsharKSampler_Beta", inputs: {} }, pos: { class_type: "CLIPTextEncode", inputs: { text: "secret words" } } };
    const err = await new Comfy(fake.url).run({}, () => graph).catch((e: Error) => e);
    expect(err).toMatchObject({ status: 503, code: "model_unavailable", message: "ComfyUI refused the workflow (missing_node_type: ClownsharKSampler_Beta, CLIPTextEncode)." });
    expect(String((err as Error).message)).not.toMatch(/secret/);
  });

  it("runs ComfyUI only while a recipe is loaded, and stops it at once on pause", async () => {
    const fake = await fakeComfy();
    open.push(fake);
    const dir = mkdtempSync(join(tmpdir(), "comfy-gate-"));
    const status = join(dir, "status.json");
    const asked = () => JSON.parse(readFileSync(join(dir, "comfyui-0.json"), "utf8")) as { run: boolean; attempt?: string };
    const comfy = new Comfy(fake.url, undefined, undefined, { state: join(dir, "comfyui-0.json"), status });
    expect(asked().run).toBe(false);
    const recipe = (id: string) => ({ id }) as never;
    // A load waits until gate.py says a ComfyUI for this attempt runs, not one still stopping.
    writeFileSync(status, JSON.stringify({ attempt: "older" }));
    let loaded = false;
    const load = comfy.load(recipe("a")).then(() => { loaded = true; });
    await new Promise((r) => setTimeout(r, 700));
    expect(loaded).toBe(false);
    writeFileSync(status, JSON.stringify({ attempt: asked().attempt }));
    await load;
    // Switching recipes keeps it running; the last one going stops it a moment later.
    await comfy.unload(recipe("a"));
    const switching = comfy.load(recipe("b"));
    writeFileSync(status, JSON.stringify({ attempt: asked().attempt }));
    await switching;
    await comfy.unload(recipe("b"));
    expect(asked().run).toBe(true);
    await new Promise((r) => setTimeout(r, 2_200));
    expect(asked().run).toBe(false);
    // Pause stops it at once.
    const again = comfy.load(recipe("c"));
    writeFileSync(status, JSON.stringify({ attempt: asked().attempt }));
    await again;
    await comfy.reset();
    expect(asked().run).toBe(false);
    // Unloaded for another server's model, it stops at once, and the unload ends only when gate.py says it stopped.
    const last = comfy.load(recipe("d"));
    writeFileSync(status, JSON.stringify({ attempt: asked().attempt }));
    await last;
    let gone = false;
    const release = comfy.unload(recipe("d"), true).then(() => { gone = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(asked().run).toBe(false);
    expect(gone).toBe(false);
    writeFileSync(status, JSON.stringify({ attempt: null }));
    await release;
  });

  it("has gate.py empty all of ComfyUI's folders when it stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "comfy-gate-"));
    const comfyui = join(dir, "comfyui");
    // Leaves a file in each folder it is given, as a job would.
    writeFileSync(comfyui, '#!/bin/sh\nfor a in "$@"; do [ -d "$a" ] && echo x > "$a/left"; done\nexec sleep 30\n', { mode: 0o755 });
    const ask = (run: boolean) => writeFileSync(join(dir, "comfyui-0.json"), JSON.stringify({ run, attempt: "a" }));
    ask(true);
    const env = { ...process.env, COMFY_SERVING: dir, COMFY_STATUS: join(dir, "status"), COMFY_FOLDERS: join(dir, "folders"), CUDA_VISIBLE_DEVICES: "", HIP_VISIBLE_DEVICES: "" };
    const gate = (await import("node:child_process")).spawn("python3", [join(host, "comfyui/gate.py"), comfyui], { env, stdio: "ignore" });
    const left = () => (existsSync(join(dir, "folders/0")) ? readdirSync(join(dir, "folders/0"), { recursive: true }) as string[] : []).filter((f) => f.endsWith("left")).sort();
    try {
      await vi.waitFor(() => expect(left()).toEqual(["input/left", "output/left", "temp/left", "user/left"]), 10_000);
      ask(false);
      await vi.waitFor(() => expect(left()).toEqual([]), 10_000);
    } finally {
      gate.kill("SIGTERM");
    }
  });

  it("fails at once, and says why, on a GPU ComfyUI's PyTorch can't run", async () => {
    const fake = await fakeComfy();
    open.push(fake);
    const dir = mkdtempSync(join(tmpdir(), "comfy-gate-"));
    const status = join(dir, "status.json");
    const why = "Tesla V100 is sm_70, and this ComfyUI's PyTorch has kernels only for sm_75, so it can't make images on it.";
    writeFileSync(status, JSON.stringify({ attempt: null, unsupported: why }));
    const comfy = new Comfy(fake.url, undefined, undefined, { state: join(dir, "comfyui-0.json"), status });
    expect(comfy.problem).toBe(why);
    await expect(comfy.load({ id: "a" } as never)).rejects.toMatchObject({ status: 503, message: why });
    expect(JSON.parse(readFileSync(join(dir, "comfyui-0.json"), "utf8")).run).toBe(false);
  });

  it("queues nothing when the client goes away before the prompt is sent", async () => {
    const fake = await fakeComfy();
    open.push(fake);
    const abort = new AbortController();
    const run = new Comfy(fake.url).run({ image: PNG }, () => (abort.abort(), {}), abort.signal);
    await expect(run).rejects.toThrow();
    expect(fake.seen.prompts).toEqual([]);
    expect(fake.seen.uploadBodies.at(-1)!.includes(PNG)).toBe(false);
  });

  it("refuses an image whose header claims too many pixels", () => {
    const huge = Buffer.from(PNG);
    huge.writeUInt32BE(9000, 16);
    expect(() => inputImage(huge.toString("base64"), "image")).toThrow("8192 pixels");
    huge.writeUInt32BE(8000, 16);
    huge.writeUInt32BE(8000, 20);
    expect(() => inputImage(huge.toString("base64"), "image")).toThrow("36 megapixels");
    expect(inputImage(PNG.toString("base64"), "image")).toEqual(PNG);
  });

  it("takes an input image over 20 MB (a 4096-pixel PNG) and refuses one over 64 MB", () => {
    const big = Buffer.concat([PNG, Buffer.alloc(30 * 1024 * 1024)]);
    expect(inputImage(big.toString("base64"), "references").length).toBe(big.length);
    const huge = Buffer.concat([PNG, Buffer.alloc(64 * 1024 * 1024)]);
    expect(() => inputImage(huge.toString("base64"), "references")).toThrow("references is larger than 64 MB.");
  });

  it("fails a job when ComfyUI is off or hangs, and the next job still runs", async () => {
    // Accepts connections and never answers, as a ComfyUI stuck loading.
    const sockets: net.Socket[] = [];
    const stuck = net.createServer((sock) => sockets.push(sock));
    await new Promise<void>((r) => stuck.listen(0, "127.0.0.1", r));
    open.push({ close: () => { for (const x of sockets) x.destroy(); stuck.close(); } });
    const { port } = stuck.address() as AddressInfo;
    const comfy = new Comfy(`http://127.0.0.1:${port}`, 60_000, 100, undefined, 300);
    await expect(comfy.run({ image: PNG }, () => ({}))).rejects.toThrow("didn't answer");
    await expect(comfy.run({}, () => ({}))).rejects.toThrow("didn't answer");
    // Off entirely, for longer than a start takes.
    stuck.close();
    for (const x of sockets) x.destroy();
    await expect(comfy.run({ image: PNG }, () => ({}))).rejects.toThrow("didn't answer");
    // It crashed, and gate.py starts it again: the job waits for it.
    const job = new Comfy(`http://127.0.0.1:${port}`).run({ image: PNG }, () => ({}));
    setTimeout(async () => open.push(await fakeComfy({ port })), 200);
    expect((await job).pngs).toHaveLength(1);
  });

  it("interrupts and dequeues a job that times out or is cancelled", async () => {
    const fake = await fakeComfy({ hang: true });
    open.push(fake);
    await expect(new Comfy(fake.url, 50).run({ image: PNG }, () => ({}))).rejects.toThrow("took too long");
    const [first] = fake.seen.ids;
    expect(fake.seen).toMatchObject({ interrupted: [first], deleted: [first], historyCleared: 1 });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    await expect(new Comfy(fake.url).run({}, () => ({}), abort.signal)).rejects.toThrow("cancelled");
    expect(fake.seen).toMatchObject({ interrupted: fake.seen.ids, deleted: fake.seen.ids });
  });

  it("waits for a ComfyUI slow to accept a workflow, rather than leaving the job running unseen", async () => {
    // A 3090 host swapping a 30 GB model took over 30 s to answer /prompt, then queued the job anyway.
    const fake = await fakeComfy({ slow: 300 });
    open.push(fake);
    const { pngs } = await new Comfy(fake.url, 60_000, 100).run({}, () => ({}));
    expect(pngs).toHaveLength(1);
    expect(fake.seen.interrupted).toEqual([]);
    // One that never gets its answer within the job's time still knows the job's ID, and stops it.
    const stuck = await fakeComfy({ slow: 500 });
    open.push(stuck);
    await expect(new Comfy(stuck.url, 100, 100).run({}, () => ({}))).rejects.toThrow("took too long");
    expect(stuck.seen.ids).toHaveLength(1);
    expect(stuck.seen).toMatchObject({ interrupted: stuck.seen.ids, deleted: stuck.seen.ids });
  });
});

describe("job progress", () => {
  it("counts only the samplers an output needs, each equally, as 95% of the job", () => {
    const seen: number[] = [];
    const prompt = {
      high: { class_type: "KSamplerAdvanced", inputs: { model: ["m", 0] } },
      low: { class_type: "KSamplerAdvanced", inputs: { latent_image: ["high", 0] } },
      unused: { class_type: "KSampler", inputs: {} },
      pick: { class_type: "KSamplerSelect", inputs: {} },
      decode: { class_type: "VAEDecode", inputs: { samples: ["low", 0] } },
      save: { class_type: "SaveImageWebsocket", inputs: { images: ["decode", 0] } },
    };
    const progress = samplingProgress(prompt, (f) => seen.push(f))!;
    progress.stepped("high", 2, 2);
    progress.stepped("unused", 1, 1);
    progress.stepped("decode", 1, 1);
    progress.stepped("low", 1, 4);
    progress.stepped("low", 0, 4);
    expect(seen).toEqual([0.475, 0.475 + 0.95 / 8, 0.475 + 0.95 / 8]);
    expect(samplingProgress({ save: { class_type: "SaveImageWebsocket", inputs: {} } }, () => {})).toBeUndefined();
  });

  // Krea 2's refine pass is RES4LYF's ClownsharKSampler_Beta, after an upscale: it used to count for nothing, so
  // the bar sat at 95% from the end of the first pass through the upscale, the refine and the decode.
  it("counts a custom sampler by its steps, and names the stages past sampling", () => {
    const seen: [number, string | undefined][] = [];
    const prompt = {
      pick: { class_type: "ClownSampler_Beta", inputs: { eta: 0.5 } },
      sample: { class_type: "KSampler", inputs: { steps: 8, latent_image: ["latent", 0] } },
      first: { class_type: "VAEDecode", inputs: { samples: ["sample", 0] } },
      upscale: { class_type: "ImageUpscaleWithModel", inputs: { image: ["first", 0] } },
      encode: { class_type: "VAEEncode", inputs: { pixels: ["upscale", 0] } },
      refine: { class_type: "ClownsharKSampler_Beta", inputs: { steps: 24, latent_image: ["encode", 0] } },
      decode: { class_type: "VAEDecodeTiled", inputs: { samples: ["refine", 0] } },
      save: { class_type: "SaveImageWebsocket", inputs: { images: ["decode", 0] } },
    };
    const progress = samplingProgress(prompt, (f, stage) => seen.push([f, stage]))!;
    progress.started("encode");
    progress.started("sample");
    progress.stepped("sample", 8, 8);
    progress.started("first");
    progress.started("upscale");
    progress.stepped("upscale", 1, 2);
    progress.started("encode");
    progress.started("refine");
    progress.stepped("refine", 12, 24);
    progress.stepped("refine", 24, 24);
    progress.started("decode");
    progress.stepped("decode", 3, 4);
    expect(seen).toEqual([
      [0.95 * 8 / 32, undefined],
      [0.95 * 8 / 32, "decoding"],
      [0.95 * 8 / 32, "upscaling"],
      [0.95 * 8 / 32, undefined],
      [0.95 * 20 / 32, undefined],
      [0.95, undefined],
      [0.95, "decoding"],
      [0.95 + 0.04 * 0.75, "decoding"],
    ]);
  });

  it("counts a sampler whose output ComfyUI had cached as done", () => {
    const seen: number[] = [];
    const prompt = {
      a: { class_type: "KSampler", inputs: { steps: 10 } },
      b: { class_type: "KSampler", inputs: { steps: 10, latent_image: ["a", 0] } },
      save: { class_type: "SaveImageWebsocket", inputs: { images: ["b", 0] } },
    };
    const progress = samplingProgress(prompt, (f) => seen.push(f))!;
    progress.cached(["a", "save"]);
    progress.stepped("b", 5, 10);
    expect(seen).toEqual([0.475, 0.95 * 0.75]);
  });
});

describe("stable-diffusion.cpp", () => {
  const part = (role: string, file: string, slot: string | null = null) => ({ role, slot, file, added: false }) as Recipe["parts"][number];

  it("gives sd-server each part under its own flag, and refuses what it can't run", () => {
    expect(sdcppArgs({ template: "sdxl", parts: [part("checkpoint", "s/sdxl.safetensors")], loras: [] }, "/models")).toEqual(["--flash-attn", "off", "--type", "q8_0", "-m", "/models/s/sdxl.safetensors"]);
    // A GGUF main model keeps its own quantisation.
    expect(sdcppArgs({ template: "krea2", parts: [part("diffusion", "k/d.gguf"), part("text_encoder", "k/te.gguf", "qwen3vl"), part("vae", "k/v.safetensors")], loras: [] }, "/models"))
      .toEqual(["--flash-attn", "off", "--diffusion-model", "/models/k/d.gguf", "--llm", "/models/k/te.gguf", "--vae", "/models/k/v.safetensors"]);
    expect(sdcppArgs({ template: "krea2", parts: [part("diffusion", "k/d.safetensors"), part("text_encoder", "k/te.safetensors", "qwen3vl"), part("vae", "k/v.safetensors")], loras: [] }, "/models"))
      .toEqual(["--flash-attn", "off", "--type", "q8_0", "--diffusion-model", "/models/k/d.safetensors", "--llm", "/models/k/te.safetensors", "--vae", "/models/k/v.safetensors"]);
    // Unlocked tensor cores: flash attention on, and F16 weights when all the parts fit with room to work.
    const GB = 1024 ** 3;
    const card = { fullRate: true, vram: 16 * GB };
    const sizes: Record<string, number> = { "s/sdxl.safetensors": 7 * GB, "z/d.safetensors": 12 * GB, "z/te.safetensors": 8 * GB, "z/v.safetensors": GB / 3 };
    const z = { template: "z-image", parts: [part("diffusion", "z/d.safetensors"), part("text_encoder", "z/te.safetensors", "qwen3"), part("vae", "z/v.safetensors")], loras: [] };
    expect(sdcppArgs({ template: "sdxl", parts: [part("checkpoint", "s/sdxl.safetensors")], loras: [] }, "/models", card, (f) => sizes[f]!)).toEqual(["--flash-attn", "on", "--type", "f16", "-m", "/models/s/sdxl.safetensors"]);
    // Z-Image's 20 GB at F16 would push its text encoder and VAE into system memory on a 16 GB card: Q8_0 keeps them on it.
    expect(sdcppArgs(z, "/models", card, (f) => sizes[f]!).slice(0, 4)).toEqual(["--flash-attn", "on", "--type", "q8_0"]);
    expect(sdcppArgs(z, "/models", { fullRate: true, vram: 32 * GB }, (f) => sizes[f]!).slice(0, 4)).toEqual(["--flash-attn", "on", "--type", "f16"]);
    expect(sdcppArgs(z, "/models", { fullRate: false, vram: 32 * GB }, (f) => sizes[f]!).slice(0, 4)).toEqual(["--flash-attn", "off", "--type", "q8_0"]);
    expect(sdcppArgs({ template: "krea2", parts: [part("diffusion", "k/d.gguf")], loras: [] }, "/models", card, () => GB)).toEqual(["--flash-attn", "on", "--diffusion-model", "/models/k/d.gguf"]);
    expect(() => sdcppArgs({ template: "seedvr2", parts: [], loras: [] }, "/models")).toThrow(/no seedvr2 support/);
    expect(() => sdcppArgs({ template: "flux", parts: [], loras: [] }, "/models")).toThrow(/no flux support/);
    expect(() => sdcppArgs({ template: "z-image", parts: [], loras: [{ file: "l.safetensors", strength: 1 }] }, "/models")).toThrow(/LoRAs/);
  });

  it("has gate.sh report the tensor cores' rate and start sd-server with host-api's arguments alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-gate-"));
    const script = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return join(dir, name);
    };
    const env = {
      ...process.env, SDCPP_STATE: join(dir, "state.json"), SDCPP_STATUS: join(dir, "status.json"),
      SDCPP_PROBE: script("probe", "echo full"), SDCPP_SERVER: script("server", `printf '%s\\n' "$@" > ${join(dir, "args")}; exec sleep 30`),
    };
    writeFileSync(env.SDCPP_STATE, JSON.stringify({ run: true, attempt: "a1", args: ["--flash-attn", "on", "-m", "/models/x"] }));
    const gate = (await import("node:child_process")).spawn(join(host, "sdcpp/gate.sh"), { env, stdio: "ignore" });
    try {
      const status = () => { try { return JSON.parse(readFileSync(env.SDCPP_STATUS, "utf8")); } catch { return {}; } };
      for (let i = 0; i < 100 && !(status().attempt && readdirSync(dir).includes("args")); i++) await new Promise((r) => setTimeout(r, 50));
      expect(status()).toEqual({ attempt: "a1", tensor: "full" });
      expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual(["--listen-ip", "0.0.0.0", "--listen-port", "8188", "--flash-attn", "on", "-m", "/models/x"]);
    } finally {
      gate.kill("SIGTERM");
    }
  });

  it("names samplers and schedulers as sd.cpp does, and leaves out the ones it doesn't have", () => {
    const base = { prompt: "p", negativePrompt: "", width: 512, height: 512, seed: 1, count: 1, steps: 4, cfg: 1, shift: 3, guidance: 3.5 };
    expect(sdcppJob("sdxl", { ...base, sampler: "euler_ancestral", scheduler: "normal" })).toMatchObject({
      sample_params: { sample_method: "euler_a", scheduler: "discrete", guidance: { txt_cfg: 1 } },
    });
    const odd = sdcppJob("sdxl", { ...base, sampler: "uni_pc", scheduler: "ddim_uniform" }) as { sample_params: object };
    expect(odd.sample_params).not.toHaveProperty("sample_method");
    expect(odd.sample_params).not.toHaveProperty("scheduler");
    expect(odd.sample_params).not.toHaveProperty("flow_shift");
    // Krea 2's shift is sd.cpp's flow shift, which for it is Flux's, as ComfyUI's is.
    expect(sdcppJob("krea2", { ...base, shift: 2 })).toMatchObject({ sample_params: { flow_shift: 2 } });
    expect(sdcppUnused("krea2", { shift: 2, guidance: 3, sampler: "uni_pc", scheduler: "simple", steps: 8 })).toEqual(["guidance", "sampler"]);
    expect(sdcppUnused("sdxl", { shift: 2, guidance: 3 })).toEqual(["shift", "guidance"]);
  });

  it("cancels in sd-server a job whose client went away", async () => {
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    const status = join(serving, "status.json");
    const fake = await fakeSdServer(serving, status, { hang: true });
    open.push(fake);
    const sdcpp = new SdCpp(fake.url, { serving, status });
    sdcpp.prepare("recipe:a", ["--diffusion-model", "/models/a"]);
    const abort = new AbortController();
    const job = sdcpp.create("recipe:a", "z-image", { prompt: "p", steps: 1 }, abort.signal);
    await new Promise((r) => setTimeout(r, 300));
    abort.abort();
    await expect(job).rejects.toThrow("The request was cancelled.");
    expect(fake.seen.cancelled).toEqual(["job_1"]);
    // sd-server stops when its recipe unloads.
    await sdcpp.unload({ id: "recipe:a" } as never);
    expect(JSON.parse(readFileSync(join(serving, "sdcpp.json"), "utf8"))).toEqual({ run: false });
  });
});

describe("the image API", () => {
  async function stack(o: { sdcpp?: boolean; installable?: string; files?: Record<string, Buffer>; gpuGb?: number; gpus?: number; broken?: number; hold?: () => Promise<void> } = {}) {
    const models = folder({
      [`${Z}/diffusion_models/z.safetensors`]: Z_DIFFUSION, [`${Z}/text_encoders/qwen_3_4b.safetensors`]: QWEN3, [`${Z}/vae/ae.safetensors`]: FLUX_VAE,
      "shared/flux1-schnell-fp8.safetensors": FLUX_CKPT, "shared/style.safetensors": Z_LORA, ...o.files,
    });
    // A ComfyUI per GPU, as gate.py runs them.
    const comfyFakes = await Promise.all(Array.from({ length: o.gpus ?? 1 }, () => fakeComfy({ hold: o.hold })));
    open.push(...comfyFakes);
    const comfyFake = comfyFakes[0]!;
    const lines: string[] = [];
    const log = (event: string, fields?: object) => void lines.push(JSON.stringify({ event, ...fields }));
    const h = await startHost({ log, modelsDir: models });
    open.push(h.host);
    const gpus = new FakeGpus(comfyFakes.map(() => o.gpuGb ?? 24));
    const backend = new FakeBackend(gpus);
    const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
    // `broken`: a GPU whose ComfyUI's PyTorch has no kernels for it, as gate.py reports.
    const gate = (gpu: number) => {
      if (gpu !== o.broken) return undefined;
      const status = join(serving, `comfyui-status-${gpu}.json`);
      writeFileSync(status, JSON.stringify({ attempt: null, unsupported: "No kernels for this GPU." }));
      return { state: join(serving, `comfyui-${gpu}.json`), status };
    };
    const comfy = new ComfyGpus(new Map(comfyFakes.map((f, gpu) => [gpu, new Comfy(f.url, undefined, undefined, gate(gpu))])));
    const sdStatus = join(serving, "sdcpp-status.json");
    const sdFake = o.sdcpp ? await fakeSdServer(serving, sdStatus) : null;
    if (sdFake) open.push(sdFake);
    const sdcpp = sdFake ? new SdCpp(sdFake.url, { serving, status: sdStatus }, 16 * 1024 ** 3) : null;
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp: backend, vllm: backend, comfyui: sdcpp ?? comfy }, state: h.host.state, log });
    h.host.runtime = new Runtime({ scheduler, modelsDir: models, state: h.host.state, log });
    const book = new RecipeBook(h.dataDir, TEMPLATES, STARTERS);
    h.host.images = new Images({ book, runtime: h.host.runtime, comfy, sdcpp, downloads: null, modelsDir: models, serving, log, ...(o.installable ? { installed: false, installable: (id: string) => id === o.installable } : {}) });
    h.host.runtime.afterScan = (parts) => h.host.images!.publish(parts);
    await h.host.runtime.start();
    const code: string = await new Promise((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: h.local, path: "/dashboard/pairing", method: "POST", headers: { host: "127.0.0.1:7236" } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(JSON.parse(d).code));
      });
      r.end();
    });
    const me = lyrica();
    const pinned = await pair(h.tls, me, code);
    const api = (path: string, init: { method?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) => call({ port: h.tls, path, identity: me, pinned, ...init });
    /** A job sent as a form (API.md, "Sending files"): `fields` in its json part, each file a part; its answer read as a form. */
    const form = async (path: string, fields: object, files: Record<string, Buffer | Buffer[]>) => {
      const fd = new FormData();
      fd.set("json", JSON.stringify(fields));
      for (const [name, v] of Object.entries(files)) for (const b of Array.isArray(v) ? v : [v]) fd.append(name, new Blob([b]), name);
      const req = new Response(fd);
      const r = await api(path, { raw: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } });
      if (!/^multipart\/form-data/.test(String(r.headers["content-type"]))) return { status: r.status, json: r.body, files: {} as Record<string, Buffer[]> };
      const out = await new Response(r.bytes, { headers: { "content-type": String(r.headers["content-type"]) } }).formData();
      const files2: Record<string, Buffer[]> = {};
      for (const [name, v] of out.entries()) if (typeof v !== "string") (files2[name] ??= []).push(Buffer.from(await v.arrayBuffer()));
      return { status: r.status, json: JSON.parse(String(out.get("json"))), files: files2 };
    };
    return { ...h, api, form, lines, comfyFake, comfyFakes, sdFake, book, models, scheduler, gpus };
  }

  it("makes images with stable-diffusion.cpp in ComfyUI's place", async () => {
    const s = await stack({ sdcpp: true });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const z: Recipe = body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });

    const made = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: MARKER, count: 2, seed: 11 } });
    expect(made.status).toBe(200);
    expect(made.body.images).toHaveLength(2);
    expect(Buffer.from(made.body.images[0].png, "base64")).toEqual(PNG);
    // The status names the loaded recipe by its name, not only its ID.
    const loaded = (await s.api("/host/v1/status")).body.gpus.flatMap((g: { models: { id: string; name?: string }[] }) => g.models);
    expect(loaded).toContainEqual(expect.objectContaining({ id: `recipe:${z.id}`, name: z.name }));
    // sd.cpp makes the second image from the next seed.
    expect(made.body.images.map((i: { seed: number }) => i.seed)).toEqual([11, 12]);
    // sd-server started with the recipe's parts, and got the recipe's defaults in its own names.
    expect(s.sdFake!.seen.started).toEqual([[
      "--flash-attn", "off", "--type", "q8_0", "--diffusion-model", join(s.models, `${Z}/diffusion_models/z.safetensors`),
      "--llm", join(s.models, `${Z}/text_encoders/qwen_3_4b.safetensors`),
      "--vae", join(s.models, `${Z}/vae/ae.safetensors`),
    ]]);
    expect(s.sdFake!.seen.jobs[0]).toMatchObject({
      prompt: MARKER, width: 1024, height: 1024, seed: 11, batch_count: 2, output_format: "png",
      sample_params: { sample_steps: 8, sample_method: "res_multistep", scheduler: "simple", flow_shift: 3, guidance: { txt_cfg: 1 } },
    });
    // A second job for the same recipe doesn't start it again. An aspect ratio keeps the recipe's area (1024×1024) in that shape.
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "again", aspectRatio: "16:9" } });
    expect(s.sdFake!.seen.started).toHaveLength(1);
    expect(s.sdFake!.seen.jobs[1]).toMatchObject({ width: 1360, height: 768 });
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", aspectRatio: "16:9", width: 1024 } })).status).toBe(400);
    // A batch is at most 16 images, and more says so rather than making fewer.
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", count: 17 } })).body.error.message).toBe("count must be a whole number from 1 to 16.");
    // Up to 8:1 as the image tool asks; past a side's limit both sides shrink by one factor, so the shape holds.
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "wide", aspectRatio: "21:9" } });
    expect(s.sdFake!.seen.jobs[2]).toMatchObject({ width: 1568, height: 672 });
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "wider", aspectRatio: "8:1" } });
    expect(s.sdFake!.seen.jobs[3]).toMatchObject({ width: 2048, height: 256 });
    expect(s.comfyFake.seen.prompts).toHaveLength(0);
    // Once the card's tensor cores run at full rate, the next job starts it again with flash attention,
    // and with F16, as these parts fit in its memory.
    s.sdFake!.seen.tensor = "full";
    await new Promise((r) => setTimeout(r, 100));
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "unlocked" } });
    expect(s.sdFake!.seen.started[1]!.slice(0, 4)).toEqual(["--flash-attn", "on", "--type", "f16"]);

    // The list offers only what sd.cpp can run, so Lyrica's router never picks this host for the rest.
    const copy = (await s.api(`/host/v1/recipes/${z.id}/copy`, { body: { name: "Styled" } })).body;
    await s.api(`/host/v1/recipes/${copy.id}`, { method: "PATCH", body: { op: "addLora", file: "shared/style.safetensors", strength: 0.8 } });
    const listed = (await s.api("/host/v1/recipes")).body.recipes;
    expect(listed.find((r: Recipe) => r.id === z.id)).toMatchObject({ does: ["create"] });
    expect(listed.find((r: Recipe) => r.id === z.id)).not.toHaveProperty("unsupported");
    // sd.cpp takes no LoRAs, for one job either.
    expect(listed.find((r: Recipe) => r.id === z.id)).toMatchObject({ takesLoras: [] });
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", loras: [{ file: "shared/style.safetensors", strength: 1 }] } })).body.error.message).toMatch(/takes no LoRAs/);
    expect(listed.find((r: Recipe) => r.id === copy.id)).toMatchObject({ does: [], unsupported: expect.stringContaining("LoRAs aren't supported") });

    expect(s.lines.join("\n")).not.toContain(MARKER);
    for (const f of readdirSync(s.dataDir)) expect(readFileSync(join(s.dataDir, f), "utf8")).not.toContain(MARKER);
    // Unload takes a recipe by the ID the GPU's status lists it under.
    expect(s.scheduler.placement(`recipe:${z.id}`)).not.toBeNull();
    expect((await s.api("/host/v1/models/unload", { body: { model: `recipe:${z.id}` } })).body).toEqual({ id: `recipe:${z.id}`, state: "unloaded", gpus: null });
    expect(s.scheduler.placement(`recipe:${z.id}`)).toBeNull();
  });

  it("times sampling from each output sampler's start to its last step, with the steps, and nothing without a sampler", () => {
    const prompt = {
      high: { class_type: "KSamplerAdvanced", inputs: {} }, low: { class_type: "KSamplerAdvanced", inputs: { latent: ["high", 0] } },
      unused: { class_type: "KSampler", inputs: {} }, decode: { class_type: "VAEDecode", inputs: { samples: ["low", 0] } }, save: { class_type: "SaveImageWebsocket", inputs: { images: ["decode", 0] } },
    };
    let now = 1000;
    const t = samplingTime(prompt, () => now)!;
    t.started("high"); now += 400; t.stepped("high", 4); now += 600; t.stepped("high", 4);
    // A sampler whose start went unseen counts from its first step; the unused one and the decoder count for nothing.
    now += 300; t.stepped("low", 2); now += 500; t.stepped("low", 2); t.started("unused"); t.stepped("unused", 9); t.stepped("decode", 1);
    expect(t.result()).toEqual({ ms: 1500, steps: 6 });
    expect(samplingTime({ save: { class_type: "SaveImageWebsocket", inputs: {} } })).toBeUndefined();
    // A sampler that started and never stepped (a job that failed in it) gives nothing.
    const none = samplingTime(prompt, () => now)!;
    none.started("high");
    expect(none.result()).toBeUndefined();
  });

  it("answers an image with how long its sampling took and its steps, as ComfyUI reported them", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const z: Recipe = body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const made = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" } });
    expect(made.status).toBe(200);
    expect(made.body.sampling).toEqual({ seconds: expect.any(Number), steps: 2 });
    expect(made.body.sampling.seconds).toBeGreaterThan(0);
    expect(made.body.sampling.seconds).toBeLessThanOrEqual(made.body.seconds);
  });

  it("reports a tagged job's progress while it runs, and forgets it once it ends", async () => {
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    const s = await stack({ hold: () => held });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const z: Recipe = body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const token = "job-0123456789abcdef";
    const made = s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" }, headers: { "x-lyrica-job": token } });
    // The one sampler is at step 1 of 2: half of sampling, which is 95% of the job.
    let state: { state: string; progress: number | null } | undefined;
    for (let i = 0; i < 100 && state?.progress == null; i++) {
      const r = await s.api(`/host/v1/jobs/${token}`);
      if (r.status === 200) state = r.body;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(state).toEqual({ state: "running", progress: 0.475 });
    finish();
    expect((await made).status).toBe(200);
    expect((await s.api(`/host/v1/jobs/${token}`)).body.error.code).toBe("not_found");
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" }, headers: { "x-lyrica-job": "short" } })).body.error.code).toBe("invalid");
  });

  it("runs a job on each image GPU at once, each GPU's copy of the recipe its own model", async () => {
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    const s = await stack({ gpus: 2, hold: () => held });
    const z: Recipe = (await s.api("/host/v1/recipes?state=proposed")).body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const first = s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "one" } });
    const second = s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "two" } });
    // Both are sampling, one on each GPU's ComfyUI, while neither is done.
    for (let i = 0; i < 200 && s.comfyFakes.some((f) => !f.seen.prompts.length); i++) await new Promise((r) => setTimeout(r, 10));
    expect(s.comfyFakes.map((f) => f.seen.prompts.length)).toEqual([1, 1]);
    const status = (await s.scheduler.status()) as { index: number; models: { id: string; busy: boolean }[] }[];
    expect(status.map((g) => g.models.map((m) => [m.id, m.busy]))).toEqual([[[`recipe:${z.id}@gpu0`, true]], [[`recipe:${z.id}@gpu1`, true]]]);
    finish();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
    // With both idle and both holding the recipe, the next goes to the first listed.
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "three" } });
    expect(s.comfyFakes.map((f) => f.seen.prompts.length)).toEqual([2, 1]);
  });

  it("sends no job to an image GPU its ComfyUI can't run on", async () => {
    const s = await stack({ gpus: 2, broken: 0 });
    const z: Recipe = (await s.api("/host/v1/recipes?state=proposed")).body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const made = await Promise.all([1, 2].map((n) => s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: `p${n}` } })));
    expect(made.map((m) => m.status)).toEqual([200, 200]);
    expect(s.comfyFakes.map((f) => f.seen.prompts.length)).toEqual([0, 2]);
    expect((await s.api("/host/v1/status")).body.problems).toContain("Images on GPU 0: No kernels for this GPU.");
  });

  it("makes images only from a confirmed recipe and its parameters", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const z: Recipe & { ready: boolean } = body.recipes.find((r: Recipe) => r.arch === "z-image");
    expect(z.ready).toBe(true);
    // Lyrica's router reads how many references a recipe takes, so a call with them skips one that takes none.
    expect((z as { references?: number }).references).toBe(0);

    // A proposal does nothing until it is confirmed.
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" } })).body.error.code).toBe("not_found");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });

    // Only the listed fields: no workflow, no node, no part; a sampler only by a ComfyUI name.
    for (const extra of [{ workflow: {} }, { parts: [] }, { lora: "x" }, { denoise: 0.5 }, { sampler: "../euler" }, { scheduler: 3 }]) {
      const reply = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", ...extra } });
      expect(reply.body.error.code).toBe("invalid");
    }
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", width: 1000 } })).body.error.message).toMatch(/multiple of 16/);
    expect((await s.api("/host/v1/images/edit", { body: { recipe: z.id, prompt: "x", image: PNG.toString("base64") } })).body.error.message).toBe("That recipe doesn't edit images.");
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", references: [PNG.toString("base64")] } })).body.error.message).toBe("This recipe doesn't take reference images.");

    const made = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: MARKER, count: 2, seed: 11 } });
    expect(made.status).toBe(200);
    expect(made.body.images).toHaveLength(2);
    expect(made.body.images[0]).toMatchObject({ width: 1, height: 1, seed: 11 });
    expect(Buffer.from(made.body.images[0].png, "base64")).toEqual(PNG);
    expect(made.body).not.toHaveProperty("unused");

    const sent = s.comfyFake.seen.prompts[0];
    const classes = new Set(Object.values(sent as Record<string, { class_type: string }>).map((n) => n.class_type));
    expect([...classes].sort()).toEqual(["CLIPLoader", "CLIPTextEncode", "EmptySD3LatentImage", "KSampler", "ModelSamplingAuraFlow", "SaveImageWebsocket", "UNETLoader", "VAEDecode", "VAELoader"]);
    expect(sent.sample.inputs.steps).toBe(8);
    expect(s.comfyFake.seen.historyCleared).toBe(1);

    const usage = await s.api("/host/v1/usage");
    expect(usage.body.models).toContainEqual(expect.objectContaining({ id: z.id, images: 2 }));
    expect(s.lines.join("\n")).not.toContain(MARKER);
    for (const f of readdirSync(s.dataDir)) expect(readFileSync(join(s.dataDir, f), "utf8")).not.toContain(MARKER);

    // A setting the recipe's workflow takes no input for is named, so Lyrica doesn't say the image was made with it.
    const unused = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", shift: 2, guidance: 4 } });
    expect(unused.body.unused).toEqual(["guidance"]);
  });

  it("adds a LoRA of the host's that fits a recipe to one job, at the strength asked for", async () => {
    const s = await stack({ files: { "shared/krea-style.safetensors": KREA2_LORA } });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const z: Recipe & { takesLoras: string[] } = body.recipes.find((r: Recipe) => r.arch === "z-image");
    // Only the LoRAs of its architecture.
    expect(z.takesLoras).toEqual(["shared/style.safetensors"]);
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });

    const made = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", loras: [{ file: "shared/style.safetensors", strength: 0.6 }] } });
    expect(made.status).toBe(200);
    const sent = s.comfyFake.seen.prompts[0];
    expect(sent.lora_0.inputs).toEqual({ model: ["load_model", 0], lora_name: "shared/style.safetensors", strength_model: 0.6 });
    // The answer names the LoRAs the job applied, so the chat can say so.
    expect(made.body.loras).toEqual([{ file: "shared/style.safetensors", strength: 0.6 }]);
    // The recipe itself is unchanged: the next job has no LoRA.
    expect((await s.api(`/host/v1/recipes/${z.id}`)).body.loras).toEqual([]);
    const plain = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" } });
    expect(Object.keys(s.comfyFake.seen.prompts[1])).not.toContain("lora_0");
    expect(plain.body).not.toHaveProperty("loras");

    // A built-in LoRA asked for again takes the request's strength instead of adding a second loader.
    await s.api(`/host/v1/recipes/${z.id}`, { method: "PATCH", body: { op: "addLora", file: "shared/style.safetensors", strength: 1 } });
    const own = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" } });
    expect(own.body.loras).toEqual([{ file: "shared/style.safetensors", strength: 1 }]);
    await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", loras: [{ file: "shared/style.safetensors", strength: 0.3 }] } });
    expect(s.comfyFake.seen.prompts[3].lora_0.inputs.strength_model).toBe(0.3);
    expect(Object.keys(s.comfyFake.seen.prompts[3])).not.toContain("lora_1");

    const refused = async (loras: unknown) => (await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x", loras } })).body.error.message;
    expect(await refused([{ file: "shared/krea-style.safetensors", strength: 1 }])).toBe("krea-style.safetensors isn't a LoRA on this host that this recipe takes.");
    expect(await refused([{ file: "a/z.safetensors", strength: 1 }])).toMatch(/isn't a LoRA/);
    expect(await refused([{ file: "shared/style.safetensors", strength: 5 }])).toMatch(/from -4 to 4/);
    expect(await refused([{ file: "shared/style.safetensors", strength: 1 }, { file: "shared/style.safetensors", strength: 1 }])).toMatch(/twice/);
    expect(await refused(Array.from({ length: 9 }, () => ({ file: "shared/style.safetensors", strength: 1 })))).toMatch(/at most 8/);
    expect((await s.api("/host/v1/images/upscale", { body: { recipe: z.id, image: PNG.toString("base64"), loras: [] } })).body.error.code).toBe("invalid");
  });

  async function qwenStack() {
    const s = await stack();
    const z = s.book.all().find((r) => r.arch === "z-image")!;
    const id = "00000000-0000-4000-8000-000000000002";
    s.book.all().push({ ...z, id, name: "Qwen", arch: "qwen-image-2.1", template: "qwen-image-2.1", starter: "qwen-image-2.1-turbo", state: "confirmed", does: ["create", "edit"], parts: z.parts.map((p) => (p.role === "text_encoder" ? { ...p, slot: "qwen3vl_8b" } : p)), defaults: { ...STARTERS.find((x) => x.id === "qwen-image-2.1-turbo")!.defaults } });
    return { ...s, id, z };
  }

  it("limits only unmasked Qwen edits on this copy and restores the starter limit", async () => {
    const s = await qwenStack();
    const path = `/host/v1/recipes/${s.id}`;
    const set = (editMegapixels: unknown, id = s.id) => s.api(`/host/v1/recipes/${id}`, { method: "PATCH", body: { op: "defaults", defaults: { editMegapixels } } });
    const edit = async (width: number, mask = false) => {
      // The host reads the dimensions from the PNG header. The fake ComfyUI records the graph.
      const data = Buffer.from(PNG);
      data.writeUInt32BE(width, 16);
      data.writeUInt32BE(1024, 20);
      const r = await s.form("/host/v1/images/edit", { recipe: s.id, prompt: "x" }, { image: data, ...(mask ? { mask: data } : {}) });
      expect(r.status).toBe(200);
      return s.comfyFake.seen.prompts.at(-1);
    };
    expect((await s.api(path)).body.editMegapixels).toBe(4);
    expect((await set(2, s.z.id)).status).toBe(400);
    for (const bad of [0, 1.5, 5, "2"]) expect((await set(bad)).status).toBe(400);
    expect((await set(2)).body.editMegapixels).toBe(2);
    const book = new RecipeBook(s.dataDir, TEMPLATES, STARTERS);
    expect(book.get(s.id).defaults.editMegapixels).toBe(2);
    expect((await edit(4096)).sized.inputs.megapixels).toBe(2);
    expect((await edit(1536)).sized.inputs.megapixels).toBe(1.5);
    expect((await edit(512)).sized.inputs.megapixels).toBe(1);
    expect((await set(1)).body.editMegapixels).toBe(1);
    expect((await edit(4096, true)).crop.inputs.megapixels).toBe(1.5);
    expect((await set(null)).body.editMegapixels).toBe(4);
    await set(1);
    expect((await s.api(path, { method: "PATCH", body: { op: "starterDefaults" } })).body.editMegapixels).toBe(4);
    expect((await edit(5120)).sized.inputs.megapixels).toBe(4);
  });

  it("starts an edit from other noise than the seed's own, so an image can be edited with the seed that made it", async () => {
    const s = await qwenStack();
    const { id } = s;
    const job = async (action: string, extra: object) => {
      const made = await s.api(`/host/v1/images/${action}`, { body: { recipe: id, prompt: "x", seed: 7, ...extra } });
      expect(made.body.images?.[0], JSON.stringify(made.body.error)).toMatchObject({ seed: 7 });
      return s.comfyFake.seen.prompts.at(-1).noise.inputs.noise_seed;
    };
    const image = PNG.toString("base64");
    const other = Buffer.concat([PNG, Buffer.from([0])]).toString("base64");
    expect(await job("create", {})).toBe(7);
    const first = await job("edit", { image });
    expect(first).not.toBe(7);
    expect(await job("edit", { image })).toBe(first);
    // Editing the edit with the same seed again.
    expect(await job("edit", { image: other })).not.toBe(first);
  });

  it("lists a recipe too big for the image GPU as doing nothing, and says why", async () => {
    // Each recipe needs half a GiB over its parts; this GPU has a quarter.
    const s = await stack({ gpuGb: 0.25 });
    const listed = (await s.api("/host/v1/recipes")).body.recipes;
    const z = listed.find((r: Recipe) => r.arch === "z-image");
    expect(z).toMatchObject({ does: [], unsupported: expect.stringMatching(/needs about 0\.5 GB on GPU 0/) });
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const made = await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "x" } });
    expect([made.status, made.body.error.code]).toEqual([507, "too_big"]);
    expect(s.comfyFake.seen.prompts).toHaveLength(0);
  });

  it("lists a recipe whose template this host doesn't have as doing nothing, and still lists the rest", async () => {
    const s = await stack();
    const z = s.book.all().find((r) => r.arch === "z-image")!;
    s.book.all().push({ ...z, id: "00000000-0000-4000-8000-000000000001", name: "From a newer host", template: "future-model" });
    const listed = (await s.api("/host/v1/recipes")).body.recipes;
    expect(listed.find((r: Recipe) => r.id === z.id)).not.toHaveProperty("unsupported");
    expect(listed.find((r: Recipe) => r.name === "From a newer host")).toMatchObject({ does: [], ready: false, unsupported: expect.stringContaining("no template future-model") });
  });

  it("upscales a whole clip with SeedVR2, keeping its frame rate and sound, and refuses one too big to hold", async () => {
    const s = await stack({ files: { "u/seedvr2_ema_7b_fp16.safetensors": safetensors({ x: { dtype: "F16" } }), "u/ema_vae_fp16.safetensors": safetensors({ y: {} }) } });
    const seedvr: Recipe = (await s.api("/host/v1/recipes?state=proposed")).body.recipes.find((r: Recipe) => r.arch === "seedvr2");
    expect(seedvr.does).toEqual(["upscale", "upscale_video"]);
    const z = s.book.all().find((r) => r.arch === "z-image")!;
    await s.api("/host/v1/recipes/confirm", { body: { ids: [seedvr.id, z.id] } });

    const made = await s.api("/host/v1/videos/upscale", { body: { recipe: seedvr.id, video: clip(1280, 720, 121, 24).toString("base64"), scale: 2 } });
    expect([made.status, made.body.error]).toEqual([200, undefined]);
    const [p] = s.comfyFake.seen.prompts;
    expect(p.load.inputs.file).toBe("lyrica-source.mp4");
    expect(p.upscale.inputs).toMatchObject({ image: ["parts", 0], resolution: 1440, max_resolution: 4096, batch_size: 33, temporal_overlap: 3, color_correction: "lab" });
    // SeedVR2 refuses seeds past 2^32 - 1.
    expect(p.upscale.inputs.seed).toBeLessThan(2 ** 32);
    expect(made.body.video.seed).toBe(p.upscale.inputs.seed);
    expect([p.dit.inputs.model, p.vae.inputs.model]).toEqual(["seedvr2_ema_7b_fp16.safetensors", "ema_vae_fp16.safetensors"]);
    // The clip's own frame rate and sound go back into the new one.
    expect([p.video.inputs.fps, p.video.inputs.audio]).toEqual([["parts", 2], ["parts", 1]]);
    // The fake's clip has no headers: its length is the source's.
    expect(made.body.video).toMatchObject({ frames: 121, fps: 24, duration: 121 / 24 });

    const refused = async (extra: object, recipe = seedvr.id) => (await s.api("/host/v1/videos/upscale", { body: { recipe, ...extra } })).body.error.message;
    // 15 s at 24 fps from 1080p to 2160p holds about 36 GB of frames.
    expect(await refused({ video: clip(1920, 1080, 360, 24).toString("base64") })).toMatch(/^At 3840×2160 a clip upscales at most 180 frames \(7\.5 s\); this one has 360/);
    expect(await refused({ video: PNG.toString("base64") })).toMatch(/isn't an MP4 clip/);
    expect(await refused({ video: clip(1280, 720, 121, 24).toString("base64"), prompt: "x" })).toMatch(/prompt/);
    expect(await refused({ video: clip(1280, 720, 121, 24).toString("base64") }, z.id)).toBe("That recipe doesn't upscale clips.");
    expect(s.comfyFake.seen.prompts).toHaveLength(1);
    // A clip past 64 MB upscales when it comes as a form's bytes; as JSON it is still refused.
    const big = clip(1280, 720, 121, 24, 70 * 1024 * 1024);
    expect(await refused({ video: big.toString("base64") })).toBe("The request is too large.");
    expect((await s.form("/host/v1/videos/upscale", { recipe: seedvr.id, scale: 2 }, { video: big })).status).toBe(200);
    expect(s.comfyFake.seen.prompts).toHaveLength(2);

    // An image upscale takes a seed SeedVR2 accepts too.
    const image = await s.api("/host/v1/images/upscale", { body: { recipe: seedvr.id, image: PNG.toString("base64") } });
    expect(image.status).toBe(200);
    expect(s.comfyFake.seen.prompts[2].upscale.inputs.seed).toBeLessThan(2 ** 32);
    // As a form, the image goes as bytes and comes back as an `images` part; a file in a field it doesn't take is refused.
    const formed = await s.form("/host/v1/images/upscale", { recipe: seedvr.id }, { image: PNG });
    expect(formed.status).toBe(200);
    expect(formed.json.images).toEqual([expect.objectContaining({ seed: expect.any(Number) })]);
    expect(formed.json.images[0]).not.toHaveProperty("png");
    expect(formed.files.images![0]!.equals(Buffer.from(image.body.images[0].png, "base64"))).toBe(true);
    expect((await s.form("/host/v1/images/upscale", { recipe: seedvr.id }, { image: PNG, mask: PNG })).json.error.message).toBe("Unknown field: mask.");
  });

  it("plans a SeedVR2 recipe from its file sizes, never from a measurement, since its node frees its models after each job", async () => {
    // GPU use grows during each job, as a model's working memory does; the reading after a SeedVR2 job would miss its models.
    let gpus: FakeGpus | undefined;
    const s = await stack({ files: { "u/seedvr2_ema_3b_fp16.safetensors": safetensors({ x: { dtype: "F16" } }), "u/ema_vae_fp16.safetensors": safetensors({ y: {} }) }, hold: async () => { gpus!.gpus[0]!.used += 0.7 * 1024 ** 3; } });
    gpus = s.gpus;
    const seedvr: Recipe = (await s.api("/host/v1/recipes?state=proposed")).body.recipes.find((r: Recipe) => r.arch === "seedvr2");
    const z = s.book.all().find((r) => r.arch === "z-image")!;
    await s.api("/host/v1/recipes/confirm", { body: { ids: [seedvr.id, z.id] } });
    expect((await s.api("/host/v1/images/upscale", { body: { recipe: seedvr.id, image: PNG.toString("base64") } })).status).toBe(200);
    expect((await s.api("/host/v1/images/create", { body: { recipe: z.id, prompt: "a fox" } })).status).toBe(200);
    const measured = Object.keys(s.host.state.get().vram);
    expect(measured.some((k) => k.startsWith(`recipe:${z.id}`))).toBe(true);
    expect(measured.some((k) => k.startsWith(`recipe:${seedvr.id}`))).toBe(false);
  });

  it("makes a long video and extends a clip as chained clips in one GPU hold, and refuses what it can't chain", async () => {
    const s = await stack({ files: {
      "v/minimax_h3_fl2va_pruned_int8_convrot.safetensors": H3, "v/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors": H3_LORA,
      "v/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors": QWEN3VL_32B, "v/minimax_h3_video_vae_int8_convrot.safetensors": H3_VAE,
      "v/minimax_h3_audio_vae_fp32.safetensors": H3_AUDIO_VAE,
      "w/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors": WAN_T2V, "w/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors": WAN_T2V,
      "w/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors": WAN_LORA, "w/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors": WAN_LORA,
      "w/wan_2.1_vae.safetensors": QWEN_VAE, "w/umt5.safetensors": UMT5,
    } });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const h3r: Recipe = body.recipes.find((r: Recipe) => r.arch === "minimax-h3");
    const wan: Recipe = body.recipes.find((r: Recipe) => r.template === "wan22-t2v-14b");
    expect(h3r).toMatchObject({ does: ["video", "animate", "extend"], video: { maxSeconds: 15, longestSeconds: 60 } });
    expect(wan).toMatchObject({ does: ["video"], video: { maxSeconds: 8, longestSeconds: 8 } });
    await s.api("/host/v1/recipes/confirm", { body: { ids: [h3r.id, wan.id] } });

    // 32 seconds: a first clip, then two continuations, each from the clip so far, with the next seed.
    const made = await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: MARKER, duration: 32, seed: 5 } });
    expect(made.status).toBe(200);
    const [first, second, third] = s.comfyFake.seen.prompts;
    expect(s.comfyFake.seen.prompts).toHaveLength(3);
    expect(first.cond.inputs.length).toBe(260);
    // Each later clip's prompt says it goes on from the clip so far: the prompt alone would play the video again from its start.
    expect(first.cond.inputs.prompt).toBe(MARKER);
    expect(second.cond.inputs.prompt).toBe(`${TEMPLATES.get("minimax-h3")!.continuation!.promptPrefix}${MARKER}`);
    expect(TEMPLATES.get("minimax-h3")!.continuation!.promptPrefix).toMatch(/no cut/);
    expect(first).not.toHaveProperty("anchor");
    expect(second.previous.inputs.file).toBe("lyrica-previous.mp4");
    expect([second.cond.inputs.length, third.cond.inputs.length]).toEqual([277, 277]);
    expect([first.noise.inputs.noise_seed, second.noise.inputs.noise_seed, third.noise.inputs.noise_seed]).toEqual([5, 6, 7]);
    // The fake's clip has no video track, so the length is counted: each continuation adds its frames past the overlap.
    expect(made.body.video).toMatchObject({ frames: 260 + 2 * (277 - 22), fps: 24, audio: true, seed: 5 });
    expect(s.comfyFake.seen.uploads.filter((u: string) => u === "lyrica-previous.mp4").length).toBe(4);

    // Extending adds continuations only, at the clip's own size, and reads the result's length from the clip.
    const before = s.comfyFake.seen.prompts.length;
    const extended = await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: "x", extend: clip(1024, 576, 120, 24).toString("base64"), duration: 4 } });
    expect(extended.status).toBe(200);
    const added = s.comfyFake.seen.prompts.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0].cond.inputs).toMatchObject({ width: 1024, height: 576, length: 124 });
    expect(extended.body.video.frames).toBe(120 + 124 - 22);
    expect(added[0].join.inputs.keep).toBe(1);
    // With `tail`, extend is only the clip's end, and the answer only the new frames: the first continuation's join keeps
    // nothing before them, the later ones keep what came before in this answer. lyricad joins them onto the clip.
    const tailStart = s.comfyFake.seen.prompts.length;
    const next = await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: "x", extend: clip(1024, 576, 48, 24).toString("base64"), tail: true, duration: 20 } });
    expect(next.status).toBe(200);
    const tailed = s.comfyFake.seen.prompts.slice(tailStart);
    expect(tailed.map((p) => p.join.inputs.keep)).toEqual([0, 1]);
    expect(next.body.video.frames).toBe(tailed.reduce((n, p) => n + p.cond.inputs.length - 22, 0));
    // The same as a form: the clip's end goes as bytes, and the answer's clip and poster come back as parts of their own.
    const formed = await s.form("/host/v1/videos/create", { recipe: h3r.id, prompt: "x", tail: true, duration: 20 }, { extend: clip(1024, 576, 48, 24) });
    expect(formed.status).toBe(200);
    expect(formed.json.video).toMatchObject({ frames: next.body.video.frames, fps: 24 });
    expect(formed.json.video).not.toHaveProperty("mp4");
    expect(formed.files.video![0]!.equals(Buffer.from(next.body.video.mp4, "base64"))).toBe(true);
    expect(formed.files.poster).toHaveLength(next.body.poster ? 1 : 0);
    // A host-made minute at 1920×1088 passes 64 MB: such a clip extends, and one whose joined clip would pass what an
    // answer carries is refused before the GPU runs, with the seconds that still fit.
    const big = clip(1024, 576, 24, 24, 70 * 1024 * 1024).toString("base64");
    expect((await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: "x", extend: big, duration: 1 } })).status).toBe(200);
    const ran = s.comfyFake.seen.prompts.length;
    const tooLong = await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: "x", extend: big, duration: 5 } });
    expect(tooLong.body.error.message).toMatch(/^That clip is 70 MB for 1\.0 s, so 5 s more would make it about \d+ MB, past the 360 MB a clip can be\. Add at most 4 s\.$/);
    expect(s.comfyFake.seen.prompts.length).toBe(ran);

    // An animated still is every later clip's reference picture, after the clip so far's last frame, and the prompt names
    // both: the clip so far can lose her face, and the still alone pulls the shot back to its own framing.
    const animStart = s.comfyFake.seen.prompts.length;
    const animated = await s.api("/host/v1/videos/create", { body: { recipe: h3r.id, prompt: MARKER, image: PNG.toString("base64"), duration: 16 } });
    expect(animated.status).toBe(200);
    const [still, ...later] = s.comfyFake.seen.prompts.slice(animStart);
    expect(still.cond.class_type).toBe("MiniMaxH3ImageToVideo");
    expect(later).toHaveLength(1);
    for (const p of later) {
      expect(p.cond.class_type).toBe("MiniMaxH3ReferenceToVideo");
      expect(p.cond.inputs["ref_images.ref_image_0"]).toEqual(["now", 0]);
      expect(p.now.inputs).toMatchObject({ image: ["tail", 0], batch_index: -1 });
      expect(p.cond.inputs["ref_images.ref_image_1"]).toEqual(["reference", 0]);
      expect(p.reference.inputs.image).toMatch(/^lyrica-reference/);
      expect(p.anchor.inputs.image).toEqual(["tail", 0]);
      expect(p.cond.inputs.prompt).toMatch(new RegExp(`^<Picture 1> is the shot as it is now.*as in <Picture 2>.*${MARKER}$`));
    }
    // Without a still (a prompt-only video, or extend) there is no reference.
    expect(added[0].cond.class_type).toBe("MiniMaxH3ImageToVideo");
    expect(added[0]).not.toHaveProperty("reference");

    const refused = async (extra: object, recipe = h3r.id) => (await s.api("/host/v1/videos/create", { body: { recipe, prompt: "x", ...extra } })).body.error.message;
    expect(await refused({ duration: 61 })).toMatch(/from 1 to 60/);
    expect(await refused({ duration: 9 }, wan.id)).toMatch(/from 1 to 8/);
    expect(await refused({ extend: clip(1024, 576, 120, 24).toString("base64") }, wan.id)).toBe("That recipe can't extend a clip.");
    expect(await refused({ extend: clip(1024, 576, 80, 16).toString("base64") })).toMatch(/16 fps; this recipe continues 24 fps/);
    expect(await refused({ extend: clip(1000, 576, 120, 24).toString("base64") })).toMatch(/steps of 32/);
    expect(await refused({ extend: clip(1024, 576, 120, 24).toString("base64"), width: 1024 })).toMatch(/keeps its own size/);
    expect(await refused({ extend: clip(1024, 576, 120, 24).toString("base64"), image: PNG.toString("base64") })).toMatch(/no image/);
    expect(await refused({ extend: PNG.toString("base64") })).toMatch(/video track/);
    expect(await refused({ tail: true })).toMatch(/with extend/);

    // A recipe from a starter sized for a host short of memory (lunasa's w6a8) makes one clip at most, and never extends.
    s.book.all().find((r) => r.id === h3r.id)!.longestSeconds = 5;
    const capped: Recipe = (await s.api("/host/v1/recipes?state=confirmed")).body.recipes.find((r: Recipe) => r.id === h3r.id);
    expect(capped).toMatchObject({ does: ["video", "animate"], video: { maxSeconds: 15, longestSeconds: 5 } });
    expect(await refused({ duration: 6 })).toMatch(/from 1 to 5/);
    expect(await refused({ extend: clip(1024, 576, 120, 24).toString("base64") })).toBe("That recipe can't extend a clip.");
    expect(STARTERS.filter((st) => st.longestSeconds === 5).map((st) => st.id).sort()).toEqual([
      "cobijada-h3-hybrid-realism-w4a8", "cobijada-h3-hybrid-w4a8", "minimax-h3-turbo-realism-w6a8", "minimax-h3-turbo-w6a8", "singularity-h3-v2-realism-w6a8", "singularity-h3-v2-w6a8"]);
    expect(s.lines.join("\n")).not.toContain(MARKER);
  });

  it("edits a clip as the prompt says on H3's ref2va model, the clip and its sound anchoring every frame, and leaves nothing of it", async () => {
    const s = await stack({ files: {
      "v/minimax_h3_fl2va_pruned_int8_convrot.safetensors": H3, "v/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors": H3_LORA,
      "e/minimax_h3_ref2va_pruned_int8_convrot.safetensors": H3, "e/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors": H3_LORA,
      "e/minimax_h3_vfx_edit_v1.0_r128.safetensors": H3_LORA,
      "v/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors": QWEN3VL_32B, "v/minimax_h3_video_vae_int8_convrot.safetensors": H3_VAE,
      "v/minimax_h3_audio_vae_fp32.safetensors": H3_AUDIO_VAE,
    } });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const h3r: Recipe = body.recipes.find((r: Recipe) => r.arch === "minimax-h3");
    const edit: Recipe = body.recipes.find((r: Recipe) => r.arch === "minimax-h3-ref2va");
    // Each checkpoint gets its own speed LoRA; the edit recipe shares the encoder and VAEs, and can't chain clips.
    expect(edit).toMatchObject({ template: "minimax-h3-edit", does: ["edit_video"], ready: true, video: { fps: 24, maxSeconds: 15, longestSeconds: 15, audio: true } });
    const file = (r: Recipe, role: string, slot: string | null = null) => r.parts.find((x) => x.role === role && x.slot === slot)?.file;
    expect([file(edit, "diffusion"), file(edit, "lora", "speed"), file(edit, "lora", "edit")]).toEqual([
      "e/minimax_h3_ref2va_pruned_int8_convrot.safetensors", "e/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors", "e/minimax_h3_vfx_edit_v1.0_r128.safetensors"]);
    expect([file(h3r, "diffusion"), file(h3r, "lora", "speed")]).toEqual(["v/minimax_h3_fl2va_pruned_int8_convrot.safetensors", "v/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"]);
    await s.api("/host/v1/recipes/confirm", { body: { ids: [h3r.id, edit.id] } });

    // A 5-second 30 fps clip at 1280×720: its own shape at the recipe's area, and the most of H3's 17k + 5 frames it holds (120 → 107).
    const made = await s.api("/host/v1/videos/create", { body: { recipe: edit.id, prompt: MARKER, source: clip(1280, 720, 150, 30).toString("base64"), seed: 3 } });
    expect(made.status).toBe(200);
    expect(made.body.video).toMatchObject({ frames: 107, fps: 24, audio: true, seed: 3 });
    const sent = s.comfyFake.seen.prompts[0];
    expect(sent.source.inputs).toEqual({ file: "lyrica-source.mp4" });
    expect(sent.frames.inputs).toEqual({ video: ["source", 0], fps: 24, frames: 107 });
    // The VFX Edit LoRA is prompted after its trigger, and its clip is a guide from frame 0, never a reference video.
    expect(sent.instruction.inputs).toEqual({ string_a: "vfx_edit: ", string_b: MARKER, delimiter: "" });
    expect(sent.cond.class_type).toBe("MiniMaxH3ReferenceToVideo");
    expect(sent.cond.inputs).toMatchObject({ prompt: ["instruction", 0], width: 1344, height: 768, length: 107 });
    expect(Object.keys(sent.cond.inputs).filter((k) => k.startsWith("ref_"))).toEqual(["ref_image_size"]);
    expect(sent.anchor.inputs).toEqual({ positive: ["cond", 0], vae: ["load_vae", 0], audio_vae: ["load_vae_audio", 0], latent: ["cond", 1], image: ["frames", 0], audio: ["frames", 1], frame_idx: 0 });
    expect(sent.lora_speed.inputs).toMatchObject({ model: ["load_model", 0], lora_name: "e/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors" });
    expect(sent.lora_edit.inputs).toMatchObject({ model: ["lora_speed", 0], lora_name: "e/minimax_h3_vfx_edit_v1.0_r128.safetensors", strength_model: 1 });
    expect(sent.guide.inputs).toEqual({ model: ["lora_edit", 0], conditioning: ["anchor", 0] });
    expect(sent.schedule.inputs).toMatchObject({ steps: 4, scheduler: "simple" });
    expect(sent.sampler.inputs.sampler_name).toBe("euler");
    expect(JSON.stringify(sent)).not.toContain("$");
    // The clip is written over once the job is done.
    expect(s.comfyFake.seen.uploads).toEqual(["lyrica-source.mp4", "lyrica-source.mp4"]);
    expect(s.comfyFake.seen.uploadBodies[1]!.includes("mvhd")).toBe(false);

    // Fewer seconds edit the clip's start; a long clip is cut to H3's longest.
    await s.api("/host/v1/videos/create", { body: { recipe: edit.id, prompt: "x", source: clip(1280, 720, 150, 30).toString("base64"), duration: 2 } });
    expect(s.comfyFake.seen.prompts[1].cond.inputs.length).toBe(56);
    await s.api("/host/v1/videos/create", { body: { recipe: edit.id, prompt: "x", source: clip(1344, 768, 480, 24).toString("base64") } });
    expect(s.comfyFake.seen.prompts[2].cond.inputs.length).toBe(362);

    const refused = async (extra: object, recipe = edit.id) => (await s.api("/host/v1/videos/create", { body: { recipe, prompt: "x", ...extra } })).body.error.message;
    expect(await refused({})).toBe("That recipe edits a clip: give it source.");
    expect(await refused({ source: clip(1280, 720, 150, 30).toString("base64") }, h3r.id)).toBe("That recipe doesn't edit clips.");
    expect(await refused({ source: clip(1280, 720, 10, 30).toString("base64") })).toMatch(/too short to edit/);
    expect(await refused({ source: clip(1280, 720, 150, 30).toString("base64"), aspectRatio: "1:1" })).toMatch(/keeps its own shape/);
    expect(await refused({ source: clip(1280, 720, 150, 30).toString("base64"), image: PNG.toString("base64") })).toMatch(/source takes no image/);
    expect(await refused({ source: PNG.toString("base64") })).toMatch(/video track/);
    expect(s.lines.join("\n")).not.toContain(MARKER);
  });

  it("makes a clip and its poster from a video recipe, timed and sized by its template", async () => {
    const W = "lyrica/huggingface/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/split_files";
    const s = await stack({ files: {
      [`${W}/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors`]: WAN_T2V, [`${W}/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors`]: WAN_T2V,
      [`${W}/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors`]: WAN_I2V, [`${W}/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors`]: WAN_I2V,
      [`${W}/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`]: WAN_LORA, [`${W}/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`]: WAN_LORA,
      [`${W}/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors`]: WAN_LORA, [`${W}/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors`]: WAN_LORA,
      [`${W}/vae/wan_2.1_vae.safetensors`]: QWEN_VAE, "other/umt5.safetensors": UMT5,
    } });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const wan: Recipe & { video: { fps: number; audio: boolean } } = body.recipes.find((r: Recipe) => r.template === "wan22-t2v-14b");
    const i2v: Recipe = body.recipes.find((r: Recipe) => r.template === "wan22-i2v-14b");
    const z: Recipe = body.recipes.find((r: Recipe) => r.arch === "z-image");
    expect(wan).toMatchObject({ does: ["video"], ready: true, video: { fps: 16, audio: false } });
    expect(i2v).toMatchObject({ does: ["animate"], ready: true });
    await s.api("/host/v1/recipes/confirm", { body: { ids: [wan.id, i2v.id, z.id] } });

    const made = await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: MARKER, seed: 5 } });
    expect(made.status).toBe(200);
    expect(Buffer.from(made.body.video.mp4, "base64")).toEqual(MP4);
    expect(Buffer.from(made.body.poster, "base64")).toEqual(PNG);
    // 5 seconds at 16 fps on Wan's grid of 4 frames plus 1; the poster gives the size.
    expect(made.body.video).toMatchObject({ frames: 81, fps: 16, duration: 81 / 16, audio: false, seed: 5, width: 1, height: 1 });
    const sent = s.comfyFake.seen.prompts[0];
    expect(sent.latent.inputs).toEqual({ width: 1280, height: 720, length: 81, batch_size: 1 });
    // The starter's steps and CFG, with each expert's speed LoRA on its model before the shift.
    expect(sent.high.inputs).toMatchObject({ steps: 4, cfg: 1, sampler_name: "euler", noise_seed: 5 });
    expect(sent.lora_high.inputs).toMatchObject({ lora_name: `${W}/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors`, strength_model: 1 });
    expect(sent.shift_high.inputs.model).toEqual(["lora_high", 0]);
    expect(Object.keys(sent)).not.toContain("load");
    expect(Object.keys(sent)).not.toContain("interpolate");
    expect(s.comfyFake.seen.historyCleared).toBe(1);

    // A job's own sampling settings replace the recipe's for that job only; a bad name is refused before any job.
    const tuned = await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", steps: 12, cfg: 3, sampler: "euler", scheduler: "beta", shift: 5 } });
    expect(tuned.status).toBe(200);
    expect(s.comfyFake.seen.prompts[1].high.inputs).toMatchObject({ steps: 12, cfg: 3, sampler_name: "euler", scheduler: "beta" });
    expect((await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", sampler: "Euler A!" } })).body.error.message).toMatch(/sampler must be a ComfyUI sampler name/);
    expect((await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", shift: 50 } })).body.error.message).toMatch(/shift must be a number from 0 to 20/);
    s.comfyFake.seen.prompts.splice(1);

    // Animating: the first frame is uploaded, and with no size asked the clip takes the image's shape at the recipe's area.
    const animated = await s.api("/host/v1/videos/create", { body: { recipe: i2v.id, prompt: "x", image: PNG.toString("base64"), duration: 2 } });
    expect(animated.status).toBe(200);
    const second = s.comfyFake.seen.prompts[1];
    expect(second.i2v.inputs).toMatchObject({ width: 960, height: 960, length: 33, start_image: ["load", 0] });
    expect(second.load.inputs.image).toBe("lyrica-image.png");
    expect(s.comfyFake.seen.uploads).toEqual(["lyrica-image.png", "lyrica-image.png"]);

    // A phone's portrait photo is stored on its side with an EXIF orientation: the clip is portrait, as ComfyUI loads it.
    const exif = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex");
    const photo = (tag: Buffer) => Buffer.concat([Buffer.from("ffd8", "hex"), tag, Buffer.from("ffc0001108", "hex"), Buffer.from([0x0b, 0xd0, 0x0f, 0xc0]), Buffer.alloc(20)]);
    expect(imageSize(photo(Buffer.alloc(0)))).toEqual({ width: 4032, height: 3024, type: "jpeg" });
    await s.api("/host/v1/videos/create", { body: { recipe: i2v.id, prompt: "x", image: photo(exif).toString("base64"), duration: 2 } });
    expect(s.comfyFake.seen.prompts.pop().i2v.inputs).toMatchObject({ width: 832, height: 1104 });

    // A size is snapped to the template's step, and an aspect ratio keeps the recipe's area in its shape.
    await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", width: 1366, height: 768 } });
    expect(s.comfyFake.seen.prompts[2].latent.inputs).toMatchObject({ width: 1360, height: 768 });
    await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", aspectRatio: "9:16" } });
    expect(s.comfyFake.seen.prompts[3].latent.inputs).toMatchObject({ width: 720, height: 1280 });
    // At a 2 MP area a wide shape meets 2048: both sides shrink by one factor, so 21:9 stays about 21:9.
    await s.api(`/host/v1/recipes/${wan.id}`, { method: "PATCH", body: { op: "defaults", defaults: { width: 1920, height: 1088 } } });
    await s.api("/host/v1/videos/create", { body: { recipe: wan.id, prompt: "x", aspectRatio: "21:9" } });
    expect(s.comfyFake.seen.prompts[4].latent.inputs).toMatchObject({ width: 2048, height: 880 });

    const refused = async (path: string, extra: object) => (await s.api(path, { body: { recipe: wan.id, prompt: "x", ...extra } })).body.error.message;
    expect(await refused("/host/v1/videos/create", { width: 100 })).toMatch(/from 256 to 2048/);
    expect(await refused("/host/v1/videos/create", { aspectRatio: "16:9", width: 1024 })).toMatch(/not both/);
    expect(await refused("/host/v1/videos/create", { aspectRatio: "wide" })).toMatch(/width:height/);
    expect(await refused("/host/v1/videos/create", { duration: 9 })).toMatch(/from 1 to 8/);
    expect(await refused("/host/v1/videos/create", { count: 2 })).toMatch(/count/);
    expect(await refused("/host/v1/images/create", {})).toBe("That recipe doesn't create images.");
    expect((await s.api("/host/v1/videos/create", { body: { recipe: z.id, prompt: "x" } })).body.error.message).toBe("That recipe doesn't make videos.");

    expect(s.lines.join("\n")).not.toContain(MARKER);
    for (const f of readdirSync(s.dataDir)) expect(readFileSync(join(s.dataDir, f), "utf8")).not.toContain(MARKER);
  });

  it("moves an image as a driving clip moves, for no longer than the clip, and leaves nothing of either", async () => {
    const s = await stack({ files: {
      "s/wan2.1_14B_SCAIL_2_int8_convrot.safetensors": SCAIL2, "s/wan2.1_SCAIL_2_DPO_lora_bf16.safetensors": WAN_LORA,
      "s/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors": WAN_LORA, "s/umt5.safetensors": UMT5, "s/wan_2.1_vae.safetensors": QWEN_VAE,
      "s/clip_vision_h.safetensors": CLIP_VISION_H, "s/sam3.1_multiplex_fp16.safetensors": SAM3,
    } });
    const { body } = await s.api("/host/v1/recipes?state=proposed");
    const scail: Recipe & { video: { fps: number } } = body.recipes.find((r: Recipe) => r.arch === "scail2");
    expect(scail).toMatchObject({ template: "scail2", does: ["motion"], ready: true, video: { fps: 16, sizeStep: 32, maxSeconds: 5 } });
    const z: Recipe = body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api("/host/v1/recipes/confirm", { body: { ids: [scail.id, z.id] } });

    // A 3-second clip gives 3 seconds of moves, however long was asked: 49 frames on Wan's grid at 16 fps.
    const made = await s.api("/host/v1/videos/create", { body: { recipe: scail.id, prompt: MARKER, image: PNG.toString("base64"), drive: mp4(3).toString("base64"), seed: 9 } });
    expect(made.status).toBe(200);
    expect(made.body.video).toMatchObject({ frames: 49, fps: 16, audio: false, seed: 9 });
    const sent = s.comfyFake.seen.prompts[0];
    expect(sent.drive.inputs).toEqual({ file: "lyrica-drive.mp4" });
    expect(sent.frames.inputs).toEqual({ video: ["drive", 0], fps: 16, frames: 49 });
    // The reference image's shape at the recipe's area, in steps of 32.
    expect(sent.scail.inputs).toMatchObject({ width: 960, height: 960, length: 49, replacement_mode: false, clip_vision_output: ["vision", 0], vae: ["load_vae", 0] });
    expect(sent.pose.inputs).toMatchObject({ "resize_type.width": 960, "resize_type.height": 960, input: ["frames", 0] });
    // The DPO LoRA, then the speed LoRA at 0.8, as ComfyUI's own template has them.
    expect(sent.lora_dpo.inputs).toMatchObject({ model: ["load_model", 0], strength_model: 1 });
    expect(sent.lora_speed.inputs).toMatchObject({ model: ["lora_dpo", 0], strength_model: 0.8 });
    expect(sent.shift.inputs.model).toEqual(["lora_speed", 0]);
    expect(sent.load_segmenter).toEqual({ class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "s/sam3.1_multiplex_fp16.safetensors" } });
    expect(sent.who_drives.inputs).toEqual({ text: "person", clip: ["load_segmenter", 1] });
    expect(sent.track_drive.inputs.model).toEqual(["load_segmenter", 0]);
    expect(sent.load_clip_vision).toEqual({ class_type: "CLIPVisionLoader", inputs: { clip_name: "s/clip_vision_h.safetensors" } });
    expect(sent.sample.inputs).toMatchObject({ noise_seed: 9, cfg: 1, model: ["shift", 0] });
    expect(JSON.stringify(sent)).not.toContain("$");
    // Both uploads are written over once the job is done.
    expect(s.comfyFake.seen.uploads).toEqual(["lyrica-image.png", "lyrica-drive.mp4", "lyrica-image.png", "lyrica-drive.mp4"]);
    expect(s.comfyFake.seen.uploadBodies[1]!.includes("mvhd")).toBe(true);
    expect(s.comfyFake.seen.uploadBodies[3]!.includes("mvhd")).toBe(false);

    // A longer clip is cut to the recipe's longest; a version 1 header reads the same.
    await s.api("/host/v1/videos/create", { body: { recipe: scail.id, prompt: "x", image: PNG.toString("base64"), drive: mp4(12, 1).toString("base64") } });
    expect(s.comfyFake.seen.prompts[1].frames.inputs.frames).toBe(81);

    const refused = async (extra: object, recipe = scail.id) => (await s.api("/host/v1/videos/create", { body: { recipe, prompt: "x", ...extra } })).body.error.message;
    expect(await refused({ drive: mp4(3).toString("base64") })).toMatch(/image is missing/);
    expect(await refused({ image: PNG.toString("base64") })).toMatch(/give it both/);
    expect(await refused({ image: PNG.toString("base64"), drive: PNG.toString("base64") })).toMatch(/isn't an MP4/);
    expect(await refused({ image: PNG.toString("base64"), drive: mp4(3).toString("base64") }, z.id)).toBe("That recipe doesn't make videos.");
    expect(s.lines.join("\n")).not.toContain(MARKER);
  });

  it("reads a clip's length from its movie header, and nothing else as a clip", () => {
    expect(mp4Seconds(mp4(3))).toBe(3);
    expect(mp4Seconds(mp4(7, 1))).toBe(7);
    expect(mp4Seconds(PNG)).toBeNull();
    expect(mp4Seconds(mp4(3).subarray(0, 40))).toBeNull();
  });

  it("saves Use for through the recipe API and keeps it when the book reopens", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/recipes");
    const r = body.recipes[0];
    expect(r.useFor).toBe("both");
    for (const useFor of ["fast", "quality", "both"]) {
      const saved = await s.api(`/host/v1/recipes/${r.id}`, { method: "PATCH", body: { op: "useFor", useFor } });
      expect(saved.status).toBe(200);
      expect(saved.body.useFor).toBe(useFor);
      expect(new RecipeBook(s.dataDir, TEMPLATES, STARTERS).get(r.id).useFor).toBe(useFor);
    }
  });

  it("lists parts with the recipes using them", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/parts");
    const vae = body.parts.find((p: { file: string }) => p.file.endsWith("ae.safetensors"));
    expect(vae).toMatchObject({ role: "vae", arch: "flux", downloaded: false, usedBy: [expect.any(String)] });
  });

  it("deletes a recipe but keeps parts another recipe uses, and says why a part couldn't go", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/recipes");
    const z = body.recipes.find((r: Recipe) => r.arch === "z-image");
    await s.api(`/host/v1/recipes/${z.id}/confirm`, { body: {} });
    const copy = await s.api(`/host/v1/recipes/${z.id}/copy`, { body: { name: "Z copy" } });
    const deleted = await s.api(`/host/v1/recipes/${z.id}`, { method: "DELETE" });
    expect(deleted.body.deleted).toEqual([]);
    expect(deleted.body.kept).toHaveLength(3);
    expect(deleted.body.kept[0]).toEqual({ file: `${Z}/diffusion_models/z.safetensors`, reason: "Used by Z copy." });
    const second = await s.api(`/host/v1/recipes/${copy.body.id}`, { method: "DELETE" });
    // This test host runs no download service to delete through, so each part stays, and says so.
    expect(second.body.kept.map((k: { reason: string }) => k.reason)).toEqual(Array(3).fill("File not deleted."));
  });

  it("doesn't propose a deleted recipe again from a scan that still saw its files", async () => {
    const s = await stack();
    const runtime = s.host.runtime!;
    const { body } = await s.api("/host/v1/recipes");
    const z = body.recipes.find((r: Recipe) => r.arch === "z-image");
    // The download side, with a scan finishing after the recipe is gone and before its first file is.
    let scanned = false;
    s.host.images!["downloads" as never] = {
      async remove(file: string) {
        if (!scanned) await runtime.scan();
        scanned = true;
        unlinkSync(join(s.models, file));
        runtime.changed(file);
      },
      afterRemoval: () => runtime.scan(),
    } as never;
    expect((await s.api(`/host/v1/recipes/${z.id}`, { method: "DELETE" })).body.deleted).toHaveLength(3);
    expect(s.host.images!.book.all().filter((r) => r.arch === "z-image")).toEqual([]);
  });

  it("lists new chat models when the image recipes can't be saved, and says so", async () => {
    const s = await stack();
    mkdirSync(join(s.dataDir, "recipes.json.tmp"));
    writeFileSync(join(s.models, "new.gguf"), ggufBytes({ "tokenizer.ggml.model": "gpt2" }));
    writeFileSync(join(s.models, "new.safetensors"), Z_DIFFUSION);
    const scan = await s.api("/host/v1/scan", { body: {} });
    expect(scan.status).toBe(503);
    expect(scan.body.error.message).toBe("The text models are up to date, but the image models couldn't be updated (EISDIR).");
    expect(s.host.runtime!.models.map((m) => m.id)).toContain("new.gguf");
  });

  it("keeps a part that is also a chat model when its recipe is deleted", async () => {
    const vl = "k/Qwen3VL-4B-Instruct-Q8_0.gguf";
    const s = await stack({ files: {
      "k/krea.gguf": ggufBytes({ "general.architecture": "krea2" }),
      [vl]: ggufBytes({ "general.architecture": "qwen3vl", "qwen3vl.embedding_length": 2560, "tokenizer.ggml.model": "gpt2" }),
    } });
    expect(s.host.runtime!.models.map((m) => m.id)).toContain(vl);
    s.host.runtime!.record.set(vl, { path: vl, size: 1, sha256: "x", verified: true, downloadedAt: "", source: "huggingface", repo: null, revision: null } as never);
    const krea = (await s.api("/host/v1/recipes")).body.recipes.find((r: Recipe) => r.arch === "krea2");
    const { body } = await s.api(`/host/v1/recipes/${krea.id}`, { method: "DELETE" });
    expect(body.deleted).toEqual([]);
    expect(body.kept).toContainEqual({ file: vl, reason: "Also a chat model." });
  });

  it("lists starters with which parts are here", async () => {
    const s = await stack();
    const { body } = await s.api("/host/v1/starters");
    const z = body.starters.find((st: { id: string }) => st.id === "z-image-turbo");
    // The test folder holds two of its parts at their download paths, but not its diffusion model.
    expect(z.parts.map((p: { present: boolean }) => p.present)).toEqual([false, true, true]);
    expect(body.starters.map((st: { id: string }) => st.id)).toEqual([
      "cobijada-h3-hybrid-realism-w4a8", "cobijada-h3-hybrid-realism", "cobijada-h3-hybrid-w4a8", "cobijada-h3-hybrid", "cyberrealistic-krea2-4-fast", "cyberrealistic-krea2-4", "flux3-klein", "gonzalomo-krea2-4-fast", "gonzalomo-krea2-4", "juggernaut-xl-v9", "krea2-raw", "krea2-turbo-uncensored", "krea2-turbo", "kroma-fast", "kroma", "ltx-2.5-distilled", "minimax-h3-edit", "minimax-h3-image-w4a8", "minimax-h3-image", "minimax-h3-turbo-realism-w6a8", "minimax-h3-turbo-w6a8", "minimax-h3-turbo", "moss-image-edit", "moss-image", "p-h3-image-w4a8", "p-h3-image", "qwen-image-2.1-max-realism", "qwen-image-2.1-turbo-bf16", "qwen-image-2.1-turbo", "qwen-image-2.1", "realism-stable-yogi-3-fast", "realism-stable-yogi-3", "realism-stable-yogi-moss-2", "realvisxl-v5", "scail-2", "sdxl", "seedvr2-3b", "seedvr2-7b", "singularity-h3-v2-realism-w6a8", "singularity-h3-v2-realism", "singularity-h3-v2-w6a8", "singularity-h3-v2",
      "wan2.2-i2v-14b-q5", "wan2.2-i2v-14b", "wan2.2-t2v-14b-q5", "wan2.2-t2v-14b", "z-image-turbo",
    ]);
    // Download image model groups them by family and folds a model's variants into one row.
    expect(z).toMatchObject({ family: "Z-Image", does: ["create"] });
    for (const st of STARTERS) {
      expect(st.family, st.id).toBeTruthy();
      expect(!!st.variantOf, st.id).toBe(!!st.variant);
      if (st.variantOf) {
        const kin = STARTERS.filter((o) => o.variantOf === st.variantOf);
        expect(kin.length, st.id).toBeGreaterThan(1);
        expect(new Set(kin.map((o) => o.family)).size, st.id).toBe(1);
        expect(new Set(kin.map((o) => o.variant)).size, st.id).toBe(kin.length);
      }
    }
  });

  it("leaves a starter to install when its downloads are refused", async () => {
    const s = await stack();
    expect((await s.api("/host/v1/starters/flux3-klein/install", { body: {} })).status).toBe(503);
    expect((await s.api("/host/v1/recipes")).body.recipes.map((r: { starter: string | null }) => r.starter)).not.toContain("flux3-klein");
  });

  it("lists a starter for one backend only on hosts using it", async () => {
    const comfy = await stack();
    expect((await comfy.api("/host/v1/starters")).body.starters.map((st: { id: string }) => st.id)).not.toContain("krea2-turbo-q5");
    expect((await comfy.api("/host/v1/starters/krea2-turbo-q5/install", { body: {} })).status).toBe(404);
    const sd = await stack({ sdcpp: true });
    const onSd = (await sd.api("/host/v1/starters")).body.starters.map((st: { id: string }) => st.id);
    expect(onSd).toContain("krea2-turbo-q5");
    // sd.cpp makes no videos, so the video starters show only on ComfyUI hosts.
    expect(onSd).not.toContain("wan2.2-t2v-14b");
    // Nor edits, upscales, or a template it has no support for, though their starters name no backend.
    for (const id of ["minimax-h3-edit", "seedvr2-3b", "qwen-image-2.1-turbo"]) expect(onSd, id).not.toContain(id);
    expect(onSd).toEqual(expect.arrayContaining(["z-image-turbo", "sdxl"]));
  });

  it("lists the starters of the image engine a host could install, each naming it", async () => {
    const list = async (o: Parameters<typeof stack>[0]) => (await (await stack(o)).api("/host/v1/starters")).body.starters as { id: string; missing?: string }[];
    const comfy = await list({ installable: "comfyui" });
    expect(comfy.find((st) => st.id === "wan2.2-t2v-14b")!.missing).toBe("comfyui");
    const sd = await list({ installable: "sdcpp" });
    expect(new Set(sd.map((st) => st.missing))).toEqual(new Set(["sdcpp"]));
    expect(sd.map((st) => st.id)).not.toContain("wan2.2-t2v-14b");
    expect(await list({ installable: "koharu" })).toMatchObject([{ id: "headless-koharu", missing: "koharu" }]);
  });
});
