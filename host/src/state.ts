// The host's own state, one JSON file in its data folder. Never holds prompt text or tokens.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GpuSettings, ModelSettings } from "./placement.ts";
import type { Recommended } from "./recommended.ts";

export interface PairedClient {
  fingerprint: string;
  name: string;
  cert: string; // PEM, as presented when pairing
  pairedAt: string;
  lastSeen: string | null;
}

export interface Usage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  images: number;
  seconds: number;
  /** Seconds of audio transcribed or spoken. */
  audioSeconds: number;
}

export const NO_USAGE = (): Usage => ({ requests: 0, promptTokens: 0, completionTokens: 0, images: 0, seconds: 0, audioSeconds: 0 });

/** API access (host/API.md, "API access"): one model, a key kept only as its hash. */
export interface ApiAccessState {
  model: string;
  /** SHA-256 of the key, hex. */
  keyHash: string;
  /** vLLM's cache_salt for its requests while the cache isn't shared. */
  salt: string;
  shareCache: boolean;
  since: string;
  requests: number;
  tokens: number;
  /** When the LAN certificate was last remade, until the operator has seen it. */
  certChangedAt: string | null;
}

export interface HostState {
  clients: PairedClient[];
  /** scrypt$<N>$<salt b64>$<hash b64>, set at the machine. */
  password: string | null;
  paused: boolean;
  /** GPU index → what it may run and keep free; a GPU not listed allows everything. */
  gpuSettings: Record<number, GpuSettings>;
  /** Model ID → its placement and serving settings; a model not listed is Auto with defaults. */
  models: Record<string, ModelSettings>;
  /** Model ID → what its publisher's card recommends, from a download or a Look up. */
  recommended: Record<string, Recommended>;
  /** Model IDs kept loaded. */
  pins: string[];
  /** API access, while it is on; its model is kept loaded too. */
  apiAccess: ApiAccessState | null;
  /** Bytes of system RAM llama.cpp models may keep there when they don't fit the GPUs; 0 is off. */
  systemRam: number;
  /** "<model ID>@<placement>" → bytes measured on each GPU on its first load there. */
  vram: Record<string, Record<number, number>>;
  usageSince: string;
  usage: Record<string, Usage>;
  /** One-time changes already made to this file. */
  migrations: string[];
}

const EMPTY: HostState = { clients: [], password: null, paused: false, gpuSettings: {}, models: {}, recommended: {}, pins: [], apiAccess: null, systemRam: 0, vram: {}, usageSince: "", usage: {}, migrations: [] };

export class StateFile {
  readonly path: string;
  private state: HostState;

  constructor(dir: string) {
    this.path = join(dir, "state.json");
    const stored = existsSync(this.path) ? readFileSync(this.path, "utf8") : null;
    this.state = stored ? { ...EMPTY, ...JSON.parse(stored) } : structuredClone(EMPTY);
    if (!this.state.usageSince) this.state.usageSince = new Date().toISOString();
    // From before placements: pins named a GPU, and VRAM was one number per model.
    this.state.pins = this.state.pins.map((p) => (typeof p === "string" ? p : (p as { model: string }).model));
    for (const [k, v] of Object.entries(this.state.vram)) if (typeof v === "number" || !k.includes("@")) delete this.state.vram[k];
    delete (this.state as { roles?: unknown }).roles;
    // GPU settings saved before the speech server: it is allowed where the others were.
    if (!this.state.migrations.includes("speech")) {
      for (const g of Object.values(this.state.gpuSettings)) if (g.servers.includes("vllm") && !g.servers.includes("speech")) g.servers.push("speech");
      for (const u of Object.values(this.state.usage)) u.audioSeconds ??= 0;
      this.state.migrations = [...this.state.migrations, "speech"];
    }
    // System RAM per model became opt-in, with a limit: a model that spilled before (its measured placements keep
    // experts or layers in RAM) keeps doing so, up to the allowance; Off was false and is now unset, the default.
    if (!this.state.migrations.includes("ram-opt-in")) {
      const spilled = new Set(Object.keys(this.state.vram).filter((k) => /@[^@]*\/(moe|ngl)\d/.test(k)).map((k) => k.slice(0, k.indexOf("@"))));
      for (const [id, m] of Object.entries(this.state.models)) {
        if ((m as { systemRam?: unknown }).systemRam === false) { delete m.systemRam; spilled.delete(id); }
        // Layers set by hand spill on their own, without the setting.
        if (m.gpuLayers !== undefined) spilled.delete(id);
      }
      if (this.state.systemRam > 0) {
        for (const id of spilled) this.state.models[id] = { ...(this.state.models[id] ?? { placement: { mode: "auto" } }), systemRam: this.state.systemRam };
      }
      this.state.migrations = [...this.state.migrations, "ram-opt-in"];
    }
    // Written back once, so the file on disk is in today's shape.
    if (stored !== null && JSON.stringify(JSON.parse(stored)) !== JSON.stringify(this.state)) this.update(() => {});
  }

  get(): Readonly<HostState> {
    return this.state;
  }

  /** Changes the state and writes it at once (temporary file, then rename). */
  update(change: (s: HostState) => void): void {
    const next = structuredClone(this.state);
    change(next);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.state = next;
  }

  client(fingerprint: string): PairedClient | undefined {
    return this.state.clients.find((c) => c.fingerprint === fingerprint);
  }
}
