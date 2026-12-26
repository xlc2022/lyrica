import { SELF_SCHEMA, THREAD_SHARES_SCHEMA, USER_SCHEMA, type Db } from "./db.ts";
import { DELEGATION_SCHEMA } from "./delegation.ts";
import { IDENTITY_SCHEMA } from "./models/host.ts";
import { ENDPOINT_SCHEMA, MODEL_CHOICE_SCHEMA, PRESET_SCHEMA, REDIRECT_SCHEMA } from "./models/schema.ts";
import { PREFS_SCHEMA } from "./prefs.ts";
import { ARTIFACTS_SCHEMA } from "./store/artifacts.ts";
import { OUTPUTS_SCHEMA } from "./store/outputs.ts";
import { DREAM_READS_SCHEMA, POOL_SCHEMA, RECALLS_SCHEMA, RENAMES_SCHEMA, ROUTINES_SCHEMA, TONES_SCHEMA, VECTORS_SCHEMA, WAKEUPS_SCHEMA, WATCHES_SCHEMA } from "./store/schema.ts";
import { CHANGES_SCHEMA } from "./workspace/changes.ts";
import { SKILLS_SCHEMA, skillsTableSql } from "./skills.ts";
import { MACHINES_SCHEMA, ORIGINS_SCHEMA, WORKSPACE_SCHEMA } from "./workspace/settings.ts";

// Every encrypted database's schema history. Each database records its schema
// version (PRAGMA user_version) and the oldest schema that can still read it
// (meta.min_reader). A step that only adds (expand) leaves min_reader alone; one
// that removes or renames (contract) raises it to its own version, and ships
// only after the release that stopped using what it removes has passed
// probation (DESIGN.md, Updates and self-editing). A database migrates in one
// transaction that checks itself before committing, so a failure leaves it as
// it was. Steps before FLOOR are gone: a new database starts from a baseline
// at the floor, and an older one is refused (SchemaTooOld).

/** The three kinds of encrypted database: self.db, each user.db, each pool's database. */
export type DbKind = "self" | "user" | "pool";

export interface MigrationStep {
  version: number;
  /** Removes or renames something: raises min_reader to this version. */
  contract?: boolean;
  run(db: Db): void;
}

/** A database written by a newer release that this one can't read. */
export class SchemaTooNew extends Error {
  constructor(readonly kind: DbKind, readonly minReader: number, readonly schema: number) {
    super(`this ${kind} database needs schema ${minReader} or later; this release has ${schema}`);
    this.name = "SchemaTooNew";
  }
}

/** A database from before FLOOR, which this release no longer brings up: an older release must migrate it first. */
export class SchemaTooOld extends Error {
  constructor(readonly kind: DbKind, readonly version: number, readonly floor: number) {
    super(`this ${kind} database has schema ${version}; this release migrates from ${floor} (the release of 2026-12-14) on`);
    this.name = "SchemaTooOld";
  }
}

/** A migration that broke the database's integrity or foreign keys; nothing was committed. */
export class MigrationFailed extends Error {
  constructor(readonly kind: DbKind, readonly check: string) {
    super(`the ${kind} database failed ${check} after migrating; it was left as it was`);
    this.name = "MigrationFailed";
  }
}

/** Host folders an administrator lets each user grant, per pool: in self.db, so no user can widen their own. */
const PATHS_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_paths (
  user_id TEXT NOT NULL,
  pool    TEXT NOT NULL,
  path    TEXT NOT NULL,
  PRIMARY KEY (user_id, pool, path)
);
`;

/** Persona drafts in the originating user's user.db, encrypted with their key; `private`: one from Private, which stays the user's until they send it on. */
const DRAFT_SCHEMA = `
CREATE TABLE IF NOT EXISTS persona_drafts (
  id         INTEGER PRIMARY KEY,
  path       TEXT NOT NULL,
  text       TEXT NOT NULL,
  original   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  author     TEXT NOT NULL,
  base       INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  private    INTEGER NOT NULL DEFAULT 0
);
`;

/** daemon/src/projects.ts: thread pins, each project's settings, and which suggested threads were started. IDs and switches only. */
const PROJECTS_SCHEMA = `
-- Threads the user pinned to the top of the thread list.
CREATE TABLE IF NOT EXISTS pinned_threads (
  pool      TEXT NOT NULL,
  thread    TEXT NOT NULL,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (pool, thread)
);
-- A project's settings: paused, the model (JSON ModelRef or list), thinking and Fallback (null: the project chat's) its new threads start with, and whether the project chat watches its threads;
-- its command rules, its welcome drafts, its checks (the person's commands run when a turn ends in a thread with a repository) and its setup command (which installs a clone's dependencies).
-- Step 32 adds check_in (Check on threads, on unless 0), ask_first (Ask first), starts (child threads per request, null: the
-- default) and loras (JSON LoRA strengths its new threads start with, null: none).
CREATE TABLE IF NOT EXISTS project_settings (
  pool     TEXT NOT NULL,
  thread   TEXT NOT NULL,
  paused   INTEGER NOT NULL DEFAULT 0,
  model    TEXT,
  thinking TEXT,
  watch    INTEGER NOT NULL DEFAULT 1,
  fallback INTEGER,
  command_rules TEXT NOT NULL DEFAULT '[]',
  draft_instructions TEXT,
  checks TEXT NOT NULL DEFAULT '[]',
  setup TEXT,
  PRIMARY KEY (pool, thread)
);
-- A suggested thread the user started: the suggest call (its tool call ID), which of its threads, and the thread made.
CREATE TABLE IF NOT EXISTS started_suggestions (
  pool   TEXT NOT NULL,
  thread TEXT NOT NULL,
  call   TEXT NOT NULL,
  idx    INTEGER NOT NULL,
  child  TEXT NOT NULL,
  PRIMARY KEY (pool, thread, call, idx)
);
`;

/** daemon/src/children.ts: a row per child thread, no conversation text. */
const CHILD_THREADS_SCHEMA = `
-- A child thread Lyrica started: whether a turn was running (a restart leaves it idle and tells the parent),
-- its updates to the parent not yet seen, and for a project's thread its anchor (an entry number of the
-- parent), when it was resolved, whether it waits on the user, and whether it is queued.
CREATE TABLE IF NOT EXISTS child_threads (
  pool        TEXT NOT NULL,
  thread      TEXT NOT NULL,
  parent      TEXT NOT NULL,
  working     INTEGER NOT NULL DEFAULT 0,
  unseen      INTEGER NOT NULL DEFAULT 0,
  started_at  TEXT NOT NULL,
  anchor      INTEGER,
  resolved_at TEXT,
  needs_you   INTEGER NOT NULL DEFAULT 0,
  queued      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pool, thread)
);
`;

/** Tokens for Git hosts, one row per account (core/src/workspace/settings.ts, GitAccountConfig). */
const GIT_ACCOUNTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS git_accounts (
  name        TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  host        TEXT NOT NULL,
  account     TEXT NOT NULL,
  token       TEXT NOT NULL,
  pool        TEXT NOT NULL,
  off_network INTEGER NOT NULL DEFAULT 0,
  state       TEXT,
  state_since TEXT,
  -- A Forgejo or Gitea account's webhook secret (DESIGN.md, "CI wakes").
  webhook_secret TEXT
);
`;

/**
 * MCP servers the agent can use, one row per server (core/src/workspace/settings.ts, McpServerConfig): a local server's
 * command and environment beside its URL, its call budget (docs/workspace.md, "MCP servers") and its Allow MCP bypass.
 */
const MCP_SERVERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS mcp_servers (
  name        TEXT PRIMARY KEY,
  url         TEXT NOT NULL,
  token       TEXT NOT NULL DEFAULT '',
  pool        TEXT NOT NULL,
  description TEXT,
  tools       INTEGER NOT NULL DEFAULT 0,
  off_network INTEGER NOT NULL DEFAULT 0,
  state       TEXT,
  checked_at  TEXT,
  command      TEXT NOT NULL DEFAULT '[]',
  env          TEXT NOT NULL DEFAULT '{}',
  daily_limit  INTEGER,
  minute_limit INTEGER,
  bypass       INTEGER NOT NULL DEFAULT 0
);
`;

/**
 * The host keys (endpoints.pin) each user's own model hosts pin, refreshed
 * whenever their user.db is indexed. A row means that user was indexed; a user
 * with no row hasn't been, so a host could still be theirs.
 */
const HOST_PINS_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_pins (
  user TEXT PRIMARY KEY,
  pins TEXT NOT NULL
);
`;

/** Each tool call sent to an MCP server, for its budget: rows older than two days go as new ones are written. */
const MCP_CALLS_SCHEMA = `
CREATE TABLE IF NOT EXISTS mcp_calls (
  server TEXT NOT NULL,
  at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_calls_server_at ON mcp_calls (server, at);
`;

/** Decision IDs already pushed to the user's devices (Principles 2 and 6), nothing else. */
const PUSH_SENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS push_sent (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

/** Pool step 27. Each part looks at what the pool has, so a pool that is already right stays as it is. */
function settlePool(db: Db): void {
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
  const hasColumn = (table: string, column: string) => !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
  // The dropped tables hold words, or hashes of them: their pages are overwritten.
  db.pragma("secure_delete = ON");

  db.exec(`
    CREATE INDEX IF NOT EXISTS entries_user_at ON entries (created_at) WHERE role = 'user' AND unlogged = 0;
    CREATE INDEX IF NOT EXISTS entries_at ON entries (created_at) WHERE unlogged = 0;
    CREATE INDEX IF NOT EXISTS entries_orig ON entries (orig) WHERE orig IS NOT NULL;
    CREATE INDEX IF NOT EXISTS vectors_model ON vectors (model, refused);
    CREATE INDEX IF NOT EXISTS vectors_held ON vectors (model) WHERE vec IS NOT NULL;`);

  // #1612: one search table became one for lines and one for entries, with a row map.
  if (has("search")) {
    db.exec(`
      CREATE VIRTUAL TABLE search_lines USING fts5 (id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
      CREATE VIRTUAL TABLE search_entries USING fts5 (id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
      INSERT INTO search_lines (search_lines, rank) VALUES ('secure-delete', 1);
      INSERT INTO search_entries (search_entries, rank) VALUES ('secure-delete', 1);
      CREATE TABLE search_rows (
        id    TEXT PRIMARY KEY,
        kind  TEXT NOT NULL CHECK (kind IN ('line', 'entry')),
        row   INTEGER NOT NULL,
        model TEXT
      ) WITHOUT ROWID;
      CREATE INDEX search_rows_model ON search_rows (model);
      INSERT INTO search_lines (rowid, id, text) SELECT rowid, id, text FROM search WHERE kind = 'line';
      INSERT INTO search_entries (rowid, id, text) SELECT rowid, id, text FROM search WHERE kind = 'entry';
      INSERT INTO search_rows (id, kind, row, model) SELECT s.id, s.kind, s.rowid, v.model FROM search s LEFT JOIN vectors v ON v.id = s.id;
      DROP TABLE search;`);
  }

  // #1662: a revision's ID is never used again, nor one that the last night's Undo would put back.
  if (!/AUTOINCREMENT/.test((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'revisions'").get() as { sql: string }).sql)) {
    db.exec(`
      CREATE TABLE revisions_kept (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        item       TEXT NOT NULL,
        body       TEXT NOT NULL,
        author     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO revisions_kept (id, item, body, author, created_at) SELECT id, item, body, author, created_at FROM revisions;
      DROP TABLE revisions;
      ALTER TABLE revisions_kept RENAME TO revisions;
      CREATE INDEX revisions_item ON revisions (item, id);
      UPDATE sqlite_sequence SET seq = max(seq, (SELECT coalesce(max(json_extract(r.value, '$.id')), 0)
        FROM sleep_runs s, json_each(s.undo) u, json_each(u.value, '$.revisions') r WHERE s.undo IS NOT NULL AND u.type = 'object')) WHERE name = 'revisions';`);
  }

  // #1680: the messages a deleted line came from are excluded whole, in place of the line's word hashes.
  db.exec("CREATE TABLE IF NOT EXISTS excluded_sources (entry TEXT PRIMARY KEY) WITHOUT ROWID");
  if (hasColumn("tombstones", "sources")) {
    // As PoolStore's sourceId: a message under its original's ID, while it or a copy of it is still here.
    const entry = db.prepare("SELECT orig FROM entries WHERE thread = ? AND n = ? AND unlogged = 0");
    const copy = db.prepare("SELECT 1 FROM entries WHERE orig = ? AND unlogged = 0 LIMIT 1");
    const exclude = db.prepare("INSERT OR IGNORE INTO excluded_sources (entry) VALUES (?)");
    const sources = db.prepare("SELECT DISTINCT j.value AS id FROM tombstones t, json_each(t.sources) j WHERE t.kind = 'line' AND t.deleted_by != 'sleep'").all() as { id: string }[];
    for (const { id } of sources) {
      const m = /^e:(.+)#(\d+)$/.exec(id);
      if (!m) continue;
      const row = entry.get(m[1], Number(m[2])) as { orig: string | null } | undefined;
      if (row) exclude.run(row.orig ?? id);
      else if (copy.get(id)) exclude.run(id);
    }
    db.exec(`
      CREATE TABLE tombstones_kept (
        id          TEXT PRIMARY KEY,
        kind        TEXT NOT NULL,
        deleted_by  TEXT NOT NULL,
        deleted_at  TEXT NOT NULL
      );
      INSERT INTO tombstones_kept (id, kind, deleted_by, deleted_at) SELECT id, kind, deleted_by, deleted_at FROM tombstones;
      DROP TABLE tombstones;
      ALTER TABLE tombstones_kept RENAME TO tombstones;`);
  }
}

/**
 * The schema every database is at or past: the release of 2026-12-14, when every deployment was installed fresh. A
 * pool's is the pages of lines (docs/memory.md), which every deployment starts from empty.
 */
export const FLOOR: Record<DbKind, number> = { self: 5, user: 31, pool: 25 };

export const STEPS: Record<DbKind, MigrationStep[]> = {
  self: [{
    // The baseline: a new self.db gets the schema at the floor, as it stands now.
    version: FLOOR.self, contract: true,
    run(db) { db.exec(SELF_SCHEMA + PATHS_SCHEMA + IDENTITY_SCHEMA + ENDPOINT_SCHEMA + REDIRECT_SCHEMA + THREAD_SHARES_SCHEMA + HOST_PINS_SCHEMA); },
  }],
  user: [{
    // The baseline: a new user.db gets the schema at the floor and the built-in presets.
    version: FLOOR.user, contract: true,
    run(db) {
      db.exec(USER_SCHEMA + PREFS_SCHEMA + WORKSPACE_SCHEMA + MACHINES_SCHEMA + CHANGES_SCHEMA + DELEGATION_SCHEMA + DRAFT_SCHEMA + PROJECTS_SCHEMA
        + CHILD_THREADS_SCHEMA + ENDPOINT_SCHEMA + MODEL_CHOICE_SCHEMA + PRESET_SCHEMA + GIT_ACCOUNTS_SCHEMA + MCP_SERVERS_SCHEMA + MCP_CALLS_SCHEMA
        + ORIGINS_SCHEMA + PUSH_SENT_SCHEMA);
      const now = new Date().toISOString();
      db.prepare("INSERT INTO model_presets (id, name, scope, builtin, entries, updated_at) VALUES ('builtin.local', 'Local', 'private', 'local', '{}', ?)").run(now);
      db.prepare("INSERT INTO model_presets (id, name, scope, builtin, entries, updated_at) VALUES ('builtin.cloud', 'Cloud', 'general', 'cloud', '{}', ?)").run(now);
      db.exec("INSERT INTO model_columns (column, preset, from_preset, entries) VALUES ('private', 'builtin.local', NULL, '{}'), ('general', 'builtin.cloud', NULL, '{}')");
    },
  }, {
    // A project's Check on threads, Ask first, start limit and LoRA strengths move from `settings` keys into columns of
    // its row, so a forgotten project's row takes them along. The old keys are not copied (decided 2026-12-21: every
    // deployment starts from empty databases after this round of refactors).
    version: 32,
    run(db) {
      db.exec(`ALTER TABLE project_settings ADD COLUMN check_in INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE project_settings ADD COLUMN ask_first INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE project_settings ADD COLUMN starts INTEGER;
        ALTER TABLE project_settings ADD COLUMN loras TEXT;`);
    },
  }],
  pool: [{
    // The baseline: a new pool database gets the schema at the floor, memory as pages of lines.
    version: FLOOR.pool, contract: true,
    run(db) {
      db.exec(POOL_SCHEMA + WAKEUPS_SCHEMA + ROUTINES_SCHEMA + WATCHES_SCHEMA + SKILLS_SCHEMA + VECTORS_SCHEMA + RENAMES_SCHEMA + RECALLS_SCHEMA
        + ARTIFACTS_SCHEMA + OUTPUTS_SCHEMA + TONES_SCHEMA + DREAM_READS_SCHEMA);
    },
  }, {
    // Skills gain a scope (DESIGN.md, "Skills"): universal (project '') or one project chat. Adds a column and makes
    // the key include it, so a project skill and a universal skill can share a name. Existing skills become universal.
    version: 26,
    run(db) {
      const cols = db.prepare("SELECT name, pk FROM pragma_table_info('skills')").all() as { name: string; pk: number }[];
      const key = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name).join(",");
      if (cols.some((c) => c.name === "project") && key === "name,state,project") return;
      const hasProject = cols.some((c) => c.name === "project");
      db.exec("DROP INDEX IF EXISTS skills_call");
      db.exec(skillsTableSql("skills_scoped"));
      db.prepare(`INSERT INTO skills_scoped (name, state, project, description, body, author, thread, call, at)
        SELECT name, state, ${hasProject ? "project" : "''"}, description, body, author, thread, call, at FROM skills`).run();
      db.exec("DROP TABLE skills; ALTER TABLE skills_scoped RENAME TO skills; CREATE INDEX skills_call ON skills(call);");
    },
  }, {
    // Between 2026-12-15 and 2026-12-24 the pool baseline changed in place, so pools of versions 25 and 26 differ. This
    // brings each of them to one schema. Contract: a release from before #1680 needs the tombstone columns that go.
    version: 27, contract: true,
    run: settlePool,
  }],
};

const last = (steps: MigrationStep[]) => steps[steps.length - 1]!.version;
const lastContract = (steps: MigrationStep[]) => steps.filter((s) => s.contract).reduce((m, s) => Math.max(m, s.version), 0);

/** This release's schema version for each kind of database. */
export const SCHEMA: Record<DbKind, number> = { self: last(STEPS.self), user: last(STEPS.user), pool: last(STEPS.pool) };

/** The min_reader this release leaves on a database it migrated: the oldest schema that can read it. */
export const MIN_READER: Record<DbKind, number> = { self: lastContract(STEPS.self), user: lastContract(STEPS.user), pool: lastContract(STEPS.pool) };

/** A database's schema version and the oldest schema that can read it (0 for a new database, or one from before versions). */
export function schemaOf(db: Db): { version: number; minReader: number } {
  const version = db.pragma("user_version", { simple: true }) as number;
  const hasMeta = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  const row = hasMeta ? db.prepare("SELECT value FROM meta WHERE key = 'min_reader'").get() as { value: string } | undefined : undefined;
  return { version, minReader: row ? Number(row.value) : 0 };
}

/** Throws SchemaTooNew when this release can't read the database. For read-only opens, which never migrate. */
export function checkReadable(db: Db, kind: DbKind, steps = STEPS[kind]): void {
  const { minReader } = schemaOf(db);
  if (minReader > last(steps)) throw new SchemaTooNew(kind, minReader, last(steps));
}

/**
 * Brings a database up to this release's schema. Refuses one it can't read
 * (SchemaTooNew) and one from before the floor (SchemaTooOld); leaves a newer
 * one it can read as it is. Otherwise runs the
 * missing steps in one transaction, with foreign keys off as SQLite's ALTER
 * TABLE procedure asks, and commits only if `integrity_check` and
 * `foreign_key_check` pass. Returns the versions it went from and to.
 */
export function migrate(db: Db, kind: DbKind, steps = STEPS[kind]): { from: number; to: number } {
  const target = last(steps);
  const { version, minReader } = schemaOf(db);
  if (minReader > target) throw new SchemaTooNew(kind, minReader, target);
  if (version >= target) return { from: version, to: version };
  const floor = steps[0]!.version;
  const empty = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table'").get();
  if (version === 0 ? !empty : version < floor) throw new SchemaTooOld(kind, version, floor);
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      let reader = minReader;
      for (const step of steps) {
        if (step.version <= version) continue;
        step.run(db);
        if (step.contract) reader = Math.max(reader, step.version);
      }
      db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('min_reader', ?)").run(String(reader));
      db.pragma(`user_version = ${target}`);
      const integrity = db.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new MigrationFailed(kind, "integrity_check");
      if ((db.pragma("foreign_key_check") as unknown[]).length) throw new MigrationFailed(kind, "foreign_key_check");
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
  return { from: version, to: target };
}
