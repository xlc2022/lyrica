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
  /** Library labels, independent of serving settings and the IDs sent to engines. */
  displayNames?: Record<string, string>;
  /** Model ID → what its publisher's card recommends, from a download or a Look up. */
  recommended: Record<string, Recommended>;
  /** Model IDs kept loaded. */
  pins: string[];
  /** API access, while it is on; its model is kept loaded too. */
  apiAccess: ApiAccessState | null;
  /** The first-run Engines page was answered, when install.sh left the choice to it. */
  enginesAsked?: boolean;
  /** Bytes of system RAM llama.cpp models may keep there when they don't fit the GPUs; 0 is off. */
  systemRam: number;
  /** "<model ID>@<placement>" → bytes measured on each GPU on its first load there. */
  vram: Record<string, Record<number, number>>;
  usageSince: string;
  usage: Record<string, Usage>;
}

const EMPTY: HostState = { clients: [], password: null, paused: false, gpuSettings: {}, models: {}, recommended: {}, pins: [], apiAccess: null, systemRam: 0, vram: {}, usageSince: "", usage: {} };

export class StateFile {
  readonly path: string;
  private state: HostState;

  constructor(dir: string) {
    this.path = join(dir, "state.json");
    const stored = existsSync(this.path) ? readFileSync(this.path, "utf8") : null;
    this.state = stored ? { ...EMPTY, ...JSON.parse(stored) } : structuredClone(EMPTY);
    if (!this.state.usageSince) this.state.usageSince = new Date().toISOString();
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
