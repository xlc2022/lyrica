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
  outside_memory INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- Pi session entries, as Pi wrote them. unlogged: written while the thread wasn't logged;
-- orig: the entry this one was copied from by an export; pinned: the user pinned it, so it stays in
-- the agent's context word for word; reactions: the emoji and who reacted, as JSON, null for none.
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
-- When the user last spoke (lastUserMessage, every turn), and the logged entries by time (sleep's material, the Memory
-- page's Recent layer). Both leave out what was written unlogged.
CREATE INDEX IF NOT EXISTS entries_user_at ON entries (created_at) WHERE role = 'user' AND unlogged = 0;
CREATE INDEX IF NOT EXISTS entries_at ON entries (created_at) WHERE unlogged = 0;
-- The copies a branch or export holds of another thread's entries (a rewind's check, reading a rewound entry).
CREATE INDEX IF NOT EXISTS entries_orig ON entries (orig) WHERE orig IS NOT NULL;
-- What the agent knows: one subject per page. project: the project chat whose page it is, NULL outside projects
-- (docs/memory.md, "Projects"). user: a user wrote or edited its title or summary, so only a user changes them.
-- instructions: a project's main page's, the user's own.
CREATE TABLE IF NOT EXISTS pages (
  slug         TEXT PRIMARY KEY,
  project      TEXT,
  title        TEXT NOT NULL,
  summary      TEXT NOT NULL,
  origin       TEXT NOT NULL,
  author       TEXT NOT NULL,
  user         INTEGER NOT NULL DEFAULT 0,
  instructions TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pages_project ON pages (project);
-- One short fact on one page, in order. Its sources are its citations. user: a user wrote or edited it.
CREATE TABLE IF NOT EXISTS lines (
  id         TEXT PRIMARY KEY,
  page       TEXT NOT NULL REFERENCES pages (slug),
  pos        REAL NOT NULL,
  text       TEXT NOT NULL,
  origin     TEXT NOT NULL,
  author     TEXT NOT NULL,
  user       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lines_page ON lines (page, pos);
-- WAKE: the orientation sleep writes. One row.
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
-- Every version of every line, page, WAKE and journal entry, with who wrote it. An ID is never used again, so an
-- undone night can put back the ones it dropped (AUTOINCREMENT).
CREATE TABLE IF NOT EXISTS revisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item       TEXT NOT NULL,
  body       TEXT NOT NULL,
  author     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_item ON revisions (item, id);
-- A line's sources (the entries it came from) and the IDs its text cites; rebuilt on every write.
CREATE TABLE IF NOT EXISTS citations (
  src TEXT NOT NULL,
  dst TEXT NOT NULL,
  PRIMARY KEY (src, dst)
);
CREATE INDEX IF NOT EXISTS citations_dst ON citations (dst);
-- A message that supplied a deleted line can no longer supply new memories. Multiple lines can
-- share a source. Keep only its canonical entry ID, independent of the deleted lines.
CREATE TABLE IF NOT EXISTS excluded_sources (entry TEXT PRIMARY KEY) WITHOUT ROWID;
-- Reserve deleted line IDs, record threads whose memories were kept and date the last forget or rewind.
CREATE TABLE IF NOT EXISTS tombstones (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  deleted_by  TEXT NOT NULL,
  deleted_at  TEXT NOT NULL
);
-- One sleep run. until: entries written before it are covered; phases: JSON of each phase's thread and
-- whether it finished. The watermark is the latest until whose tidy finished. Kept 90 days (pruneSleepRuns).
-- undo: each line and page the run changed, as it was before (null: it didn't exist), so Undo can put them
-- back; NULL once memory was deleted after it, since it may hold what went.
CREATE TABLE IF NOT EXISTS sleep_runs (
  id          TEXT PRIMARY KEY,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL,
  skip_reason TEXT,
  until       TEXT NOT NULL,
  phases      TEXT NOT NULL DEFAULT '{}',
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  undo        TEXT
);
-- A person's line for tonight's dream (docs/sleep.md, "Focus").
CREATE TABLE IF NOT EXISTS sleep_focus (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  text   TEXT NOT NULL,
  set_at TEXT NOT NULL
);
-- What the agent would like to raise after a night: a thought, a question or a persona suggestion. source: what
-- it came from (a journal entry, a page, a proposal); thread: the chat started from it; project: the
-- project whose Tidy raised it (NULL outside projects), so it never reaches WAKE or a chat outside that project.
CREATE TABLE IF NOT EXISTS sleep_items (
  id         TEXT PRIMARY KEY,
  run        TEXT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  source     TEXT,
  thread     TEXT,
  project    TEXT,
  dismissed  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- The user's unsent composer text, one per thread: kept here, encrypted, never in the browser.
CREATE TABLE IF NOT EXISTS drafts (
  thread     TEXT PRIMARY KEY REFERENCES threads (id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- A thread's checklist (DESIGN.md, Projects): the steps the agent keeps, as JSON.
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
-- Full-text indexes (derived): lines, each with its page's title, and logged entries, apart, so a search of the few
-- lines never ranks the many entries; never the journal. secure-delete: a deleted row's words leave the index at once.
CREATE VIRTUAL TABLE IF NOT EXISTS search_lines USING fts5 (id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS search_entries USING fts5 (id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2');
INSERT INTO search_lines (search_lines, rank) VALUES ('secure-delete', 1);
INSERT INTO search_entries (search_entries, rank) VALUES ('secure-delete', 1);
-- Where each indexed item's row is, since FTS5 can't look up an UNINDEXED column, and the Embeddings model that has been
-- through it (a vector, or marked skipped); NULL: none yet. The embedder reads what waits by the index, not every row.
CREATE TABLE IF NOT EXISTS search_rows (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL CHECK (kind IN ('line', 'entry')),
  row   INTEGER NOT NULL,
  model TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS search_rows_model ON search_rows (model);
`;

/**
 * Vectors (derived) over what the search index holds, for recall by meaning
 * (docs/memory.md, "Recall by meaning"): one row per indexed item and the model that
 * made it; `vec` is float32 little-endian, NULL for an item the model skips;
 * `refused` is 1 where the model refused the item's text.
 */
export const VECTORS_SCHEMA = `
CREATE TABLE IF NOT EXISTS vectors (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL,
  model TEXT NOT NULL,
  vec   BLOB,
  refused INTEGER NOT NULL DEFAULT 0
);
-- A model's counts (vectorCount), and the vectors it holds (the in-memory copy's size and load).
CREATE INDEX IF NOT EXISTS vectors_model ON vectors (model, refused);
CREATE INDEX IF NOT EXISTS vectors_held ON vectors (model) WHERE vec IS NOT NULL;
`;

/**
 * How often the agent reached each line and page, per hour (docs/memory.md, "Recall counts"): automatic recall, a `recall`
 * tool hit or `read_memory`. IDs and numbers only, kept 31 days, for Status's Memory use card. A row for another pool's
 * memory carries its prefix (`general/l:…`), counted where the thread ran.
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
 * Tone notes (docs/memory.md, "Tone notes are not memory"): how the agent meant each paragraph of a
 * reply to sound, kept apart from its entry so no reader of entries (the agent's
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
 * What each dream read (docs/memory.md, "Dreams"): the IDs of the lines, pages and threads its session was shown,
 * another pool's with its prefix. IDs only. A dream goes when something it read is deleted.
 */
export const DREAM_READS_SCHEMA = `
CREATE TABLE IF NOT EXISTS dream_reads (
  journal TEXT NOT NULL,
  id      TEXT NOT NULL,
  PRIMARY KEY (journal, id)
);
CREATE INDEX IF NOT EXISTS dream_reads_id ON dream_reads (id);
-- What went from memory without being deleted: a line sleep folded into another (into_id), or a page its lines moved off
-- (NULL). A dream that read it goes only when the line that has its words does. IDs only.
CREATE TABLE IF NOT EXISTS folded (
  id      TEXT PRIMARY KEY,
  into_id TEXT
);
CREATE INDEX IF NOT EXISTS folded_into ON folded (into_id);
`;

/**
 * Wake-ups (DESIGN.md, Projects): a thread's note to itself for later. Fired ones stay a day, for the daily cap.
 * `source` marks CI and review wakes, so the agent's own wake-up cap doesn't hold them back (DESIGN.md, CI wakes).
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
