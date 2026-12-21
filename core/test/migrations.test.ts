import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkReadable, FLOOR, Keyring, Memory, migrate, MigrationFailed, MIN_READER, openEncrypted, SCHEMA, schemaOf, SchemaTooNew, SchemaTooOld, SkillLibrary, STEPS, Users, WorkspaceSettings,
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
    db.prepare("INSERT INTO users (id, login, admin, profile, wrapped_key, recovery_wrap, created_at) VALUES ('u1', 'tester', 1, '{}', '{}', '{}', '2026-01-01')").run();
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

/** A database as the release at the floor left it. */
function atFloor(kind: DbKind): Db {
  const db = scratchDb();
  migrate(db, kind, STEPS[kind].filter((s) => s.version <= FLOOR[kind]));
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

function oldFloorPool(db: Db): void {
  db.exec(`
    CREATE TABLE skills (
      name TEXT NOT NULL, state TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
      author TEXT NOT NULL, thread TEXT, call TEXT, at TEXT NOT NULL, PRIMARY KEY (name, state)
    );
    CREATE INDEX skills_call ON skills(call);
    INSERT INTO skills (name, state, description, body, author, thread, call, at)
      VALUES ('release', 'active', 'When cutting a release.', 'Tag it.', 'user', NULL, NULL, '2026-01-01');
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('min_reader', '25');
  `);
  db.pragma("user_version = 25");
}

describe("skills gain a scope", () => {
  it("migrates a floor pool's skills into scoped rows, keeping each existing skill universal", () => {
    const db = scratchDb();
    db.exec(`
      CREATE TABLE skills (
        name TEXT NOT NULL, state TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
        author TEXT NOT NULL, thread TEXT, call TEXT, at TEXT NOT NULL, PRIMARY KEY (name, state)
      );
      CREATE INDEX skills_call ON skills(call);
      CREATE TABLE threads (id TEXT PRIMARY KEY, interface TEXT NOT NULL, project INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      INSERT INTO skills (name, state, description, body, author, thread, call, at)
        VALUES ('release', 'active', 'When cutting a release.', 'Tag it.', 'user', NULL, NULL, '2026-01-01');
      INSERT INTO skills (name, state, description, body, author, thread, call, at)
        VALUES ('release', 'waiting', 'Another way.', 'Do it twice.', 'lyrica', 'web/t1', 'call-1', '2026-01-02');
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('min_reader', '25');
    `);
    db.pragma("user_version = 25");
    expect(migrate(db, "pool")).toEqual({ from: 25, to: SCHEMA.pool });
    const skills = new SkillLibrary(db, "general");
    expect(skills.read("release")).toMatchObject({ name: "release", body: "Tag it.", author: "user", state: "active" });
    expect(skills.read("release")?.project).toBeUndefined();
    expect(skills.byCall("call-1")).toMatchObject({ name: "release", body: "Do it twice.", state: "waiting", author: "lyrica", thread: "web/t1" });
    expect(skills.byCall("call-1")?.project).toBeUndefined();
    // The new key lets a project skill share the name with the universal one.
    db.prepare("INSERT INTO threads (id, interface, project, created_at) VALUES ('web/p1', 'web', 1, '2026-01-01')").run();
    // The thread whose draft waits revises it, now in a project (another thread's draft of that name is refused).
    skills.propose({ name: "release", description: "Project way.", body: "Do it here." }, "web/t1", "call-2", "web/p1");
    skills.approve("release", "project");
    expect(skills.read("release", "web/p1")?.body).toBe("Do it here.");
    expect(skills.read("release")?.body).toBe("Tag it.");
    db.close();
  });
});

describe("older pools before the scope step", () => {
  async function adaWithOldPool(file: string, kept = false) {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const path = join(users.userDir(ada.id), file);
    const db = openEncrypted(path, { raw: keyring.subkey(ada.id, "pool:general") });
    oldFloorPool(db);
    db.close();
    return { keyring, users, ada, path, kept };
  }

  it("migrates an older general pool before a private thread reads its skills through the read-only handle", async () => {
    const { keyring, users, ada } = await adaWithOldPool("general.db");
    const memory = new Memory(keyring, users);
    const view = memory.openThreadView(ada.id, "private");
    try {
      expect(view.reads[0]!.skills.visible().map((k) => [k.name, k.body])).toEqual([["release", "Tag it."]]);
      expect(view.reads[0]!.skills.read("release")).toMatchObject({ name: "release", body: "Tag it." });
      expect(view.reads[0]!.skills.read("release")?.project).toBeUndefined();
    } finally { view.close(); }
  });

  it("migrates a kept older pool before carrySkills reads its active skills", async () => {
    const { keyring, users, ada, path } = await adaWithOldPool("general.keep.db");
    const memory = new Memory(keyring, users);
    memory.carrySkills(ada.id);
    const view = memory.openThreadView(ada.id, "general");
    try { expect(view.own.skills.read("release")?.body).toBe("Tag it."); } finally { view.close(); }
    expect(existsSync(path)).toBe(false);
  });
});

describe("project checks and setup", () => {
  it("refuses checks that aren't one short line each, or too many", () => {
    const db = scratchDb();
    migrate(db, "user");
    const settings = new WorkspaceSettings(() => db, () => ({ general: [], private: [] }));
    expect(() => settings.setChecks("general", "web/p", ["npm test\nrm -rf /"])).toThrow(/one line/);
    expect(() => settings.setChecks("general", "web/p", ["x".repeat(301)])).toThrow(/300 characters/);
    expect(() => settings.setChecks("general", "web/p", Array.from({ length: 9 }, (_, i) => `check ${i}`))).toThrow(/at most 8/);
    expect(() => settings.setChecks("general", "web/p", "npm test")).toThrow(/list/);
    db.close();
  });
  it("keeps one short line, and clears it when empty", () => {
    const db = scratchDb();
    migrate(db, "user");
    const settings = new WorkspaceSettings(() => db, () => ({ general: [], private: [] }));
    settings.setChecks("general", "web/p", ["npm test"]);
    expect(settings.setSetup("general", "web/p", "  make deps ")).toBe("make deps");
    expect([settings.setup("general", "web/p"), settings.checks("general", "web/p")]).toEqual(["make deps", ["npm test"]]);
    expect(() => settings.setSetup("general", "web/p", "make\nrm -rf /")).toThrow(/one line/);
    expect(() => settings.setSetup("general", "web/p", "x".repeat(301))).toThrow(/300 characters/);
    expect(settings.setSetup("general", "web/p", " ")).toBeUndefined();
    expect(settings.setup("general", "web/p")).toBeUndefined();
    db.close();
  });});
