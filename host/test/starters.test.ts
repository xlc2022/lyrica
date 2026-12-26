import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCompanions, loadKoharu, loadStarters, loadTextStarterFiles, STARTERS_DIR } from "../src/starters.ts";
import { loadTemplates } from "../src/templates.ts";

const templates = loadTemplates(new URL("../workflows/", import.meta.url).pathname);
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
/** A folder holding one starter file. */
function folderWith(name: string, body: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "starters-"));
  dirs.push(dir);
  writeFileSync(join(dir, name), JSON.stringify(body));
  return dir;
}

describe("starter files", () => {
  it("loads every shipped starter, each image starter's template and defaults included", () => {
    const companions = loadCompanions(join(STARTERS_DIR, "companions"));
    expect(companions.map((c) => c.family).sort()).toEqual(["DeepSeek-V4.1-Flash-1214", "GLM-5.3", "GLM-5.3-Flash", "Muse-Glimmer-1.5-30B", "Muse-Glimmer-1.5-30B", "Muse-Glimmer-1.5-30B-NVFP4", "NemoChonk-Nano-95B-A7B-Preview", "Nemotron-3.5-Bolt-74B-A9B", "Nemotron-Labs-Cascade-3-30B-A3B"]);
    // Lists show them in text-order.json's order, which names every file once.
    const text = loadTextStarterFiles(join(STARTERS_DIR, "text"), companions, join(STARTERS_DIR, "text-order.json"));
    expect(text.slice(0, 2).map((s) => s.id)).toEqual(["qwen3.8-27b", "qwen4-35b-a3b-q3"]);
    expect(loadStarters(join(STARTERS_DIR, "image"), templates).length).toBeGreaterThan(40);
    expect(loadKoharu(join(STARTERS_DIR, "koharu/headless-koharu.json")).groups.map((g) => g.role)).toContain("fonts");
  });

  it("stops on a bad file, naming the file and the field", () => {
    const sdxl = { name: "Ada's SDXL", family: "SDXL", template: "sdxl", loras: [], defaults: { steps: 30 },
      parts: [{ role: "checkpoint", source: "huggingface", repo: "ada/sdxl", path: "sdxl.safetensors", sha256: "a".repeat(64) }] };
    expect(loadStarters(folderWith("ada.json", sdxl), templates)[0]).toMatchObject({ id: "ada", name: "Ada's SDXL" });
    expect(() => loadStarters(folderWith("ada.json", { ...sdxl, template: "nope" }), templates)).toThrow(/ada\.json: no template "nope"/);
    expect(() => loadStarters(folderWith("ada.json", { ...sdxl, defaults: { steps: 500 } }), templates)).toThrow(/ada\.json: defaults: steps/);
    expect(() => loadStarters(folderWith("ada.json", { ...sdxl, defaults: { stepz: 30 } }), templates)).toThrow(/"stepz" is no setting/);
    expect(() => loadStarters(folderWith("ada.json", { ...sdxl, step: 30 }), templates)).toThrow(/ada\.json: unknown field "step"/);
    const text = { name: "Sam 1B", kind: "chat", server: "llamacpp", needsGiB: 2, repo: "sam/one", revision: "b".repeat(40),
      files: [{ path: "one.gguf", size: 1 }] };
    expect(loadTextStarterFiles(folderWith("sam.json", text), [])[0]).toMatchObject({ id: "sam", companions: [] });
    expect(() => loadTextStarterFiles(folderWith("sam.json", { ...text, files: [{ path: "../one.gguf", size: 1 }] }), [])).toThrow(/sam\.json, files\[0\]: "path"/);
    expect(() => loadTextStarterFiles(folderWith("sam.json", { ...text, companions: ["glm-5.3-maya"] }), [])).toThrow(/no companion "glm-5\.3-maya"/);
    expect(() => loadTextStarterFiles(folderWith("sam.json", { ...text, sampling: { temperature: 1, thinkingOff: { min_p: 0 } } }), [])).toThrow(/sam\.json, sampling\.thinkingOff: unknown field "min_p"/);
    const dir = folderWith("sam.json", text);
    writeFileSync(join(dir, "order"), "[]");
    expect(() => loadTextStarterFiles(dir, [], join(dir, "order"))).toThrow(/add "sam" where/);
  });
});
