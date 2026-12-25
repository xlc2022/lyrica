// Updates from Lyrica (README.md, "Updates"). host-api writes a request into
// the updater's inbox and reads its state; the updater (update.sh) runs as
// root outside the container, fetches and checks the tag itself, and pauses
// and resumes host-api through the dashboard port at the machine. The same
// updater moves the host to another models folder and changes its engines,
// each checked again as root.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOLDER_NAME } from "./folders.ts";
import { HostError, invalid } from "./http.ts";

export type UpdateState = "idle" | "requested" | "fetching" | "downloading" | "draining" | "building" | "rolling-back" | "failed";

export interface UpdateStatus {
  available: boolean;
  /** Why it isn't, in words for the person. */
  reason?: string;
  state: UpdateState;
  since?: string;
  tag?: string;
  /** The models folder asked for, while the updater moves the host to it or after it failed. */
  models?: string;
  /** The engines asked for besides llama.cpp, by ID, while the updater changes them or after it failed. */
  engines?: string[];
  /** The step that failed. */
  error?: string;
  /** The last run: an update (tag), a new models folder (models) or other engines (engines). */
  last?: { tag?: string; models?: string; engines?: string[]; commit: string; at: string; ok: boolean };
}

const TAG = /^update\/[A-Za-z0-9._-]{1,64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const BUSY = new Set<UpdateState>(["requested", "fetching", "downloading", "draining", "building", "rolling-back"]);

export class Updates {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  status(): UpdateStatus {
    let file: Partial<UpdateStatus> = {};
    try {
      file = JSON.parse(readFileSync(join(this.dir, "status", "state.json"), "utf8"));
    } catch {}
    const requested = existsSync(join(this.dir, "inbox", "request.json"));
    const state: UpdateState = requested && !BUSY.has(file.state as UpdateState) ? "requested" : ((file.state as UpdateState) ?? "idle");
    const available = file.available === true;
    // What a request not picked up yet asks for: the file still tells of the run before.
    let engines = file.engines;
    if (state === "requested") {
      engines = undefined;
      try {
        const asked = (JSON.parse(readFileSync(join(this.dir, "inbox", "request.json"), "utf8")) as { engines?: string }).engines;
        if (asked !== undefined) engines = asked.split(",").filter(Boolean);
      } catch {}
    }
    return {
      available,
      ...(!available ? { reason: typeof file.reason === "string" ? file.reason : "This host has no updater: run install.sh again." } : {}),
      state,
      ...(file.since ? { since: file.since } : {}),
      ...(file.tag ? { tag: file.tag } : {}),
      ...(file.models ? { models: file.models } : {}),
      ...(engines ? { engines } : {}),
      ...(file.error ? { error: file.error } : {}),
      ...(file.last ? { last: file.last } : {}),
    };
  }

  /** Asks the updater for this release. It checks the tag again, as root. */
  /**
   * Asks the updater for Lyrica's release: an update/… tag, the commit it runs (the latest merge), or both, when the tag
   * must point at that commit.
   */
  request(tag: unknown, commit?: unknown): UpdateStatus {
    if (tag !== undefined && (typeof tag !== "string" || !TAG.test(tag))) throw invalid("tag must be an update/… tag.");
    if (commit !== undefined && (typeof commit !== "string" || !COMMIT.test(commit))) throw invalid("commit must be a full commit hash.");
    if (tag === undefined && commit === undefined) throw invalid("tag or commit is required.");
    return this.ask({ ...(tag !== undefined ? { tag: tag as string } : {}), ...(commit !== undefined ? { commit: commit as string } : {}) });
  }

  /**
   * Asks the updater to move the host to another models folder, or to change its extra folders
   * (docs/briefs/models-folders.md): a list of { name, path }, which replaces the current one. It checks every folder
   * again, as root.
   */
  requestModels(path: unknown, extra?: unknown): UpdateStatus {
    const folder = (p: unknown, what: string) => {
      if (typeof p !== "string" || !p.startsWith("/") || p.length > 4096 || p.includes(":") || /[\u0000-\u001f\u007f]/.test(p)) throw invalid(`${what} must be an absolute path on the host machine, without ":".`);
      return p;
    };
    folder(path, "path");
    if (extra === undefined) return this.ask({ models: path as string });
    if (!Array.isArray(extra) || extra.length > 8) throw invalid("extra must be a list of at most 8 folders.");
    const names = new Set<string>(["main"]);
    const list = extra.map((e: unknown) => {
      const { name, path: p } = (e ?? {}) as { name?: unknown; path?: unknown };
      if (typeof name !== "string" || !FOLDER_NAME.test(name)) throw invalid("A folder's name is 1 to 32 of a-z, 0-9, - and _, starting with a letter or digit.");
      if (names.has(name)) throw invalid(`Two folders are named ${name}.`);
      names.add(name);
      return `${name}=${folder(p, "A folder")}`;
    });
    return this.ask({ models: path as string, extra: list.join(":") });
  }

  /** Asks the updater for these engines besides llama.cpp (EngineChoice.change). It checks the names and the disk again, as root. */
  requestEngines(engines: string[]): UpdateStatus {
    return this.ask({ engines: engines.join(",") });
  }

  /**
   * Asks the updater, as root, to delete one file of the models folder outside lyrica/ (which fetch can't write):
   * the person's own Delete. `root`: the extra models folder holding it, as the host machine names it (none for the
   * main one). Root checks the path again (inside the folder, no symlink on the way, a regular file).
   */
  async deleteFile(path: string, waitMs = 60_000, root?: string): Promise<void> {
    const now = this.status();
    if (!now.available) throw new HostError(409, "unavailable", `Files outside lyrica/ are deleted by the host's updater. ${now.reason!}`);
    if (BUSY.has(now.state)) throw new HostError(409, "updating", "Update running. Delete again after it ends.");
    const id = randomUUID();
    const file = join(this.dir, "inbox", "delete.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ id, path, ...(root ? { root } : {}) }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    for (const until = Date.now() + waitMs; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      let done: { id?: string; error?: string } = {};
      try {
        done = JSON.parse(readFileSync(join(this.dir, "status", "delete.json"), "utf8"));
      } catch {}
      if (done.id !== id) continue;
      if (done.error) throw new HostError(403, "refused", done.error);
      return;
    }
    throw new HostError(504, "unavailable", "The host's updater didn't answer.");
  }

  private ask(request: { tag?: string; commit?: string } | { models: string; extra?: string } | { engines: string }): UpdateStatus {
    const now = this.status();
    if (!now.available) throw new HostError(409, "unavailable", now.reason!);
    if (BUSY.has(now.state)) throw new HostError(409, "updating", "An update is already running.");
    const file = join(this.dir, "inbox", "request.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return this.status();
  }
}
