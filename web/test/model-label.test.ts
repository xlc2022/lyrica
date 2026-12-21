import { describe, expect, it } from "vitest";
import { shortLabel, shortModel } from "../src/ModelLabel.tsx";

// Principle 1: a model reads as its name, quantisation and host, never as a path.
describe("short model names", () => {
  it("names a split host file by name and quantisation, without folders or shard suffix", () => {
    const label = "shared.Mystria/lyrica/huggingface/peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF/Maya-S/DeepSeek-V4.1-Flash-1214-Maya-S-IQ2_XXS-00001-of-00006.gguf";
    expect(shortLabel(label)).toBe("DeepSeek V4.1 Flash 1214 Maya S · IQ2_XXS · Mystria");
  });

  it("keeps Unsloth's UD- with its quantisation", () => {
    expect(shortModel("lyrica/huggingface/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-Q4_K_XL.gguf")).toBe("Qwen4 35B A3B · UD-Q4_K_XL");
    expect(shortModel("models/Qwen3-Embedding-0.6B-Q8_0.gguf")).toBe("Qwen3 Embedding 0.6B · Q8_0");
  });

  it("leaves a file without a quantisation, and cloud IDs, as written", () => {
    expect(shortModel("models/qwen.gguf")).toBe("qwen");
    expect(shortLabel("OpenRouter/anthropic/claude-opus-5-5")).toBe("claude-opus-5-5 · OpenRouter");
    expect(shortModel("gpt-6.1-sol")).toBe("gpt-6.1-sol");
  });

  it("shows a recipe or custom name as it is", () => {
    expect(shortModel({ modelId: "a/b-Q4_K_M.gguf", displayName: "Work model" })).toBe("Work model");
  });
});
