// The text, embedding, voice and dictation models worth starting with, each
// downloaded at a pinned revision into the models folder. The dashboard and
// Lyrica's Download text model page both read this list (host/API.md,
// "Text starters"); image starters are recipes (recipes.ts).
import { HostError } from "./http.ts";
import type { Engine } from "./library.ts";

type StarterServer = "llamacpp" | "vllm" | "speech" | "whispercpp";

export interface TextStarter {
  /** A short, stable id for the API. */
  id: string;
  /** The model id the file or folder gets once downloaded. */
  model: string;
  name: string;
  /** A model's sizes share `variantOf`, each with its own `variant` label. */
  variantOf?: string;
  variant?: string;
  kind: "chat" | "embedding" | "rerank" | "speak" | "transcribe";
  server: StarterServer;
  /** It sees images, though no projector file says so (a safetensors model with its vision tower). */
  vision?: true;
  /** Served by Maya in llama.cpp's place: listed only on a host with it (install.sh --maya), and fits across its GPUs. */
  engine?: Engine;
  repo: string;
  revision: string;
  files: string[];
  /** Matches the rest of a folder's files. */
  also?: RegExp;
  /** Bytes to download. */
  size: number;
  /** GPU memory it wants loaded, in bytes. */
  needs: number;
}

const GiB = 2 ** 30;

export const TEXT_STARTERS: TextStarter[] = [
  { id: "qwen3.8-27b", model: "lyrica/huggingface/unsloth/Qwen3.8-27B-GGUF/Qwen3.8-27B-UD-Q4_K_M.gguf", name: "Qwen3.8 27B", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen3.8-27B-GGUF", revision: "4ca720788d1e01f1bff70c033e0d0028fd02e502", files: ["Qwen3.8-27B-UD-Q4_K_M.gguf", "mmproj-F16.gguf"],
    size: 16_464_440_224 + 927_607_488, needs: 22 * GiB },
  // Qwen 4 (Apache 2.0) on llama.cpp b12969 or later. Each quant's second part is the 20B n-gram table (11.5 GB),
  // which llama.cpp reads from the file as needed and never puts on a GPU (Embedding table: Disk or RAM). Needs: the
  // first part and the projector, and the cache. Q3 is for a 24 GB GPU, Q4 for 32 GB and up. BF16 is the unquantised
  // weights in three parts, the third the n-gram table in BF16 (41 GB): about 72 GB on GPUs, for a 96 GB card.
  { id: "qwen4-35b-a3b-q3", model: "lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf", name: "Qwen4 35B-A3B Q3",
    variantOf: "Qwen4 35B-A3B", variant: "Q3", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen4-35B-A3B-GGUF", revision: "85a51187d937d87d799be9a10fa30732ee31432c",
    files: [1, 2].map((n) => `UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-0000${n}-of-00002.gguf`).concat("mmproj-F16.gguf"),
    size: 19_360_743_520 + 11_520_258_240 + 899_283_200, needs: 22 * GiB },
  // UD-IQ4_XS: 4-bit for a 24 GB GPU, its first part 1.1 GB bigger than Q3's, with the same MTP layers (nextn_predict_layers 1)
  // and table. One RTX 3090 runs it on llama.cpp (github.com/sayomiyori/qwen4-35b-a3b-lab).
  { id: "qwen4-35b-a3b-iq4-xs", model: "lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", name: "Qwen4 35B-A3B IQ4_XS",
    variantOf: "Qwen4 35B-A3B", variant: "IQ4_XS", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen4-35B-A3B-GGUF", revision: "85a51187d937d87d799be9a10fa30732ee31432c",
    files: [1, 2].map((n) => `UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-0000${n}-of-00002.gguf`).concat("mmproj-F16.gguf"),
    size: 20_516_282_464 + 11_520_258_240 + 899_283_200, needs: 23 * GiB },
  { id: "qwen4-35b-a3b-q4", model: "lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", name: "Qwen4 35B-A3B Q4",
    variantOf: "Qwen4 35B-A3B", variant: "Q4", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen4-35B-A3B-GGUF", revision: "85a51187d937d87d799be9a10fa30732ee31432c",
    files: [1, 2].map((n) => `UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-0000${n}-of-00002.gguf`).concat("mmproj-F16.gguf"),
    size: 24_719_106_144 + 11_520_258_240 + 899_283_200, needs: 27 * GiB },
  { id: "qwen4-35b-a3b-bf16", model: "lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf", name: "Qwen4 35B-A3B BF16",
    variantOf: "Qwen4 35B-A3B", variant: "BF16", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen4-35B-A3B-GGUF", revision: "85a51187d937d87d799be9a10fa30732ee31432c",
    files: [1, 2, 3].map((n) => `BF16/Qwen4-35B-A3B-BF16-0000${n}-of-00003.gguf`).concat("mmproj-F16.gguf"),
    size: 36_113_704_416 + 35_736_365_888 + 40_960_917_696 + 899_283_200, needs: 71 * GiB },
  // OpenUncensored's Qwen 4 (Apache 2.0): Qwen's weights with refusals removed from 78 tensors, the n-gram table
  // untouched, quantised by its publisher in one file each, the table inside (14 GB at Q4, 22 GB at Q6 and Q8). Its
  // MTP layers come as a separate draft file: Q4 takes the Q4 one, Q6 and Q8 the Q8 one. Q4 is for a 32 GB GPU.
  // Its Q3, for a 24 GB GPU, is bartowski's Q3_K_L of it: one file with the MTP layers and the n-gram table (Q4_0, 11.5 GB,
  // never on a GPU) inside, about 19 GB on GPUs with the projector, as Unsloth's Q3 of Qwen's own weights.
  { id: "qwen4-35b-a3b-uncensored-q3", model: "lyrica/huggingface/bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF/OpenUncensored_Qwen4-35B-A3B-Uncensored-Q3_K_L.gguf",
    name: "Qwen4 35B-A3B Uncensored Q3", variantOf: "Qwen4 35B-A3B Uncensored", variant: "Q3", kind: "chat", server: "llamacpp",
    repo: "bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF", revision: "e5f9144f581c49e996fcd679039991ca77d894e1",
    files: ["OpenUncensored_Qwen4-35B-A3B-Uncensored-Q3_K_L.gguf", "mmproj-OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16.gguf"],
    size: 30_539_928_448 + 902_822_624, needs: 22 * GiB },
  ...(["Q4", "Q6", "Q8"] as const).map((q) => {
    const quant = { Q4: "Q4_K_M", Q6: "Q6_K", Q8: "Q8_0" }[q];
    const draft = q === "Q4" ? "Q4_K_M" : "Q8_0";
    const bytes = { Q4: 36_007_915_296, Q6: 51_009_596_992, Q8: 59_402_710_592 }[q];
    return {
      id: `qwen4-35b-a3b-uncensored-${q.toLowerCase()}`, model: `lyrica/huggingface/OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF/Qwen4-35B-A3B-Uncensored-${quant}.gguf`,
      name: `Qwen4 35B-A3B Uncensored ${q}`, variantOf: "Qwen4 35B-A3B Uncensored", variant: q, kind: "chat" as const, server: "llamacpp" as const,
      repo: "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF", revision: "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
      files: [`Qwen4-35B-A3B-Uncensored-${quant}.gguf`, "mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf", `mtp-Qwen4-35B-A3B-Uncensored-${draft}.gguf`],
      size: bytes + 902_822_528 + (draft === "Q4_K_M" ? 1_288_913_056 : 2_018_664_608), needs: { Q4: 26, Q6: 34, Q8: 42 }[q] * GiB,
    };
  }),
  // Its BF16 comes from bartowski's quants of it, in four parts (the table among them), MTP layers built in: about
  // 71 GB on GPUs as Unsloth's BF16, for a 96 GB card.
  { id: "qwen4-35b-a3b-uncensored-bf16", model: "lyrica/huggingface/bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF/OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16/OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16-00001-of-00004.gguf",
    name: "Qwen4 35B-A3B Uncensored BF16", variantOf: "Qwen4 35B-A3B Uncensored", variant: "BF16", kind: "chat", server: "llamacpp",
    repo: "bartowski/OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF", revision: "e5f9144f581c49e996fcd679039991ca77d894e1",
    files: [1, 2, 3, 4].map((n) => `OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16/OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16-0000${n}-of-00004.gguf`).concat("mmproj-OpenUncensored_Qwen4-35B-A3B-Uncensored-bf16.gguf"),
    size: 1_084_723_424 + 40_960_917_696 + 39_734_908_640 + 31_030_438_816 + 902_822_624, needs: 71 * GiB },
  { id: "glm-5.3-flash-q3", model: "lyrica/huggingface/unsloth/GLM-5.3-Flash-GGUF/UD-Q3_K_XL/GLM-5.3-Flash-UD-Q3_K_XL-00001-of-00004.gguf", name: "GLM 5.3 Flash Q3",
    variantOf: "GLM 5.3 Flash", variant: "Q3", kind: "chat", server: "llamacpp",
    repo: "unsloth/GLM-5.3-Flash-GGUF", revision: "a38483c8cd5df544f53d70fb281afe97369d5ab6",
    files: [1, 2, 3, 4].map((n) => `UD-Q3_K_XL/GLM-5.3-Flash-UD-Q3_K_XL-0000${n}-of-00004.gguf`).concat("mmproj-F16.gguf"),
    size: 147_535_922_080 + 1_128_047_296, needs: 160 * GiB },
  { id: "glm-5.3-flash-q4", model: "lyrica/huggingface/unsloth/GLM-5.3-Flash-GGUF/UD-Q4_K_XL/GLM-5.3-Flash-UD-Q4_K_XL-00001-of-00006.gguf", name: "GLM 5.3 Flash Q4",
    variantOf: "GLM 5.3 Flash", variant: "Q4", kind: "chat", server: "llamacpp",
    repo: "unsloth/GLM-5.3-Flash-GGUF", revision: "a38483c8cd5df544f53d70fb281afe97369d5ab6",
    files: [1, 2, 3, 4, 5, 6].map((n) => `UD-Q4_K_XL/GLM-5.3-Flash-UD-Q4_K_XL-0000${n}-of-00006.gguf`).concat("mmproj-F16.gguf"),
    size: 199_707_321_472 + 1_128_047_296, needs: 208 * GiB },
  // Maya-L, Project Maya's largest quant of GLM-5.3-Flash (from Z.ai's FP8 release; 99.2% of its zero-shot accuracy,
  // the same next token 90% of the time: Maya's docs/MODELS.md), on the Maya install.sh --maya adds: its 4 shards at the
  // repo's commit that holds the sha256 Maya's setup checks (maya.py MODELS["Maya-L"]). Text only: the image's Maya has
  // no vision encoder. Needs: its weights, the MTP draft's ~4 GB (Maya's docs/MEMORY.md) and working memory; its
  // attention cache stays in RAM (--kv-streaming on), so the context barely changes it.
  { id: "glm-5.3-flash-maya-l", model: "lyrica/huggingface/peasantsmith/GLM-5.3-Flash-Maya-GGUF/Maya-L/GLM-5.3-Flash-Maya-L-IQ3_S-00001-of-00004.gguf",
    name: "GLM 5.3 Flash Maya-L", variantOf: "GLM 5.3 Flash", variant: "Maya-L", kind: "chat", server: "llamacpp", engine: "maya",
    repo: "peasantsmith/GLM-5.3-Flash-Maya-GGUF", revision: "6f6c6a8394c32f556c09bea0a06dce0b76a3dc37",
    files: [1, 2, 3, 4].map((n) => `Maya-L/GLM-5.3-Flash-Maya-L-IQ3_S-0000${n}-of-00004.gguf`),
    size: 47_718_550_176 + 47_957_222_464 + 47_305_387_552 + 13_338_053_216, needs: 156 * GiB },
  // GLM-5.3 (744B, 40B active) in Project Maya's own Maya-XS quant, on the Maya install.sh --maya adds (host/README.md,
  // "Project Maya"): its 4 shards at the revision Maya's setup pins (maya.py G53_MODELS; sizes and sha256 match the
  // repo). Needs: Maya's 176 GB that keep every expert in memory, plus its INT8 attention cache at the 256K context
  // the host starts it with (64,352 bytes a token, docs/GLM53.md).
  { id: "glm-5.3-maya-xs", model: "lyrica/huggingface/peasantsmith/GLM-5.3-Maya-GGUF/Maya-XS/GLM-5.3-Maya-XS-00001-of-00004.gguf", name: "GLM 5.3 Maya-XS",
    variantOf: "GLM 5.3", variant: "Maya-XS", kind: "chat", server: "llamacpp", engine: "maya",
    repo: "peasantsmith/GLM-5.3-Maya-GGUF", revision: "2fb34fe0d9398f33782b6ece7dca1bb798f8b168",
    files: [1, 2, 3, 4].map((n) => `Maya-XS/GLM-5.3-Maya-XS-0000${n}-of-00004.gguf`),
    size: 47_680_896_576 + 47_406_972_992 + 47_620_593_024 + 27_281_804_864, needs: 180 * GiB },
  // Unsloth's UD-IQ2_M of the same model, closer to the original, at the revision Maya's setup pins (G53_MODELS): its 6
  // shards. Needs: Maya's 245 GB of VRAM and RAM together that keep every expert in memory (glm_dsa_product.py
  // MEMORY_GB), plus the same cache at 256K. On two 96 GB cards about 57 GB of experts stay in Maya's own RAM.
  { id: "glm-5.3-iq2-m", model: "lyrica/huggingface/unsloth/GLM-5.3-GGUF/UD-IQ2_M/GLM-5.3-UD-IQ2_M-00001-of-00006.gguf", name: "GLM 5.3 IQ2_M",
    variantOf: "GLM 5.3", variant: "IQ2_M", kind: "chat", server: "llamacpp", engine: "maya",
    repo: "unsloth/GLM-5.3-GGUF", revision: "346b3591c7f28d1a23716f97a065ecf12ec14771",
    files: [1, 2, 3, 4, 5, 6].map((n) => `UD-IQ2_M/GLM-5.3-UD-IQ2_M-0000${n}-of-00006.gguf`),
    size: 9_428_677 + 49_223_976_800 + 3 * 49_143_176_640 + 41_914_650_304, needs: 244 * GiB },
  { id: "deepseek-v4-flash", model: "lyrica/huggingface/unsloth/DeepSeek-V4-Flash-GGUF/UD-Q4_K_XL/DeepSeek-V4-Flash-UD-Q4_K_XL-00001-of-00005.gguf", name: "DeepSeek V4 Flash", kind: "chat", server: "llamacpp",
    repo: "unsloth/DeepSeek-V4-Flash-GGUF", revision: "e3aa0d6a5fa4f820d9e132ac1fd1d01e1b2b49e0",
    files: [1, 2, 3, 4, 5].map((n) => `UD-Q4_K_XL/DeepSeek-V4-Flash-UD-Q4_K_XL-0000${n}-of-00005.gguf`),
    size: 155_095_840_320, needs: 168 * GiB },
  { id: "qwen3.5-9b", model: "lyrica/huggingface/unsloth/Qwen3.5-9B-GGUF/Qwen3.5-9B-Q4_K_M.gguf", name: "Qwen3.5 9B", variantOf: "Qwen3.5", variant: "9B", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen3.5-9B-GGUF", revision: "3885219b6810b007914f3a7950a8d1b469d598a5", files: ["Qwen3.5-9B-Q4_K_M.gguf", "mmproj-F16.gguf"],
    size: 5_680_522_464 + 918_166_080, needs: 8 * GiB },
  // Eyes for a chat model without vision (Look at images): the 4B names files and copies text best, the 2B for small cards.
  { id: "qwen3.5-4b", model: "lyrica/huggingface/unsloth/Qwen3.5-4B-GGUF/Qwen3.5-4B-Q4_K_M.gguf", name: "Qwen3.5 4B", variantOf: "Qwen3.5", variant: "4B", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen3.5-4B-GGUF", revision: "e87f176479d0855a907a41277aca2f8ee7a09523", files: ["Qwen3.5-4B-Q4_K_M.gguf", "mmproj-F16.gguf"],
    size: 2_740_937_888 + 672_423_616, needs: 6.5 * GiB },
  { id: "qwen3.5-2b", model: "lyrica/huggingface/unsloth/Qwen3.5-2B-GGUF/Qwen3.5-2B-Q4_K_M.gguf", name: "Qwen3.5 2B", variantOf: "Qwen3.5", variant: "2B", kind: "chat", server: "llamacpp",
    repo: "unsloth/Qwen3.5-2B-GGUF", revision: "f6d5376be1edb4d416d56da11e5397a961aca8ae", files: ["Qwen3.5-2B-Q4_K_M.gguf", "mmproj-F16.gguf"],
    size: 1_280_835_840 + 668_227_264, needs: 4 * GiB },
  { id: "qwen3-embedding-0.6b", model: "lyrica/huggingface/Qwen/Qwen3-Embedding-0.6B-GGUF/Qwen3-Embedding-0.6B-Q8_0.gguf", name: "Qwen3 Embedding 0.6B", kind: "embedding", server: "llamacpp",
    repo: "Qwen/Qwen3-Embedding-0.6B-GGUF", revision: "370f27d7550e0def9b39c1f16d3fbaa13aa67728", files: ["Qwen3-Embedding-0.6B-Q8_0.gguf"],
    size: 639_150_592, needs: 1 * GiB },
  // What recall shows (Reranking): the 4B is right more often and takes about a second a turn on an RTX 3090, the 0.6B a
  // quarter of that (docs/briefs/recall-rerank.md). The 4B's only GGUF is a community conversion, a plain language model.
  { id: "qwen3-reranker-0.6b", model: "lyrica/huggingface/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/qwen3-reranker-0.6b-q8_0.gguf", name: "Qwen3 Reranker 0.6B", variantOf: "Qwen3 Reranker", variant: "0.6B", kind: "rerank", server: "llamacpp",
    repo: "ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF", revision: "a02f48bb4f057028298c21fa033da2b30d7742d5", files: ["qwen3-reranker-0.6b-q8_0.gguf"],
    size: 639_153_184, needs: 2 * GiB },
  { id: "qwen3-reranker-4b", model: "lyrica/huggingface/QuantFactory/Qwen3-Reranker-4B-GGUF/Qwen3-Reranker-4B.Q8_0.gguf", name: "Qwen3 Reranker 4B", variantOf: "Qwen3 Reranker", variant: "4B", kind: "rerank", server: "llamacpp",
    repo: "QuantFactory/Qwen3-Reranker-4B-GGUF", revision: "2a42c7aa9c702165da87b09dec164a54d973123b", files: ["Qwen3-Reranker-4B.Q8_0.gguf"],
    size: 4_692_212_352, needs: 6 * GiB },
  { id: "kokoro-82m", model: "lyrica/huggingface/onnx-community/Kokoro-82M-v1.1-zh-ONNX", name: "Kokoro 82M", kind: "speak", server: "speech",
    repo: "onnx-community/Kokoro-82M-v1.1-zh-ONNX", revision: "6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3",
    files: ["onnx/model.onnx", "config.json", "tokenizer.json", "tokenizer_config.json", "voices/zm_010.bin", "voices/zf_001.bin", "voices/af_maple.bin"],
    size: Math.round(0.33 * GiB), needs: 1 * GiB },
  // Qwen3-TTS (Apache 2.0) on the Qwen3-TTS speech server, NVIDIA GPUs only: CustomVoice's voices are its nine
  // speakers; Base clones the clips built into that server (QWEN_CLONE_VOICES), Friend first.
  { id: "qwen3-tts-1.7b-customvoice", model: "lyrica/huggingface/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", name: "Qwen3-TTS 1.7B CustomVoice", kind: "speak", server: "speech",
    repo: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", revision: "0c0e3051f131929182e2c023b9537f8b1c68adfe",
    files: ["model.safetensors", "config.json", "generation_config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "speech_tokenizer/model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/configuration.json", "speech_tokenizer/preprocessor_config.json"],
    size: 4_520_159_586, needs: Math.round(5.5 * GiB) },
  { id: "qwen3-tts-1.7b-base", model: "lyrica/huggingface/Qwen/Qwen3-TTS-12Hz-1.7B-Base", name: "Qwen3-TTS 1.7B Base", kind: "speak", server: "speech",
    repo: "Qwen/Qwen3-TTS-12Hz-1.7B-Base", revision: "fd4b254389122332181a7c3db7f27e918eec64e3",
    files: ["model.safetensors", "config.json", "generation_config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "speech_tokenizer/model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/configuration.json", "speech_tokenizer/preprocessor_config.json"],
    size: 4_544_170_364, needs: 6 * GiB },
  { id: "whisper-large-v3-turbo-cpp", model: "lyrica/huggingface/ggerganov/whisper.cpp/ggml-large-v3-turbo-q8_0.bin", name: "Whisper large-v3 turbo", kind: "transcribe", server: "whispercpp",
    repo: "ggerganov/whisper.cpp", revision: "5359861c739e955e79d9a303bcbc70fb988958b1", files: ["ggml-large-v3-turbo-q8_0.bin"], size: 874_188_075, needs: 1.5 * GiB },
  { id: "whisper-large-v3-turbo", model: "lyrica/huggingface/openai/whisper-large-v3-turbo", name: "Whisper large-v3 turbo", kind: "transcribe", server: "vllm",
    repo: "openai/whisper-large-v3-turbo", revision: "41f01f3fe87f28c78e2fbf8b568835947dd65ed9",
    files: ["model.safetensors"], also: /^[^/]+\.(json|txt)$/, size: Math.round(1.6 * GiB), needs: Math.round(2.4 * GiB) },
  // Mistral's own format (consolidated.safetensors, params.json, tekken.json), which vLLM picks for it; the repository's
  // model.safetensors is the same weights again for Transformers. config.json is how the host knows it. Needs: its
  // weights and the cache for the default 32k context.
  { id: "voxtral-mini-4b-realtime", model: "lyrica/huggingface/mistralai/Voxtral-Mini-4B-Realtime-2602", name: "Voxtral Mini 4B Realtime", kind: "transcribe", server: "vllm",
    repo: "mistralai/Voxtral-Mini-4B-Realtime-2602", revision: "2769294da9567371363522aac9bbcfdd19447add",
    files: ["consolidated.safetensors", "params.json", "tekken.json", "config.json", "generation_config.json", "processor_config.json"],
    size: 8_874_376_582, needs: 14 * GiB },
];

/** What the host's status says that decides which starters it lists and whether each fits. */
export interface StarterHost {
  servers: string[];
  cpuServers: string[];
  dictation: "vllm" | "whispercpp";
  /** Maya, where install.sh added it. */
  engines?: string[];
  gpus: { vram: { total: number }; settings: { servers: string[]; keepFree: number; excluded: boolean } }[];
  systemRam?: { allowance: number } | null;
  machine?: { memory: number } | null;
}

/** A starter as the API lists it. */
export interface ListedStarter {
  id: string;
  model: string;
  name: string;
  variantOf?: string;
  variant?: string;
  kind: TextStarter["kind"];
  server: StarterServer;
  engine?: Engine;
  vision: boolean;
  repo: string;
  size: number;
  needs: number;
  /** `here` once its model is in the folder, `downloading` while any of its files is on the way. */
  state: "here" | "downloading" | "available";
  /** Where it would run: GPUs, GPUs and the System RAM allowance (llama.cpp only), the CPU, or nowhere here. */
  fits: "gpu" | "ram" | "cpu" | "too_big";
}

/**
 * The starters this host can serve (its servers run them, on a GPU or the CPU), each with its state here.
 * llama.cpp splits a model over every GPU that allows it and can keep the rest in the System RAM allowance;
 * the other servers use one GPU.
 */
export function listStarters(host: StarterHost, models: Set<string>, inFlight: Set<string>): ListedStarter[] {
  const rooms = (server: StarterServer) => host.gpus
    .filter((g) => !g.settings.excluded && g.settings.servers.includes(server === "whispercpp" ? "speech" : server))
    .map((g) => g.vram.total - g.settings.keepFree);
  // llama.cpp (Maya too) takes the GPUs together; the others one GPU.
  const room = (s: TextStarter) => s.server === "llamacpp" ? rooms(s.server).reduce((a, b) => a + b, 0) : Math.max(0, ...rooms(s.server));
  const ram = host.systemRam?.allowance ?? 0;
  const serves = (s: TextStarter) => (s.kind !== "transcribe" || s.server === host.dictation)
    && (!s.engine || (host.engines ?? []).includes(s.engine))
    && (s.server === "whispercpp" || host.servers.includes(s.server) || host.cpuServers.includes(s.server));
  return TEXT_STARTERS.filter(serves).map((s) => {
    const prefix = `lyrica/huggingface/${s.repo}/`;
    const state = models.has(s.model) ? "here" : [...inFlight].some((p) => p.startsWith(prefix)) ? "downloading" : "available";
    const fits = host.cpuServers.includes(s.server) ? "cpu" : s.needs <= room(s) ? "gpu"
      : s.server === "llamacpp" && !s.engine && s.needs <= room(s) + ram ? "ram"
      // Maya keeps what its GPUs don't hold in its own RAM, outside the allowance (host/README.md, "Project Maya"),
      // and measures what it needs against VRAM and RAM together, as its setup does.
      : s.engine === "maya" && s.needs <= room(s) + (host.machine?.memory ?? 0) ? "ram" : "too_big";
    return {
      id: s.id, model: s.model, name: s.name, ...(s.variantOf ? { variantOf: s.variantOf, variant: s.variant } : {}),
      kind: s.kind, server: s.server, ...(s.engine ? { engine: s.engine } : {}), vision: s.vision ?? s.files.some((f) => f.includes("mmproj")), repo: s.repo, size: s.size, needs: s.needs, state, fits,
    };
  });
}

/** The files to download for a starter, from the repository's listing at its revision; refuses one the repository no longer has. */
export function starterFiles(s: TextStarter, listing: { files: { path: string; allowed?: boolean; present?: boolean }[] }): string[] {
  const missing = s.files.filter((f) => !listing.files.some((x) => x.path === f));
  if (missing.length) throw new HostError(409, "starter_gone", `${s.repo} no longer has ${missing.join(", ")}.`);
  return listing.files.filter((f) => f.allowed !== false && !f.present && (s.files.includes(f.path) || s.also?.test(f.path))).map((f) => f.path);
}
