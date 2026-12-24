/** A vision projector or an MTP or DFlash draft: a file that goes with a model, as the host tells them. */
export function companionKind(path: string): "vision" | "mtp" | "dflash" | undefined {
  const parts = path.split("/");
  const name = parts[parts.length - 1]!.toLowerCase();
  if (name.includes("mmproj")) return "vision";
  for (const kind of ["mtp", "dflash"] as const) {
    if (new RegExp(`^${kind}[-_.]`).test(name) || parts.slice(0, -1).some((p) => p.toLowerCase() === kind)) return kind;
  }
  return undefined;
}

export const GGUF_SHARD = /-\d{5}-of-\d{5}\.gguf$/i;
const stem = (p: string) => (p.split("/").pop() ?? p).toLowerCase().replace(GGUF_SHARD, "").replace(/\.gguf$/, "").replace(/^(mtp|dflash)[-_.]/, "");
function shared(a: string, b: string): number {
  let head = 0, tail = 0;
  while (head < a.length && a[head] === b[head]) head++;
  while (tail < a.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return head + tail;
}

/** Pick before filtering out installed files, so a missing alternative never displaces the right one. */
export function ggufCompanions<T>(files: T[], path: (file: T) => string, model: string): T[] {
  const target = stem(model);
  // The Unbound variants use the base model's draft with the same quantization.
  const base = target.replace("-unbound-", "-");
  let projector: T | undefined, draft: T | undefined;
  let visionRank = -1, draftRank = -1;
  for (const file of files) {
    const key = path(file);
    const kind = companionKind(key);
    if (kind === "vision") {
      const rank = target.includes("int4") && /int4/i.test(key) ? 2 : /bf16|f16/i.test(key) ? 1 : 0;
      if (rank > visionRank) { projector = file; visionRank = rank; }
    } else if (kind) {
      const name = stem(key);
      if (kind === "dflash" && name !== target && name !== base) continue;
      const rank = shared(name, target);
      if (rank > draftRank) { draft = file; draftRank = rank; }
    }
  }
  return [projector, draft].filter((f): f is T => f !== undefined);
}
