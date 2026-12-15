import type { Db } from "../db.ts";

/** The settings key holding lines about models rewritten under the user, until they dismiss them. */
export const NOTICE = "models_notice";

export function addNotice(db: Db, lines: string[]): void {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(NOTICE) as { value: string } | undefined;
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(NOTICE, JSON.stringify([...(row ? JSON.parse(row.value) : []), ...lines]));
}

/** Endpoint tables. In self.db they hold the shared endpoints; in user.db, the user's own. */
export const ENDPOINT_SCHEMA = `
-- A model server. id is permanent; name is a label that can change. kind is
-- declared by whoever adds it (cloud or local), never inferred.
CREATE TABLE IF NOT EXISTS endpoints (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL CHECK (kind IN ('cloud', 'local')),
  api        TEXT NOT NULL,
  base_url   TEXT NOT NULL,
  api_key    TEXT,
  created_at TEXT NOT NULL,
  -- The first failed check since the last one that answered; NULL while it answers.
  down_since TEXT,
  -- A model host (api 'host'): its addresses in order (JSON) and its pinned key fingerprint.
  addresses  TEXT,
  pin        TEXT,
  -- When a plain endpoint was paused by hand: fallbacks skip it until it is resumed. NULL while it runs.
  paused_at  TEXT
);
-- Each model an endpoint offers, with a permanent id. found: what discovery
-- reported (context window, capabilities); hand: what was set by hand, which
-- wins. manual: added by hand rather than discovered. missing_since: when
-- discovery stopped listing it.
CREATE TABLE IF NOT EXISTS offerings (
  id            TEXT PRIMARY KEY,
  endpoint      TEXT NOT NULL REFERENCES endpoints (id) ON DELETE CASCADE,
  model         TEXT NOT NULL,
  found         TEXT NOT NULL DEFAULT '{}',
  hand          TEXT NOT NULL DEFAULT '{}',
  manual        INTEGER NOT NULL,
  missing_since TEXT,
  created_at    TEXT NOT NULL,
  UNIQUE (endpoint, model)
);
-- Sampling settings per offering (JSON). In self.db, a shared offering's values;
-- in user.db, the user's own: for their offerings, or over a shared one's.
CREATE TABLE IF NOT EXISTS offering_settings (
  offering TEXT PRIMARY KEY,
  settings TEXT NOT NULL
);
-- Access tokens for gated repositories, by hub (huggingface, modelscope). In
-- self.db, one an administrator shares; in user.db, the user's own.
CREATE TABLE IF NOT EXISTS hub_tokens (
  hub   TEXT PRIMARY KEY,
  token TEXT NOT NULL
);
-- Offerings declared the same model, in preferred order (members: a JSON list of offering IDs).
CREATE TABLE IF NOT EXISTS model_groups (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  members    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** Redirects and their bookkeeping, in self.db only. */
export const REDIRECT_SCHEMA = `
-- A replaced offering points at its replacement; a removed one (to_id NULL) is a tombstone.
-- label: the old offering's endpoint label and model, for the notice.
CREATE TABLE IF NOT EXISTS offering_redirects (
  from_id    TEXT PRIMARY KEY,
  to_id      TEXT,
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- The users who haven't rewritten their lists for a redirect yet. A redirect
-- with no pending user left is deleted.
CREATE TABLE IF NOT EXISTS redirect_pending (
  from_id TEXT NOT NULL,
  user    TEXT NOT NULL,
  PRIMARY KEY (from_id, user)
);
-- The shared offerings each user's lists name, refreshed when they change, so
-- Clean up can say where a shared model is used and pruning can leave it alone.
CREATE TABLE IF NOT EXISTS shared_refs (
  user TEXT NOT NULL,
  ref  TEXT NOT NULL,
  PRIMARY KEY (user, ref)
);
CREATE TABLE IF NOT EXISTS shared_refs_indexed (
  user TEXT PRIMARY KEY
);
`;

/** Model choices, in user.db. An entry is a JSON list of ModelRefs. */
export const MODEL_CHOICE_SCHEMA = `
-- A thread's own choice for a task, which beats the preset.
CREATE TABLE IF NOT EXISTS thread_models (
  pool   TEXT NOT NULL,
  thread TEXT NOT NULL,
  task   TEXT NOT NULL,
  entry  TEXT NOT NULL,
  PRIMARY KEY (pool, thread, task)
);
-- Models the user starred; pickers show them first.
CREATE TABLE IF NOT EXISTS starred_offerings (
  offering TEXT PRIMARY KEY
);
-- General threads switched to local-only. Private threads are always local-only.
CREATE TABLE IF NOT EXISTS local_only_threads (
  thread TEXT PRIMARY KEY
);
-- A thread's own preset, thinking setting and Fallback switch (null follows
-- the user's default), and the most context it plans for (null: the model's
-- whole window).
CREATE TABLE IF NOT EXISTS thread_choices (
  thread      TEXT PRIMARY KEY,
  preset      TEXT,
  thinking    TEXT,
  fallback    INTEGER,
  context     INTEGER
);
-- Which model answered each call, and why a fallback was used. Never prompt text.
CREATE TABLE IF NOT EXISTS model_calls (
  id       INTEGER PRIMARY KEY,
  at       TEXT NOT NULL,
  pool     TEXT NOT NULL,
  thread   TEXT NOT NULL,
  task     TEXT NOT NULL,
  offering TEXT NOT NULL,
  label    TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  kind     TEXT NOT NULL,
  fallback TEXT,
  note     TEXT,
  -- The turn's counts and times, once it ends: never text.
  prompt_tokens INTEGER,
  output_tokens INTEGER,
  window        INTEGER,
  ttft_ms       INTEGER,
  gen_ms        INTEGER,
  processed     INTEGER,
  -- A speech call's seconds of audio, heard or spoken: never the audio or its text.
  audio_seconds REAL,
  -- An image or video call's sampling on its host (ms and steps), what it made and the first one's pixels: never the picture.
  sampling_ms INTEGER,
  steps       INTEGER,
  images      INTEGER,
  pixels      INTEGER,
  -- 1 when an image upscale took a clip, so it counts as a clip: null otherwise.
  clip        INTEGER,
  -- Prompt tokens read from the server's cache, when it says.
  read_tokens INTEGER
);
-- Durable token totals within each pool, folded from model_calls: input and output apart, for the usage table.
CREATE TABLE IF NOT EXISTS call_totals (
  pool TEXT NOT NULL, thread TEXT NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0, gpu_ms INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pool, thread, label, kind)
);
`;

/** Named model presets and the two columns' state, in user.db (docs/models.md, "Presets and lists"). An entries value is a JSON object of `{ task: Entry }`. */
export const PRESET_SCHEMA = `
-- A named map of task to entry, with a scope: private takes local models only,
-- general mixes local and cloud. builtin is null for user presets. Names are
-- unique per user ignoring case (the index).
CREATE TABLE IF NOT EXISTS model_presets (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  scope      TEXT NOT NULL CHECK (scope IN ('private', 'general')),
  builtin    TEXT CHECK (builtin IN ('local', 'cloud')),
  entries    TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS model_presets_name ON model_presets (lower(name));
-- The two columns' state: the preset each follows, or (when preset is null)
-- its Custom entries and the preset those came from, for Save to.
CREATE TABLE IF NOT EXISTS model_columns (
  column      TEXT PRIMARY KEY CHECK (column IN ('private', 'general')),
  preset      TEXT,
  from_preset TEXT,
  entries     TEXT NOT NULL DEFAULT '{}'
);
`;
