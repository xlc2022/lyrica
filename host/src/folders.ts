// The models folders (docs/briefs/models-folders.md): the main folder at
// /models and each extra folder at /models-extra/<n>, read as one. A model's
// ID is its path inside whichever folder holds it; the first folder in the
// list wins when two hold the same path. Every place that turns an ID into a
// file path calls resolve(), so no ID names a folder and a model can move
// between folders without its ID changing.
import { existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";

/** The marker install writes into each extra folder's lyrica/: its path on the host machine. */
export const MARKER = ".lyrica-folder";

export interface Folder {
  /** "Main", or the extra folder's name: a label only, in no ID. */
  name: string;
  /** The folder inside the containers. */
  dir: string;
  /** The folder on the host machine. */
  hostPath: string;
}

/** An extra folder's name: 1 to 32 of a-z 0-9 - _, starting with a letter or digit. */
export const FOLDER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The folders from the environment: MODELS_DIR (inside the containers) and
 * MODELS_HOST_PATH for the main folder, MODELS_EXTRA (`name=/host/path`
 * entries joined by `:`, as in .env) for the extras, mounted at
 * <extraRoot>/1, /2 ... in that order.
 */
export function foldersFromEnv(env: Record<string, string | undefined>, extraRoot = "/models-extra"): Folders {
  const dir = env.MODELS_DIR || "/models";
  const list: Folder[] = [{ name: "Main", dir, hostPath: env.MODELS_HOST_PATH || dir }];
  for (const [i, entry] of (env.MODELS_EXTRA ?? "").split(":").filter(Boolean).entries()) {
    const at = entry.indexOf("=");
    const name = entry.slice(0, at);
    const hostPath = entry.slice(at + 1);
    if (at < 1 || !FOLDER_NAME.test(name) || !hostPath.startsWith("/")) throw new Error(`MODELS_EXTRA: "${entry}" isn't name=/path`);
    list.push({ name, dir: join(extraRoot, String(i + 1)), hostPath });
  }
  return new Folders(list, env.MODELS_EXTRA_SET_BY === "nixos" ? "nixos" : null);
}

export class Folders {
  readonly list: Folder[];
  /** "nixos" when the NixOS module's extraModelsDirs sets the extra folders: Lyrica then shows them read-only. */
  readonly setBy: "nixos" | null;

  constructor(list: Folder[], setBy: "nixos" | null = null) {
    this.list = list;
    this.setBy = setBy;
  }

  get main(): Folder {
    return this.list[0]!;
  }

  /** An extra folder is present while its lyrica/ holds the marker naming it; a drive that isn't mounted has none. */
  present(f: Folder): boolean {
    if (f === this.main) return true;
    try {
      return readFileSync(join(f.dir, "lyrica", MARKER), "utf8").trim() === f.hostPath;
    } catch {
      return false;
    }
  }

  /** The folders models are read from, in order. */
  get readable(): Folder[] {
    return this.list.filter((f) => this.present(f));
  }

  /** The folder that holds an ID: the first present one with the file or folder, else the main folder. */
  folderOf(id: string): Folder {
    return this.readable.find((f) => existsSync(join(f.dir, id))) ?? this.main;
  }

  /** Whether a file in the download record still counts: it is in one of the folders, or its folder's drive isn't mounted now. */
  recorded(r: { path: string; root?: string }): boolean {
    const own = r.root ? this.list.find((f) => f.hostPath === r.root) : this.main;
    return (!!own && !this.present(own)) || this.readable.some((f) => existsSync(join(f.dir, r.path)));
  }

  /** The path of an ID inside the containers. */
  resolve(id: string): string {
    return join(this.folderOf(id).dir, id);
  }

  /** The path of an ID on the host machine. */
  hostPath(id: string): string {
    return join(this.folderOf(id).hostPath, id);
  }

  /**
   * Runs a scan over every present folder and keeps the first folder's item
   * for each ID, with the folder's name; the rest are duplicates.
   */
  scan<T>(each: (dir: string) => T[], id: (t: T) => string): { items: (T & { folder: string })[]; duplicates: { path: string; folders: string[] }[] } {
    const seen = new Map<string, string[]>();
    const items: (T & { folder: string })[] = [];
    for (const f of this.readable) {
      for (const t of each(f.dir)) {
        const key = id(t);
        const where = seen.get(key);
        if (where) {
          where.push(f.name);
          continue;
        }
        seen.set(key, [f.name]);
        items.push({ ...t, folder: f.name });
      }
    }
    return { items, duplicates: [...seen].filter(([, w]) => w.length > 1).map(([path, folders]) => ({ path, folders })) };
  }

  /** Each folder's free and total bytes; folders on one file system share a `disk` number. */
  status(): { name: string; path: string; free: number | null; size: number | null; disk?: number; unmounted?: true }[] {
    const devices = new Map<number, number>();
    const rows = this.list.map((f) => {
      if (!this.present(f)) return { name: f.name, path: f.hostPath, free: null, size: null, unmounted: true as const, dev: -1 };
      try {
        const s = statfsSync(f.dir);
        return { name: f.name, path: f.hostPath, free: s.bavail * s.bsize, size: s.blocks * s.bsize, dev: statSync(f.dir).dev };
      } catch {
        return { name: f.name, path: f.hostPath, free: null, size: null, dev: -1 };
      }
    });
    for (const r of rows) if (r.dev !== -1) devices.set(r.dev, (devices.get(r.dev) ?? 0) + 1);
    let next = 1;
    const numbers = new Map<number, number>();
    return rows.map(({ dev, ...r }) => {
      if (dev === -1 || devices.get(dev)! < 2) return r;
      if (!numbers.has(dev)) numbers.set(dev, next++);
      return { ...r, disk: numbers.get(dev)! };
    });
  }

  /** Free bytes over every present folder, each file system counted once. */
  totalFree(): number | null {
    const rows = this.status().filter((r) => r.free !== null);
    if (!rows.length) return null;
    const disks = new Set<number>();
    let total = 0;
    for (const r of rows) {
      if (r.disk !== undefined) {
        if (disks.has(r.disk)) continue;
        disks.add(r.disk);
      }
      total += r.free!;
    }
    return total;
  }
}

/** Where a server finds the models: one folder (tests, a single folder) or a lookup from ID to path. */
export type ModelsAt = string | ((id: string) => string);

/** The path of an ID for a server: `<folder>/<id>`, or the lookup's answer. */
export function modelAt(models: ModelsAt, id: string): string {
  return typeof models === "string" ? `${models}/${id}` : models(id);
}
