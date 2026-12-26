// Settings backup (docs/daemon.md, "Settings backup"): what a settings file holds of a database, and how it is
// sealed. A part is a set of tables and settings keys named here, one by one: a table or key this list doesn't
// name never leaves, so a secret added later can't travel in a plaintext file by accident.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { hashRaw } from "@node-rs/argon2";
import type { Borrowed } from "./db.ts";
import { isList } from "./models/refs.ts";
import type { Entry, Task } from "./types/index.ts";
import { DEFAULT_ARGON2, WrongPassword, type Argon2Params } from "./keyring.ts";

const ARGON2ID = 2; // Algorithm.Argon2id, a const enum

/** The settings file's own version, beside the Lyrica file's format: a reader refuses a newer one. */
export const SETTINGS_FORMAT = 1;
/** The shortest passphrase an export takes. */
export const BACKUP_PASSPHRASE_MIN = 12;

export interface BackupTable {
  name: string;
  /** The columns that name a row: a row here with the same values is replaced. */
  pk: string[];
  /** Columns that hold a key, a token or a sign-in: left out of a file without secrets. */
  secret?: string[];
  /** A row is nothing without this secret column: without it, a row that isn't here already is left out. */
  needs?: string;
  /** The whole row is a secret: a file without secrets has none of them. */
  secretRow?: boolean;
  /** What a column is given in the file, whatever it holds here: state that is this server's own. */
  reset?: Record<string, string | number | null>;
  /** What a column is given on the way in, whatever the file says: what only this server's administrator grants. */
  force?: Record<string, string | number | null>;
  /** Other ways to find the row here when its ID differs, tried in order: the file's row then takes this server's ID. */
  match?: string[][];
  /** `match` compares text without regard to case, as the table's own unique index does. */
  nocase?: boolean;
  /** The column that holds model lists (a JSON object of `{ task: Entry }`). */
  lists?: string;
  /** Only these rows travel. */
  where?: string;
  /** A row's columns that are each server's own, by the row itself: left out of the file, and not taken from one. */
  own?: (row: Record<string, string | number | null>) => string[];
}
export interface BackupSetting {
  key: string;
  secret?: boolean;
  /** The value as it travels, or undefined to leave it out. */
  out?: (value: string, secrets: boolean) => string | undefined;
}
export interface BackupPart {
  key: string;
  tables?: BackupTable[];
  settings?: BackupSetting[];
}

/** One line of a settings file after its first. */
export type BackupRecord =
  | { t: "row"; part: string; table: string; row: Record<string, string | number | null> }
  | { t: "setting"; part: string; key: string; value: string }
  /** Something that isn't a row of the database: the daemon's own (a profile, a persona file, a skill). */
  | { t: "extra"; part: string; name: string; value: unknown; secret?: boolean };

const ENDPOINT_TABLES: BackupTable[] = [
  // A Claude plan's sign-in is Claude Code's, in this server's user folder (docs/models.md): it travels signed out.
  { name: "endpoints", pk: ["id"], match: [["name"]], secret: ["api_key"], reset: { down_since: null }, own: (r) => (r.api === "claude" ? ["api_key"] : []) },
  { name: "offerings", pk: ["id"], match: [["endpoint", "model"]] },
  { name: "hub_tokens", pk: ["hub"], secretRow: true },
];
const MODEL_TABLES: BackupTable[] = [
  { name: "offering_settings", pk: ["offering"] },
];
/** A user's network defaults may name credentials in a host; nothing else in them is secret. */
const bypassToAuto = (value: string) => (value === "bypass" ? "auto" : value);
/** An address without its `user:password@`, for a file without secrets. */
function bare(value: string, secrets: boolean): string {
  if (secrets) return value;
  try {
    const u = new URL(value);
    if (!u.username && !u.password) return value;
    u.username = ""; u.password = "";
    return u.toString();
  } catch { return value; }
}

/** What a user's settings file can hold of their user.db. */
export const USER_PARTS: BackupPart[] = [
  { key: "profile", settings: [{ key: "display" }, { key: "read_aloud_live" }] },
  { key: "models", tables: [
    ...MODEL_TABLES,
    // A built-in preset is found by what it is, since each server made its own ID for it; any other by its name.
    { name: "model_presets", pk: ["id"], match: [["builtin", "scope"], ["name"]], nocase: true, lists: "entries" },
    { name: "model_columns", pk: ["column"], lists: "entries" },
    { name: "starred_offerings", pk: ["offering"] },
  ], settings: [{ key: "free_only" }, { key: "read_daily" }] },
  { key: "endpoints", tables: ENDPOINT_TABLES },
  { key: "threads", settings: [
    { key: "thinking" }, { key: "fallback" }, { key: "workspace.network.general" }, { key: "workspace.network.private" },
    // Bypass is each server's own to allow: the file carries Auto instead.
    { key: "workspace.mode", out: bypassToAuto },
    // The user's own command rules (Settings → Permissions), checked again when read.
    { key: "workspace.command_rules" },
  ] },
  { key: "sleep", settings: [{ key: "sleep.mode.general" }, { key: "sleep.mode.private" }, { key: "sleep.fallback.general" }, { key: "sleep.fallback.private" }, { key: "sleep.time.general" }, { key: "sleep.time.private" }] },
  { key: "machines", tables: [{ name: "machines", pk: ["name"], secret: ["private_key"], needs: "private_key", reset: { state: null, state_since: null, last_used: null } }] },
  { key: "git", tables: [{ name: "git_accounts", pk: ["name"], secret: ["token", "webhook_secret"], needs: "token", reset: { state: null, state_since: null } }] },
  { key: "mcp", tables: [{ name: "mcp_servers", pk: ["name"], secret: ["token", "env"], reset: { state: null, checked_at: null, bypass: 0 }, force: { bypass: 0 } }] },
  // Codex's sign-in, read from its folder (daemon/src/backup.ts); Claude Code's never travels.
  { key: "agents" },
  { key: "push", settings: [{ key: "push.settings", secret: true }] },
];

/** What the server's settings file can hold of self.db. The agent's identity is a part of its own: it is restored only when asked for. */
export const SERVER_PARTS: BackupPart[] = [
  { key: "name", settings: [{ key: "self.name" }] },
  { key: "sleep", settings: [{ key: "sleep.time" }] },
  { key: "endpoints", tables: [...ENDPOINT_TABLES, ...MODEL_TABLES], settings: [{ key: "chatgpt.installation", secret: true }] },
  { key: "identity", tables: [{ name: "host_identity", pk: ["id"], secretRow: true }] },
  { key: "search", settings: [
    { key: "web.searxng", out: bare }, { key: "web.kiwix", out: bare }, { key: "web.botChecks" },
    { key: "mullvad.config", secret: true }, { key: "mullvad.searxng" },
  ] },
];

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const columnsOf = (db: Borrowed, table: string) => (db.prepare(`PRAGMA table_info(${ident(table)})`).all() as { name: string; notnull: number; dflt_value: string | null }[]);
const hasTable = (db: Borrowed, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);

/** The records of `parts` as `db` holds them now. Without `secrets`, every secret column, row and setting is left out. */
export function gatherSettings(db: Borrowed, parts: BackupPart[], secrets: boolean): BackupRecord[] {
  const out: BackupRecord[] = [];
  for (const part of parts) {
    for (const t of part.tables ?? []) {
      if (!hasTable(db, t.name) || (t.secretRow && !secrets)) continue;
      for (const row of db.prepare(`SELECT * FROM ${ident(t.name)}${t.where ? ` WHERE ${t.where}` : ""}`).all() as Record<string, string | number | null>[]) {
        if (!secrets) for (const c of t.secret ?? []) delete row[c];
        for (const c of t.own?.(row) ?? []) delete row[c];
        out.push({ t: "row", part: part.key, table: t.name, row: { ...row, ...t.reset } });
      }
    }
    for (const s of part.settings ?? []) {
      if (s.secret && !secrets) continue;
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(s.key) as { value: string } | undefined;
      const value = row && (s.out ? s.out(row.value, secrets) : row.value);
      if (value !== undefined) out.push({ t: "setting", part: part.key, key: s.key, value });
    }
  }
  return out;
}

/** A file's records don't fit this Lyrica: nothing was saved. */
export class BackupRefused extends Error {}
export class BackupEndpointConflict extends BackupRefused {}
/** An endpoint or preset of the file is here under another name, and its name in the file is another one's here. */
export class BackupNameTaken extends BackupRefused {
  constructor(readonly what: "endpoint" | "preset", readonly name: string) { super(`another ${what} has that name`); }
}

export interface BackupCount { imported: number; skipped: number }

const plain = (v: unknown): v is string | number | null => v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

/** Model lists without the models in `missing`: a list left empty is `here`'s for that task, or none. `dropped` counts the entries that went. */
function withoutModels(text: string, missing: ReadonlySet<string>, here: string | undefined): { lists: string; dropped: number } {
  const table = JSON.parse(text) as Record<string, Entry>, mine = JSON.parse(here ?? "{}") as Record<string, Entry>;
  let dropped = 0;
  for (const [task, entry] of Object.entries(table) as [Task, Entry][]) {
    if (!isList(entry)) continue;
    const kept = entry.filter((e) => !missing.has(e.offeringId));
    if (kept.length === entry.length) continue;
    dropped += entry.length - kept.length;
    if (kept.length) table[task] = kept;
    else if (mine[task]) table[task] = mine[task];
    else delete table[task];
  }
  return { lists: JSON.stringify(table), dropped };
}

/**
 * Saves a file's rows and settings into `db`, in the caller's transaction or its own: a row that is here already
 * (by its ID, else by its name) is replaced, a new one is added, and nothing is deleted. Where the file's row and
 * this server's are the same thing under two IDs, the file's ID becomes this server's everywhere in the file, so
 * a Tasks list still points at the model. A secret the file doesn't carry keeps the value it has here. Only the
 * tables, columns and keys of `parts` that `chosen` takes are written; the file's other rows only say which of its
 * IDs are this server's. A model whose own row was left out and that isn't here is left out of the lists, stars and
 * settings that name it (counted as skipped), and a list with no other model stays as it is here.
 */
export function applySettings(db: Borrowed, parts: BackupPart[], records: BackupRecord[], chosen: ReadonlySet<string>): Map<string, BackupCount> {
  const tables = new Map<string, { part: string; spec: BackupTable; columns: Set<string> }>();
  const settings = new Map<string, string>();
  for (const part of parts) {
    for (const t of part.tables ?? []) if (hasTable(db, t.name)) tables.set(`${part.key}/${t.name}`, { part: part.key, spec: t, columns: new Set(columnsOf(db, t.name).map((c) => c.name)) });
    for (const s of part.settings ?? []) settings.set(`${part.key}/${s.key}`, s.key);
  }
  const counts = new Map<string, BackupCount>();
  const count = (part: string, what: keyof BackupCount) => { const c = counts.get(part) ?? { imported: 0, skipped: 0 }; c[what]++; counts.set(part, c); };
  const run = db.transaction(() => {
    // The file's IDs that are this server's rows under another ID. Endpoints go first: an offering is matched within its endpoint.
    const ids = new Map<string, string>();
    const remap = <T>(v: T): T => {
      if (!ids.size) return v;
      let text = JSON.stringify(v);
      for (const [from, to] of ids) text = text.replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1));
      return JSON.parse(text) as T;
    };
    for (const r of records) {
      if (r.t !== "row") continue;
      const t = tables.get(`${r.part}/${r.table}`);
      if (!t?.spec.match || t.spec.pk.length !== 1) continue;
      const row = remap(r.row), pk = t.spec.pk[0]!, id = row[pk];
      if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id)) continue;
      if (db.prepare(`SELECT 1 FROM ${ident(r.table)} WHERE ${ident(pk)} = ?`).get(id)) continue;
      for (const by of t.spec.match) {
        if (by.some((c) => !t.columns.has(c) || row[c] === null || row[c] === undefined)) continue;
        const eq = (c: string) => (t.spec.nocase && typeof row[c] === "string" ? `lower(${ident(c)}) = lower(?)` : `${ident(c)} = ?`);
        const here = db.prepare(`SELECT ${ident(pk)} AS id FROM ${ident(r.table)} WHERE ${by.map(eq).join(" AND ")}`).get(...by.map((c) => row[c])) as { id: string } | undefined;
        if (here) { if (here.id !== id) ids.set(id, here.id); break; }
      }
    }
    // The models of an endpoints part that isn't taken, where this server has none like them.
    const missing = new Set(records.flatMap((r) => {
      if (r.t !== "row" || r.table !== "offerings" || chosen.has(r.part) || typeof r.row?.id !== "string") return [];
      const id = remap(r.row.id);
      return db.prepare("SELECT 1 FROM offerings WHERE id = ?").get(id) ? [] : [id];
    }));
    const leftOut = new Set<string>();
    for (const record of records) {
      if (!chosen.has(record.part)) continue;
      const r = remap(record);
      if (r.t === "setting") {
        if (!settings.has(`${r.part}/${r.key}`) || typeof r.value !== "string") continue;
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(r.key, r.value);
        count(r.part, "imported");
        continue;
      }
      if (r.t !== "row") continue;
      const t = tables.get(`${r.part}/${r.table}`);
      if (!t || !r.row || typeof r.row !== "object") continue;
      const row = { ...r.row, ...t.spec.force };
      if (t.spec.pk[0] === "offering" && missing.has(String(row.offering))) { count(r.part, "skipped"); continue; }
      // A column that follows a preset left out of this import keeps what it has here.
      if (r.table === "model_columns" && leftOut.has(String(row.preset))) { count(r.part, "skipped"); continue; }
      if (t.spec.lists && missing.size && typeof row[t.spec.lists] === "string") {
        const here = db.prepare(`SELECT ${ident(t.spec.lists)} AS lists FROM ${ident(r.table)} WHERE ${ident(t.spec.pk[0]!)} = ?`).get(row[t.spec.pk[0]!]) as { lists: string } | undefined;
        let left: ReturnType<typeof withoutModels>;
        try { left = withoutModels(row[t.spec.lists] as string, missing, here?.lists); } catch { throw new BackupRefused(`a ${r.table} row can't be read`); }
        const { lists, dropped } = left;
        for (let i = 0; i < dropped; i++) count(r.part, "skipped");
        if (dropped && lists === "{}") { leftOut.add(String(row[t.spec.pk[0]!])); continue; }
        row[t.spec.lists] = lists;
      }
      const own = t.spec.own?.(row) ?? [];
      const cols = Object.keys(row).filter((c) => t.columns.has(c) && !own.includes(c));
      if (cols.some((c) => !plain(row[c])) || t.spec.pk.some((c) => !cols.includes(c))) throw new BackupRefused(`a ${r.table} row can't be read`);
      const where = t.spec.pk.map((c) => `${ident(c)} = ?`).join(" AND "), key = t.spec.pk.map((c) => row[c]!);
      const current = db.prepare(`SELECT ${r.table === "endpoints" ? "api" : "1"} FROM ${ident(r.table)} WHERE ${where}`).get(...key) as { api?: string } | undefined;
      if (r.table === "endpoints" && current && current.api !== row.api && (current.api === "claude-console" || row.api === "claude-console")) {
        // An import without secrets retains the local key. Never pair it with another protocol or URL.
        throw new BackupEndpointConflict();
      }
      try {
        if (current) {
          // What only this server grants stays as it is here.
          const set = cols.filter((c) => !t.spec.pk.includes(c) && !(t.spec.force && c in t.spec.force));
          if (set.length) db.prepare(`UPDATE ${ident(r.table)} SET ${set.map((c) => `${ident(c)} = ?`).join(", ")} WHERE ${where}`).run(...set.map((c) => row[c]!), ...key);
        } else {
          if (t.spec.needs && (row[t.spec.needs] === undefined || row[t.spec.needs] === null || row[t.spec.needs] === "")) { count(r.part, "skipped"); continue; }
          db.prepare(`INSERT INTO ${ident(r.table)} (${cols.map(ident).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]!));
        }
      } catch (err) {
        const what = r.table === "endpoints" ? "endpoint" : r.table === "model_presets" ? "preset" : undefined;
        if (what && typeof row.name === "string" && (err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new BackupNameTaken(what, row.name);
        // A value the schema refuses, such as a kind it doesn't know.
        throw new BackupRefused(`a ${r.table} row doesn't fit: ${(err as { code?: string }).code ?? "refused"}`);
      }
      count(r.part, "imported");
    }
  });
  run();
  return counts;
}

/** How a sealed file's key is made: in its first line, in the clear. */
export interface BackupSeal { salt: string; nonce: string; argon2: Argon2Params }

/** The most a file may ask of Argon2: a crafted one can't hold the server's memory. */
const ARGON2_MAX: Argon2Params = { memoryCost: 256 * 1024, timeCost: 10, parallelism: 4 };

const derive = (passphrase: string, salt: Buffer, p: Argon2Params) => hashRaw(passphrase, { ...p, salt, outputLen: 32, algorithm: ARGON2ID });

/** What a new sealed file's first line carries. */
export function newSeal(argon2: Argon2Params = DEFAULT_ARGON2): BackupSeal {
  return { salt: randomBytes(16).toString("base64"), nonce: randomBytes(12).toString("base64"), argon2 };
}

/** `text` under the passphrase (Argon2id, AES-256-GCM), bound to the file's first line so neither can be swapped. Base64, the tag last. */
export async function sealText(text: string, passphrase: string, seal: BackupSeal, header: string): Promise<string> {
  const key = await derive(passphrase, Buffer.from(seal.salt, "base64"), seal.argon2);
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(seal.nonce, "base64"));
  cipher.setAAD(Buffer.from(header, "utf8"));
  const out = Buffer.concat([cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  key.fill(0);
  return out;
}

/** The text of a sealed file. Throws WrongPassword for another passphrase, and for a file whose first line or body was changed. */
export async function openText(data: string, passphrase: string, seal: BackupSeal, header: string): Promise<string> {
  const p = seal?.argon2;
  const whole = (n: unknown, max: number) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max;
  if (!p || !whole(p.memoryCost, ARGON2_MAX.memoryCost) || !whole(p.timeCost, ARGON2_MAX.timeCost) || !whole(p.parallelism, ARGON2_MAX.parallelism)) throw new BackupRefused("the file's seal can't be read");
  const salt = Buffer.from(String(seal.salt), "base64"), nonce = Buffer.from(String(seal.nonce), "base64"), bytes = Buffer.from(data, "base64");
  if (salt.length < 8 || nonce.length !== 12 || bytes.length < 16) throw new BackupRefused("the file's seal can't be read");
  const key = await derive(passphrase, salt, { memoryCost: p.memoryCost, timeCost: p.timeCost, parallelism: p.parallelism });
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(header, "utf8"));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    throw new WrongPassword();
  } finally {
    key.fill(0);
  }
}
