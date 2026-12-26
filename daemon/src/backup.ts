import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCb, gzip as gzipCb } from "node:zlib";
import {
  applySettings, BackupEndpointConflict, BackupNameTaken, BACKUP_PASSPHRASE_MIN, BackupRefused, exportSkills, forgetKiwixBooks, gatherSettings, importSkills, mullvadConfig, newSeal, openText, sealText,
  searxngThroughMullvad, SERVER_PARTS, SETTINGS_FORMAT, USER_PARTS, WrongPassword, zoneOf,
  type BackupPart, type BackupRecord, type ProfileChange, type User,
} from "@lyrica/core";
import type * as Api from "./api.ts";
import { HttpError } from "./http.ts";
import { BUILD, type Lyricad } from "./lyricad.ts";

// Settings backup and import (docs/daemon.md, "Settings backup"). A settings
// file is a Lyrica file of kind "settings": a user's own settings, or the server's. With secrets it is sealed
// under a passphrase typed at export; without, every key, token and sign-in is left out and it is plaintext.
// It is built and read in memory: nothing here writes the file, the passphrase or a secret to disk or a log.

/** The most a settings file may hold, packed and unpacked. */
export const SETTINGS_FILE_LIMIT = 24 * 1024 * 1024;
const UNPACKED_LIMIT = 96 * 1024 * 1024;
// On libuv's threadpool: a file at the limits takes about 0.13 s to unpack, which would hold every other request.
const gzip = promisify(gzipCb), gunzip = promisify(gunzipCb);

/** The parts of each file in the order the page lists them. A part with no table or key of core's is the daemon's own (an extra). */
const ORDER: Record<Api.SettingsScope, string[]> = {
  user: ["profile", "models", "endpoints", "threads", "sleep", "machines", "git", "mcp", "agents", "push", "skills"],
  server: ["name", "sleep", "endpoints", "identity", "search", "web"],
};
const SPECS: Record<Api.SettingsScope, BackupPart[]> = { user: USER_PARTS, server: SERVER_PARTS };

const services = (d: Lyricad) => d.services!;
const POOLS = ["general", "private"] as const;

/** Saves a user's profile; routines keep their wall times, so each one's next run moves to a new zone. */
export function saveProfile(d: Lyricad, user: User, change: ProfileChange): void {
  const s = services(d);
  const before = zoneOf(s.users.get(user.id)!.profile);
  const next = s.users.updateProfile(user, user, change);
  if (zoneOf(next) === before) return;
  for (const pool of POOLS) {
    try {
      const view = s.memory.openThreadView(user.id, pool);
      try { view.own.rezoneRoutines(zoneOf(next)); } finally { view.close(); }
    } catch (err) {
      // The zone is saved; a routine left on the old zone moves to the new one when it next fires.
      d.log(`moving routines to a new time zone failed: ${(err as Error).name}`);
    }
  }
}

/** What isn't a row of a database: the profile, skills and Codex's sign-in for a user; the agent's name, the persona and Web access for the server. */
function extras(d: Lyricad, user: User, scope: Api.SettingsScope, secrets: boolean): BackupRecord[] {
  const s = services(d), out: BackupRecord[] = [];
  if (scope === "user") {
    const p = s.users.get(user.id)!.profile;
    out.push({ t: "extra", part: "profile", name: "profile", value: { displayName: p.displayName, pronouns: p.pronouns, accent: p.accent ?? null, monogram: p.monogram ?? null, timeZone: p.timeZone ?? null } });
    const o = s.memory.openOwnerView(user.id);
    try {
      const skills = POOLS.flatMap((pool) => o[pool].skills.active());
      if (skills.length) out.push({ t: "extra", part: "skills", name: "skills", value: { markdown: exportSkills(skills).markdown, count: skills.length } });
    } finally { o.close(); }
    if (secrets && s.workspace.homeMounted(user.id)) {
      const auth = join(s.workspace.codexDir(user.id), "auth.json");
      if (existsSync(auth)) out.push({ t: "extra", part: "agents", name: "codex", secret: true, value: { auth: readFileSync(auth, "utf8") } });
    }
    return out;
  }
  out.push({ t: "extra", part: "name", name: "name", value: { name: d.name() } });
  for (const [path, text] of s.persona.files()) out.push({ t: "extra", part: "name", name: "persona", value: { path, text } });
  const web = s.web.stored();
  if (web.name || web.builtin) {
    out.push({ t: "extra", part: "web", name: "web", value: { name: web.name, ...(web.builtin ? { builtin: { ...web.builtin, credentials: secrets ? web.builtin.credentials : {} } } : {}) } });
  }
  return out;
}

function gather(d: Lyricad, user: User, scope: Api.SettingsScope, secrets: boolean): BackupRecord[] {
  let rows: BackupRecord[];
  if (scope === "server") rows = gatherSettings(d.keyring.self(), SERVER_PARTS, secrets);
  else {
    rows = gatherSettings(services(d).users.userDb(user.id), USER_PARTS, secrets);
  }
  const all = [...rows, ...extras(d, user, scope, secrets)];
  return ORDER[scope].flatMap((part) => all.filter((r) => r.part === part));
}

const isEndpoint = (r: BackupRecord) => r.t === "row" && r.table === "endpoints";
/** A part's size as the page says it: its endpoints, machines or accounts; one for a part that is only settings. */
function facts(records: BackupRecord[], scope: Api.SettingsScope): Pick<Api.SettingsFileHeader, "parts" | "endpoints" | "hosts"> {
  const hosts = records.filter((r) => isEndpoint(r) && (r as { row: { api?: unknown } }).row.api === "host").length;
  return { parts: ORDER[scope].filter((part) => records.some((r) => r.part === part)), endpoints: records.filter(isEndpoint).length - hosts, hosts };
}

/** What an export from here would hold: the page's checkboxes. */
export function settingsInfo(d: Lyricad, user: User, scope: Api.SettingsScope): Api.SettingsExportInfo {
  const parts = facts(gather(d, user, scope, true), scope).parts;
  // The server's identity is made the first time it is needed (a pairing, or an export that takes it), so it is always on offer.
  return { parts: scope === "server" ? ORDER.server.filter((p) => p === "identity" || parts.includes(p)) : parts };
}

/** The settings file, whole, for the browser to save. */
export async function settingsFile(d: Lyricad, user: User, scope: Api.SettingsScope, opts: Api.SettingsExport, at = new Date()): Promise<{ name: string; bytes: Buffer }> {
  const secrets = opts.secrets !== false;
  const passphrase = typeof opts.passphrase === "string" ? opts.passphrase : "";
  if (secrets && passphrase.length < BACKUP_PASSPHRASE_MIN) throw new HttpError(400, `The passphrase needs at least ${BACKUP_PASSPHRASE_MIN} characters.`);
  if (!Array.isArray(opts.parts) || opts.parts.some((p) => typeof p !== "string")) throw new HttpError(400, "parts lists the parts to export");
  if (scope === "server" && secrets && opts.parts.includes("identity")) services(d).models.ensureIdentity();
  const records = gather(d, user, scope, secrets).filter((r) => opts.parts.includes(r.part));
  if (!records.length) throw new HttpError(400, "Nothing to export.");
  const seal = secrets ? newSeal(d.opts.argon2) : undefined;
  const header: Api.SettingsFileHeader & { t: "lyrica" } = {
    t: "lyrica", format: SETTINGS_FORMAT, kind: "settings", scope, exportedAt: at.toISOString(), version: BUILD.version ?? "0", secrets, ...facts(records, scope), ...(seal ? { sealed: seal } : {}),
  };
  const first = JSON.stringify(header);
  const rows = records.map((r) => JSON.stringify(r));
  const lines = [first, ...(seal ? [JSON.stringify({ t: "sealed", data: await sealText(rows.join("\n"), passphrase, seal, first) })] : rows)];
  const text = `${lines.join("\n")}\n`;
  const end = JSON.stringify({ t: "end", lines: lines.length, sha256: createHash("sha256").update(text).digest("hex") });
  return { name: `lyrica-${scope === "server" ? "server" : "settings"}-${at.toISOString().slice(0, 10)}.lyrica`, bytes: await gzip(`${text}${end}\n`) };
}

const refused = (message: string) => new HttpError(400, message);

/** A file's first line and its records, checked: the count and SHA-256 of its last line, its kind, its version, whose it is, and its seal. */
async function read(file: Buffer, scope: Api.SettingsScope, passphrase: string | undefined): Promise<{ header: Api.SettingsFileHeader; records: BackupRecord[] }> {
  let text: string;
  try { text = (await gunzip(file, { maxOutputLength: UNPACKED_LIMIT })).toString("utf8"); } catch { throw refused("Not a Lyrica file."); }
  const cut = refused("File is cut off.");
  if (!text.endsWith("\n")) throw cut;
  const at = text.lastIndexOf("\n", text.length - 2);
  if (at < 0) throw cut;
  const before = text.slice(0, at + 1);
  const parse = <T>(line: string, bad: HttpError): T => { try { return JSON.parse(line) as T; } catch { throw bad; } };
  const end = parse<{ t?: string; lines?: number; sha256?: string }>(text.slice(at + 1), cut);
  const lines = before.slice(0, -1).split("\n");
  if (end?.t !== "end" || end.lines !== lines.length || end.sha256 !== createHash("sha256").update(before).digest("hex")) throw cut;
  const header = parse<Api.SettingsFileHeader & { t?: string }>(lines[0]!, refused("Not a Lyrica file."));
  if (!header || header.t !== "lyrica" || typeof header.format !== "number") throw refused("Not a Lyrica file.");
  if (header.kind !== "settings") throw refused("Thread or project file. Import from the thread list.");
  if (header.format > SETTINGS_FORMAT) throw refused("File from a newer release.");
  if (header.scope !== scope) {
    throw refused(header.scope === "server" ? "Server settings file. Imported by an administrator in Administration." : "User settings file. Import in Settings.");
  }
  let body = lines.slice(1);
  if (header.sealed) {
    const sealed = parse<{ t?: string; data?: string }>(lines[1] ?? "", cut);
    if (lines.length !== 2 || sealed?.t !== "sealed" || typeof sealed.data !== "string") throw cut;
    if (!passphrase) throw refused("Passphrase required for this file.");
    try {
      const opened = await openText(sealed.data, passphrase, header.sealed, lines[0]!);
      body = opened ? opened.split("\n") : [];
    } catch (err) {
      if (err instanceof WrongPassword) throw refused("Wrong passphrase for this file.");
      if (err instanceof BackupRefused) throw cut;
      throw err;
    }
  }
  const records = body.map((l) => parse<BackupRecord>(l, cut)).filter((r) => r && typeof r === "object" && typeof r.part === "string" && ORDER[scope].includes(r.part));
  return { header, records };
}

const running = new WeakMap<Lyricad, Set<string>>();

/**
 * Imports a settings file: the chosen parts, added to and replacing what is here by name, never deleting. Each
 * database's rows are saved together or not at all. The server's identity is restored only when `identity` asks.
 */
export async function importSettings(d: Lyricad, user: User, scope: Api.SettingsScope, input: Api.SettingsImport): Promise<Api.SettingsImported> {
  const s = services(d);
  if (typeof input.file !== "string" || !Array.isArray(input.parts)) throw refused("file is the settings file, and parts lists what to import");
  const file = Buffer.from(input.file, "base64");
  const { records: all } = await read(file, scope, typeof input.passphrase === "string" ? input.passphrase : undefined);
  const chosen = new Set(input.parts.filter((p) => ORDER[scope].includes(p) && (p !== "identity" || input.identity === true)));
  const records = all.filter((r) => chosen.has(r.part));
  const lock = `${scope}:${scope === "user" ? user.id : ""}`;
  const now = running.get(d) ?? new Set<string>();
  running.set(d, now);
  if (now.has(lock)) throw new HttpError(409, "An import is already running.");
  now.add(lock);
  try {
    let counts: ReturnType<typeof applySettings>;
    const apply = (db: Parameters<typeof applySettings>[0]) => {
      try { return applySettings(db, SPECS[scope], all, chosen); } catch (err) {
        if (err instanceof BackupEndpointConflict) throw refused("A Claude Console endpoint conflicts with another endpoint in this file. Rename the endpoint here before importing.");
        if (err instanceof BackupNameTaken) throw refused(`Another ${err.what} here has the name “${err.name}”. Rename it before importing. Nothing was imported.`);
        if (err instanceof BackupRefused) throw refused("The file has settings this release can't read. Nothing was imported.");
        throw err;
      }
    };
    if (scope === "server") counts = apply(d.keyring.self());
    else {
      counts = apply(s.users.userDb(user.id));
    }
    let skipped = [...counts.values()].reduce((n, c) => n + c.skipped, 0);
    const done = new Set([...counts].filter(([, c]) => c.imported).map(([part]) => part));
    for (const r of records) {
      if (r.t !== "extra") continue;
      const v = (r.value ?? {}) as Record<string, unknown>;
      try {
        if (scope === "user" && r.name === "profile") {
          saveProfile(d, user, { ...(typeof v.displayName === "string" ? { displayName: v.displayName } : {}), ...(v.pronouns ? { pronouns: v.pronouns } : {}), accent: v.accent ?? null, monogram: v.monogram ?? null, timeZone: v.timeZone ?? null } as ProfileChange);
        } else if (scope === "user" && r.name === "skills") {
          const o = s.memory.openOwnerView(user.id);
          try { importSkills({ general: o.general.skills, private: o.private.skills }, [String(v.markdown ?? "")]); } finally { o.close(); }
        } else if (scope === "user" && r.name === "codex") {
          if (typeof v.auth !== "string" || !s.workspace.homeMounted(user.id)) { skipped++; continue; }
          JSON.parse(v.auth);
          writeFileSync(join(s.workspace.codexDir(user.id), "auth.json"), v.auth, { mode: 0o600 });
        } else if (scope === "server" && r.name === "name") {
          d.setName(String(v.name ?? ""));
        } else if (scope === "server" && r.name === "persona") {
          s.persona.apply(user, String(v.path), String(v.text));
        } else if (scope === "server" && r.name === "web") {
          if (!s.web.restore(v as Parameters<typeof s.web.restore>[0])) { skipped++; continue; }
        } else continue;
        done.add(r.part);
      } catch {
        // One extra this server refuses (a persona file too long for its core, a time zone it doesn't know) doesn't undo the rest.
        skipped++;
      }
    }
    if (scope === "user") {
      s.models.reindex(user.id);
      s.sleep.forgetTimes(user.id);
      s.host.reloadUser(user.id);
    } else {
      if (chosen.has("search")) {
        const self = d.keyring.self();
        await d.setMullvad(mullvadConfig(self), searxngThroughMullvad(self)).catch(() => {});
        forgetKiwixBooks();
      }
      s.models.forgetHosts();
    }
    const imported = records.filter((r) => done.has(r.part));
    return { ...facts(imported, scope), skipped };
  } finally {
    now.delete(lock);
  }
}
