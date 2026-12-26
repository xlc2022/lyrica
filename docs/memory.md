# Memory

**Status: agreed.** The sleep cycle is in [sleep.md](sleep.md).

The requirements are:

1. The agent decides what to save without a question.
2. The agent gets a memory when it is relevant, without an instruction to
   look.
3. The user can search and edit the memories of the agent.
4. For each memory, you can see its source.
5. A project keeps its memory apart from the memory outside projects.

## Pages and lines

Memory is the conversations and **pages** made of short **lines**.

| | What it is | Written by | Sources |
|---|---|---|---|
| **Threads** | Pi session entries: what was actually said | Pi, stored by `lyricad` | none |
| **Lines** | One fact, preference or decision each, in a sentence or two | The agent in conversation (`remember`), sleep's Tidy for what a conversation did not save, or the user in the memory browser | The message that it came from |
| **Pages** | One subject each: a title, a one-line summary and its lines, in order | Whoever writes the first line | none: a page is its lines |
| **WAKE** | First-person orientation outside projects: what is in motion and what is unresolved | Sleep | none |
| **Journal** | The dreams of sleep, for the user to read. Disconnected: no recall, search, `read_memory`, prompt or WAKE contains it ([sleep.md](sleep.md), "Dream") | Sleep | none |

- **A fact is in one place.** A line is written one time, on the page of
  its subject. There is no second layer that repeats it.
- **A correction is in place.** `remember` with `replaces` puts the new
  words in the place of the old line. The line keeps its ID, and the old
  words stay in its history.
- **What the user wrote is authoritative.** A line or a page that the user
  wrote or edited is marked (`user`). The agent and sleep can't change,
  merge, move or delete it. If a conversation contradicts it, Tidy raises
  a question.
- **Two pages are special.** `p:about-user` is the page about the user.
  `p:project-<id>` is the main page of a project. Each is made when the
  first line is saved on it by its ID.

### No tags

A page is the only way to group memory. A line has its page and its text,
and nothing else: no tag, no category, no folder. `remember` has no
parameter for one, and the schema has no column for one (the tests of
`core/test/pages.test.ts` and `extension/test/extension.test.ts` fail if
either comes back).

The earlier store let each note carry free-form tags. They grew into
hundreds of near-duplicates that nothing kept in order. The subjects of
memory are now the page index, which has a cap and which Tidy keeps short.

### Caps

Each cap is in characters, in `core/src/store/caps.ts` (`MEMORY_CAPS`). The
store enforces each where memory is written. A write that would pass a cap
is refused, and the refusal says what to merge or shorten. Nothing is cut
to fit, in storage or in the prompt. The pages of a deleted project can
bring the index outside projects past its cap. Then a write that makes that
index longer is refused, and one that makes it shorter is accepted.

| Cap | Value | Why this value |
|---|---|---|
| One line | 500 | One fact in a sentence or two, with space for a name, a date and a reason. Claude has no limit for one fact; a line stays short because search finds one line and shows the lines near it. |
| One page | 16,000 | Approximately 4,000 tokens. It is the 16,000 characters at which the memory tool of Claude cuts a file view, so `read_memory` gives a full page whole. |
| The page about the user | 16,000 | Each conversation outside a project gets it whole. It has the cap of a page. |
| One page index | 25,000 | Approximately 6,250 tokens. It is the 25 KB that Claude Code loads of its memory index at the start of a conversation. One index is the pages outside projects with one line for each project, or the pages of one project. |

The values assume a context window of 262,144 tokens or more, which is what
the models in daily use have. A conversation that gets the most memory (a
private thread of a project with Outside memory on) gets approximately
35,000 tokens of it.

The eval `evals/memory-continuity.eval.ts` is the measure for a change of
these values. `evals/memory-pages.eval.ts` measures recall over pages of
lines, with and without the reranker, across pools, and Tidy's corrections.

## Storage

Memory is in encrypted SQLite (SQLCipher), with separate databases for each
user and pool:

```text
runtime/
  self.db                      shared: persona (with revisions), global settings, and the users
                               index (login, admin flag, profile, password-wrapped key, recovery copy)
  users/<user-id>/
    user.db                    endpoint and model settings
    general.db                 threads, entries, pages, lines, WAKE, journal, index
    private.db                 same tables, private pool
```

Each user (one of the personas of the owner) has their own databases,
endpoint settings and memory pools. The persona of Lyrica is the only thing
that users share.

- **Two pools for each user.** The **general** pool can use cloud models or
  a custom endpoint. The **private** pool can use only a custom endpoint.
  Nothing in the private pool ever goes to a cloud model.
- **Separate files, separate keys.** The code of a general thread opens
  only `general.db`. Thus private memory cannot go to a general context by
  error. A private thread opens the two databases: it reads general memory
  and writes only to its own database. This is safe because private threads
  run only on a custom endpoint.
- **Threads are also stored in the database.** The daemon runs Pi sessions
  with an in-memory session manager
  (`SessionManager.inMemory(cwd, opts, entries)` in Pi 1.6). It loads
  entries from the database and writes new entries back. Each interface
  goes through `lyricad`. Thus no thread is ever written as a plaintext
  file.
- **Full-text search is in the encrypted database** (FTS5). The vectors for
  recall by meaning (`vectors`) are there too. There is no plaintext index
  and no index server.
- **Backups** are encrypted (restic or borg). Memory never goes into a git
  repository.

### Unlocking

- The `lyricad` passphrase unlocks `self.db`. As a service, `lyricad`
  starts locked, and the web UI shows an unlock page.
- The password of each user unlocks the databases of that user at login.
- A recovery copy of the key of each user is kept in `self.db`. It lets an
  administrator set a new password without the loss of data. Thus a person
  who can unlock `self.db` can open the memory of each user, the private
  pool included (DESIGN.md, "Users").
- "Save credentials" (for `lyricad` or for a user) keeps the key with
  systemd credentials, sealed to the TPM if one exists. This exchanges
  protection for convenience, and the settings page says so.

### Tone notes are not memory

When the Read aloud model uses a tone, the tone notes for agent replies
(docs/daemon.md, Speech) are kept in the `tones` table of the pool, by
entry. They are never in the entry.

- All that reads a thread reads entries: the context of the agent, recall,
  search, sleep, export, and the web UI. Thus none of them sees a tone
  note.
- Read aloud is the one reader (`PoolStore.tones`).
- A note goes when its entry goes.


### Tables

The tables in a pool database are in `core/src/store/schema.ts`, with one
line of reason each: `threads`, `entries`, `pages`, `lines`, `wake`,
`journal`, `revisions`, `citations`, `tombstones`, `excluded_sources`, `sleep_runs`,
`sleep_items`, `sleep_focus`, the FTS5 tables `search_lines` and
`search_entries` with their row map `search_rows`, and the tables of
the other features of a pool (`wakeups`, `routines`, `watches`, `skills`,
`vectors`, `renames`, `recalls`, `artifacts`, `command_outputs`, `tones`,
`dream_reads`, `folded`).

A new pool database gets all of them in one baseline step of
`core/src/migrations.ts`. Each later change is a numbered pool step there,
never DDL in the memory module. While every deployment starts again from
empty databases (the operator, 2026-12-21), a change goes into the
baseline itself, and the pool's version and floor go up with it. A database
made before it is refused, and must be wiped.

**Indexes.** Each query that runs on every turn or on a user's action
reads an index, not every row, so its time stays the same as a pool
grows. The indexes are in `schema.ts` with the query each one serves:
when the user last spoke (`entries_user_at`), logged entries by time
(`entries_at`: sleep's material, the Recent layer), the copies a branch
holds (`entries_orig`: a rewind, a rewound entry read at its copy), and a
model's vectors (`vectors_model`, `vectors_held`).

**Routine labels.** Routine labels stay encrypted in their own pool: an
optional one-line title (80 characters) and a description (300 characters),
checked after credential removal.

- Metadata edits keep omitted fields and clear a label that is given as
  empty.
- Metadata edits never change execution notes, schedules, destinations, the
  paused state or firing times.

**Derived tables and deletion.** `citations` and the search indexes are
derived from the lines and the entries. A deletion runs with
`secure_delete` on, and both FTS5 tables are made with FTS5's
`secure-delete` option, so a deleted row's words leave the index in the
same statement. Thus removed text does not stay in free pages or in old
index segments, and no deletion merges the whole index.

### IDs

IDs are `t:<thread>`, `e:<thread>#<n>`, `l:<hex>`, `p:<slug>`,
`j:<date>-<hex>` and `wake`. A thread ID is, for example, `web/3f7a2c9b`.

- **Subagents and children.** The thread of a subagent is created with its
  parent and `subagent: true`. Thus the UI can nest it.
  `listThreads({ parent })` returns the subagents of a thread, and
  `listThreads({ parent, children: true })` returns its other child
  threads. A child thread that the agent starts has `child: true`. The
  store refuses a child of a child.
- **Entry numbers** are never used again. After a rewind removes the last
  entries, the next entry gets a number above them (`threads.cut`). Thus a
  tombstone or a source for a removed entry can never refer to a new
  entry.
- **Line IDs** are never used again. The tombstone of a deleted line holds
  its ID.

### Sources and citations

The **sources** of a line are the messages that it came from
(`e:web/3f7a2c#41`). `remember` sets the source to the message of the turn.
The text of a line can also name a page, a thread or a message inline
(`[p:homelab]`, `[t:web/3f7a2c9b]`). The `citations` table holds both.
Thus "came from" and "used in" are cheap queries, and a deletion finds each
line that rests on what was deleted.

Example page ("Proxmox homelab", `p:proxmox-homelab`):

```text
- [l:5c1e02aa] The cluster has three nodes.
- [l:9f3b77d1] [[u:7c1e]] wants the cluster off the old NAS before winter.
- [l:a81c4e20] The backup job on node 2 is the open risk.
```

The lines are stored with a user token (see
[Names and pronouns](#names-and-pronouns)). Each reader, the agent
included, sees them with the current name: "Sam wants the cluster…".

## Names and pronouns

Users can change their display name and pronouns at all times in settings.
Stored memory never needs a rewrite when they do.

**In storage**, lines and pages refer to users by token, never by name:

| Token | Renders as (for she/her) | Renders as (for they/them) |
|---|---|---|
| `[[u:ID]]` | Sam | Sam |
| `[[u:ID:obj]]` | her | them |
| `[[u:ID:poss]]` | her | their |
| `[[u:ID:poss-pro]]` | hers | theirs |
| `[[u:ID:refl]]` | herself | themself |

- **No subject-pronoun token.** "She is" and "they are" need different
  verbs. Thus, in the subject position, memory text uses the name token.
  The other pronoun forms never change the verb, thus they can be changed
  freely.
- **Writing.** The agent uses `{user}`, `{user:obj}` and so on for the user
  in the current conversation. The instructions of the agent and the
  description of the `remember` tool specify this. The store changes these
  into `[[u:ID…]]` tokens on write. Mentions of people who are not users
  are plain text.
- **Conversations.** A conversation is mentioned by ID (`[t:THREAD]`,
  `[e:THREAD#N]`), never by its title. Thus a rename never leaves stale
  text.
- **Reading.** Each read path (context assembly, tools, the memory browser)
  renders tokens with the current profile of the user. The agent and the
  user see natural text. A token for a deleted user renders as "a former
  user", and its pronoun forms as they/them. The stored token form shows
  only in the "raw" view of the browser.
- **WAKE and the journal are plain text.** They are written again at each
  sleep. Tokens would only make the narrative voice less natural. After a
  change, they become correct at the next sleep.
- **Threads are never written again.** They are the record of what was
  said, the old name included. The "who you're talking with" section of the
  context lists the current name and pronouns, plus previous names with
  dates. When an old transcript uses a previous name, the agent can
  identify the person.

Tokens are rendered from the profile. Thus a rename applies in all
locations immediately. Nothing is written again, indexed again or slept
again.

Search operates on the stored text. Before a search, each user name in the
query (current or previous) is changed into the token of that user. Thus a
search for "Sam" finds lines that are stored as `[[u:7c1e]]`.

<a id="retrieval-how-she-knows-to-look"></a>


## What a conversation is given

`openThreadView` opens a thread with its **scope**: its pool, its project
and the Outside memory setting of the project (`scopeOf` in
`core/src/store/memory.ts`). Search, `read_memory`, the page index and the
prompt sections take only that scope. The model has no parameter that
widens it.

| | Always in the prompt | On the first message | On demand |
|---|---|---|---|
| Outside projects | The persona, the page about the user (complete), WAKE, the page index | The sections of pages that match the message | `recall`, `read_memory` |
| In a project | The persona, the instructions of the project, its main page (complete), its page index. With **Outside memory** on: also the page about the user and the page index from outside | The same, in the scope of the thread | The same, in the scope of the thread |

- **The page index** has one line for each page: its ID, its title and its
  summary. The index outside projects also has one line for each project,
  with the title and the summary of its main page and no ID. The lines are
  in the order of their IDs, not of their last change. Thus a saved line
  does not send the index again to open conversations.
- **A private thread** also gets the page about the user and the page index
  of general memory, with the prefix `general/`. The private page about
  the user comes first.
- **Nothing is cut.** The caps above are smaller than the budgets of the
  prompt sections (`extension/src/assemble.ts`).

### Recall

Automatic recall runs on the first message of the user in a thread, and on
the first message of the user after a compaction. It runs at no other
time. A turn that a hidden message starts (a report of a child thread, a
delegate result) never runs it. The prompt of a routine or of a wake-up is
a message as that of the user is: in a thread that a routine started, it is
the first message, so recall runs for it and not for the first message that
the user sends there later. The agent uses `recall` then.

1. It searches the lines of the scope for the message, by words and by
   meaning (below). Past messages are not searched. Lines that the prompt
   already holds whole (the page about the user, the main page of the
   project) are left out before the search takes its best ones, so they
   never take the place of a new fact.
2. With a Reranking model, the model selects the lines that are about the
   message ("Reranking" below).
3. Each line is shown on its page, with the line before and after it.
   Lines of one page come as one section, under the title of the page, in
   the order of the page. Ranges that touch are merged, and `- …` marks a
   gap between ranges apart. The pages come in the order of their best
   hit.
4. The section fits the `recall` budget (8,000 characters). The hits go in
   first, the best first; then the lines around them, while there is room.
   A hit that does not fit is left out whole. Thus no cut drops a chosen
   fact, and the budget never cuts the section.

The turn message keeps what recall showed, by ID (`details.recalled`: the
hits as `lines`, the lines around them as `context`, the `pages`, `words`
for a search by words only, and how the judge took part as `judge`). The
"Recalled" marker of the thread comes from it: it lists the hits, not the
lines around them.

After that, the agent looks with its tools. The prompt tells the agent to
use `recall` before it says that it does not remember.

### The tools

| Tool | What it does |
|---|---|
| `remember` | Saves lines. Each has its page (an ID from the page index, or a title and a summary for a new page) and its text. `replaces` corrects a line in place. See "Writing" below. |
| `recall` | Searches the lines and the past conversations of the scope, by words and by meaning. A line hit shows its page. A message hit shows who said it, the date, the title of its thread and, for a short reply, the message that it answered. |
| `read_memory` | Opens a page or a line by ID, or reads the conversation around a message (`e:…`) or the start of a thread (`t:…`). `page` reads the messages before or after. |

A subagent gets `recall` and `read_memory` only.

### Search

`search` on the full-text indexes (FTS5) matches the words of the query
against the lines and the logged entries. The row of a line also contains
the title of its page. Thus a search for the subject finds its lines.

- Lines and entries have separate tables (`search_lines`,
  `search_entries`). A search for lines reads only the lines, so it is
  fast and it finds a line that many messages outrank on the same words.
  A search for both kinds ranks each table and merges the two lists by
  score (BM25), as it merges the hits of two pools.
- `search_rows` maps each item to its table and row, because FTS5 cannot
  look up an `UNINDEXED` column. A changed or deleted item is a point
  delete.
- Chinese, Japanese, Korean, Thai, Lao, Khmer and Burmese text goes into
  the index one character a word (`UNSPACED` in `core/src/store/refs.ts`),
  and a word of a query in one of them is a phrase of its characters. Thus
  a word is found inside a clause. The words of such a query come from
  `Intl.Segmenter`, without common particles. An Embeddings model gets the
  text as it was written.
- A query of more than 32 content words searches 32 of them: its quoted
  words (`"…"`, `` `…` ``, up to 8), its last 16 words, then its first.
  Thus a question after a long pasted text is still searched. The query
  by meaning uses the whole message.
- A thread never finds its own entries that are still in its context
  (`excludeThread`, `keepBefore`).
- The entries of sleep's own threads and of unlogged threads are never
  indexed.
- The journal is never indexed.

**Across pools.** A private thread reads its own pool and general memory
(`searchView` in `core/src/store/memory.ts`). Each pool ranks its own
lists (`ranked`). Then the lists are merged before the fusion: the hits by
words of all pools in one list by score (BM25), and the hits by meaning in
one list for each model by cosine. Thus the first hit of a small pool does
not tie with the first hit of a large pool. Each pool fused alone gives
each first hit the same score, so a weak hit could come first.

### Recall by meaning

Decided 2026-11-01.

With the words, each search can contain the query as a vector for each
pool (`vectors: { general?, private? }`), each from the model that made
that pool's vectors (`Models.indexModel(userId, pool)`: the first model of
the pool's own Embeddings list, the Private column's for the private
pool).

**The `vectors` table.** The pool keeps a `vectors` table, derived from the
index. It has one row for each indexed item and the model that made it. The
row contains the vector as float32, or nothing for an item that the model
skips (a tool result, a message with no spoken words).

**The scan.** `nearest(model, vec, limit)` scans the vectors by cosine and
keeps those at or above `VECTOR_FLOOR` (0.5). The scan runs in memory
(`store/vector-cache.ts`).

- Before the first search by meaning of a pool, `warmVectors` reads its
  vectors one time. It reads for 5 ms, then lets `lyricad` do other work
  (read at once, 50,000 vectors held its one thread for 1.8 s). A search
  that did not wait for it reads them at once. The copy
  keeps each as a unit vector at one byte for each number (approximately
  1 KiB for a message with a 1,024-number model). All connections to that
  file share the copy.
- Each writable pool connection has temporary triggers that name the vector
  rows that it changes (`watchVectors`, set by `Memory`). The next search
  reads only those rows again.
- The scan is a WebAssembly SIMD loop (`store/vector-scan.ts`, with its
  source). It takes sixteen numbers at a time.
- The rounded scores select the candidates: each item that the rounding
  could have kept out of the best ones, up to 1,000. They are scored
  again from their stored float32. Thus the results and the scores are
  exactly those of a scan of the table.
- The copy is sized for the rows that hold a vector (`vectors_held`), so
  skipped items (tool results, messages with no words) take no room.
- All pools together stay below `VECTOR_CACHE_BYTES` (2 GiB, with a copy
  and the IDs counted while it grows). The pool that was used least recently is
  released first. A pool that is too large alone is scanned from disk, as
  before.
- The vectors of a pool leave memory after 15 minutes without use, and when
  its user locks, the user is deleted, or the pools of the user are wiped.

**Fusion.** `search` combines that list with the keyword list by reciprocal
rank (`RRF_K` 60). Thus an item that is found by the two methods comes
first, and an item that shares no word with the question is still found.

- `kinds`, the areas of the scope, `excludeThread` and `hide` apply to the
  two sides.
- On the side of meaning, only what fits (the `kinds`, the areas and
  `hide`) is a neighbour: the scan asks about each item close enough to
  be kept and skips the others before it keeps the nearest, in memory and
  on disk. Thus nearer messages, or lines in another project, never push
  out a line that fits, and one scan is enough. The search takes the
  nearest `limit × 2`, and twice as many, up to `SCAN` (2,000), only when
  some of them give no hit (a message with no words, or one still in the
  context of the thread).

**One model for each index.** Vectors are compared only in one model.
`putVectors(model, rows)` removes the rows of all other models. Thus a
changed Embeddings list embeds the pool again from the start. Keyword
recall operates during that time. A short outage of the listed model does
not do this: the embedder never stores what a fallback model answers, and
waits for the listed one (docs/daemon.md, "The embedder").

**The write race.** A row that contains `seen` and `row` (the index text
and the row that `unembedded` read) is stored only if that row still holds
the same id and text. This is a point lookup, and it is correct also when
FTS5 uses a row number again.

- Thus an item that is deleted or written again while the model works gets
  no vector. It does not get a vector that stays after it or that describes
  its old words.

**What has no vector yet.** `unembedded(model, limit, excludeThreads, ids?)`
lists the items with no vector. The optional IDs restrict a fresh check
to the items about to be sent. Each query builds the excluded thread and
project page sets once.

- `search_rows` names the model that has been through each item (a
  vector, or marked skipped), and a new or rewritten item names none.
  `unembedded` reads the items that name another model or none by that
  column's index, so each embedder pass reads only what waits. Another
  model's vectors go when the new model stores its first, and their items
  then name none. Thus they wait for whichever model comes next, the
  earlier one included. An item that names a model but has lost its vector
  waits again at the embedder's first pass after a start
  (`requeueLostVectors`).

- For a message, it uses the spoken words. For all items, it uses a maximum
  of 1,500 characters.
- It never lists the entries of sleep: they are never indexed.
- It never lists the entries of the named threads, the lines that cite
  them, or the lines on the pages of a named project (also a deleted one).
  The embedder uses this to keep the words of a local-only thread
  from a cloud model.
- `vectorCount(model)` gives the progress, and how many items the model
  refused. Administration → Status shows both for each pool on its Memory
  line ("· 3 refused" in warn colour), so a refusal is not hidden. An item is
  refused only for its text (`400`, `413` or `422`, or the `invalid` or
  `too_large` of a host). While the server is away, lacks the model or refuses the
  key, the items wait and the embedder tries again.

**Embedding calls.**

- Embedding calls are not recorded in Model calls. Each turn makes one call
  for its query, and the embedder makes one call for each batch. These are
  bookkeeping, not calls that the agent selects.
- Automatic recall and the `recall` tool embed their text through the
  `embed` of the thread (in lyricad: `models.queryVectors(call, text,
  pools)`, with a maximum of eight seconds). Queries over 2,000 characters
  keep their first 1,000 and last 997 characters (`queryText`) so a question
  after pasted text still reaches the embedder without overflowing its
  context. It asks each pool's index
  model, each model once, in the thread's context. Thus a private or
  local-only thread never sends its text to a cloud model: a pool whose
  model is a cloud one is searched by words alone.
- Memory needs an Embeddings model. If it is away, slow or not set, or
  can't be used in the thread, the search uses words only and says so: the
  result ends with a line that tells the agent that a memory with
  different words can be missed (`WORDS_ONLY`, or `wordsOnlyNote` naming
  the pool when only one of two had no vector), and Administration →
  Status shows "No Embeddings model: words only" for the pool. Nothing
  hides the missing model.
- The embedder of lyricad fills the table in the background
  (docs/daemon.md, "The embedder").
- The search of the memory browser (`GET memory/find`) embeds its query
  with the pool's index model, and says when it searched by words only. The `recall`
  of sleep uses vectors as a conversation does.

### Reranking

See [briefs/recall-rerank.md](briefs/recall-rerank.md).

Words and vectors find what is near a message, not what is about it. On a
real memory, most of the five nearest hits were not about the subject, and
no cut-off on their scores separated the two types.

**How it operates.** With a list for the **Reranking** task
(`models.hasList`; without one, recall doesn't ask, and keeps `off`):

1. Automatic recall gets the ten best lines (`RERANK_FROM`) with their
   full text (the `text` option of `search`; the text is never stored or
   logged).
2. Recall asks the model about each hit (`aboutMessage` in
   `extension/src/memory.ts`, through the `rerank` of the thread:
   `models.rerank(call, message, texts)` in lyricad).
3. Hits with a score of `RERANK_BAR` (0.8) or more are shown, with the most
   certain first, to a maximum of five.

A message that nothing is about brings up nothing.

**The model.** The model is a Qwen3-Reranker, which answers one prompt with
"yes" or "no" (`core/src/models/rerank.ts`).

- The prompt is that of the model card, with the instruction of Lyrica,
  the message and the first 1,500 characters of the memory. A message of
  more than 2,000 characters is sent as its first 1,000 and its last 997
  characters, with `…` between (`judgedMessage`). Thus the request after a
  long pasted text reaches the judge. Only lines that recall may show are
  sent.
- All the hits go in one request to `/v1/completions`, as a list of
  prompts, for one token and its alternatives each. The server answers one
  choice for each prompt, its `index` naming the prompt (llama.cpp's
  OpenAI-compatible completions, which model hosts run; vLLM and SGLang do
  the same) and spreads them over its slots.
- The score is p(yes) / (p(yes) + p(no)), requiring at least 0.01 combined
  probability mass on "yes" and "no" so unrelated first-token logprobs fail
  instead of returning 1.0.

**A bad answer fails the call.** An answer without one verdict for each
hit (including a non-integer or out-of-range choice `index`) is an error,
never a partial score. Recall then shows its hits as found, with `failed`.

**What the judge did** is kept with the turn as `judge`, IDs and words
alone: `off` (no Reranking model), `away` (none usable now), `timeout`
(too slow), `failed` (an error or an answer that is not a verdict) or
`judged` (its scores chose the hits, also when it chose none). Thus the
eval can count each case.

**Without a reranker.** The first five hits are shown as found in these
cases:

- there is no Reranking model
- the model is away
- the model has no room adjacent to the chat model of its host. The host
  never unloads a chat model for the request of a reranker (host/API.md).
- the model did not answer in five seconds

**More rules.**

- A private thread or a local-only thread uses the list of the Private
  column. Thus a local model judges its memory, or no model does.
- As with embedding, a rerank is not recorded in Model calls.
- The `recall` tool and the memory browser do not rerank. Those are
  deliberate searches by the agent or the user.


### Recall counts

The counts are for the Memory use card of Status and the Most used order of
the Memory page. Each pool keeps how frequently the agent reached each line
and page, for each hour, in `recalls`:

| Count | When |
|---|---|
| `recalled` | Automatic recall brought the memory into a turn as a hit, after the budget. The lines shown around it are not counted. |
| `searched` | A `recall` search found it. |
| `opened` | `read_memory` opened it fully. |

- The table contains IDs and numbers only. It never contains the message,
  the query or the text of the memory.
- The count of a private thread for a general memory stays in the private
  pool, as `general/l:…`. Thus the general pool learns nothing about
  private threads.
- Messages, journal entries and WAKE are not counted. The threads of sleep
  and a thread that is not remembered are also not counted.
- The deletion of a memory deletes its counts. Rows older than 31 days go
  at the next write.
- Nothing reads the counts back into recall or sleep. They are telemetry
  for the person, not a ranking signal.

## Writing

### Credentials are removed

Before the store saves lines, pages, WAKE, journal entries, sleep items or
memory edits, it replaces recognized credentials with `[secret removed]`.

- This includes private-key blocks, known provider tokens, JWTs,
  authorization values, and assignments with a secret name. A value in
  Markdown backticks is included (password: `x`).
- This also applies to titles, summaries, project instructions,
  revisions and search text.
- Account names and the names of environment variables stay.
- Conversation entries are not changed.
- The shared detector is `core/src/secrets.ts`. It recognizes the shapes of
  credentials, not arbitrary secrets without a label. It does not write
  again memory that is already stored.
- Its time is linear in the length of the text. Thus crafted text cannot
  hold the thread of lyricad. Its test checks it against the earlier
  patterns on random text.
- A label with a secret name and a colon also matches some prose ("Auth:
  OAuth via GitHub"). In memory, that loss is accepted.

### The `remember` tool

`remember({ lines: [{ page, summary?, text, replaces? }] })` saves each
line on its page (`saveLine` in `extension/src/tools.ts`).

- `page` is an ID from the page index, or a title. A title that is not in
  the index makes a new page, and then `summary` is necessary.
- The source of the line is the message of the turn. The model does not
  give it.
- A line whose words are already on the page is not saved again. A line
  that reads much like one that is there is saved, and the answer names
  that line, so the agent can save again with `replaces`. A line with
  `replaces` is saved unless the old line already reads exactly so. Thus a
  correction of one symbol or capital is kept.
- A write past a cap is refused with what to do ("Caps" above).
- A thread writes only its own pool, and only where it is: a thread of a
  project writes the pages of that project, and a thread outside projects
  writes the pages outside projects.
- The prompt tells the agent what to save: what the person would otherwise
  have to say again. It tells the agent not to save what a repository
  already records, or what matters only in this conversation.

Sleep's Tidy has the same tool with a `source` for each line, and
`merge_lines`, `move_lines` and `write_page` ([sleep.md](sleep.md),
"Tidy").

## Workspace activity is memory too

Workspace activity is remembered with conversation:

- **Tool calls and results are thread entries.** Files that were read,
  edits, commands and their output are stored and searchable, as the other
  parts of the conversation are. The error in which a reply ended is also
  stored (a maximum of 1,000 characters). Thus `threads read` and
  `read_memory` show why a turn stopped.
- Large outputs are indexed in a cut form. The full text stays in the
  thread entry, encrypted with all other text.
- **Lines can be about work.** The agent saves what the work settled, for
  example "The node-2 backup job keeps 14 days". The line has the message
  from which it came as its source.
- **What a repository records is not saved.** Its code, its history, its
  docs and a fix that is committed stay in the repository. Progress on
  work that is not complete stays in the thread.
- A folder on an SSH machine is written `<name>:<path>`. Thus it never
  matches the same path on the host or on a different machine.
- **Copies of files are not memory.** File contents stay in the thread
  entry for the read. Lines contain the conclusions of the agent, each
  with its source.

## Projects

A project has its own memory, apart from the memory outside projects. This
is the same in the two pools.

- **The mark.** A page has a `project` (the ID of the project chat) or
  none. The lines of a page belong where the page belongs. The membership
  is stored, not calculated from citations.
- **The main page** of a project is `p:project-<id>`. It holds the
  instructions of the project, which only the user changes (Project
  settings), apart from its lines. Each thread of the project starts with
  it whole.
- **Each thread of a project uses the scope of its project**: the pages of
  the project and the conversations of the project. It finds nothing from
  outside the project or from a different project, as if those were not
  there.
- **Outside memory** is one setting for each project
  (`threads.outside_memory`), off for a new project. When it is on, the
  threads of the project also read what a thread outside projects of the
  same pool reads: the page about the user, the page index and the search
  of the lines and conversations outside projects. They do not get WAKE.
  They still write only the pages of the project.
- **A thread outside projects** sees one line for each project in its page
  index. It does not read the pages or the conversations of a project.
- **A move of a thread into a project** (`foldThread`) moves the lines
  that cite only that thread to a page of the project with the same title.
- **An unlogged project** keeps no memory. Its main page has the title
  "Project" and holds only the instructions.
- **Forgetting a project with its threads** deletes its pages, the words
  of the user on them included.
- **Skills of a project** are project skills in the pool's skills table. Only
  the project chat and its threads read them; universal skills are read by
  every thread. A project's skills go when it is forgotten, even when its
  memories are kept (DESIGN.md, "Skills").

## Threads that aren't logged

Each thread has a **Do not log thread in memory** checkbox. When it is
selected:

- The thread is not indexed. Thus no other thread can recall anything from
  it.
- Sleep skips it. Tidy never reads it.
- The agent cannot save lines in it. `remember` is not offered. The prompt
  says that the thread is not remembered, thus the agent does not promise
  to save it.
- The agent can still *read* existing memory in it.
- The thread is still kept, encrypted. Thus you can scroll back. You can
  forget it as you can all other threads.

**Subagent threads, forks and copies inherit the setting.** When their
parent is unlogged, its subagent threads, its forks, and its copies that
are exported to a different interface are also unlogged. Their checkbox
cannot be cleared. The store refuses to create a logged descendant of an
unlogged thread. Thus this does not depend on a correct interface.

**Exported copies are not processed two times.** A thread that is copied to
a different interface keeps the IDs of the original entries. Sleep and
search treat those entries as already processed. Thus only new entries in
the copy are new material.

**A change of the setting during a thread** affects only what comes after
it:

- **When it is selected:** what is already saved stays in memory.
  Use "forget thread" to remove it.
- **When it is cleared:** entries that were written while it was selected
  are never logged, also later. Each entry records whether it was written
  while unlogged. A copy that is shared with a different user keeps that
  record (docs/daemon.md, "Share with").


## Local-only threads

A General thread that is set to **local-only** keeps its words from all
cloud models, for any purpose, also later (DESIGN.md, "Pools").

Its words are its entries, the lines that cite them, and a page that has
only such lines. (A line that is saved there cites its message.) A
local-only project chat also makes all its project's memory local-only:
every page and line of the project (a line the user typed and an empty page
too, because no thread tells where their words came from), and its entry in
the list of projects that a thread outside projects gets with its page
index. The test is `localOnlyWords(view, models.localOnlyThreads(user))`.

These words are indexed as all other General memory is, but:

- Recall, the `recall` tool and `read_memory` in a thread that is not
  local-only omit them. Its subagents do the same. This is the `keepOut` of
  lyricad, read at each use. A thread may read them only if it was
  local-only when its session opened and is local-only now: a session keeps
  the models it opened with until its turn ends. Thus a switch to
  local-only during a turn hides them at once, and a switch off shows them
  from the next turn.
- A call that a turn makes besides its chat model (the embedding of a
  recall query, the reranker, the thread's title) uses the thread's
  settings at the time of the call, not those of when the session opened.
  Thus a switch to local-only during a turn applies to these calls at once.
  The router reads the switch again just before it asks a cloud model, so a
  call that is already under way (the next fallback, the next piece of a
  message that is read aloud, an image that waits for its turn) stops too.
- A turn that runs on a cloud chat model stops when its thread is switched
  to local-only, before its next request, and the thread shows why
  (`HostedThread.reload`). A turn whose first request is not sent yet is
  sent again on a session with the new settings instead. A subagent on a cloud model stops the same way
  (`parentChanged`).
- General sleep never sees them, with any models. Its material and its
  prompts omit those threads and lines, and its tools hide them. Thus no
  page, WAKE or journal entry contains them. If a thread becomes local-only
  while a session of general sleep runs, that session stops before its next
  request, and the next sleep does its work again.
- A cloud Embeddings model never embeds them (`unembedded`, above). The
  embedder sends each batch to the listed model alone, so a local model's
  batch never falls back to a cloud model (docs/daemon.md, "The
  embedder").

Local-only threads, private threads and their subagents can recall them.
When the switch is set to off, the words can go to cloud models from then,
and so can what the thread recalled from other local-only threads while it
was on: that is in its own entries. The switch asks first and says so.

Two things take words out of the rule, and each says so before the user
agrees:

- A skill that the agent wrote in a local-only thread is read as any other
  skill once the user saves it. The first draft of each such thread says so
  while it waits (`SkillInfo.caution`); later drafts do not repeat it.
- A memory export does not carry the rule. The Export dialog counts the
  lines that it applies to (`MemoryExportInfo.localOnly`).

**After a deletion** the words that stay in memory stay local-only, as long
as they stay:

- A line that is kept (Keep memories, or a line of the user) still cites its
  thread. The ID of the thread stays in `local_only_threads` while memory
  cites it (`PoolStore.restsOn`).
- A page that moves out of a deleted project cites the project chat
  (`citations`, `formerProjects`). For a local-only project, the page and
  each line on it stay out, a line added later too.
- `remember` never writes on a page that its thread cannot see. The title of
  such a page makes a new page.

The switch went with the thread, so the user deletes such a line and writes
it again to give it to cloud models.

## Deletion

Deletion takes effect immediately. Deleting a line leaves the original
conversation readable. The agent can no longer save **any** new memory
from a message that supplied the deleted line. Other lines already saved
from that message stay. To remove the conversation as well, forget the thread.

| What the user deletes | What goes |
|---|---|
| **A line** | Its text, its history, its search row and its vector. A tombstone stays. |
| **A page** | The page and each line on it, as above. |
| **A thread** ("Forget") | The thread, its entries and its subagents. Each line that has the thread or one of its messages as a source goes too, with its history, but not a line of the user. A universal skill the agent saved from it goes unless Keep memories is selected, when it stays active without the thread link; a project skill it saved goes even then. |
| **Turns** (a rewind: Delete from here, Regenerate, Edit) | The entries from one entry on, and each line that has one of them as a source, but not a line of the user. |
| **A project with its threads** | The above for each thread, each page of the project, and every skill scoped to the project. |
| **A project, with its threads or its memories kept** | The project chat, as a thread above, and the instructions of the project, also from the history of its main page. The pages of the project become pages outside projects in the same pool, with their lines. A page that then has no line goes. Every skill scoped to the project goes, even with its memories kept; universal skills its threads saved stay only with Keep memories. |

- **A merged line** has the sources of each line that Tidy merged into it.
  It goes when any of its sources goes. A fact that was merged from two
  conversations is thus forgotten when one of them is forgotten. This is
  deliberate: the store cannot tell which words came from which source.
- **A page with no lines left** goes, unless it holds words of the user (a
  title or summary that the user wrote, or instructions).
- **A line that the user wrote or edited** stays when its thread or its
  messages are deleted. The user deletes it in the memory browser. An edited
  line keeps its sources, but its versions from before the first edit of the
  user go with the conversation.
- **What sleep wanted to raise** (`sleep_items`) goes when its source, or
  what its words cite, is deleted.
- **WAKE** is written again at the next sleep, also when nothing else is
  new.
- **Dreams.** `dream_reads` records which lines, pages and threads each
  dream was shown, with each line of a page it opened. A dream that read
  what was deleted is deleted too. A private dream
  that read general memory goes at the next unlock of the private pool
  (`dreamsOnDeleted`).
- **What sleep folds or moves** is not deleted. `folded` records, by ID,
  the line that each folded line went into, and each page that sleep
  emptied. A dream or a question about a folded line goes when the line
  that holds its words is deleted. A dream stays when only its page was
  emptied.
- **Words copied between pools.** A private thread outside projects reads
  general lines. It can thus save the words of a general line as a private
  line that cites a private message. That private line stays when the
  general line is deleted. Only the prompt guards against this.
- **The undo of a night** is not possible after a deletion, so an undo can
  never bring deleted words back ([sleep.md](sleep.md), "Undo").
- **Sleep's own threads** are never indexed. Each is forgotten 36 hours
  after it was made, and what it wrote is kept.

### Branches

`branchThread(threadId, n)` makes a child thread that contains the entries
up to `n` (and the results of its tool calls). The entries are copied as an
export copies them: each keeps the ID of its original in `orig`. Thus
citations resolve, and search, sleep and Recent see each entry one time, at
its source. When the source thread is deleted, the first copy that is left
becomes the entry (`adoptCopies`): it is indexed under its own ID, and the
other copies, the lines that cite it and any source exclusion use that ID.

- A branch of an unlogged thread is unlogged.
- A rewind of the source keeps what the copy of a branch still holds, and
  search then finds it by the words of the copy. When
  the last thread that holds a message goes or is rewound, the message
  leaves the index and the lines that cite it go.

### Tombstones

A **tombstone** records the deleted line's ID, who deleted it and when.
The ID stays reserved. The pool also records each surviving source
message ID once in `excluded_sources`. Neither record contains message
text or a representation of the deleted words.

For example, a single message mentions a move to Berlin and a new job.
Deleting the line about Berlin keeps an existing line about the job.
If the agent missed the job the first time, sleep can no longer learn
about it from that message. A later message can supply either fact.

- **Reading.** Sleep omits excluded messages from its list of new entries,
  pins, search results, reply context and conversation windows. A private
  session reading general memory respects the general pool's exclusions.
  Ordinary conversation history and search remain available.
- **Writing.** The store checks each source again when the agent saves
  or corrects a line. This also covers deletion during a model call.
  Merging saved lines preserves their sources.
- **Copies.** Branches share the original message ID. The exclusion follows
  a surviving copy if its thread becomes the new source. Forgetting or
  rewinding the last copy removes the exclusion.
- **Scope.** The rule applies to messages, regardless of the proposed
  wording. Another message that repeats the fact can still supply it.
  Exports and bundles omit tombstones and exclusions.

A **thread tombstone** (`t:<thread>`, no sources) is left by a thread that
was forgotten with `keepMemories`: sleep's own threads, whose lines stay.
Not even the title of the thread is kept.

Any other forgotten thread or rewind sets the time in one row
(`forgotten`) that names nothing. `deletedSince` reads it, so the next sleep
writes WAKE again.

## Editing

The user edits memory in the memory browser, through the owner view
(`openOwnerView`), which never serves a model.

- **A page.** The user changes its title and summary, and its lines one
  at a time: an edited line (`PATCH /memory/:pool/l:…`) becomes the
  user's; **Add line** (`POST /memory/:pool/:page/lines`) adds a line of
  the user at the end; a deleted line leaves a tombstone. A write past a
  cap is refused with the store's sentence.
- **A new page** (`POST /memory/:pool/pages`) is a page of the user, empty
  or with its lines.
- **History.** Each write of a line, a page, WAKE or a journal entry is a
  revision with its author and, for a line, the thread that wrote it
  (`revisions`). `POST /memory/:pool/:id/restore` brings back an earlier
  version as a new revision.
- **Counts.** `counts(areas)` gives the number of pages and lines of a
  scope.

## The memory browser

The Memory page of the web UI reads through the owner view. Its layout is
in [ux.md](ux.md), and its routes are in [daemon.md](daemon.md).

- **General** and **Private** show pages outside projects, WAKE and
  Journal for the selected pool. The page about the user appears under
  **Always read**.
- **Projects** lists summaries and page and line counts across visible
  pools. A lock identifies private projects. **Search projects** matches
  names, page titles, summaries and lines. The list omits unlogged projects
  and respects Show hidden. Opening a project with no main page yet
  leaves memory untouched. Saving a summary or the first line creates it.
- **Always read** on a project shows the lines included in each prompt
  in that project. **Other pages** lists the rest of its pages. Project
  instructions remain in Project settings.
- **Search memory** and **Search project memory** find lines and messages
  in the selected scope by meaning and words (`GET memory/find`). A line
  hit opens its page at the line. A message hit opens the thread at that
  message.
- **A page** shows its lines, each with the messages that it came from as
  dated source marks or an indication that you wrote it, its revision
  count, and its own history and Restore.
- **Markers.** A thread's recall and remember markers read their lines
  and pages through `GET memory/:pool/marked`; Undo on a remembered line
  deletes it as Delete… does.
- **The Journal** layer shows the newest dream, with a link to the full
  history. This is the only place that reads the journal.
- **Private.** With Show private off, nothing of the private pool shows.
  A general page never shows the words of a private line that names it.

## Export and import

Memory travels in the Lyrica file (the user chose this, 2026-12-14): a
thread's or project's file carries its pages, and a pool's pages outside
projects go in a Lyrica file of pages only. Inside any of them the pages
are in one format, below (`core/src/store/transfer.ts`). A user can import
a file into their own memory or into the memory of a different user.

### Export

Export (Export… in the Memory page's ⋯) streams a Lyrica file of every
page of the pool outside projects (`GET /memory/export/lyrica?pool=`,
`memoryLyricaFile` in daemon/src/transfer.ts): its first line the header
with `kind: "memory"` and the counts of pages and lines, then one
`memories` record that holds the pages in the format below, then the count
and SHA-256 of the lines before it, gzip over the whole. A project's pages
travel in the project's own file. `lyrica mem export` prints picked pages
and lines in the format below.

- The file is not encrypted: the user decided to take it out.
- Nothing is written or logged on the server.
- The file does not say which lines are the words of local-only threads.
  After an import they are lines of the user, which cloud models can read.
  The dialog says how many there are first (`GET /memory/export?pool=`,
  `memoryExportInfo`).
- WAKE, the journal and messages are not included.

**The file.** Each page is a header, then one row for each line:

  ```text
  ---
  lyrica: memory 2
  kind: page
  pool: general
  id: p:proxmox-homelab
  title: Proxmox homelab
  summary: the three-node cluster and its backups
  origin: lyrica
  user: false
  created: 2026-10-09T14:02:00.000Z
  updated: 2026-10-12T09:30:00.000Z
  exported: 2026-12-15T10:00:00.000Z
  ---

  - The cluster has three nodes. [e:web/3f7a2c#41] <lyrica>
  - {user} wants the cluster off the old NAS before winter.
  ```

- A row ends with the messages that the line came from, then who wrote it
  (`<lyrica>` or `<sleep>`; a line that the user wrote or edited has no
  mark). If the words of a line without sources end as sources do, an empty
  ` []` follows them, so they stay words.
- `user` says whether the user wrote or edited the title or the summary.
- The mentions of the user who exports are written `{user}`. Mentions of
  other people are written as their name.
- `cites` says in words what each inline link points to, from the pool of
  the link. Thus the words of a private memory show only in the export of
  a private memory.
- A page of a project has `project`.
- `importMemories` reads a text with no header as one page named after
  the file, its rows the lines; no route sends one.

### Import

Import writes each line through the owner view as a line that the user
added, with no source.

- Import… on the Memory page, and Import… in the thread list for a file
  of pages only, send the file as it is (`POST /memory/import?pool=`,
  `importMemoryFile`); its count and hash are checked before anything is
  written. The pages go into the selected pool, General or Private; the
  dialog starts at the file's own. A file from a private pool goes only
  into Private: an import of it into General is refused. A thread's or
  project's file is refused here, and a file of pages only in the thread
  list's own import.
- A file with the header of a different version (`lyrica: memory 1`) is
  refused with "File from an older release." It is not read as rows.
- Credentials are removed, and `{user}` becomes the token of the user who
  imports, as on each write.
- **Pages that exist.** The lines join the page with the same ID in the
  same project (or both outside projects). If there is none, they join the
  page with the same title there. If there is none, a new page is made.
  Only the lines whose words the page does not have are added.
- The page of a project whose project is not in the target is skipped.
  Thus nothing of a project lands outside it.
- The caps hold. An import that would pass a cap is refused as a whole,
  and the refusal says which page.

**With a thread or a project.** A Lyrica file (docs/daemon.md, "Export and
import of threads and projects") contains, in this same format, the pages
with the lines that cite the exported threads and, for a project, its
pages.

- When they are imported with Memories selected, the pages and lines keep who wrote
  them (`keepOrigin`), and keep as sources the messages of the threads
  that arrive with them. They follow a thread that gets a new ID.
- With Memories cleared, at export or at import, the thread is the
  conversation only, as a share is.

**Links.**

- A link to something that exists in the target (a page, a thread or a
  message), or to a page that the same file brings, stays. If that page gets
  a new ID, the link follows it. From private, it is written `general/…`.
- All other links become words, `(from the page “Proxmox homelab”)`.
- A link from a page that is imported into general to a private memory
  reads `(from a private page)`, with no words from the private memory.
  General never cites private.

## In code

### `core/src/store/`

| File | What it holds |
|---|---|
| `schema.ts` | The tables of a pool database. |
| `caps.ts` | `MEMORY_CAPS`. |
| `pool.ts` | `PoolReader` (read: `get`, `search`, `pageIndex`, `pageSection`, `counts`) and `PoolStore` (write: `createPage`, `addLine`, `mergeLines`, `moveLines`, `editPage`, `forget…`, `undoSleepRun`). |
| `memory.ts` | `Memory`: `openThreadView` and `openOwnerView`. `scopeOf`, `searchView` (pools' lists merged before fusion; `vectors` by pool), `wordsOnlyPools`, `readView`, `resolve`: what a thread may read. |
| `transfer.ts` | Export and import. |
| `sleep-prompt.ts` | The instructions of Tidy, Dream and Wake. |
| `vector-cache.ts` | The scan by meaning, and the copy of the vectors that it reads. |
| `vector-scan.ts` | The inner loop of that scan, in WebAssembly. |
| `refs.ts` | IDs and citations in text. |

Private memory is reached only through `openThreadView`. The owner view
throws if it is given to a session (`isThreadView`).

### `extension/src/`

| File | What it holds |
|---|---|
| `memory.ts` | `memorySections` (what a turn is given), automatic recall, `formatHit`, `localOnlyWords`. |
| `tools.ts` | `remember`, `recall`, `read_memory`, and `saveLine`. |
| `assemble.ts` | The prompt sections and their budgets. |
| `sleep.ts` | The sleep cycle. |

## Guarantees, in one sentence

Private memory never reaches a general context or a cloud model; a thread
reads only its scope; a deletion removes the text, its history, its index
rows and each line that rests on it, by plain code; and no write is ever
cut to fit.

## Not doing

- A tag, a category or a folder on a line or a page ("No tags" above).
- A layer of notes below the pages, or a second copy of a fact.
- Recall on each message.
- A model that writes memory again after a deletion.
