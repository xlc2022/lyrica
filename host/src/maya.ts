// Companion files from Project Maya's pinned repositories. The GGUF quantizations live one
// folder below the repo root. Use only complete pairs, even while a download is running.
import { lstatSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { readGguf } from "./gguf.ts";

const DS = "DeepSeek-V4.1-Flash-1214";
const GLM = "GLM-5.3";
const FLASH = "GLM-5.3-Flash";
const directionFile = (family: string) => `refusal-directions/${family}-refusal-direction.${family === DS ? "bin" : "gguf"}`;

export const GLM_REPO = "peasantsmith/GLM-5.3-Maya-GGUF";
export const GLM_DIRECTION = {
  repo: GLM_REPO, revision: "c6e77d119298204fee9c54b58c2e69d090b9b993",
  files: [directionFile(GLM)], size: 24_992,
};
const FLASH_VISION = { "vision/GLM-5.3-Flash-vocab.gguf": 9_426_880, "vision/mmproj-GLM-5.3-Flash-F16.gguf": 1_128_046_944 };
export const FLASH_FILES = { ...FLASH_VISION, [directionFile(FLASH)]: 16_928 };
const DRAFT = { "dspark/dspark-xs2.bin": 4_251_725_568, "dspark/dspark-xs2.json": 99_146 };
const DS_VISION = { "vision/vision.bin": 970_536_960, "vision/vision.json": 19_786 };
export const MAYA_FILES = { ...DRAFT, ...DS_VISION, [directionFile(DS)]: 21_024 };

export interface MayaParts {
  dspark?: boolean;
  vision?: boolean;
  /** The model ID's sibling, or the common GLM direction shared with the Unsloth quant. */
  direction: string | undefined;
}

function regular(path: string) {
  try {
    const st = lstatSync(path);
    return st.isFile() && lstatSync(dirname(path)).isDirectory() ? st.size : 0;
  } catch {
    return 0;
  }
}

export function mayaParts(root: string, shard: string, arch: string, name: string | null, resolve?: (id: string) => string): MayaParts | undefined {
  const family = arch === "deepseek41" && name === `${DS} Maya-S` ? DS
    : arch === "glm-dsa" ? GLM : arch === "glm5-next" || arch === "glm5next" ? FLASH : undefined;
  if (!family) return;
  const id = relative(root, shard).split("\\").join("/");
  const repo = posix.dirname(posix.dirname(id));
  const has = (files: Record<string, number>) => posix.dirname(id) !== "." &&
    Object.entries(files).every(([file, size]) => regular(join(root, repo, file)) === size);
  const candidates = [posix.join(repo, directionFile(family))];
  if (family === GLM) candidates.push(`lyrica/huggingface/${GLM_REPO}/${directionFile(GLM)}`);
  const direction = candidates.find((file) => {
    const path = resolve?.(file) ?? join(root, file);
    const size = regular(path);
    if (!size || size > 1 << 20) return false;
    try {
      const meta = readGguf(path);
      return meta["general.architecture"] === "controlvector" && meta["maya.ablate.model"] === family;
    } catch {
      return false;
    }
  });
  if (family === DS) return { direction, dspark: has(DRAFT), vision: has(DS_VISION) };
  return family === FLASH ? { direction, vision: has(FLASH_VISION) } : { direction };
}
