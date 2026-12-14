import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkReadable, FLOOR, Keyring, Memory, migrate, MigrationFailed, MIN_READER, openEncrypted, SCHEMA, schemaOf, SchemaTooNew, SchemaTooOld, STEPS, Users, WorkspaceSettings,
  type Db, type DbKind, type MigrationStep,
} from "../src/index.ts";
import { ARGON2, freshKeyring, KDF_ITER, profile } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function scratchDb(): Db {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-migrations-"));
  dirs.push(dir);
  return openEncrypted(join(dir, "x.db"), { raw: Buffer.alloc(32, 7) });
}

const tables = (db: Db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const rowCounts = (db: Db) => Object.fromEntries(tables(db).map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n]));

/** A few rows of what a database at that kind holds, by code: never real data. */
const SEED: Record<DbKind, (db: Db) => void> = {
  self: (db) => {
    db.prepare("INSERT INTO users (id, login, admin, profile, wrapped_key, created_at) VALUES ('u1', 'tester', 1, '{}', '{}', '2026-01-01')").run();
    db.prepare("INSERT INTO settings (key, value) VALUES ('sleep.time', '04:00')").run();
    db.prepare("INSERT INTO workspace_paths (user_id, pool, path) VALUES ('u1', 'general', '/srv/music')").run();
  },
  user: (db) => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run();
    db.prepare("INSERT INTO pinned_threads (pool, thread, pinned_at) VALUES ('general', 'web/a', '2026-01-01')").run();
    db.prepare("INSERT INTO child_threads (pool, thread, parent, started_at) VALUES ('general', 'web/b', 'web/a', '2026-01-01')").run();
  },
  pool: (db) => {
    db.prepare("INSERT INTO threads (id, interface, title, created_at) VALUES ('web/a', 'web', 'A test thread', '2026-01-01')").run();
  },
};

const KINDS: DbKind[] = ["self", "user", "pool"];

/**
 * A database as the release at the floor (2026-12-07) left it: the baseline, plus what that release still kept for
 * a rollback and later steps remove.
 */
function atFloor(kind: DbKind): Db {
  const db = scratchDb();
  migrate(db, kind, STEPS[kind].filter((s) => s.version <= FLOOR[kind]));
  if (kind === "self") db.exec("CREATE TABLE legacy_refs (endpoint TEXT NOT NULL, model TEXT NOT NULL, offering TEXT NOT NULL, PRIMARY KEY (endpoint, model))");
  if (kind === "user") {
    db.exec(`CREATE TABLE model_profiles (profile TEXT NOT NULL CHECK (profile IN ('cloud', 'local', 'custom')), task TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (profile, task));
      ALTER TABLE thread_choices ADD COLUMN profile TEXT;
      ALTER TABLE thread_choices ADD COLUMN voice_cloud INTEGER;
      ALTER TABLE thread_workspaces ADD COLUMN claude_code INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE thread_workspaces ADD COLUMN evidence TEXT NOT NULL DEFAULT 'auto';`);
  }
  return db;
}

describe("schema versions", () => {
  it("gives a new database of each kind this release's version and oldest reader, and checks it", () => {
    for (const kind of KINDS) {
      const db = scratchDb();
      expect(migrate(db, kind)).toEqual({ from: 0, to: SCHEMA[kind] });
      expect(schemaOf(db)).toEqual({ version: SCHEMA[kind], minReader: MIN_READER[kind] });
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      // Already current: nothing runs.
      expect(migrate(db, kind)).toEqual({ from: SCHEMA[kind], to: SCHEMA[kind] });
      db.close();
    }
  });

  it("migrates each database from the floor without losing rows", () => {
    for (const kind of KINDS) {
      const db = atFloor(kind);
      SEED[kind](db);
      const before = rowCounts(db);
      migrate(db, kind);
      const after = rowCounts(db);
      for (const [table, n] of Object.entries(before)) if (table in after) expect(after[table], `${kind}: ${table}`).toBe(n);
      expect(schemaOf(db)).toEqual({ version: SCHEMA[kind], minReader: MIN_READER[kind] });
      db.close();
    }
  });

  it("refuses a database a newer release contracted: SchemaTooNew, at unlock and for pools, never mistaken for a wrong passphrase", async () => {
    const db = scratchDb();
    migrate(db, "pool");
    db.prepare("UPDATE meta SET value = ? WHERE key = 'min_reader'").run(String(SCHEMA.pool + 1));
    expect(() => migrate(db, "pool")).toThrow(SchemaTooNew);
    expect(() => checkReadable(db, "pool")).toThrow(SchemaTooNew);
    db.close();

    const keyring = await freshKeyring();
    keyring.self().prepare("UPDATE meta SET value = ? WHERE key = 'min_reader'").run(String(SCHEMA.self + 1));
    await expect(keyring.unlockSelf("passphrase")).rejects.toBeInstanceOf(SchemaTooNew);
    await expect(keyring.unlockSelf("wrong")).rejects.toThrow("wrong password");
  });

  it("refuses a pool database a newer release contracted when a thread opens it", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const memory = new Memory(keyring, users);
    memory.openOwnerView(ada.id).close();
    const pool = openEncrypted(join(users.userDir(ada.id), "general.db"), { raw: keyring.subkey(ada.id, "pool:general") });
    pool.prepare("UPDATE meta SET value = ? WHERE key = 'min_reader'").run(String(SCHEMA.pool + 1));
    pool.close();
    expect(() => memory.openOwnerView(ada.id)).toThrow(SchemaTooNew);
  });

  it("opens a database a newer release only expanded, as it is", () => {
    const db = scratchDb();
    migrate(db, "user");
    db.exec("CREATE TABLE later (x TEXT)");
    db.pragma(`user_version = ${SCHEMA.user + 1}`);
    expect(migrate(db, "user")).toEqual({ from: SCHEMA.user + 1, to: SCHEMA.user + 1 });
    expect(tables(db)).toContain("later");
    db.close();
  });
});

describe("a migration that fails", () => {
  const base = STEPS.pool;
  const failing = (run: MigrationStep["run"]): MigrationStep[] => [...base, { version: SCHEMA.pool + 1, run }];

  it("halfway through leaves the database as it was", () => {
    const db = scratchDb();
    migrate(db, "pool");
    SEED.pool(db);
    const before = { schema: schemaOf(db), tables: tables(db), rows: rowCounts(db) };
    expect(() => migrate(db, "pool", failing((d) => {
      d.exec("ALTER TABLE threads ADD COLUMN later TEXT; CREATE TABLE later (x TEXT); DELETE FROM threads");
      throw new Error("stopped halfway");
    }))).toThrow("stopped halfway");
    expect({ schema: schemaOf(db), tables: tables(db), rows: rowCounts(db) }).toEqual(before);
    expect(db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'later'").get()).toBeUndefined();
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    db.close();
  });

  it("that breaks a foreign key is MigrationFailed and commits nothing", () => {
    const db = scratchDb();
    migrate(db, "pool");
    const before = schemaOf(db);
    expect(() => migrate(db, "pool", failing((d) => {
      d.exec("CREATE TABLE parent (id TEXT PRIMARY KEY); CREATE TABLE child (p TEXT REFERENCES parent (id)); INSERT INTO child VALUES ('nobody')");
    }))).toThrow(MigrationFailed);
    expect(schemaOf(db)).toEqual(before);
    expect(tables(db)).not.toContain("child");
    db.close();
  });
});

describe("databases from before the floor", () => {
  it("refuses one at an older schema, and one from before schema versions, as SchemaTooOld, changing nothing", () => {
    for (const kind of KINDS) {
      const db = scratchDb();
      migrate(db, kind);
      SEED[kind](db);
      db.pragma(`user_version = ${FLOOR[kind] - 1}`);
      expect(() => migrate(db, kind)).toThrow(SchemaTooOld);
      db.exec("DROP TABLE meta");
      const before = rowCounts(db);
      db.pragma("user_version = 0");
      expect(() => migrate(db, kind)).toThrow(SchemaTooOld);
      expect(rowCounts(db)).toEqual(before);
      db.close();
    }
  });

  it("stops unlock with SchemaTooOld, never mistaken for a wrong passphrase", async () => {
    const home = mkdtempSync(join(tmpdir(), "lyrica-migrations-"));
    dirs.push(home);
    const keyring = new Keyring(home, ARGON2, KDF_ITER);
    await keyring.initSelf("passphrase");
    keyring.self().pragma(`user_version = ${FLOOR.self - 1}`);
    await expect(keyring.unlockSelf("passphrase")).rejects.toBeInstanceOf(SchemaTooOld);
    await expect(keyring.unlockSelf("wrong")).rejects.toThrow("wrong password");
  });
});

describe("self step 5 (legacy model references go)", () => {
  it("drops legacy_refs, keeping users and settings", () => {
    const db = atFloor("self");
    SEED.self(db);
    migrate(db, "self");
    expect(tables(db)).not.toContain("legacy_refs");
    expect(db.prepare("SELECT value FROM settings WHERE key = 'sleep.time'").get()).toEqual({ value: "04:00" });
    expect(schemaOf(db).minReader).toBe(5);
    db.close();
  });
});

describe("user step 30 (what presets, per-server bypass and per-pool sleep replaced goes)", () => {
  it("drops the profile tables and columns and the old settings, keeping thread choices and switches", () => {
    const db = atFloor("user");
    db.prepare("INSERT INTO model_profiles (profile, task, entry) VALUES ('local', 'chat', '[]')").run();
    db.prepare("INSERT INTO thread_choices (thread, profile, preset, thinking, voice_cloud) VALUES ('web/a', 'cloud', 'builtin.cloud', 'high', 1)").run();
    db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode, claude_code, code) VALUES ('web/a', '[]', 'ask', 1, 1)").run();
    const set = db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
    for (const [k, v] of [["general_profile", "cloud"], ["presets.mixed", "x"], ["workspace.bypass.mcp", "1"], ["k", "v"]]) set.run(k, v);
    migrate(db, "user");
    expect(tables(db)).not.toContain("model_profiles");
    expect(db.prepare("SELECT * FROM thread_choices").all()).toEqual([{ thread: "web/a", preset: "builtin.cloud", thinking: "high", fallback: null, context: null }]);
    expect(db.prepare("SELECT code FROM thread_workspaces WHERE thread_id = 'web/a'").get()).toEqual({ code: 1 });
    expect(db.prepare("SELECT 1 FROM pragma_table_info('thread_workspaces') WHERE name = 'claude_code'").get()).toBeUndefined();
    expect(db.prepare("SELECT key, value FROM settings WHERE key IN ('general_profile', 'presets.mixed', 'workspace.bypass.mcp', 'k')").all()).toEqual([{ key: "k", value: "v" }]);
    expect(schemaOf(db).minReader).toBe(MIN_READER.user);
    db.close();
  });

  it("gives each pool without its own sleep setting the one the user set for both", () => {
    const db = atFloor("user");
    const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    for (const [k, v] of [["sleep.mode", "manual"], ["sleep.mode.private", "scheduled"], ["sleep.fallback", "off"]]) set.run(k, v);
    migrate(db, "user");
    expect(db.prepare("SELECT key, value FROM settings WHERE key LIKE 'sleep.%' ORDER BY key").all()).toEqual([
      { key: "sleep.fallback.general", value: "off" }, { key: "sleep.fallback.private", value: "off" },
      { key: "sleep.mode.general", value: "manual" }, { key: "sleep.mode.private", value: "scheduled" },
    ]);
    db.close();
  });
});

describe("user step 31 (the evidence judge goes)", () => {
  it("drops a thread's setting and each project's value, keeping the thread's other switches and settings", () => {
    const db = atFloor("user");
    db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode, code, evidence) VALUES ('web/a', '[]', 'ask', 1, 'on')").run();
    const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    for (const [k, v] of [["project.evidence.general/web/p", "auto"], ["project.code.general/web/p", "1"]]) set.run(k, v);
    migrate(db, "user");
    expect(db.prepare("SELECT 1 FROM pragma_table_info('thread_workspaces') WHERE name = 'evidence'").get()).toBeUndefined();
    expect(db.prepare("SELECT code, mode FROM thread_workspaces WHERE thread_id = 'web/a'").get()).toEqual({ code: 1, mode: "ask" });
    expect(db.prepare("SELECT key FROM settings WHERE key LIKE 'project.%'").all()).toEqual([{ key: "project.code.general/web/p" }]);
    expect(schemaOf(db).minReader).toBe(31);
    db.close();
  });
});

describe("project checks and setup", () => {
  it("refuses checks that aren't one short line each, or too many", () => {
    const db = scratchDb();
    migrate(db, "user");
    const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
    expect(() => settings.setChecks("general", "web/p", ["npm test\nrm -rf /"])).toThrow(/one line/);
    expect(() => settings.setChecks("general", "web/p", ["x".repeat(301)])).toThrow(/300 characters/);
    expect(() => settings.setChecks("general", "web/p", Array.from({ length: 9 }, (_, i) => `check ${i}`))).toThrow(/at most 8/);
    expect(() => settings.setChecks("general", "web/p", "npm test")).toThrow(/list/);
    db.close();
  });
  it("keeps one short line, and clears it when empty", () => {
    const db = scratchDb();
    migrate(db, "user");
    const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
    settings.setChecks("general", "web/p", ["npm test"]);
    expect(settings.setSetup("general", "web/p", "  make deps ")).toBe("make deps");
    expect([settings.setup("general", "web/p"), settings.checks("general", "web/p")]).toEqual(["make deps", ["npm test"]]);
    expect(() => settings.setSetup("general", "web/p", "make\nrm -rf /")).toThrow(/one line/);
    expect(() => settings.setSetup("general", "web/p", "x".repeat(301))).toThrow(/300 characters/);
    expect(settings.setSetup("general", "web/p", " ")).toBeUndefined();
    expect(settings.setup("general", "web/p")).toBeUndefined();
    db.close();
  });});
