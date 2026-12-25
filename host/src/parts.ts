// Image model parts: what each file in the models folder is, read from its
// safetensors header (tensor names, shapes and types, never the weights) or
// GGUF metadata. A part has a role, a slot for text encoders, an
// architecture and a precision.
import { closeSync, lstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileVersion, readGguf, readGgufTensors } from "./gguf.ts";

export const ROLES = ["checkpoint", "diffusion", "text_encoder", "vae", "lora", "upscaler", "latent_upscaler", "interpolator", "clip_vision", "segmenter", "unknown"] as const;
export type Role = (typeof ROLES)[number];

export interface Part {
  /** Path relative to the models folder. */
  file: string;
  size: number;
  format: "safetensors" | "gguf";
  role: Role;
  /**
   * For text encoders: clip_l, clip_g, t5, umt5, qwen3 (4B), qwen3_8b, qwen3.5_9b, qwen2.5vl, qwen3vl (4B), qwen3vl_8b,
   * qwen3vl_32b, gemma4_12b. For a video model's two experts and their LoRAs: high, low (from
   * the file name); a speed LoRA: speed; SCAIL-2's DPO LoRA: dpo. An audio VAE: audio.
   */
  slot: string | null;
  /** The architecture it belongs to; for text encoders, the encoder's own (same as the slot). */
  arch: string | null;
  precision: string | null;
}

interface Tensor {
  dtype: string;
  shape: number[];
}

/** The tensors listed in a safetensors header; `meta` receives its `__metadata__` strings. */
export function readSafetensorsHeader(path: string, meta?: Record<string, string>): Record<string, Tensor> {
  const fd = openSync(path, "r");
  try {
    const len = Buffer.alloc(8);
    if (readSync(fd, len, 0, 8, 0) !== 8) throw new Error("too short");
    const n = Number(len.readBigUInt64LE());
    if (n <= 0 || n > 100 * 1024 * 1024) throw new Error("bad safetensors header");
    const buf = Buffer.alloc(n);
    if (readSync(fd, buf, 0, n, 8) !== n) throw new Error("too short");
    const header = JSON.parse(buf.toString("utf8"));
    if (meta && header.__metadata__ && typeof header.__metadata__ === "object") {
      for (const [k, v] of Object.entries(header.__metadata__)) if (typeof v === "string") meta[k] = v;
    }
    delete header.__metadata__;
    return header;
  } finally {
    closeSync(fd);
  }
}

const PRECISION: Record<string, string> = { F32: "fp32", BF16: "bf16", F16: "fp16", F8_E4M3: "fp8", F8_E5M2: "fp8", F8_E4M3FN: "fp8", I8: "int8" };

function precisionOf(tensors: Tensor[]): string | null {
  const count = new Map<string, number>();
  for (const t of tensors) {
    const p = PRECISION[t.dtype] ?? t.dtype.toLowerCase();
    count.set(p, (count.get(p) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [p, n] of count) if (best === null || n > count.get(best)!) best = p;
  return best;
}

type Kind = Pick<Part, "role" | "slot" | "arch">;
const unknown: Kind = { role: "unknown", slot: null, arch: null };

/** What a set of tensor names (and the file's name, and a safetensors file's metadata) is. */
export function classify(names: string[], shapes: Record<string, number[]>, file: string, meta: Record<string, string> = {}): Kind {
  const has = (re: RegExp) => names.some((n) => re.test(n));
  const name = basename(file).toLowerCase();

  // SeedVR2 ships its own file names; its loaders find them by name.
  if (/seedvr2/.test(name)) return { role: "upscaler", slot: null, arch: "seedvr2" };
  if (/^ema_vae/.test(name)) return { role: "vae", slot: null, arch: "seedvr2" };
  // Frame interpolation, by the keys ComfyUI's own loader reads: RIFE 4.7 and later, or FILM.
  if (has(/(^|\.)(block0|blocks\.0)\.lastconv\./) && has(/(^|\.)encode\.cnn0\./)) return { role: "interpolator", slot: null, arch: "rife" };
  if (has(/^extract\.extract_sublevels\./)) return { role: "interpolator", slot: null, arch: "film" };
  // SAM 3.1, which finds and tracks people for a pose-driven model (SCAIL-2); ComfyUI loads it as a checkpoint.
  if (has(/^detector\.backbone\./) && has(/^tracker\.model\./)) return { role: "segmenter", slot: null, arch: "sam3" };

  // A video model's two experts (Wan 2.2 14B), and the speed LoRAs made for each, are told apart by name.
  // So are MiniMax H3's two checkpoints, which share their keys: ref2va (references and guide clips, which the VFX
  // Edit LoRA was trained on) and fl2va (first and last frames), and the speed LoRAs made for each.
  const h3 = /ref2va?([^a-z]|$)/.test(name) ? "minimax-h3-ref2va" : "minimax-h3";
  const expert = /high[_-]?noise/.test(name) ? "high" : /low[_-]?noise/.test(name) ? "low" : null;

  if (has(/lora_(up|down|A|B)\b|\.lora_(up|down|A|B)\.|^lora_(unet|te)/)) {
    const slot = expert ?? (/turbo|lightning|lightx2v|fastwan|\d+[_-]?steps?/.test(name) ? "speed" : /(^|[^a-z])dpo([^a-z]|$)/.test(name) ? "dpo" : /vfx[_-]?edit|moss[_-]?image[_-]?edit/.test(name) ? "edit" : null);
    // Wan 2.2 5B's blocks are 3072 wide, the 14B's (and Wan 2.1's) 5120: a LoRA's down matrix is its rank by that width.
    const wanDown = Object.entries(shapes).find(([n]) => /blocks[._]\d+[._]self[._]attn[._]q[._.]lora_(down|A)\b/.test(n))?.[1];
    // Qwen-Image 2.1's LoRAs have Qwen-Image's tensor names; the trainer's metadata, or the file name (qwen-image-2.1, qwen21), says which.
    const qwen21 = /qwen[_-]?image[_-]?2/.test(meta.ss_base_model_version ?? "") || /qwen[_-]?(image[_-]?)?2[._-]?1/.test(name);
    // H3's LoRAs are told by their keys (attention as one qkv_proj, and the token refiner) when the name doesn't say.
    const arch = /minimax[_-]?h3/.test(name) || (has(/(^|\.)blocks[._]\d+[._]attn[._]qkv_proj[._]lora_(A|B|up|down)\b/) && has(/(^|\.)token_refiner[._]/)) ? h3
      : has(/blocks[._]\d+[._](self|cross)[._]attn[._][qkvo]\b/) ? (wanDown?.[1] === 3072 ? "wan2.2-5b" : "wan")
      : qwen21 ? "qwen-image-2.1"
      : has(/double_blocks|single_blocks/) ? "flux"
      : has(/img_mod|txt_mod/) ? "qwen-image"
      : has(/noise_refiner|context_refiner|cap_embedder|layers[._]\d+[._]attention/) ? "z-image"
      : has(/txtfusion|blocks[._]\d+[._]attn[._]w[qkvo]\b/) ? "krea2"
      : has(/layers[._]\d+[._]proj[._]ffn_up_gate/) ? "moss-image"
      : has(/input_blocks|down_blocks|lora_te2/) ? "sdxl"
      : null;
    return { role: "lora", slot, arch };
  }

  const dm = "model.diffusion_model.";
  if (has(/^model\.diffusion_model\./) && has(/^(first_stage_model|vae)\./)) {
    if (has(/^conditioner\.embedders\.1\./)) return { role: "checkpoint", slot: null, arch: "sdxl" };
    if (has(/^model\.diffusion_model\.double_blocks\./)) return { role: "checkpoint", slot: null, arch: "flux" };
    if (has(/^cond_stage_model\./)) return { role: "checkpoint", slot: null, arch: "sd15" };
    return { role: "checkpoint", slot: null, arch: null };
  }

  const bare = names.map((n) => (n.startsWith(dm) ? n.slice(dm.length) : n));
  const hasBare = (re: RegExp) => bare.some((n) => re.test(n));
  // MOSS-Image: one stream of layers under a shared block modulation.
  if (hasBare(/^shared_block_modulation\./) && hasBare(/^video_embedder\./)) return { role: "diffusion", slot: null, arch: "moss-image" };
  // FLUX.3 image klein: image and image-condition streams with their own modulations.
  if (hasBare(/^early_stream_modulations\.image\./) && hasBare(/^content_mode_blocks\./)) return { role: "diffusion", slot: null, arch: "flux3-klein" };
  // FLUX.2 klein: FLUX's blocks with shared modulation, told apart by its text input's width (three of its Qwen3's
  // hidden states: 4B's 2560, 8B's 4096). Before FLUX.1, whose keys it shares.
  if (hasBare(/^double_stream_modulation_img\./)) {
    const txt = Object.entries(shapes).find(([n]) => /(^|\.)txt_in\.weight$/.test(n))?.[1]?.[1];
    return txt === 7680 ? { role: "diffusion", slot: null, arch: "flux2-klein-4b" } : txt === 12288 ? { role: "diffusion", slot: null, arch: "flux2-klein-9b" } : unknown;
  }
  if (hasBare(/^double_blocks\.0\.img_attn/) && hasBare(/^single_blocks\./)) return { role: "diffusion", slot: null, arch: "flux" };
  if (hasBare(/^transformer_blocks\.0\.img_mod/) && hasBare(/^txt_norm\./)) return { role: "diffusion", slot: null, arch: "qwen-image" };
  if (hasBare(/^txt_in\.text_norm\.weight$/) && hasBare(/^modulation\.1\.weight$/)) return { role: "diffusion", slot: null, arch: "qwen-image-2.1" };
  if (hasBare(/^cap_embedder\./) && hasBare(/^(noise_refiner|context_refiner)\./)) return { role: "diffusion", slot: null, arch: "z-image" };
  if (hasBare(/^txtfusion\.projector\.weight$/)) return { role: "diffusion", slot: null, arch: "krea2" };
  if (hasBare(/^input_blocks\.0\.0\./) && hasBare(/^label_emb\./)) return { role: "diffusion", slot: null, arch: "sdxl" };
  // Video models, by the keys ComfyUI's model detection reads.
  // P-H3-Image is H3 fine-tuned for stills, its timestep branch a precomputed table. MiniMax-H3-Image, MiniMax's own
  // picture model, has that table and no audio stream at all.
  // P-H3-Image is H3 with a timestep table 16 wide; w6a8 repacks of H3 itself (Comfy-Org's Turbo, Singularity's r2)
  // carry one 8 wide.
  if (hasBare(/^video_patch_proj\.weight$/) && hasBare(/^audio_patch_proj\.weight$/)) {
    const table = names.find((n) => /(^|\.)adaln_t_table$/.test(n));
    return { role: "diffusion", slot: null, arch: table && shapes[table]?.[1] === 16 ? "p-h3-image" : h3 };
  }
  if (hasBare(/^video_patch_proj\.weight$/) && hasBare(/^adaln_t_table$/)) return { role: "diffusion", slot: null, arch: "minimax-h3-image" };
  if (hasBare(/^adaln_single\.emb\.timestep_embedder\.linear_1\.bias$/) && hasBare(/^audio_adaln_single\.linear\.weight$/)) return { role: "diffusion", slot: null, arch: "ltx2" };
  // SCAIL-2: Wan 2.1 I2V 14B with its own patch embeddings for the pose and mask videos.
  if (hasBare(/^head\.modulation$/) && hasBare(/^patch_embedding_pose\.weight$/)) return { role: "diffusion", slot: null, arch: "scail2" };
  if (hasBare(/^head\.modulation$/)) {
    // Wan: the 5B takes 48 latent channels; the 14B experts 16 (text to video) or 36 (image to video).
    const patch = Object.entries(shapes).find(([n]) => /(^|\.)patch_embedding\.weight$/.test(n))?.[1];
    const arch = patch?.[1] === 48 ? "wan2.2-5b" : patch?.[1] === 16 ? "wan2.2-t2v-14b" : patch?.[1] === 36 && !hasBare(/^img_emb\./) ? "wan2.2-i2v-14b" : null;
    return arch ? { role: "diffusion", slot: arch.endsWith("14b") ? expert : null, arch } : unknown;
  }

  // CLIP ViT-H's image half (clip_vision_h, Wan 2.1 I2V's and SCAIL-2's): 32 layers, no text model.
  if (has(/^vision_model\.embeddings\.patch_embedding\.weight$/) && !has(/^text_model\./)) {
    return has(/^vision_model\.encoder\.layers\.31\./) && !has(/^vision_model\.encoder\.layers\.32\./) ? { role: "clip_vision", slot: null, arch: "clip-vision-h" } : unknown;
  }
  const clipEmbed = names.find((n) => /text_model\.embeddings\.token_embedding\.weight$/.test(n));
  if (clipEmbed) {
    const width = shapes[clipEmbed]?.[1];
    const slot = width === 768 ? "clip_l" : width === 1280 ? "clip_g" : null;
    return slot ? { role: "text_encoder", slot, arch: slot } : unknown;
  }
  if (has(/encoder\.block\.0\.layer\.0\.SelfAttention\.q\.weight$/)) {
    // UMT5 (Wan's) has T5's layout with a 256k vocabulary.
    const embed = Object.entries(shapes).find(([n]) => /(^|\.)(shared|encoder\.embed_tokens)\.weight$/.test(n))?.[1];
    return (embed?.[0] ?? 0) > 200_000 ? { role: "text_encoder", slot: "umt5", arch: "umt5" } : { role: "text_encoder", slot: "t5", arch: "t5" };
  }
  if (has(/(^|\.)layers\.0\.post_feedforward_layernorm\.weight$/)) {
    // Gemma, which also has Qwen3's q_norm. Gemma 4 12B (LTX-2.5's): 48 layers, and global layers without v_proj.
    const gemma4 = has(/(^|\.)layers\.47\.self_attn\.q_norm\.weight$/) && !has(/(^|\.)layers\.5\.self_attn\.v_proj\.weight$/) && !has(/(^|\.)layers\.59\./);
    return gemma4 ? { role: "text_encoder", slot: "gemma4_12b", arch: "gemma4" } : unknown;
  }
  // Qwen3.5 (MOSS-Image's 9B): linear-attention layers among the full ones, by its 4096-wide embedding.
  if (has(/(^|\.)layers\.0\.linear_attn\.in_proj_qkv\./)) {
    const embed = Object.entries(shapes).find(([n]) => /(^|\.)embed_tokens\.weight$/.test(n))?.[1];
    return embed?.[1] === 4096 ? { role: "text_encoder", slot: "qwen3.5_9b", arch: "qwen3.5" } : unknown;
  }
  // P-H3-Image's Qwen3-VL 4B with its text connector.
  if (has(/(^|\.)text_connector\.proj\.weight$/)) return { role: "text_encoder", slot: "ph3", arch: "qwen3vl" };
  if (has(/(^|\.)layers\.0\.self_attn\.q_proj\.weight$/)) {
    // Qwen3-VL 32B (MiniMax H3's), by its 64 layers: quantized weights don't keep their shapes.
    if (has(/(^|\.)layers\.63\.self_attn\./)) return { role: "text_encoder", slot: "qwen3vl_32b", arch: "qwen3vl" };
    // Qwen3-VL 4B (Krea 2's) and 8B (Qwen-Image 2.1's), told apart by the merger's width.
    const merger = names.find((n) => /(^|\.)visual\.merger\.linear_fc2\.weight$/.test(n));
    if (merger) return shapes[merger]?.[0] === 4096 ? { role: "text_encoder", slot: "qwen3vl_8b", arch: "qwen3vl" } : { role: "text_encoder", slot: "qwen3vl", arch: "qwen3vl" };
    if (has(/(^|\.)visual\.blocks\.0\./)) return { role: "text_encoder", slot: "qwen2.5vl", arch: "qwen2.5vl" };
    if (has(/(^|\.)layers\.0\.self_attn\.q_norm\.weight$/)) {
      // Qwen3 8B (FLUX.2 klein 9B's) by its 4096-wide embedding; the 4B (Z-Image's, klein 4B's) is 2560.
      const embed = Object.entries(shapes).find(([n]) => /(^|\.)embed_tokens\.weight$/.test(n))?.[1];
      return embed?.[1] === 4096 ? { role: "text_encoder", slot: "qwen3_8b", arch: "qwen3" } : { role: "text_encoder", slot: "qwen3", arch: "qwen3" };
    }
  }

  // Video VAEs, by the keys ComfyUI's VAE loader reads; an audio VAE takes the audio slot. P-H3-Image's and
  // MiniMax-H3-Image's have H3's encoder and a single-frame decoder, 768 wide at its output: MiniMax-H3-Image's decoder
  // is 1024 wide inside, P-H3-Image's 2048.
  if (has(/^decoder\.proj_out\.weight$/) && shapes["decoder.proj_out.weight"]?.[0] === 768) {
    return { role: "vae", slot: null, arch: shapes["decoder.x_embedder.weight"]?.[0] === 1024 ? "minimax-h3-image" : "p-h3-image" };
  }
  if (has(/^decoder\.transformer_blocks\.0\.scale1$/) && has(/^encoder\.down\.5\.block\.0\.conv1\.weight$/)) return { role: "vae", slot: null, arch: "minimax-h3" };
  if (has(/^pre_block\.attn\.zero_k_bias$/)) return { role: "vae", slot: "audio", arch: "minimax-h3" };
  if (has(/^decoder\.up_blocks\.0\.res_blocks\.0\.conv1\.conv\.weight$/) || has(/^decoder\.conv_in_x_t\.weight$/)) return { role: "vae", slot: null, arch: "ltx2" };
  if (has(/^(vocoder\.)?vocoder\.resblocks\.0\.convs1\.0\.weight$/)) return { role: "vae", slot: "audio", arch: "ltx2" };
  // LTX-2's latent upscaler.
  if (/latent[_-]?(spatial[_-]?)?upscaler/.test(name)) return { role: "latent_upscaler", slot: null, arch: "ltx2" };
  if (has(/^decoder\.conv_in\.weight$/) && has(/^encoder\.conv_in\.weight$/)) {
    const channels = shapes["decoder.conv_in.weight"]?.[1];
    // FLUX.2's VAE decodes 32 channels.
    return { role: "vae", slot: null, arch: channels === 4 ? "sdxl" : channels === 16 ? "flux" : channels === 32 ? "flux2" : null };
  }
  if (has(/^decoder\.conv1\.weight$/) && has(/^encoder\.conv1\.weight$/)) {
    // Wan 2.1's layout is Qwen-Image's (and Wan 2.2 14B's VAE); Wan 2.2's with 48 latent channels is the 5B's,
    // and with a flat (2D) head Qwen-Image 2.1's.
    if (!has(/^decoder\.upsamples\.0\.upsamples\./)) return { role: "vae", slot: null, arch: "qwen-image" };
    if (shapes["decoder.conv1.weight"]?.[1] === 48) return { role: "vae", slot: null, arch: "wan2.2" };
    const head = shapes["decoder.head.2.weight"];
    return { role: "vae", slot: null, arch: head?.length === 5 && head[2] === 1 ? "qwen-image-2.1" : null };
  }
  return unknown;
}

const GGUF_ARCH: Record<string, Kind> = {
  flux: { role: "diffusion", slot: null, arch: "flux" },
  krea2: { role: "diffusion", slot: null, arch: "krea2" },
  lumina2: { role: "diffusion", slot: null, arch: "z-image" },
  qwen_image: { role: "diffusion", slot: null, arch: "qwen-image" },
  sdxl: { role: "diffusion", slot: null, arch: "sdxl" },
  t5encoder: { role: "text_encoder", slot: "t5", arch: "t5" },
};
const GGUF_TYPES: Record<number, string> = {
  0: "fp32", 1: "fp16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M",
  13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 32: "bf16",
};

function readPart(root: string, path: string): Part | null {
  const file = relative(root, path).split("\\").join("/");
  const size = statSync(path).size;
  if (path.endsWith(".gguf")) {
    const meta = readGguf(path);
    // A text model, except Qwen3-VL 4B, which is also Krea 2's text encoder.
    const vl4b = meta["general.architecture"] === "qwen3vl" && Number(meta["qwen3vl.embedding_length"]) === 2560;
    if (meta["tokenizer.ggml.model"] !== undefined && !vl4b) return null;
    // A Wan expert is told by its tensors, as its safetensors would be: which of the 14B models, and (by name) which expert.
    const wan = meta["general.architecture"] === "wan" ? readGgufTensors(path) : null;
    const kind: Kind = vl4b ? { role: "text_encoder", slot: "qwen3vl", arch: "qwen3vl" } : /seedvr2/i.test(basename(path)) ? classify([], {}, path)
      : wan ? classify(Object.keys(wan), wan, path) : GGUF_ARCH[String(meta["general.architecture"])] ?? unknown;
    const ft = meta["general.file_type"];
    return { file, size, format: "gguf", ...kind, precision: ft === undefined ? "gguf" : GGUF_TYPES[Number(ft)] ?? "gguf" };
  }
  const meta: Record<string, string> = {};
  const header = readSafetensorsHeader(path, meta);
  const names = Object.keys(header);
  const shapes = Object.fromEntries(names.map((n) => [n, header[n]!.shape]));
  return { file, size, format: "safetensors", ...classify(names, shapes, path, meta), precision: precisionOf(Object.values(header)) };
}

const cache = new Map<string, { key: string; part: Part | null }>();

/** Every image part under `root`, skipping text-model folders (vLLM's) and hidden files. */
export function scanParts(root: string, seen?: () => void): Part[] {
  const parts: Part[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((e) => !e.startsWith("."));
    } catch {
      return;
    }
    if (entries.includes("config.json") && !entries.includes("model_index.json") && entries.some((e) => e.endsWith(".safetensors"))) return;
    for (const e of entries.sort()) {
      seen?.();
      const path = join(dir, e);
      let st;
      try {
        st = lstatSync(path, { bigint: true });
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path, depth + 1);
      else if (st.isFile() && (e.endsWith(".safetensors") || e.endsWith(".gguf")) && !e.toLowerCase().startsWith("mmproj")) {
        const key = fileVersion(st);
        let hit = cache.get(path);
        if (!hit || hit.key !== key) {
          let part: Part | null = null;
          try {
            part = readPart(root, path);
          } catch {}
          hit = { key, part };
          if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
          cache.set(path, hit);
        }
        if (hit.part) parts.push(hit.part);
      }
    }
  };
  walk(root, 0);
  return parts;
}
