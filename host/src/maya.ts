// Companion files from Project Maya's pinned repositories (host/starters/companions/). The GGUF quantizations
// live one folder below the repo root. Use only complete pairs, even while a download is running.
import { lstatSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { readGguf } from "./gguf.ts";
import { loadCompanions, STARTERS_DIR, type Companion, type CompanionFile } from "./starters.ts";

/** The companions (host/starters/companions/), one per Maya family, named as a direction's `maya.ablate.model` names it. */
export const COMPANIONS = loadCompanions(join(STARTERS_DIR, "companions"));
const DS = "DeepSeek-V4.1-Flash-1214";
const GLM = "GLM-5.3";
const FLASH = "GLM-5.3-Flash";
const NANO = "NemoChonk-Nano-95B-A7B-Preview";
/** A companion's files of one use, by path, with their sizes. */
const filesFor = (c: Companion | undefined, use: CompanionFile["use"]) => Object.fromEntries((c?.files ?? []).filter((f) => f.use === use).map((f) => [f.path, f.size]));

function regular(path: string) {
  try {
    const st = lstatSync(path);
    return st.isFile() && lstatSync(dirname(path)).isDirectory() ? st.size : 0;
  } catch {
    return 0;
  }
}

export interface MayaParts {
  dspark?: boolean;
  vision?: boolean;
  /** The model ID's sibling, or the common GLM direction shared with the Unsloth quant. */
  direction: string | undefined;
}

export function mayaParts(root: string, shard: string, arch: string, name: string | null, resolve?: (id: string) => string): MayaParts | undefined {
  const family = arch === "deepseek41" && name === `${DS} Maya-S` ? DS
    : arch === "glm-dsa" ? GLM : arch === "glm5-next" || arch === "glm5next" ? FLASH
    : arch === "nemochonk" && name === NANO ? NANO : undefined;
  if (!family) return;
  const id = relative(root, shard).split("\\").join("/");
  const repo = posix.dirname(posix.dirname(id));
  const has = (files: Record<string, number>) => posix.dirname(id) !== "." &&
    Object.entries(files).every(([file, size]) => regular(join(root, repo, file)) === size);
  const companion = COMPANIONS.find((c) => c.family === family);
  const directionPath = companion?.files.find((f) => f.use === "direction")?.path;
  // Beside the shards, or in the companion's own repository (GLM-5.3's, which the Unsloth IQ2_M shares).
  const candidates = directionPath ? [posix.join(repo, directionPath), `lyrica/huggingface/${companion!.repo}/${directionPath}`] : [];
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
  const draft = filesFor(companion, "draft"), vision = filesFor(companion, "vision");
  return { direction, ...(Object.keys(draft).length ? { dspark: has(draft) } : {}), ...(Object.keys(vision).length ? { vision: has(vision) } : {}) };
}
