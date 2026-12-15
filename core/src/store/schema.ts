/** A pool database (general.db or private.db). Owned by the Memory component alone. */
export const POOL_SCHEMA = `
-- One conversation. parent: the thread it was forked, branched, delegated or exported from;
-- subagent: delegated, so the UI shows it in its parent's chat; child: started by Lyrica from its
-- parent (threads start); cut: the highest entry number a rewind removed, so entry IDs are never reused.
CREATE TABLE IF NOT EXISTS threads (
  id         TEXT PRIMARY KEY,
  interface  TEXT NOT NULL,
  parent     TEXT,
  subagent   INTEGER NOT NULL DEFAULT 0,
  child      INTEGER NOT NULL DEFAULT 0,
  title      TEXT,
  hidden     INTEGER NOT NULL DEFAULT 0,
  unlogged   INTEGER NOT NULL DEFAULT 0,
  cut        INTEGER NOT NULL DEFAULT 0,
  project    INTEGER NOT NULL DEFAULT 0,
  goal       TEXT,
  created_at TEXT NOT NULL
);
-- Pi session entries, as Pi wrote them. unlogged: written while the thread wasn't logged;
-- orig: the entry this one was copied from by an export; pinned: the user pinned it, so it stays in
-- her context word for word; reactions: the emoji and who reacted, as JSON, null for none.
CREATE TABLE IF NOT EXISTS entries (
  thread     TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
  n          INTEGER NOT NULL,
  pi_id      TEXT NOT NULL,
  role       TEXT NOT NULL,
  data       TEXT NOT NULL,
  text       TEXT NOT NULL,
  unlogged   INTEGER NOT NULL,
  orig       TEXT,
  pinned     INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  reactions  TEXT,
  PRIMARY KEY (thread, n),
  UNIQUE (thread, pi_id)
);
-- Small facts, one per note. origin: lyrica, sleep or user. absorbed: sleep archived it as absorbed by a page,
-- so it comes back when no page cites it (docs/sleep.md, "History").
CREATE TABLE IF NOT EXISTS notes (
  id            TEXT PRIMARY KEY,
  text          TEXT NOT NULL,
  about         TEXT NOT NULL DEFAULT '',
  origin        TEXT NOT NULL,
  author        TEXT NOT NULL,
  superseded_by TEXT,
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  absorbed      INTEGER NOT NULL DEFAULT 0
);
-- Her understanding of one subject. folders: JSON list of paths it describes;
-- flagged: something it cited was replaced (1) or deleted (2), so the next sleep
-- rewrites it; at 2 its older revisions are gone, and the next write drops the one
-- current when it was flagged. instructions: a project page's, the user's own.
CREATE TABLE IF NOT EXISTS pages (
  slug       TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  summary    TEXT NOT NULL,
  text       TEXT NOT NULL,
  folders    TEXT NOT NULL DEFAULT '[]',
  origin     TEXT NOT NULL,
  author     TEXT NOT NULL,
  archived   INTEGER NOT NULL DEFAULT 0,
  flagged    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  instructions TEXT
);
-- Her orientation, rewritten by sleep. One row.
CREATE TABLE IF NOT EXISTS wake (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  text       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Sleep's reflections and dreams.
CREATE TABLE IF NOT EXISTS journal (
  id         TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Every version of every note, page, WAKE and journal entry, with who wrote it.
CREATE TABLE IF NOT EXISTS revisions (
  id         INTEGER PRIMARY KEY,
  item       TEXT NOT NULL,
  body       TEXT NOT NULL,
  author     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_item ON revisions (item, id);
-- Derived from the inline citations in the text; rebuilt on every write.
CREATE TABLE IF NOT EXISTS citations (
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  PRIMARY KEY (src, dst)
);
CREATE INDEX IF NOT EXISTS citations_dst ON citations (dst);
-- A deleted memory, without its text, so sleep doesn't extract it again.
CREATE TABLE IF NOT EXISTS tombstones (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  sources    TEXT NOT NULL,
  deleted_by TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
-- One sleep run. until: entries written before it are covered; phases: JSON of each phase's thread and
-- whether it finished. The watermark is the latest until whose consolidate finished. Kept 90 days (pruneSleepRuns).
-- superseded: the notes it marked replaced and what replaced them before, so Undo can put them back; NULL on
-- a run that didn't record it (made under a rollback), so Undo knows.
CREATE TABLE IF NOT EXISTS sleep_runs (
  id          TEXT PRIMARY KEY,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL,
  skip_reason TEXT,
  until       TEXT NOT NULL,
  phases      TEXT NOT NULL DEFAULT '{}',
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  superseded  TEXT
);
-- A person's line for tonight's dream (docs/sleep.md, "Focus").
CREATE TABLE IF NOT EXISTS sleep_focus (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  text   TEXT NOT NULL,
  set_at TEXT NOT NULL
);
-- What she'd like to raise after a night: a thought, a question or a persona suggestion. source: what
-- it came from (a journal entry, a page, a proposal); thread: the chat started from it.
CREATE TABLE IF NOT EXISTS sleep_items (
  id         TEXT PRIMARY KEY,
  run        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  source     TEXT,
  thread     TEXT,
  dismissed  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- The user's unsent composer text, one per thread: kept here, encrypted, never in the browser.
CREATE TABLE IF NOT EXISTS drafts (
  thread     TEXT PRIMARY KEY REFERENCES threads (id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- A thread's checklist (DESIGN.md, Projects): the steps she keeps, as JSON.
CREATE TABLE IF NOT EXISTS thread_steps (
  thread     TEXT PRIMARY KEY REFERENCES threads (id) ON DELETE CASCADE,
  steps      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Question pointers only; all words stay in entries.
CREATE TABLE IF NOT EXISTS questions (
  thread TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  n INTEGER NOT NULL, asked TEXT NOT NULL, closed TEXT, answer TEXT,
  PRIMARY KEY (thread, n)
);
CREATE UNIQUE INDEX IF NOT EXISTS questions_open ON questions(thread) WHERE closed IS NULL;
-- A code turn's task and what is done of it.
CREATE TABLE IF NOT EXISTS code_tasks (
  thread TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  task TEXT NOT NULL, done TEXT NOT NULL, at TEXT NOT NULL
);
-- Full-text index (derived) over notes, pages and logged entries; never the journal.
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5 (
  id UNINDEXED, kind UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2'
);
`;

/**
 * Vectors (derived) over what the search index holds, for recall by meaning
 * (docs/memory.md, "Recall by meaning"): one row per indexed item and the model that
 * made it; `vec` is float32 little-endian, NULL for an item the model skips.
 * Pool step 24 adds `refused` (1 where the model refused the item's text).
 */
export const VECTORS_SCHEMA = `
CREATE TABLE IF NOT EXISTS vectors (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL,
  model TEXT NOT NULL,
  vec   BLOB
);
`;

/**
 * How often she reached each note and page, per hour (docs/memory.md, "Recall counts"): automatic recall, a `recall`
 * tool hit or `read_memory`. IDs and numbers only, kept 31 days, for Status's Memory use card. A row for another pool's
 * memory carries its prefix (`general/n:…`), counted where the thread ran.
 */
export const RECALLS_SCHEMA = `
CREATE TABLE IF NOT EXISTS recalls (
  id       TEXT NOT NULL,
  hour     TEXT NOT NULL,
  recalled INTEGER NOT NULL DEFAULT 0,
  searched INTEGER NOT NULL DEFAULT 0,
  opened   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (id, hour)
);
`;

/**
 * Files renamed in the Files panel, until sleep respells the memories that cite the thread (docs/sleep.md, "Renamed
 * files"): `swaps` is JSON of the old and new paths as that thread writes them; no thread for a grant's file, whose
 * path is the same everywhere. Paths only, never memory text.
 */
export const RENAMES_SCHEMA = `
CREATE TABLE IF NOT EXISTS renames (
  id     INTEGER PRIMARY KEY,
  thread TEXT REFERENCES threads (id) ON DELETE CASCADE,
  swaps  TEXT NOT NULL,
  at     TEXT NOT NULL
);
`;

/**
 * Tone notes (docs/memory.md, "Tone notes are not memory"): how she meant each paragraph of a
 * reply to sound, kept apart from its entry so no reader of entries (her
 * context, sleep, recall, search, export, the web UI) ever sees one. Only
 * Read aloud reads them, by entry. They go with their entry.
 */
export const TONES_SCHEMA = `
CREATE TABLE IF NOT EXISTS tones (
  thread TEXT NOT NULL,
  n      INTEGER NOT NULL,
  notes  TEXT NOT NULL,
  PRIMARY KEY (thread, n),
  FOREIGN KEY (thread, n) REFERENCES entries (thread, n) ON DELETE CASCADE
);
`;

/**
 * What each dream read (docs/memory.md, "Dreams"): the IDs of the notes, pages and threads its session was shown,
 * another pool's with its prefix. IDs only. A dream goes when something it read is deleted.
 */
export const DREAM_READS_SCHEMA = `
CREATE TABLE IF NOT EXISTS dream_reads (
  journal TEXT NOT NULL,
  id      TEXT NOT NULL,
  PRIMARY KEY (journal, id)
);
CREATE INDEX IF NOT EXISTS dream_reads_id ON dream_reads (id);
`;

/**
 * Wake-ups (DESIGN.md, Projects): a thread's note to itself for later. Fired ones stay a day, for the daily cap.
 * `source` marks CI and review wakes, so her own wake-up cap doesn't hold them back (DESIGN.md, CI wakes).
 */
export const WAKEUPS_SCHEMA = `
CREATE TABLE IF NOT EXISTS wakeups (
  id       INTEGER PRIMARY KEY,
  thread   TEXT NOT NULL,
  due_at   TEXT NOT NULL,
  note     TEXT NOT NULL,
  set_at   TEXT NOT NULL,
  fired_at TEXT,
  source   TEXT
);
CREATE INDEX IF NOT EXISTS wakeups_thread ON wakeups (thread, fired_at);
`;

/** Recurring turns, encrypted with their thread's pool, with their labels. */
export const ROUTINES_SCHEMA = `
CREATE TABLE IF NOT EXISTS routines (
  id INTEGER PRIMARY KEY,
  thread TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
  schedule TEXT NOT NULL,
  note TEXT NOT NULL,
  new_thread INTEGER NOT NULL DEFAULT 0 CHECK (new_thread IN (0, 1)),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  next_at TEXT NOT NULL,
  last_at TEXT,
  created_at TEXT NOT NULL,
  title TEXT,
  description TEXT
);
`;

/** Pull requests a thread opened through its relay, polled until they stop (DESIGN.md, "CI wakes"). */
export const WATCHES_SCHEMA = `
CREATE TABLE IF NOT EXISTS watches (
  id             INTEGER PRIMARY KEY,
  thread         TEXT NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
  repo           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  host           TEXT NOT NULL,
  account        TEXT NOT NULL,
  number         INTEGER NOT NULL,
  head           TEXT,
  head_since     TEXT NOT NULL,
  notified_heads TEXT NOT NULL DEFAULT '[]',
  seen_reviews   TEXT NOT NULL DEFAULT '[]',
  webhook_at     TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS watches_thread ON watches (thread);
CREATE INDEX IF NOT EXISTS watches_account ON watches (account, repo);
`;
