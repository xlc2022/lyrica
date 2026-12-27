// Image models are recipes of parts (DESIGN, "Image models are recipes").
// Recipes live in the host's data folder; starters ship in host/starters/image/ (starters.ts).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { HostError, invalid, notFound } from "./http.ts";
import type { Part, Role } from "./parts.ts";
import { longestSeconds, unboundSettings, type Action, type PartSpec, type Template, type VideoSpec } from "./templates.ts";

export interface Missing {
  source: string;
  repo: string;
  path: string;
  sha256: string | null;
  size: number | null;
}

export interface RecipePart {
  role: Role;
  slot: string | null;
  file: string | null;
  added: boolean;
  missing?: Missing;
}

export interface Recipe {
  id: string;
  name: string;
  state: "proposed" | "confirmed" | "ignored";
  arch: string;
  template: string;
  does: Action[];
  /** Create tiers; older recipes serve both. */
  useFor?: "fast" | "quality" | "both";
  parts: RecipePart[];
  loras: { file: string; strength: number }[];
  defaults: Record<string, string | number>;
  base: string | null;
  starter: string | null;
  /** The recipe on another host this one was copied from ("Copying a model to another host"). */
  copiedFrom?: string;
  /** The longest video it makes, from its starter: one clip, never chained or extended, where more runs out of memory. */
  longestSeconds?: number;
}

export interface Starter {
  id: string;
  name: string;
  /** The group Download image model lists it under ("Krea 2", "MiniMax H3"). */
  family: string;
  /** For one of several variants of a model: the model's name, which their row shows, and this one's label ("w4a8", "Fast"). */
  variantOf?: string;
  variant?: string;
  template: string;
  /** `token`: the hub gives the file only to a signed-in account (a gated repository, or a Civitai file). */
  parts: { role: Role; slot?: string; source: string; repo: string; path: string; sha256: string; size?: number; token?: true }[];
  loras: { file: string; strength: number }[];
  defaults: Record<string, string | number>;
  /** Listed only on hosts that make images this way, when the other can't run it. */
  backend?: "comfyui" | "sdcpp";
  /** The recipe's tag for Lyrica's create tiers; both when left out. */
  useFor?: "fast" | "quality";
  /** The longest video its recipe makes (Recipe.longestSeconds). */
  longestSeconds?: number;
}

export const DEFAULT_KEYS = ["steps", "cfg", "sampler", "scheduler", "width", "height", "shift", "guidance", "negativePrompt", "scale", "maxSize", "colorMatch", "duration", "eta", "enhance", "refine", "refineSteps", "refineSampler", "refineScheduler", "refineEta",
  "apg", "apgNormThreshold", "apgMomentum", "fresca", "frescaLow", "frescaCutoff"];

// Only the adaptive edit workflow uses editMegapixels as a limit. H3 uses it as a fixed size.
export function hasEditLimit(t: Template): boolean {
  return typeof t.defaults?.editMegapixels === "number" && t.does.includes("edit")
    && Object.values(t.workflow).some((node) => node.inputs.megapixels === "$editSize");
}

const DEFAULT_RANGES: Record<string, [number, number, number?]> = {
  editMegapixels: [1, 4, 1],
  steps: [1, 150, 1], cfg: [0, 30], width: [256, 2048, 16], height: [256, 2048, 16],
  shift: [0, 20], guidance: [0, 30], scale: [1, 4], maxSize: [256, 8192, 1], duration: [1, 15],
  // Krea 2's (host/workflows/krea2.json): RES4LYF's eta, the Krea2T-Enhancer's strength, and the second pass.
  eta: [0, 2], enhance: [0, 2], refine: [0.01, 1], refineSteps: [1, 150, 1], refineEta: [0, 2],
  // Qwen-Image 2.1's (host/workflows/qwen-image-2.1.json): ComfyUI's APG (its eta) and FreSca (its high-frequency scale).
  apg: [0, 2], apgNormThreshold: [0, 50], apgMomentum: [-1, 1], fresca: [0, 10], frescaLow: [0, 10], frescaCutoff: [1, 256, 1],
};
/**
 * Recipes a LoRA's architecture fits beside its own: Wan 2.1 and 2.2 14B LoRAs share one layout ("wan"), and so do
 * MiniMax H3's two checkpoints (an fl2va LoRA, or one that doesn't say, also loads on ref2va).
 */
const LORA_FITS: Record<string, string[]> = { wan: ["wan2.2-t2v-14b", "wan2.2-i2v-14b", "scail2"], "minimax-h3": ["minimax-h3-ref2va"] };
export const loraFits = (recipeArch: string, loraArch: string | null) => !!loraArch && (loraArch === recipeArch || !!LORA_FITS[loraArch]?.includes(recipeArch));

export const COLOR_MATCH = ["lab", "wavelet", "wavelet_adaptive", "hsv", "adain", "none"];

export function checkDefault(k: string, v: unknown, maxSide = 2048): void {
  const range = (k === "width" || k === "height") && DEFAULT_RANGES[k] ? [DEFAULT_RANGES[k]![0], maxSide, DEFAULT_RANGES[k]![2]] as const : DEFAULT_RANGES[k];
  if (range) {
    const [min, max, step] = range;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (step && (!Number.isInteger(v) || v % step !== 0))) {
      throw invalid(`${k} must be a number from ${min} to ${max}${step && step > 1 ? `, a multiple of ${step}` : step ? ", whole" : ""}.`);
    }
  } else if (k === "colorMatch") {
    if (!COLOR_MATCH.includes(v as string)) throw invalid(`colorMatch must be one of ${COLOR_MATCH.join(", ")}.`);
  } else if (k === "sampler" || k === "scheduler" || k === "refineSampler" || k === "refineScheduler") {
    if (typeof v !== "string" || !/^[a-z0-9_]{1,64}$/.test(v)) throw invalid(`${k} must be a ComfyUI ${k} name.`);
  } else if (typeof v !== "string" || v.length > 4096) throw invalid(`${k} must be text of at most 4096 characters.`);
}

/** Where a starter's part lands when downloaded. */
export const starterPath = (p: { source: string; repo: string; path: string }) => `lyrica/${p.source}/${p.repo}/${p.path}`;

const prettyName = (file: string) => basename(file).replace(/\.(safetensors|gguf)$/, "").replace(/[_-]+/g, " ");

/** A video model's mode in its file name: t2v, i2v or ti2v. */
const mode = (f: string) => basename(f).toLowerCase().match(/(?:^|[^a-z0-9])(t2v|i2v|ti2v)(?:[^a-z0-9]|$)/)?.[1] ?? null;

/** The folder of a downloaded repository (lyrica/<source>/<owner>/<repo>), to prefer parts from the same place. */
const home = (file: string) => file.split("/").slice(0, 4).join("/");

export class RecipeBook {
  private readonly path: string;
  private recipes: Recipe[];
  readonly templates: Map<string, Template>;
  readonly starters: Starter[];

  constructor(dataDir: string, templates: Map<string, Template>, starters: Starter[]) {
    this.path = join(dataDir, "recipes.json");
    this.recipes = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : [];
    for (const r of this.recipes) if (r.useFor !== "fast" && r.useFor !== "quality") r.useFor = "both";
    this.templates = templates;
    this.starters = starters;
  }

  save(): void {
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.recipes, null, 2), { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }

  all(): Recipe[] {
    return this.recipes;
  }

  get(id: string): Recipe {
    const r = this.recipes.find((x) => x.id === id);
    if (!r) throw notFound("No such recipe.");
    return r;
  }

  private template(r: { template: string }): Template {
    const t = this.templates.get(r.template);
    if (!t) throw new HostError(500, "internal", `No template ${r.template}.`);
    return t;
  }

  /** Every part present (an optional one may be missing), and the template's needs covered. */
  ready(r: Recipe, files: Set<string>): boolean {
    const t = this.template(r);
    // An optional LoRA the recipe names must be here: the prompt or settings were set for it (H3's realism LoRA).
    const optional = (p: RecipePart) => p.role !== "lora" && t.parts.some((s) => s.optional && s.role === p.role && (s.slot ?? null) === p.slot);
    if (r.parts.some((p) => (!p.file || !files.has(p.file)) && !optional(p)) || r.loras.some((l) => !files.has(l.file))) return false;
    // A custom workflow's own loaders need their files too.
    if ((t.files ?? []).some((f) => !files.has(f))) return false;
    if (r.parts.some((p) => p.role === "checkpoint" && !p.added)) {
      // A checkpoint's own encoders are replaced only as a whole set.
      const added = r.parts.filter((p) => p.added && p.role === "text_encoder").length;
      return added === 0 || added === t.parts.filter((s) => s.role === "text_encoder").length;
    }
    return t.parts.every((s) => s.optional || r.parts.some((p) => p.role === s.role && (s.slot === undefined || p.slot === s.slot)));
  }

  describe(r: Recipe, files: Set<string>, sdcpp = false) {
    const t = this.templates.get(r.template);
    // A recipe made by a newer host (read after a rollback, say) does nothing here.
    if (!t) return { ...r, useFor: r.useFor ?? "both", ready: false, mask: false, references: 0, does: [], unsupported: `This host has no template ${r.template}; update it to use this recipe.` };
    // A template with a continuation also extends clips, and chains them into a longer video.
    const extend = t.continuation && !r.longestSeconds && r.does.some((a) => a === "video" || a === "animate") ? ["extend" as const] : [];
    // An upscaler whose template has a clip workflow upscales clips too.
    const clips = t.clipWorkflow && r.does.includes("upscale") ? ["upscale_video" as const] : [];
    // A blank is adjustable even when the recipe hasn't saved a value. sd.cpp takes it directly.
    const unbound = unboundSettings(t, { ...r.defaults, negativePrompt: "" });
    const acceptsNegative = sdcpp || !unbound.includes("negativePrompt");
    const value = r.defaults.negativePrompt ?? t.defaults?.negativePrompt ?? "";
    const starter = r.starter && this.starters.find(s => s.id === r.starter);
    const source = r.defaults.negativePrompt === undefined ? "workflow"
      : starter && starter.defaults.negativePrompt === value ? "starter" : "recipe";
    return { ...r, does: [...r.does, ...extend, ...clips], useFor: r.useFor ?? "both", ready: this.ready(r, files), mask: t.mask, references: t.references, custom: !!t.custom, workflowBase: t.custom?.base ?? null,
      // A built-in may take no input for a setting too: SDXL's has no shift.
      ...(acceptsNegative ? { negativePrompt: { value, source } } : {}),
      unbound: unbound.filter(k => r.defaults[k] !== undefined && !(sdcpp && k === "negativePrompt")),
      ...(hasEditLimit(t) ? { editMegapixels: r.defaults.editMegapixels ?? t.defaults!.editMegapixels } : {}),
      ...(t.video ? { video: { ...clipSpec(t.video, present(r, files)), longestSeconds: longestSeconds(t, r.longestSeconds) } } : {}) };
  }

  /**
   * The template for a main part. The one whose LoRA slots the scanned files fill most comes first (H3's ref2va
   * checkpoint beside the VFX Edit LoRA is a clip editor, without it a video model); then an edit model gets the
   * edit template when its architecture has one.
   */
  private templateFor(part: Part, parts: Part[]): Template | undefined {
    const options = [...this.templates.values()].filter((t) => t.arch === part.arch && (part.role !== "checkpoint" || t.checkpoint));
    const edit = /edit/i.test(basename(part.file));
    const loras = (t: Template) => t.parts.filter((s) => s.role === "lora" && parts.some((p) => this.fits(s, p))).length;
    const most = Math.max(0, ...options.map(loras));
    const best = options.filter((t) => loras(t) === most);
    return best.find((t) => t.does.some((a) => a === "edit" || a === "edit_video") === edit) ?? best[0];
  }

  private fits(spec: PartSpec, p: Part): boolean {
    return p.role === spec.role && (spec.slot === undefined || p.slot === spec.slot) && (!spec.arch || spec.arch.includes(p.arch ?? ""));
  }

  /**
   * Proposes a recipe for each diffusion model, checkpoint or upscaler that
   * no recipe uses yet, from matching parts, listing what's missing.
   * Returns how many were proposed.
   */
  propose(parts: Part[]): number {
    const used = new Set(this.recipes.flatMap((r) => r.parts.map((p) => p.file)));
    let made = 0;
    for (const main of parts) {
      if (!["diffusion", "checkpoint", "upscaler"].includes(main.role) || used.has(main.file)) continue;
      const t = this.templateFor(main, parts);
      if (!t) continue; // no template for its architecture: it stays a file
      // The starter it most likely came from: the one with its file, else one whose LoRAs are all here, else any for
      // its template (several H3 starters share one: Turbo, w6a8, Cobijada).
      const own = this.starters.filter((s) => s.template === t.name && s.backend !== "sdcpp");
      const here = (path: string) => parts.some((q) => basename(q.file) === basename(path));
      const exact = own.find((s) => s.parts.some((q) => q.role === main.role && basename(q.path) === basename(main.file)));
      const starter = exact
        ?? own.find((s) => s.parts.filter((q) => q.role === "lora").every((q) => here(q.path))) ?? own[0];
      const recipeParts: RecipePart[] = [{ role: main.role, slot: main.slot, file: main.file, added: false }];
      if (main.role !== "checkpoint") {
        // A video model's other expert is a part like its VAE; the main part fills its own slot.
        for (const spec of t.parts.filter((s) => s.role !== main.role || (s.slot ?? null) !== main.slot)) {
          const candidates = parts.filter((p) => this.fits(spec, p));
          // Prefer the same folder, then the same mode (Wan's t2v and i2v LoRAs sit side by side).
          const pick = candidates.find((p) => home(p.file) === home(main.file) && mode(p.file) === mode(main.file))
            ?? candidates.find((p) => home(p.file) === home(main.file)) ?? candidates[0];
          if (pick && spec.role === "diffusion") used.add(pick.file);
          if (pick) recipeParts.push({ role: spec.role, slot: spec.slot ?? null, file: pick.file, added: false });
          // A needed part that isn't here is missing; an optional one (H3's realism LoRA) is left out.
          else if (!spec.optional) {
            const known = starter?.parts.find((p) => p.role === spec.role && (spec.slot === undefined || p.slot === spec.slot));
            recipeParts.push({
              role: spec.role, slot: spec.slot ?? null, file: null, added: false,
              ...(known ? { missing: { source: known.source, repo: known.repo, path: known.path, sha256: known.sha256, size: known.size ?? null } } : {}),
            });
          }
        }
      }
      // A template match can supply sampling settings, but the exclusions belong to the particular model.
      const defaults = { ...starter?.defaults };
      if (!exact) delete defaults.negativePrompt;
      this.recipes.push({
        id: randomUUID(), name: prettyName(main.file), state: "proposed", arch: t.arch, template: t.name, does: t.does, useFor: "both",
        parts: recipeParts, loras: [], defaults, base: null, starter: null,
        // The limit is for the starter's own small file (w4a8, w6a8), not for its template.
        ...(exact?.longestSeconds ? { longestSeconds: exact.longestSeconds } : {}),
      });
      used.add(main.file);
      made++;
    }
    if (made) this.save();
    return made;
  }

  /**
   * Confirms or ignores proposals, each on its own: one already in that state
   * is returned as it is (so a retry is harmless), and one that can't change
   * is listed with the reason.
   */
  setState(ids: string[], state: "confirmed" | "ignored"): { done: Recipe[]; failed: { id: string; message: string }[] } {
    const done: Recipe[] = [];
    const failed: { id: string; message: string }[] = [];
    for (const id of ids) {
      const r = this.recipes.find((x) => x.id === id);
      if (!r) failed.push({ id, message: "No such recipe." });
      else if (r.state === state) done.push(r);
      else if (r.state !== "proposed") failed.push({ id, message: `${r.name} isn't a proposal.` });
      else {
        r.state = state;
        done.push(r);
      }
    }
    this.save();
    return { done, failed };
  }

  /** A new confirmed recipe, for a custom workflow its manager saved. */
  add(r: Omit<Recipe, "id">): Recipe {
    const recipe = { ...r, id: randomUUID() };
    this.recipes.push(recipe);
    this.save();
    return recipe;
  }

  copy(id: string, name: unknown): Recipe {
    if (typeof name !== "string" || !name.trim()) throw invalid("name is missing.");
    const from = this.get(id);
    // A copy is in the same state as its source: a copy of a proposal is a proposal.
    const copy: Recipe = { ...structuredClone(from), id: randomUUID(), name: name.trim(), base: from.id, starter: null };
    delete copy.copiedFrom;
    this.recipes.push(copy);
    this.save();
    return copy;
  }

  /** One change to a recipe; `parts` is the current scan. */
  patch(id: string, body: Record<string, unknown>, parts: Part[]): Recipe {
    const r = this.get(id);
    const t = this.template(r);
    const part = (file: unknown) => {
      const p = parts.find((x) => x.file === file);
      if (!p) throw invalid("No such part on this host.");
      return p;
    };
    const slot = (body.slot ?? null) as string | null;
    switch (body.op) {
      case "useFor":
        if (!["fast", "quality", "both"].includes(body.useFor as string)) throw invalid("useFor must be fast, quality or both.");
        r.useFor = body.useFor as Recipe["useFor"];
        break;
      case "swap": {
        if (t.custom && t.loaders === "template") throw invalid("This recipe's workflow loads its own files: change them in Edit workflow.");
        const current = r.parts.find((p) => p.role === body.role && p.slot === slot);
        if (!current) throw invalid("The recipe has no part with that role and slot.");
        const next = part(body.file);
        const spec = t.parts.find((s) => s.role === current.role && (s.slot ?? null) === current.slot);
        const was = current.file ? parts.find((x) => x.file === current.file) : undefined;
        const sameArch = spec?.arch ? spec.arch.includes(next.arch ?? "") : !was || was.arch === next.arch;
        if (next.role !== current.role || next.slot !== current.slot || !sameArch) throw invalid("The new file must have the same role, slot and architecture.");
        current.file = next.file;
        delete current.missing;
        break;
      }
      case "addPart": {
        if (t.custom && t.loaders === "template") throw invalid("This recipe's workflow loads its own files: change them in Edit workflow.");
        if (!r.parts.some((p) => p.role === "checkpoint")) throw invalid("Only a checkpoint's own VAE or text encoders can be replaced by adding a part.");
        if (body.role !== "vae" && body.role !== "text_encoder") throw invalid("Only a VAE or a text encoder can be added.");
        const next = part(body.file);
        const spec = t.parts.find((s) => s.role === body.role && (s.slot ?? null) === slot);
        if (!spec || !this.fits(spec, next)) throw invalid("That file doesn't fit this recipe's architecture.");
        r.parts = r.parts.filter((p) => !(p.added && p.role === body.role && p.slot === slot));
        r.parts.push({ role: next.role, slot: next.slot, file: next.file, added: true });
        break;
      }
      case "removePart": {
        const i = r.parts.findIndex((p) => p.added && p.role === body.role && p.slot === slot);
        if (i < 0) throw invalid("Only an added part can be removed.");
        r.parts.splice(i, 1);
        break;
      }
      case "addLora":
      case "setLora": {
        if (t.loaders === "template") throw invalid("This recipe takes no LoRAs.");
        const strength = body.strength;
        if (typeof strength !== "number" || strength < -4 || strength > 4) throw invalid("strength must be a number from -4 to 4.");
        const lora = part(body.file);
        if (lora.role !== "lora" || !loraFits(r.arch, lora.arch)) throw invalid("That isn't a LoRA for this architecture.");
        const existing = r.loras.find((l) => l.file === lora.file);
        if (body.op === "setLora" && !existing) throw invalid("The recipe doesn't use that LoRA.");
        if (existing) existing.strength = strength;
        else r.loras.push({ file: lora.file, strength });
        break;
      }
      case "removeLora":
        if (!r.loras.some((l) => l.file === body.file)) throw invalid("The recipe doesn't use that LoRA.");
        r.loras = r.loras.filter((l) => l.file !== body.file);
        break;
      case "defaults": {
        const d = body.defaults;
        if (!d || typeof d !== "object") throw invalid("defaults must be an object.");
        for (const [k, v] of Object.entries(d)) {
          if (!DEFAULT_KEYS.includes(k) && !(k === "editMegapixels" && hasEditLimit(t))) throw invalid(`Unknown default: ${k}.`);
          if (v !== null) checkDefault(k, v, t.maxSide);
        }
        // null takes a default away: the job falls back to the host's own, and a template node kept for it is left out.
        for (const [k, v] of Object.entries(d)) {
          if (v === null) delete r.defaults[k];
          else r.defaults[k] = v as string | number;
        }
        break;
      }
      case "starterDefaults": {
        // The starter's settings now, for a recipe installed before a starter changed (its files stay as they are).
        const starter = r.starter ? this.starters.find((s) => s.id === r.starter) : undefined;
        if (!starter) throw invalid("This recipe wasn't made from a starter on this host.");
        r.defaults = structuredClone(starter.defaults);
        if (starter.longestSeconds) r.longestSeconds = starter.longestSeconds;
        else delete r.longestSeconds;
        // Settings made for a LoRA the recipe lacks (MiniMax-H3's speed LoRA) bring it, missing until it downloads, so they
        // never run without it.
        for (const p of starter.parts.filter((x) => x.role === "lora" && !r.parts.some((q) => q.role === "lora" && q.slot === (x.slot ?? null)))) {
          r.parts.push({ role: p.role, slot: p.slot ?? null, file: null, added: false, missing: { source: p.source, repo: p.repo, path: p.path, sha256: p.sha256, size: p.size ?? null } });
        }
        break;
      }
      case "rename":
        if (typeof body.name !== "string" || !body.name.trim()) throw invalid("name is missing.");
        r.name = body.name.trim();
        break;
      default:
        throw invalid("Unknown op.");
    }
    this.save();
    return r;
  }

  /** Which of a recipe's files no other recipe uses, and which are kept for that reason. */
  remove(id: string): { candidates: string[]; kept: { file: string; reason: string }[] } {
    const r = this.get(id);
    this.recipes = this.recipes.filter((x) => x !== r);
    for (const other of this.recipes) if (other.base === r.id) other.base = null;
    this.save();
    const files = [...new Set([...r.parts.map((p) => p.file), ...r.loras.map((l) => l.file)].filter((f): f is string => !!f))];
    const kept: { file: string; reason: string }[] = [];
    const candidates: string[] = [];
    for (const file of files) {
      const user = this.recipes.find((o) => o.state !== "ignored" && (o.parts.some((p) => p.file === file) || o.loras.some((l) => l.file === file)));
      if (user) kept.push({ file, reason: `Used by ${user.name}.` });
      else candidates.push(file);
    }
    return { candidates, kept };
  }

  /**
   * A confirmed recipe from a starter, using parts already here (same path, or
   * same checksum). Installing a starter again gives back its recipe, with only
   * the parts neither here nor downloading to download.
   */
  fromStarter(
    starter: Starter,
    have: (p: Starter["parts"][number]) => string | null,
    downloading: (p: Starter["parts"][number]) => boolean = () => false,
  ): { recipe: Recipe; toDownload: Starter["parts"] } {
    // The parts a scan found missing become the starter's: here under another name, or downloaded to its path.
    const fillMissing = (r: Recipe) => {
      for (const p of r.parts.filter((x) => !x.file)) {
        const spec = starter.parts.find((s) => s.role === p.role && (s.slot ?? null) === p.slot);
        if (!spec) continue;
        p.file = have(spec) ?? starterPath(spec);
        delete p.missing;
      }
    };
    const installed = this.recipes.find((r) => r.starter === starter.id);
    if (installed) {
      // A part the starter gained since (an optional interpolator) joins the recipe; a speed LoRA doesn't, since the
      // recipe's steps and CFG were set without it.
      const gained = starter.parts.filter((p) => p.role !== "lora" && !installed.parts.some((q) => q.role === p.role && q.slot === (p.slot ?? null)));
      installed.parts.push(...gained.map((p) => ({ role: p.role, slot: p.slot ?? null, file: have(p) ?? starterPath(p), added: false })));
      fillMissing(installed);
      this.save();
      const files = new Set(installed.parts.map((p) => p.file));
      return { recipe: installed, toDownload: starter.parts.filter((p) => files.has(starterPath(p)) && !have(p) && !downloading(p)) };
    }
    const t = this.template(starter);
    const toDownload: Starter["parts"] = [];
    const parts: RecipePart[] = starter.parts.map((p) => {
      const file = have(p);
      if (!file && !downloading(p)) toDownload.push(p);
      return { role: p.role, slot: p.slot ?? null, file: file ?? starterPath(p), added: false };
    });
    // A scan may already have made a recipe from the starter's main file: that one becomes the starter's, when its
    // other parts are the starter's too (Krea 2 Turbo Uncensored shares Turbo's diffusion model, not its encoder).
    const main = parts.find((p) => p.role === "checkpoint" || p.role === "diffusion" || p.role === "upscaler")?.file;
    const same = (r: Recipe) => parts.every((p) => r.parts.some((q) => q.role === p.role && q.slot === p.slot && (q.file === p.file || q.file === null)));
    const found = this.recipes.find((r) => !r.starter && !r.base && r.parts.some((p) => !p.added && p.file === main) && same(r));
    if (found?.state === "confirmed") {
      found.starter = starter.id;
      if (starter.longestSeconds) found.longestSeconds = starter.longestSeconds;
      fillMissing(found);
      this.save();
      return { recipe: found, toDownload };
    }
    const recipe: Recipe = {
      id: found?.id ?? randomUUID(), name: starter.name, state: "confirmed", arch: t.arch, template: t.name, does: t.does, useFor: starter.useFor ?? "both",
      parts, loras: [...starter.loras], defaults: { ...starter.defaults }, base: null, starter: starter.id,
      ...(starter.longestSeconds ? { longestSeconds: starter.longestSeconds } : {}),
    };
    if (found) this.recipes.splice(this.recipes.indexOf(found), 1, recipe);
    else this.recipes.push(recipe);
    this.save();
    return { recipe, toDownload };
  }
}

/** A recipe's parts whose files are here: what a job runs with (an optional part still downloading is left out). */
export function present(r: Pick<Recipe, "parts">, files: Set<string>): (RecipePart & { file: string })[] {
  return r.parts.filter((p): p is RecipePart & { file: string } => !!p.file && files.has(p.file));
}

/** A video template's timing for a recipe's present parts: with an interpolator, more frames a second. */
export function clipSpec(spec: VideoSpec, parts: { role: Role }[]): VideoSpec {
  return spec.interpolate && parts.some((p) => p.role === "interpolator") ? { ...spec, fps: spec.fps * spec.interpolate } : spec;
}
