import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactLibrary, checkReadable, Keyring, Memory, migrate, MigrationFailed, MIN_READER, openEncrypted, SCHEMA, schemaOf, SchemaTooNew, SkillLibrary, STEPS, Users, WorkspaceSettings,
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

  it("builds each database at every released schema, migrates it without losing rows, and the release before still opens it after an expand", () => {
    for (const kind of KINDS) {
      for (let v = 1; v <= SCHEMA[kind]; v++) {
        const db = scratchDb();
        migrate(db, kind, {}, STEPS[kind].filter((s) => s.version <= v));
        SEED[kind](db);
        const before = rowCounts(db);
        migrate(db, kind);
        const after = rowCounts(db);
        for (const [table, n] of Object.entries(before)) expect(after[table], `${kind} v${v} → ${SCHEMA[kind]}: ${table}`).toBe(n + (kind === "user" && v < 5 && table === "settings" ? 1 : 0));
        const previous = STEPS[kind].filter((s) => s.version < SCHEMA[kind]);
        const current = STEPS[kind].find((s) => s.version === SCHEMA[kind])!;
        if (previous.length && !current.contract) expect(() => checkReadable(db, kind, previous)).not.toThrow();
        db.close();
      }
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

describe("user step 3 (MCP servers)", () => {
  it("gives every thread from each released schema an empty list of servers, and the release before still opens it", () => {
    for (let v = 1; v < 3; v++) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode) VALUES ('web/a', '[]', 'auto')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT mcp_servers FROM thread_workspaces WHERE thread_id = 'web/a'").get()).toEqual({ mcp_servers: "[]" });
      expect(new WorkspaceSettings(db, () => ({ general: [], private: [] })).thread("web/a").mcpServers).toEqual([]);
      expect(tables(db)).toContain("mcp_servers");
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 3))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 21 (local MCP servers)", () => {
  it("gives every remote server from each released schema an empty command and environment, and the release before still opens it", () => {
    for (let v = 3; v < 21; v++) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO mcp_servers (name, url, token, pool) VALUES ('house', 'http://127.0.0.1:8123/mcp', 't', 'private')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT command, env FROM mcp_servers WHERE name = 'house'").get()).toEqual({ command: "[]", env: "{}" });
      expect(new WorkspaceSettings(db, () => ({ general: [], private: [] })).mcpServer("house")).toMatchObject({ url: "http://127.0.0.1:8123/mcp", token: "t", command: [], env: {} });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 21))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 22 (MCP call budgets)", () => {
  it("gives every server from each released schema no limit and an empty call log, and the release before still opens it", () => {
    for (let v = 3; v < 22; v++) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO mcp_servers (name, url, token, pool) VALUES ('house', 'http://127.0.0.1:8123/mcp', 't', 'private')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT daily_limit, minute_limit FROM mcp_servers WHERE name = 'house'").get()).toEqual({ daily_limit: null, minute_limit: null });
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.mcpServer("house")).toMatchObject({ dailyLimit: null, minuteLimit: null, callsToday: 0 });
      expect(settings.mcpCallRefused("house")).toBeUndefined();
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 22))).not.toThrow();
      db.close();
    }
  });
});


describe("user step 23 (an image call's sampling)", () => {
  it("adds the nullable sampling columns to every released user schema, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v < 23)) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind) VALUES ('2026-01-01', 'general', 't', 'image.create', 'o', 'Art', 'host', 'local')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT sampling_ms, steps, images, pixels FROM model_calls").get()).toEqual({ sampling_ms: null, steps: null, images: null, pixels: null });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 23))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 24 (an upscale that took a clip)", () => {
  it("adds the nullable clip column to every released user schema, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v < 24)) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind) VALUES ('2026-01-01', 'general', 't', 'image.upscale', 'o', 'Upscaler', 'host', 'local')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT clip FROM model_calls").get()).toEqual({ clip: null });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 24))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 25 (held approvals)", () => {
  it("adds the nullable held column to every released user schema, keeping each thread's allowed commands, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v < 25)) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode, allowed) VALUES ('t', '[]', 'ask', '[{\"machine\":\"sandbox\",\"command\":\"rm -r x\"}]')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT held, allowed FROM thread_workspaces").get()).toEqual({ held: null, allowed: '[{"machine":"sandbox","command":"rm -r x"}]' });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 25))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 26 (NixOS machines)", () => {
  it("adds machines.nixos to every released user schema, keeping machines, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v < 26)) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= v);
      migrate(db, "user", {}, previous);
      // Step 1 builds today's table, so the column a released schema lacked is taken out first.
      db.exec("ALTER TABLE machines DROP COLUMN nixos");
      db.prepare("INSERT INTO machines (name, host, port, username, private_key) VALUES ('box', 'box.lan', 22, 'lyrica', 'k')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT name, nixos FROM machines").get(), `v${v}`).toEqual({ name: "box", nixos: 0 });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 26))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 27 (per-server MCP bypass)", () => {
  it("adds mcp_servers.bypass to every released user schema, on for each server where Allow MCP bypass was on, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v >= 3 && v < 27)) for (const was of [false, true]) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO mcp_servers (name, url, pool) VALUES ('house', 'https://mcp.example.com/mcp', 'general')").run();
      if (was) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('workspace.bypass.mcp', '1')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT bypass FROM mcp_servers").get(), `v${v}`).toEqual({ bypass: was ? 1 : 0 });
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 27))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 28 (private persona drafts)", () => {
  it("marks every draft a released user schema holds as private, new ones general by default, and the release before still opens it", () => {
    for (const v of STEPS.user.map((s) => s.version).filter((v) => v < 28)) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter((s) => s.version <= v));
      db.prepare("INSERT INTO persona_drafts (path, text, original, reason, author, base, created_at) VALUES ('SOUL.md', 'x', 'x', 'y', 'sleep', 0, '2026-01-01')").run();
      migrate(db, "user");
      db.prepare("INSERT INTO persona_drafts (path, text, original, reason, author, base, created_at) VALUES ('SOUL.md', 'z', 'z', 'y', 'sleep', 0, '2026-01-02')").run();
      expect((db.prepare("SELECT private FROM persona_drafts ORDER BY id").all() as { private: number }[]).map((r) => r.private), `v${v}`).toEqual([1, 0]);
      expect(() => checkReadable(db, "user", STEPS.user.filter((s) => s.version < 28))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 5 (portrait-photo cloud choice)", () => {
  it("expands every released user schema with Ask once a day and preserves an existing choice", () => {
    for (let v = 1; v < 5; v++) for (const policy of [undefined, "never", "always"]) {
      const db = scratchDb();
      migrate(db, "user", {}, STEPS.user.filter(s => s.version <= v));
      SEED.user(db);
      if (policy) db.prepare("INSERT INTO settings (key, value) VALUES ('images.photos.cloud', ?)").run(policy);
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.photoCloudPolicy()).toBe(policy ?? "ask");
      expect(settings.photoCloudApproved("2026-10-12")).toBe(false);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'k'").get()).toEqual({ value: "v" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", STEPS.user.filter(s => s.version <= v))).not.toThrow();
      db.close();
    }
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
    expect(() => migrate(db, "pool", {}, failing((d) => {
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
    expect(() => migrate(db, "pool", {}, failing((d) => {
      d.exec("CREATE TABLE parent (id TEXT PRIMARY KEY); CREATE TABLE child (p TEXT REFERENCES parent (id)); INSERT INTO child VALUES ('nobody')");
    }))).toThrow(MigrationFailed);
    expect(schemaOf(db)).toEqual(before);
    expect(tables(db)).not.toContain("child");
    db.close();
  });
});

describe("pre-release databases", () => {
  it("come up to the first release's schema in place, keeping what they held", async () => {
    const home = mkdtempSync(join(tmpdir(), "lyrica-migrations-"));
    dirs.push(home);
    const keyring = new Keyring(home, ARGON2, KDF_ITER);
    await keyring.initSelf("passphrase");
    const self = keyring.self();
    self.exec("DROP TABLE meta; PRAGMA user_version = 0");
    self.prepare("INSERT INTO settings (key, value) VALUES ('sleep.time', '05:30')").run();
    await keyring.unlockSelf("passphrase");
    expect(schemaOf(keyring.self())).toEqual({ version: SCHEMA.self, minReader: MIN_READER.self });
    expect(keyring.self().prepare("SELECT value FROM settings WHERE key = 'sleep.time'").get()).toEqual({ value: "05:30" });
  });
});


describe("pool step 6 (routines)", () => {
  it("expands every released pool schema and keeps the previous readers and thread data", () => {
    for (let version = 1; version < 6; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter(s => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      expect((db.prepare("PRAGMA table_info(routines)").all() as { name: string }[]).map(r => r.name)).toEqual(["id", "thread", "schedule", "note", "new_thread", "paused", "next_at", "last_at", "created_at", "title", "description"]);
      db.prepare("INSERT INTO routines (thread, schedule, note, next_at, created_at) VALUES ('web/a', '{}', 'A synthetic note.', '2026-01-02', '2026-01-01')").run();
      expect(db.prepare("SELECT new_thread, paused, last_at FROM routines").get()).toEqual({ new_thread: 0, paused: 0, last_at: null });
      db.prepare("DELETE FROM threads WHERE id = 'web/a'").run();
      expect(db.prepare("SELECT * FROM routines").all()).toEqual([]);
      db.close();
    }
  });
});

describe("pool step 15 (routine metadata)", () => {
  it("expands every released pool schema with absent labels, preserving execution state and earlier readers", () => {
    for (let version = 1; version < 15; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      const insert = () => db.prepare("INSERT INTO routines (thread, schedule, note, new_thread, paused, next_at, last_at, created_at) VALUES ('web/a', ?, 'Synthetic instructions.', 1, 1, '2026-01-03', '2026-01-02', '2026-01-01')")
        .run(JSON.stringify({ kind: "daily", time: "08:00" }));
      if (version >= 6) insert();
      const before = version >= 6 ? db.prepare("SELECT * FROM routines").get() as Record<string, unknown> : undefined;
      const minReader = schemaOf(db).minReader;
      migrate(db, "pool");
      expect(schemaOf(db), `v${version}`).toEqual({ version: SCHEMA.pool, minReader });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      const columns = db.prepare("SELECT name, \"notnull\", dflt_value FROM pragma_table_info('routines') WHERE name IN ('title', 'description') ORDER BY cid").all();
      expect(columns).toEqual([{ name: "title", notnull: 0, dflt_value: null }, { name: "description", notnull: 0, dflt_value: null }]);
      if (before) expect(db.prepare("SELECT * FROM routines").get()).toEqual({ ...before, title: null, description: null });
      // A previous writer can still insert routines without knowing the new columns.
      insert();
      expect(db.prepare("SELECT title, description FROM routines").all()).toEqual(Array.from({ length: before ? 2 : 1 }, () => ({ title: null, description: null })));
      db.close();
    }
  });
});

describe("pool step 7 (watches)", () => {
  it("expands every released pool schema with an empty watch table, keeps the previous readers and thread data, and removes a watch with its thread", () => {
    for (let version = 1; version < 7; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter(s => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      expect((db.prepare("PRAGMA table_info(watches)").all() as { name: string }[]).map(r => r.name)).toEqual(
        ["id", "thread", "repo", "kind", "host", "account", "number", "head", "head_since", "notified_heads", "seen_reviews", "webhook_at", "created_at"]);
      db.prepare("INSERT INTO watches (thread, repo, kind, host, account, number, head_since, created_at) VALUES ('web/a', 'ada/lyrica', 'forgejo', 'forge.lan', 'forge', 12, '2026-01-02', '2026-01-01')").run();
      expect(db.prepare("SELECT head, notified_heads, seen_reviews, webhook_at FROM watches").get()).toEqual({ head: null, notified_heads: "[]", seen_reviews: "[]", webhook_at: null });
      db.prepare("DELETE FROM threads WHERE id = 'web/a'").run();
      expect(db.prepare("SELECT * FROM watches").all()).toEqual([]);
      db.close();
    }
  });
});

describe("user step 6 (project command rules)", () => {
  it("expands every released schema and preserves project settings and old readers", () => {
    for (let version = 1; version < 6; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter(s => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO project_settings (pool, thread, paused, thinking) VALUES ('general', 'web/project', 1, 'high')").run();
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.commandRules("general", "web/project")).toEqual([]);
      settings.addCommandRule("general", "web/project", { prefix: "npm test", decision: "ask" });
      settings.addCommandRule("general", "web/project", { prefix: "npm test", decision: "allow" });
      expect(settings.commandRules("general", "web/project")).toEqual([{ prefix: "npm test", decision: "allow" }]);
      expect(settings.commandRules("private", "web/project")).toEqual([]);
      expect(db.prepare("SELECT paused, thinking FROM project_settings").get()).toEqual({ paused: 1, thinking: "high" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("user step 8 (model presets)", () => {
  /** The legacy profiles and a thread's choice of each, as an old release wrote them. */
  const seedProfiles = (db: Db) => {
    const list = (offering: string) => JSON.stringify([{ offeringId: offering }]);
    const put = db.prepare("INSERT INTO model_profiles (profile, task, entry) VALUES (?, ?, ?)");
    put.run("local", "chat", list("off-local"));
    put.run("cloud", "chat", list("off-cloud"));
    put.run("custom", "chat", list("off-custom"));
    put.run("custom", "title", JSON.stringify({ same: "subagent.cheap" }));
    db.prepare("INSERT INTO settings (key, value) VALUES ('general_profile', 'custom')").run();
    db.prepare("INSERT INTO thread_choices (thread, profile) VALUES ('web/cloud', 'cloud'), ('web/custom', 'custom'), ('web/local', 'local')").run();
  };

  it("turns each released schema's profiles into presets, keeps the legacy tables for a rollback, and the release before still opens it", () => {
    for (let version = 1; version < 8; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      seedProfiles(db);
      migrate(db, "user");

      const preset = (id: string) => db.prepare("SELECT name, scope, builtin, entries FROM model_presets WHERE id = ?").get(id) as { name: string; scope: string; builtin: string | null; entries: string };
      expect(preset("builtin.local")).toEqual({ name: "Local", scope: "private", builtin: "local", entries: JSON.stringify({ chat: [{ offeringId: "off-local" }] }) });
      expect(preset("builtin.cloud")).toEqual({ name: "Cloud", scope: "general", builtin: "cloud", entries: JSON.stringify({ chat: [{ offeringId: "off-cloud" }] }) });
      const mixed = db.prepare("SELECT id, name, scope, builtin, entries FROM model_presets WHERE builtin IS NULL").get() as { id: string; name: string; scope: string; builtin: null; entries: string };
      expect(mixed).toEqual({ id: mixed.id, name: "Mixed", scope: "general", builtin: null, entries: JSON.stringify({ chat: [{ offeringId: "off-custom" }], title: { same: "subagent.cheap" } }) });
      // The Private column follows Local; the General column follows the old default (custom → Mixed).
      expect(db.prepare("SELECT preset FROM model_columns WHERE column = 'private'").get()).toEqual({ preset: "builtin.local" });
      expect(db.prepare("SELECT preset FROM model_columns WHERE column = 'general'").get()).toEqual({ preset: mixed.id });
      // A thread's cloud/custom choice became the matching preset; local follows its column again.
      expect(db.prepare("SELECT preset FROM thread_choices WHERE thread = 'web/cloud'").get()).toEqual({ preset: "builtin.cloud" });
      expect(db.prepare("SELECT preset FROM thread_choices WHERE thread = 'web/custom'").get()).toEqual({ preset: mixed.id });
      expect(db.prepare("SELECT preset FROM thread_choices WHERE thread = 'web/local'").get()).toEqual({ preset: null });
      // The legacy tables and settings stay, so a rollback keeps the user's choices.
      expect(db.prepare("SELECT count(*) AS n FROM model_profiles").get()).toEqual({ n: 4 });
      expect(db.prepare("SELECT value FROM settings WHERE key = 'general_profile'").get()).toEqual({ value: "custom" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: 1 });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });

  it("without a custom profile, the General column follows Cloud and no Mixed preset is made", () => {
    const db = scratchDb();
    migrate(db, "user", {}, STEPS.user.filter((s) => s.version < 8));
    db.prepare("INSERT INTO model_profiles (profile, task, entry) VALUES ('local', 'chat', ?)").run(JSON.stringify([{ offeringId: "off-local" }]));
    migrate(db, "user");
    expect(db.prepare("SELECT preset FROM model_columns WHERE column = 'general'").get()).toEqual({ preset: "builtin.cloud" });
    expect(db.prepare("SELECT count(*) AS n FROM model_presets WHERE builtin IS NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM settings WHERE key = 'presets.mixed'").get()).toEqual({ n: 0 });
    db.close();
  });
});


describe("user step 9 (project welcome drafts)", () => {
  it("expands every released user schema, retaining project settings and previous readers", () => {
    for (let v = 0; v < 9; v++) {
      const db = scratchDb();
      if (v) {
        migrate(db, "user", {}, STEPS.user.filter(s => s.version <= v));
        db.prepare("INSERT INTO project_settings (pool, thread, paused, model, thinking) VALUES ('private', 'web/project', 1, NULL, 'off')").run();
      }
      if (v >= 6) db.prepare("UPDATE project_settings SET command_rules = ?").run(JSON.stringify([{ prefix: "npm test", decision: "ask" }]));
      if (v >= 8) db.prepare("INSERT INTO thread_choices (thread, preset) VALUES ('web/project', 'builtin.local')").run();
      migrate(db, "user");
      if (v >= 6) expect(db.prepare("SELECT command_rules FROM project_settings").get()).toEqual({ command_rules: JSON.stringify([{ prefix: "npm test", decision: "ask" }]) });
      if (v >= 8) expect(db.prepare("SELECT preset FROM thread_choices WHERE thread = 'web/project'").get()).toEqual({ preset: "builtin.local" });
      if (!v) db.prepare("INSERT INTO project_settings (pool, thread, paused) VALUES ('private', 'web/project', 1)").run();
      expect(db.prepare("SELECT paused, draft_goal, draft_instructions FROM project_settings").get()).toEqual({ paused: 1, draft_goal: null, draft_instructions: null });
      db.prepare("UPDATE project_settings SET draft_goal = ?, draft_instructions = ?").run("Grow herbs", "Keep a planting diary");
      migrate(db, "user");
      expect(db.prepare("SELECT draft_goal, draft_instructions FROM project_settings").get()).toEqual({ draft_goal: "Grow herbs", draft_instructions: "Keep a planting diary" });
      expect(() => checkReadable(db, "user", STEPS.user.filter(s => s.version <= 8))).not.toThrow();
      db.close();
    }
  });
});

describe("user step 10 (spend share)", () => {
  it("preserves every released user schema and adds nullable read counts and empty totals", () => {
    for (let version = 1; version < 10; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter(s => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind, prompt_tokens, output_tokens) VALUES ('2026-01-01', 'general', 'web/a', 'chat', 'old', 'Old', 'test', 'local', 12, 3)").run();
      migrate(db, "user");
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      expect(db.prepare("SELECT read_tokens, prompt_tokens, output_tokens FROM model_calls").get()).toEqual({ read_tokens: null, prompt_tokens: 12, output_tokens: 3 });
      expect(db.prepare("SELECT * FROM call_totals").all()).toEqual([]);
      db.close();
    }
  });
});


describe("user step 11 (push delivery IDs)", () => {
  it("expands every released user schema without changing old rows or reader compatibility", () => {
    for (let version = 1; version < 11; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter(s => s.version <= version);
      migrate(db, "user", {}, previous);
      SEED.user(db);
      migrate(db, "user");
      expect(db.prepare("SELECT * FROM push_sent").all()).toEqual([]);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'k'").get()).toEqual({ value: "v" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });

  it("keeps existing delivery records when the additive step runs again", () => {
    const db = scratchDb();
    migrate(db, "user", {}, STEPS.user.filter(s => s.version < 11));
    // An older-schema fixture can retain this independent, newer table.
    STEPS.user.find(s => s.version === 11)!.run(db, {});
    db.prepare("INSERT INTO push_sent (id, at) VALUES ('question:test', 123)").run();
    migrate(db, "user");
    expect(db.prepare("SELECT * FROM push_sent").all()).toEqual([{ id: "question:test", at: 123 }]);
    expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
    expect(() => checkReadable(db, "user", STEPS.user.filter(s => s.version < 11))).not.toThrow();
    db.close();
  });
});

describe("pool step 8 (question pointers)", () => {
  it("expands every released pool schema, keeps old readers and stores no question text", () => {
    for (let version = 1; version < 8; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter(s => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect((db.prepare("PRAGMA table_info(questions)").all() as { name: string }[]).map(r => r.name)).toEqual(["thread", "n", "asked", "closed", "answer"]);
      db.prepare("INSERT INTO questions (thread, n, asked) VALUES ('web/a', 3, '2026-01-01')").run();
      expect(() => db.prepare("INSERT INTO questions (thread, n, asked) VALUES ('web/a', 4, '2026-01-01')").run()).toThrow();
      db.prepare("DELETE FROM threads WHERE id = 'web/a'").run();
      expect(db.prepare("SELECT * FROM questions").all()).toEqual([]);
      db.close();
    }
  });
});

describe("self step 3 and user step 12 (endpoints.paused_at)", () => {
  it("adds paused_at to an endpoints table that passed step 1 before step 1 added it, keeping its rows", () => {
    for (const [kind, step] of [["self", 3], ["user", 12]] as const) {
      for (let version = 1; version < step; version++) {
        const db = scratchDb();
        const previous = STEPS[kind].filter((s) => s.version <= version);
        migrate(db, kind, {}, previous);
        // What step 1 made before it added paused_at.
        db.exec("ALTER TABLE endpoints DROP COLUMN paused_at");
        db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, created_at) VALUES ('e1', 'lan', 'local', 'openai-compatible', 'http://10.0.0.5:1234', '2026-01-01')").run();
        migrate(db, kind);
        expect(db.prepare("SELECT name, base_url, paused_at FROM endpoints").all(), `${kind} v${version}`).toEqual([{ name: "lan", base_url: "http://10.0.0.5:1234", paused_at: null }]);
        expect(schemaOf(db)).toEqual({ version: SCHEMA[kind], minReader: MIN_READER[kind] });
        expect(() => checkReadable(db, kind, previous)).not.toThrow();
        db.close();
      }
    }
  });
});

describe("user step 13 (a thread's context limit)", () => {
  it("adds thread_choices.context to every released user schema, keeping its rows and old readers", () => {
    for (let version = 1; version < 13; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      // What older schemas made before thread_choices had the column.
      if ((db.prepare("PRAGMA table_info(thread_choices)").all() as { name: string }[]).some((c) => c.name === "context")) db.exec("ALTER TABLE thread_choices DROP COLUMN context");
      db.prepare("INSERT INTO thread_choices (thread, thinking) VALUES ('web/a', 'high')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT thinking, context FROM thread_choices").all(), `v${version}`).toEqual([{ thinking: "high", context: null }]);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});



describe("code mode migrations", () => {
  it("user step 14 expands every released schema with code off and keeps earlier readers", () => {
    for (let version = 1; version < 14; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter(s => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode) VALUES ('web/a', '[]', 'ask')").run();
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.thread("web/a")).toMatchObject({ code: false, mode: "ask" });
      settings.setThread("web/a", "general", { code: true });
      expect(settings.thread("web/a")).toMatchObject({ code: true, mode: "ask" });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      expect(tables(db)).not.toContain("code_tasks");
      expect(schemaOf(db).minReader).toBe(1);
      db.close();
    }
  });

  it("user step 20 expands every released schema with the evidence judge on Automatic and keeps earlier readers", () => {
    for (let version = 1; version < 20; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode) VALUES ('web/a', '[]', 'ask')").run();
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.thread("web/a"), `v${version}`).toMatchObject({ evidence: "auto", mode: "ask" });
      settings.setThread("web/a", "general", { evidence: "off" });
      expect(settings.thread("web/a")).toMatchObject({ evidence: "off", mode: "ask" });
      // A child copies it and changes it on its own.
      settings.inheritSettings("web/a", "web/b", "general");
      expect(settings.thread("web/b")).toMatchObject({ evidence: "off", parent: "web/a" });
      settings.setThread("web/b", "general", { evidence: "on" });
      expect([settings.thread("web/a").evidence, settings.thread("web/b").evidence]).toEqual(["off", "on"]);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });

  it("pool step 9 expands every released schema with code tasks, preserves readers and cascades deletion", () => {
    for (let version = 1; version < 9; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter(s => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(db.prepare("SELECT * FROM code_tasks").all()).toEqual([]);
      db.prepare("INSERT INTO code_tasks (thread, task, done, at) VALUES ('web/a', 'Fix fixture', 'Read checks', '2026-10-19')").run();
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(schemaOf(db).minReader).toBe(1);
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      db.prepare("DELETE FROM threads WHERE id = 'web/a'").run();
      expect(db.prepare("SELECT * FROM code_tasks").all()).toEqual([]);
      db.close();
    }
  });
});

describe("user step 15 (which thread wrote a file)", () => {
  it("adds file_origins to every released user schema, keeping earlier readers", () => {
    for (let version = 1; version < 15; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO thread_workspaces (thread_id, grants, mode) VALUES ('web/a', '[]', 'ask')").run();
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      settings.recordOrigins("web/a", ["site/index.html"], "web/b");
      expect(Object.fromEntries(settings.origins("web/a", ["site/index.html"])), `v${version}`).toEqual({ "site/index.html": "web/b" });
      expect(settings.thread("web/a").mode).toBe("ask");
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("user step 16 (project checks)", () => {
  it("adds project_settings.checks to every released user schema, keeping command rules and earlier readers", () => {
    for (let version = 1; version < 16; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      const rules = version >= 6;
      if (rules) db.prepare("INSERT INTO project_settings (pool, thread, command_rules) VALUES ('general', 'web/p', ?)").run(JSON.stringify([{ prefix: "npm test", decision: "allow" }]));
      migrate(db, "user");
      const settings = new WorkspaceSettings(db, () => ({ general: [], private: [] }));
      expect(settings.checks("general", "web/p"), `v${version}`).toEqual([]);
      settings.setChecks("general", "web/p", ["npm run typecheck", " ", "npm test"]);
      expect(settings.checks("general", "web/p")).toEqual(["npm run typecheck", "npm test"]);
      if (rules) expect(settings.commandRules("general", "web/p")).toEqual([{ prefix: "npm test", decision: "allow" }]);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });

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
});

describe("user step 17 (input and output in folded totals)", () => {
  it("adds call_totals input and output to every released user schema, keeping folded totals and earlier readers", () => {
    for (let version = 1; version < 17; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      const totals = version >= 10;
      if (totals) db.prepare("INSERT INTO call_totals (pool, thread, label, kind, tokens, gpu_ms, calls) VALUES ('general', 'web/a', 'Local', 'local', 120, 30, 2)").run();
      migrate(db, "user");
      if (totals) expect(db.prepare("SELECT tokens, input_tokens, output_tokens, calls FROM call_totals").get(), `v${version}`).toEqual({ tokens: 120, input_tokens: 0, output_tokens: 0, calls: 2 });
      expect(db.prepare("SELECT name FROM pragma_table_info('call_totals') WHERE name IN ('input_tokens', 'output_tokens')").all()).toHaveLength(2);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("user step 18 (machines on the user's own account)", () => {
  it("adds machines.as_user to every released user schema, keeping machines and earlier readers", () => {
    for (let version = 1; version < 18; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      // Step 1 builds today's table, so the column a released schema lacked is taken out first.
      db.exec("ALTER TABLE machines DROP COLUMN as_user");
      db.prepare("INSERT INTO machines (name, host, port, username, private_key) VALUES ('box', 'box.lan', 22, 'lyrica', 'k')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT name, username, as_user FROM machines").get(), `v${version}`).toEqual({ name: "box", username: "lyrica", as_user: 0 });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("user step 19 (a project's setup command)", () => {
  it("adds project_settings.setup to every released user schema, keeping project settings and earlier readers", () => {
    for (let version = 1; version < 19; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT INTO project_settings (pool, thread, paused) VALUES ('general', 'web/p', 1)").run();
      migrate(db, "user");
      expect(db.prepare("SELECT paused, setup FROM project_settings").get(), `v${version}`).toEqual({ paused: 1, setup: null });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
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
  });
});

describe("pool step 10 (skills)", () => {
  it("adds the skills table to every released pool schema, keeping earlier readers and thread data", () => {
    for (let version = 1; version < 10; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      const skills = new SkillLibrary(db, "general");
      skills.put({ name: "render-check", description: "Before saying a scene works.", body: "Take a screenshot." });
      expect(skills.active().map((s) => s.name), `v${version}`).toEqual(["render-check"]);
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("pool step 11 (wake-up sources)", () => {
  it("marks no existing wake-up as a CI wake, from every released pool schema with wake-ups, keeping earlier readers", () => {
    for (let version = 4; version < 11; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      db.prepare("INSERT INTO wakeups (thread, due_at, note, set_at) VALUES ('web/a', '2026-01-02', 'Check the build.', '2026-01-01')").run();
      migrate(db, "pool");
      expect(db.prepare("SELECT note, source FROM wakeups").all(), `v${version}`).toEqual([{ note: "Check the build.", source: null }]);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("pool step 13 (renames)", () => {
  it("expands every released pool schema with an empty renames table, keeps the previous readers, and drops a rename with its thread", () => {
    for (let version = 1; version < 13; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      db.pragma("foreign_keys = ON");
      db.prepare("INSERT INTO renames (thread, swaps, at) VALUES ('web/a', '[]', '2026-01-01'), (NULL, '[]', '2026-01-01')").run();
      db.prepare("DELETE FROM threads WHERE id = 'web/a'").run();
      expect(db.prepare("SELECT thread FROM renames").all()).toEqual([{ thread: null }]);
      db.close();
    }
  });
});

describe("pool step 17 (artifacts)", () => {
  it("adds the artifact tables to every released pool schema, keeping earlier readers and thread data", () => {
    for (let version = 1; version < 17; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      const artifacts = new ArtifactLibrary(db, "general");
      artifacts.create({ title: "A page", kind: "html", thread: "web/a", bytes: Buffer.from("<p>hi</p>"), author: "lyrica" });
      expect(artifacts.list().map((a) => [a.title, a.version]), `v${version}`).toEqual([["A page", 1]]);
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      expect(schemaOf(db)).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      db.close();
    }
  });
});

describe("pool step 19 (vectors that outlived or misdescribe their memory)", () => {
  it("drops vectors with no index row and re-queues edited memories, keeping the rest, from every released pool schema with vectors", () => {
    for (let version = 12; version < 19; version++) {
      const db = scratchDb();
      migrate(db, "pool", {}, STEPS.pool.filter((s) => s.version <= version));
      SEED.pool(db);
      const vec = Buffer.from(Float32Array.from([1, 0]).buffer);
      for (const [id, text] of [["n:kept", "a synthetic note"], ["n:edited", "a synthetic note, rewritten"]]) db.prepare("INSERT INTO search (id, kind, text) VALUES (?, 'note', ?)").run(id, text);
      db.prepare("INSERT INTO revisions (item, body, author, created_at) VALUES ('n:kept', '{}', 'lyrica', '2026-01-01')").run();
      for (const at of ["2026-01-01", "2026-01-02"]) db.prepare("INSERT INTO revisions (item, body, author, created_at) VALUES ('n:edited', '{}', 'lyrica', ?)").run(at);
      for (const id of ["n:kept", "n:edited", "n:gone"]) db.prepare("INSERT INTO vectors (id, kind, model, vec) VALUES (?, 'note', 'm', ?)").run(id, vec);
      migrate(db, "pool");
      expect(schemaOf(db), `v${version}`).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(db.prepare("SELECT id FROM vectors").all(), `v${version}`).toEqual([{ id: "n:kept" }]);
      db.close();
    }
  });
});

describe("pool step 21 (pages sleep rewrote after a deletion with their old text in view)", () => {
  it("flags them, and pages naming a deleted note, as resting on deleted memory, from every released pool schema", () => {
    for (let version = 1; version < 21; version++) {
      const db = scratchDb();
      migrate(db, "pool", {}, STEPS.pool.filter((s) => s.version <= version));
      SEED.pool(db);
      for (const [slug, text] of [["rewritten", "A synthetic page."], ["names", "Noted as n:20260101-0000aaaa, since deleted."], ["kept", "Another synthetic page."]]) {
        db.prepare("INSERT INTO pages (slug, title, summary, text, folders, origin, author, created_at, updated_at) VALUES (?, 'T', 'S', ?, '[]', 'sleep', 'sleep', '2026-01-01', '2026-01-01')").run(slug, text);
      }
      const rev = db.prepare("INSERT INTO revisions (item, body, author, created_at) VALUES (?, ?, ?, '2026-01-01')");
      rev.run("p:rewritten", JSON.stringify({ text: "A synthetic page.", forgot: true }), "sleep");
      rev.run("p:kept", JSON.stringify({ text: "Another synthetic page." }), "sleep");
      db.prepare("INSERT INTO tombstones (id, kind, sources, deleted_by, deleted_at) VALUES ('n:20260101-0000aaaa', 'note', '[]', 'lyrica', '2026-01-02')").run();
      migrate(db, "pool");
      expect(schemaOf(db), `v${version}`).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(db.prepare("SELECT slug FROM pages WHERE flagged = 2 ORDER BY slug").all(), `v${version}`).toEqual([{ slug: "names" }, { slug: "rewritten" }]);
      db.close();
    }
  });
});

describe("pool step 22 (what each dream read)", () => {
  it("adds dream_reads from every released pool schema, keeping earlier readers", () => {
    for (let version = 1; version < 22; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      migrate(db, "pool");
      expect(schemaOf(db), `v${version}`).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      db.prepare("INSERT INTO dream_reads (journal, id) VALUES ('j:20260101-0000aaaa', 'n:20260101-0000bbbb')").run();
      expect(db.prepare("SELECT title FROM threads WHERE id = 'web/a'").get()).toEqual({ title: "A test thread" });
      db.close();
    }
  });
});

describe("pool step 23 (a note sleep absorbed says so)", () => {
  it("marks archived notes a run recorded as absorbed, from every released pool schema, keeping earlier readers", () => {
    for (let version = 14; version < 23; version++) {
      const db = scratchDb();
      const previous = STEPS.pool.filter((s) => s.version <= version);
      migrate(db, "pool", {}, previous);
      SEED.pool(db);
      const note = db.prepare("INSERT INTO notes (id, text, origin, author, archived, created_at, updated_at) VALUES (?, 'A synthetic note.', 'lyrica', 'lyrica', ?, '2026-01-01', '2026-01-01')");
      note.run("n:20260101-0000aaaa", 1);
      note.run("n:20260101-0000bbbb", 1);
      note.run("n:20260101-0000cccc", 0);
      db.prepare("INSERT INTO sleep_runs (id, reason, status, until, started_at, superseded) VALUES ('s:1', 'manual', 'complete', '2026-01-01', '2026-01-01', ?)")
        .run(JSON.stringify([{ note: "n:20260101-0000aaaa", was: null, archived: true }, { note: "n:20260101-0000cccc", was: null, archived: true }, { note: "n:20260101-0000bbbb", was: null }]));
      migrate(db, "pool");
      expect(schemaOf(db), `v${version}`).toEqual({ version: SCHEMA.pool, minReader: MIN_READER.pool });
      expect(() => checkReadable(db, "pool", previous)).not.toThrow();
      expect(db.prepare("SELECT id FROM notes WHERE absorbed = 1").all(), `v${version}`).toEqual([{ id: "n:20260101-0000aaaa" }]);
      db.close();
    }
  });

  it("adds the column from the schemas before runs recorded anything", () => {
    for (let version = 1; version < 14; version++) {
      const db = scratchDb();
      migrate(db, "pool", {}, STEPS.pool.filter((s) => s.version <= version));
      SEED.pool(db);
      migrate(db, "pool");
      expect(db.prepare("SELECT count(*) AS n FROM notes WHERE absorbed = 1").get(), `v${version}`).toEqual({ n: 0 });
      db.close();
    }
  });
});

describe("user step 29 (the Claude Code setup token goes)", () => {
  it("deletes the stored token from every released user schema, keeping other settings and earlier readers", () => {
    for (let version = 1; version < 29; version++) {
      const db = scratchDb();
      const previous = STEPS.user.filter((s) => s.version <= version);
      migrate(db, "user", {}, previous);
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('claude_code.token', 'sk-ant-oat01-made-up-for-the-test'), ('kept', '1')").run();
      migrate(db, "user");
      expect(db.prepare("SELECT key FROM settings WHERE key IN ('claude_code.token', 'kept')").all(), `v${version}`).toEqual([{ key: "kept" }]);
      expect(schemaOf(db)).toEqual({ version: SCHEMA.user, minReader: MIN_READER.user });
      expect(() => checkReadable(db, "user", previous)).not.toThrow();
      db.close();
    }
  });
});
