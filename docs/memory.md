# Memory

**Status: agreed.** The sleep cycle is in [sleep.md](sleep.md).

The requirements are:

1. The agent decides what to save without a question.
2. The agent gets a memory when it is relevant, without an instruction to
   look.
3. The user can search and edit the memories of the agent.
4. For each memory, you can see its source and what it was consolidated
   into.

## Layers

Each layer cites the layer below it by ID, inline in its text. If you read
the citations downward, you get the sources of a memory. Reverse lookups
("what was this consolidated into?") are calculated from the same
citations. Thus there is only one source of truth.

| Layer | What it is | Written by | Cites |
|---|---|---|---|
| **Threads** | Pi session entries: what was actually said | Pi, stored by `lyricad` | none |
| **Notes** | Small, dated observations: one fact, event, preference or decision each | Lyrica in conversation (`remember`), or sleep for anything important not yet saved | Thread entries |
| **Pages** | The agent's current understanding of one subject (a project, a person, an area of the user's life, or the persona) | Sleep | Notes |
| **WAKE** | First-person orientation: what's in motion, what's unresolved, what to bring up | Sleep | Pages and notes |
| **Journal** | Sleep's dreams, for the user to read. Disconnected: no recall, search, `read_memory`, prompt or WAKE contains it ([sleep.md](sleep.md), "Step 2: dream") | Sleep | Nothing |

Pages replace the single `FACTS.md` of Monika. One large file cannot show
the source of each sentence. Pages divide the same content by subject and
keep citations.

## Storage

Memory is in encrypted SQLite (SQLCipher), with separate databases for each
user and pool:

```text
runtime/
  self.db                      shared: persona (with revisions), global settings, and the users
                               index (login, admin flag, profile, password-wrapped key, recovery copy)
  users/<user-id>/
    user.db                    endpoint and model settings
    general.db                 threads, entries, notes, pages, WAKE, journal, index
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
line of reason each: `threads`, `entries`, `notes`, `pages`, `wake`,
`journal`, `revisions`, `citations`, `tombstones`, `sleep_runs`,
`sleep_items`, the FTS5 table `search`, and `code_tasks` (the latest coding
task and progress for a thread, pool step 9).

That file is step 1. Each later change is a numbered pool step in
`core/src/migrations.ts`, never DDL in the memory module:

| Step | Change |
|---|---|
| 2 | Adds `entries.reactions` |
| 3 | The table `drafts`: the unsent text of the composer, one row for each thread |
| 4 | The table `wakeups` |
| 5 | `thread_steps` for checklists |
| 6 | `routines` for recurring turns |
| 7 | `watches` |
| 8 | `questions` |
| 10 | `skills` |
| 12 | `vectors` |
| 13 | `renames`: files renamed in the Files panel, kept until sleep respells the memories that cite their threads |
| 14 | `sleep_runs.superseded`: the notes that a run marked as replaced and what replaced them before, so the night can be undone. Also `sleep_focus`: the line of the person for the dream of tonight |
| 15 | Adds nullable `routines.title` and `routines.description` |
| 16 | `recalls`: the Recall counts below |
| 17 | `artifacts`: the title, type, thread and path of a published or imported page. Also `artifact_versions`: the bytes of each version and who made it |
| 18 | `command_outputs`: the kept output of each bash call and background job (docs/workspace.md "Command output") |
| 20 | `tones`: the tone notes of a reply for Read aloud, above |
| 21 | Flags, one time, the pages that sleep wrote again after a deletion while it could still read them ("A page resting on deleted memory" below) |
| 22 | `dream_reads`: what each dream read ("Dreams" below) |
| 23 | `notes.absorbed`: a note that sleep archived as absorbed by a page, so its run can be pruned (docs/sleep.md "History") |

**Routine labels.** Routine labels stay encrypted in their own pool: an
optional one-line title (80 characters) and a description (300 characters),
checked after credential removal.

- Metadata edits keep omitted fields and clear a label that is given as
  empty.
- Metadata edits never change execution notes, schedules, destinations, the
  paused state or firing times.
- Existing routines keep absent labels. Labels are never extracted from
  their notes.
- Step 15 only expands the schema. The minimum reader does not change.

**Derived tables and deletion.** `citations` and `search` are derived from
the text. A deletion runs with `secure_delete` on and merges the index.
Thus removed text does not stay in free pages.

### IDs

IDs are `t:<thread>`, `e:<thread>#<n>`, `n:<date>-<hex>`, `p:<slug>`,
`j:<date>-<hex>` and `wake`. A thread ID is, for example, `web/3f7a2c9b`.

- **Subagents and children.** The thread of a subagent is created with its
  parent and `subagent: true`. Thus the UI can nest it.
  `listThreads({ parent })` returns the subagents of a thread, and
  `listThreads({ parent, children: true })` returns its other child
  threads. A child thread that the agent starts has `child: true`. The
  store refuses a child of a child.
- **Entry numbers** are never used again. After a rewind removes the last
  entries, the next entry gets a number above them (`threads.cut`). Thus a
  tombstone or a citation for a removed entry can never refer to a new
  entry.

### Citations in text

The text of a note contains inline citations such as `[e:web/3f7a2c#41]`.
The text of a page contains citations such as `[n:20261009-k3f9]`. The
`citations` table is derived from the text. Thus "came from" and "used in"
are cheap queries.

Example note:

```text
id: n:20261009-k3f9   created: 2026-10-09T14:02Z   about: proxmox, backups
[[u:7c1e]] wants the Proxmox cluster off the old NAS before winter, and
[[u:7c1e]] is worried about the backup job on node 2. [e:web/3f7a2c#41]
```

- **Tags.** Sometimes the `about` tags of a note are different from an
  existing tag only in case, spaces, hyphens or underscores. The tags are
  then saved in the spelling that the pool already uses most ("ui-review"
  is saved as "UI review"). Thus one tag does not become many.
- **User tokens.** The note is stored with a user token (see
  [Names and pronouns](#names-and-pronouns)). Each reader, the agent
  included, sees it with the current name: "Sam wants the Proxmox
  cluster…".

Example page ("Proxmox homelab"):

```text
The cluster has three nodes [n:20261002-a81c]. Migration off the old NAS
should finish before winter [n:20261009-k3f9]; the node-2 backup job is the
open risk [n:20261009-k3f9].
```

## Names and pronouns

Users can change their display name and pronouns at all times in settings.
Stored memory never needs a rewrite when they do.

**In storage**, notes and pages refer to users by token, never by name:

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
search for "Sam" finds notes that are stored as `[[u:7c1e]]`.

<a id="retrieval-how-she-knows-to-look"></a>

## Retrieval: how the agent knows to look

The cheapest mechanism comes first.

### 1. Always in context

These items are always in the context for the pool of the thread:

**The persona, WAKE, and a page index.** The index has the title and a
one-line summary of each page. It lets the agent see that there are notes
on a topic without a prompt to look. The index lists pages with the newest
first. It is cut at its budget (3,000 characters), thus the oldest pages
are omitted first.

**The page about the user**, `p:about-user` (who they are, what they like
and what they do not accept). Thus a preference does not depend on shared
words in the next message.

- A private thread loads the private page first, then the general page if
  the budget of the section (1,500 characters) has room. A general thread
  loads only the general page.
- No page means no section.
- Sleep creates the page and keeps it, with citations of notes.
- A user can also write the page in the memory browser (a page with the
  short name `about-user`). What the user writes is authoritative, and
  sleep only adds text around it.
- Private sleep keeps out of the private page what the general page already
  says ([sleep.md](sleep.md#memory-pools)).

**The pinned messages of the thread**, word for word, with the oldest first
(`pins(threadId)`, a `pinned` section of approximately 2,000 tokens).

- They are read from the store, not from what Pi keeps. Thus compaction
  cannot summarise them. The context meter counts them as its `pinned`
  part.
- Above the budget, the oldest pins are cut to their first line. If that is
  not sufficient, the oldest pins are omitted.
- Pins are on the entry (`pinned`), in the pool of the thread. A branch
  copies them. The removal of the entry removes the pin, and the rewind
  counts it.
- The material of sleep lists which new entries were pinned, as a sign that
  they are important.

### 2. Automatic recall on each user turn

The harness searches notes, pages and past threads in the pool with the
message of the user. It searches by the words of the message and, with an
Embeddings model set, by its meaning (below).

- It injects a maximum of five hits as short snippets with their IDs and
  dates (a maximum of 4,000 characters).
- With a Reranking model set, it injects only the hits that the model says
  are about the message. Thus there are fewer hits or none ("Reranking"
  below).

**How hits are labelled.**

- A message hit says who said it (`entry by Ada` or `entry by you`). In
  the `recall` tool, a tool result says `tool result`. Thus the model does
  not mix what the user asked with the replies of the agent.
- A thread that a different user shared belongs to the recipient from then.
  Thus its messages read as those of the recipient.
- A message hit also names its thread (`thread "Fixing the bike"`).
- A short hit that is not a question (a maximum of 120 characters) contains
  the message that it answered, as its last 200 characters
  (`replying to you: "…"`). Thus "Yes, it is completely clean." from a
  different conversation is not read as a statement about this one.
- This is `inContext` in `extension/src/memory.ts`. The `recall` tool shows
  hits in the same manner.

**Short messages of the user.** Automatic recall omits the short messages
of the user (the same 120 characters) that are not questions, found by
words or by meaning (`shortUser`).

- "Continue" or "Your job was accidentally killed." directs the thread in
  which it was said. If it is recalled into a different thread, it reads as
  a direction there.
- What is durable in such a message goes into memory as the notes of sleep.
- The `recall` tool and the memory browser still find the message.

**Which words count.**

- The search omits the name of the agent, which almost all text mentions.
  It also omits the filler of a question ("some", "should", "try",
  "something"), which says nothing about the subject.
- When the message has three words or more (after stopwords), a hit must
  contain a minimum of two of them.
- A word counts as the same word, as its stem, or as a longer word that
  starts with it. A word of fewer than five letters can grow by a maximum
  of two letters. Thus "drink" counts in "drinks" and "recipes" in
  "recipe", but "some" does not count in "sometimes".
- The name of a user counts one time, written or as a mention.
- A word that is in more than 2% of the index (and in more than 20 items)
  is common. It still finds and ranks hits, but it does not count. Thus a
  hit must contain two of the other words of the message (or all of them,
  or one for a short message).
- A message of only common words ("create another one") recalls nothing.
- One shared word in a longer message does not bring up an unrelated
  conversation.

**What is searched.** Automatic recall finds only what was said. It omits
tool results. It matches a message on its text, never on its tool calls.
The `recall` tool still finds the two.

**How the agent uses it.** The instructions of the agent treat recall and
WAKE as background.

- The request of the user has priority.
- The agent raises other work only when the message is about that work.
- The agent leaves a topic that the person asked to drop, and does not name
  it. The topic stays dropped (and unread) until the person brings it back.
- `evals/drop-topic.eval.ts` checks this with a real model.

### 3. Deliberate lookup through tools

- `recall(query)` searches.
- `read_memory(id)` opens a page, a note, or a window of a past thread
  around an entry (four entries on each side). With `page: "back"` or
  `"on"`, it reads the nine entries immediately before or after that
  window.
- In a private thread, recall shows general memory as `general/…`.
- A bare ID that the pool of the thread does not hold is tried in the other
  pools that the thread can read. Thus the ID still opens without the
  prefix, and the entries that it shows give the pool. A general thread has
  no other pool to try.
- The memory marker of the thread links to the location of the hit. A read
  that found nothing leaves no marker.

**After a compaction.** The entries in the current thread before the first
entry that the compaction kept are out of context. Thus `recall` also
searches them (`keepBefore`). The prompt gets an `earlier` section that
names them (`e:<thread>#1` to the last summarized entry) until the next
compaction.

### Keyword search

Search is FTS5 (BM25).

- A query is its words, less common stopwords, greetings and filler,
  combined with OR.
- A deliberate search of only such words, in the browser or the `recall`
  tool, searches them as they are. Automatic recall finds nothing for such
  a query.
- A word with an English ending ("recipes", "interesting") adds its stem as
  a prefix ("recipe*", "interest*"), because the index has no stemmer.
- The name of a user in the query adds the token of that user as one more
  alternative.

**Indexed:** notes, pages, and logged thread entries (what was
said, tool calls, and the first 2,000 characters of each tool result).

**Not indexed:**

- entries that were written unlogged
- copied entries (exports and forks, `copyEntries`)
- the context message of each turn
- calls to the memory tools. Thus recall never finds its own echoes.
- the journal. The dream is for the user to read (decided 2026-12-14).

Automatic recall omits superseded notes and the current thread. The
`recall` tool omits the entries of the current thread that are still in
context.

### Recall by meaning

Decided 2026-11-01.

With the words, each search can contain the query as a vector from the
model of the **Embeddings** task (`vector: { model, values }`).

**The `vectors` table.** The pool keeps a `vectors` table, derived from the
index. It has one row for each indexed item and the model that made it. The
row contains the vector as float32, or nothing for an item that the model
skips (a tool result, a message with no spoken words).

**The scan.** `nearest(model, vec, limit)` scans the vectors by cosine and
keeps those at or above `VECTOR_FLOOR` (0.5). The scan runs in memory
(`store/vector-cache.ts`).

- The first search by meaning of a pool reads its vectors one time. It
  keeps each as a unit vector at one byte for each number (approximately
  1 KiB for a message with a 1,024-number model). All connections to that
  file share the copy.
- Each writable pool connection has temporary triggers that name the vector
  rows that it changes (`watchVectors`, set by `Memory`). The next search
  reads only those rows again.
- The rounded scores select the candidates. The best candidates are scored
  again from their stored float32. Thus the results and the scores are
  exactly those of a scan of the table.
- All pools together stay below `VECTOR_CACHE_BYTES` (2 GiB, with a copy
  counted while it grows). The pool that was used least recently is
  released first. A pool that is too large alone is scanned from disk, as
  before.
- The vectors of a pool leave memory after 15 minutes without use, and when
  its user locks, the user is deleted, or the pools of the user are wiped.

**Fusion.** `search` combines that list with the keyword list by reciprocal
rank (`RRF_K` 60). Thus an item that is found by the two methods comes
first, and an item that shares no word with the question is still found.

- The keyword rules (`minWords`, common words, `said`, `current`, project
  boost) apply to the keyword side.
- `said`, `shortUser`, `current`, `kinds` and `only` apply to the two
  sides.

**One model for each index.** Vectors are compared only in one model.
`putVectors(model, rows)` removes the rows of all other models. Thus a
changed Embeddings list embeds the pool again from the start. Keyword
recall operates during that time.

**The write race.** A row that contains `seen` and `row` (the index text
and the row that `unembedded` read) is stored only if that row still holds
the same id and text. This is a point lookup, and it is correct also when
FTS5 uses a row number again.

- Thus an item that is deleted or written again while the model works gets
  no vector. It does not get a vector that stays after it or that describes
  its old words.
- Pool step 19 removed, one time, the vectors that this race left before:
  each vector with no index row, and the vectors of each note, page or
  journal entry that was edited after it was written.

**What has no vector yet.** `unembedded(model, limit, excludeThreads)`
lists the items with no vector.

- For a message, it uses the spoken words. For all items, it uses a maximum
  of 1,500 characters.
- It never lists the entries of sleep.
- It never lists the entries of the named threads or the notes that cite
  them. The embedder uses this to keep the words of a local-only thread
  from a cloud model.
- `vectorCount(model)` gives the progress, and how many items the model
  refused. Administration → Status shows both for each pool on its Memory
  line ("· 3 refused" in warn colour), so a refusal is not hidden.

**Embedding calls.**

- Embedding calls are not recorded in Model calls. Each turn makes one call
  for its query, and the embedder makes one call for each batch. These are
  bookkeeping, not calls that the agent selects.
- Automatic recall and the `recall` tool embed their text through the
  `embed` of the thread (in lyricad:
  `models.embed(call, [text], { query: true })`, with a maximum of eight
  seconds).
- If the embedding model is away, slow or not set, recall uses keywords
  only.
- The embedder of lyricad fills the table in the background
  (docs/daemon.md, "The embedder").
- The search of the memory browser stays keyword-only. Sleep does not use
  vectors.

### Reranking

See [briefs/recall-rerank.md](briefs/recall-rerank.md).

Words and vectors find what is near a message, not what is about it. On a
real memory, most of the five nearest hits were not about the subject, and
no cut-off on their scores separated the two types.

**How it operates.** With a model in the list of the **Reranking** task:

1. Automatic recall gets the ten best hits (`RERANK_FROM`) with their full
   text (the `text` option of `search`; the text is never stored or
   logged). The text of a message comes after the title of its thread and
   the message that it answered, as above.
2. Recall asks the model about each hit (`aboutMessage` in
   `extension/src/memory.ts`, through the `rerank` of the thread:
   `models.rerank(call, message, texts)` in lyricad).
3. Hits with a score of `RERANK_BAR` (0.8) or more are shown, with the most
   certain first, to a maximum of five.

A message that nothing is about brings up nothing.

**The model.** The model is a Qwen3-Reranker, which answers one prompt with
"yes" or "no" (`core/src/models/rerank.ts`).

- The prompt is that of the model card, with the instruction of Lyrica, the
  first 2,000 characters of the message and the first 1,500 characters of
  the memory.
- It is sent to `/v1/completions` for one token and its alternatives.
- The score is p(yes) / (p(yes) + p(no)).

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

### Pages before notes

A page is the consolidated understanding of a subject and cites the notes
from which it was built. Thus a note and its page frequently match the same
message, and the pieces would push out the full page.

- Automatic recall and the `recall` tool search with `pages: true`. A note
  hit that a current page cites is shown as that page, one time, at the
  rank of the note. If two or more pages cite it, the page that was written
  latest is shown.
- A note that changed after the page was last written is shown as the note,
  because the page possibly does not say what the note says now.
- A note whose page the thread must not see is also shown as the note.
- Notes stay. They hold the source of each fact, which the forgetting of a
  thread and the deletion rules follow. Sleep writes pages again from them.
- Sleep also archives a note after a page states all of it (docs/sleep.md).
  The rule above applies to the many notes that a page only summarizes.
- The narrowed search of Code mode (`only`, below) and the memory browser
  show notes as notes.

### Narrowed search

Core search accepts `only: { project: true, about: "working" }`. It keeps
project items, or notes with the full `working` tag. It uses project
membership and the full-tag match of the memory browser.

- The filter is applied before the candidate cut. Thus unrelated hits with
  a high rank cannot push out project memory.
- It scans candidates in batches that double, to a maximum of 2,000 for
  each search.
- Each search filters by this method. Thus the hits that automatic recall
  omits (tool calls, common words) do not push out the hits that it keeps.
- Without project membership, only notes with the tag pass. This includes
  the general pool that a private view reads.
- If `only` is omitted, ordinary search does not change.

**Code mode.**

- Code-mode turns and coder subagents apply this filter to automatic recall
  and `recall`. `everywhere: true` removes the filter for one deliberate
  search.
- A coder uses the project of its nearest ordinary ancestor, through its
  existing thread view.
- Code turns keep the project context, folder pages and pins. They omit
  WAKE, about-user, the page index and the sleep-item opening.
- They add the AGENTS.md or CLAUDE.md of each checkout as `repo_rules`,
  read from the checkout, not from memory (docs/contracts.md, extension).
- The persona is SOUL only.
- `remember` asks for `working` on stated coding preferences and workflow
  preferences. The note is worded as a fact about the user, not as an
  order. An order reads later as a command with priority over the current
  request.
- Consolidation keeps that tag when it merges notes. It can add the tag to
  clear preferences, with the same wording.

**The code task.** `codeTask(threadId)` and
`setCodeTask(threadId, task, done)` read and replace the latest task (a
maximum of 600 characters) and progress (a maximum of 1,200), with its
time.

- The import of a thread bundle keeps these fields, to the same limits.
- These words stay in `code_tasks` of the encrypted pool.db, never in
  user.db. They go when their thread is forgotten.
- When the user removes turns in which `threads code` calls set the task,
  the task goes back to what the last earlier call set. If no earlier call
  set one, the task is removed. Thus the prompt never contains progress
  from removed turns.

### Recall counts

The counts are for the Memory use card of Status and the Most used order of
the Memory page. Each pool keeps how frequently the agent reached each note
and page, for each hour, in `recalls`:

| Count | When |
|---|---|
| `recalled` | Automatic recall brought the memory into a turn. |
| `searched` | A `recall` search found it. |
| `opened` | `read_memory` opened it fully. |

- The table contains IDs and numbers only. It never contains the message,
  the query or the text of the memory.
- The count of a private thread for a general memory stays in the private
  pool, as `general/n:…`. Thus the general pool learns nothing about
  private threads.
- Messages, journal entries and WAKE are not counted. The threads of sleep
  and a thread that is not remembered are also not counted.
- The deletion of a memory deletes its counts. Rows older than 31 days go
  at the next write.
- Nothing reads the counts back into recall or sleep. They are telemetry
  for the person, not a ranking signal.
- **Cited by** is related. It is a count from the citations table: the
  notes and pages that cite a memory at this time. A journal entry has no
  citations.

## Writing

### Credentials are removed

Before the store saves notes, pages, WAKE, journal entries, sleep items or
memory edits, it replaces recognized credentials with `[secret removed]`.

- This includes private-key blocks, known provider tokens, JWTs,
  authorization values, and assignments with a secret name. A value in
  Markdown backticks is included (password: `x`).
- This also applies to titles, summaries, tags, project instructions,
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

`remember(notes: [{ text, about?, supersedes? }])` writes notes. Their
source is the current thread entry.

- Superseded notes stay, but they leave automatic recall.
- A note with the same words as a current note (case, citations and spacing
  are ignored) is not saved again, also when it sets `supersedes`. The
  notes that it names are pointed to the existing copy. Thus a repeated
  correction cannot make many current copies.
- A note that is only almost the same (`nearCopy`) can change the meaning.
  Thus it is saved, and the result names the near match. The agent can then
  set `supersedes`.
- The instructions of the agent say to keep the progress on work in
  progress with the work, and to note what the work decided.
- Notes are Markdown. The instructions say to put paths, commands, settings
  and their values in backticks. Thus they read as code.

**One fact for each note, and many notes.** Small notes keep lineage and
deletion precise. Small notes must never cause fewer notes. Thus:

- One `remember` call can save two or more notes. Thus the division of a
  moment into facts needs no extra calls.
- The instructions of the agent say to save liberally: if in doubt, note
  it. Notes are cheap, and sleep consolidates and prunes.
- The catch-up of sleep writes notes for what was not saved, and reports
  how many. A count that stays high shows that the agent notes too little
  in conversation. This is a signal to adjust the instructions.
- The continuity evals include "was it noted at all?" scenarios.

**More rules.**

- **A note that something does not operate** (a tool, a token, an access)
  says what failed and why. Before the agent relies on the note, it tries
  the thing one time. It corrects the note if the thing operates now.
- In conversation, the agent writes only notes. Pages change during sleep,
  or when a user edits them. See [sleep.md](sleep.md) and
  [Editing memories](#editing-memories).
- Each change to a note, a page, WAKE or a journal entry keeps the previous
  text in `revisions`, with an author of `lyrica`, `sleep` or `user:<id>`.

**Tools.** The memory tools that the model sees are `remember`, `recall`
and `read_memory`. That is three of the 50-tool budget. `read_memory` also
opens a skill by `s:<name>` (DESIGN.md, "Skills"), and `save_skill` saves
one. Skills are in the database of their pool, as notes are.

## Workspace activity is memory too

Workspace activity is remembered with conversation:

- **Tool calls and results are thread entries.** Files that were read,
  edits, commands and their output are stored and searchable, as the other
  parts of the conversation are. The error in which a reply ended is also
  stored (a maximum of 1,000 characters). Thus `threads read` and
  `read_memory` show why a turn stopped.
- Large outputs are indexed in a cut form. The full text stays in the
  thread entry, encrypted with all other text.
- **Notes can be about work.** The agent notes what is important, for
  example "Changed the node-2 backup job to keep 14 days [e:…]". Each note
  cites the tool-call entry from which it came.
- **Sleep consolidates work.** It makes pages about each project or folder
  from what occurred in workspaces: what it is, its current state, recent
  changes, and what is not complete. Work that is not complete goes into
  WAKE.
- **A folder brings its page into context.** When a thread is granted a
  folder that a page describes, that page is loaded with the context of the
  thread, as a relevant page is in conversation.
- A folder on an SSH machine is written `<name>:<path>`. Thus it never
  matches the same path on the host or on a different machine.
- **Copies of files are not memory.** File contents stay in the thread
  entry for the read. Notes and pages contain the conclusions of the agent,
  with citations.

## Projects

A project chat has a mark in the store (`threads.project`, with the goal of
the user). Its threads are its child threads. Its memory is ordinary
memory, found by its source:

- **Project notes** are the notes that cite the project chat or one of its
  threads (`projectNotes`). Nothing stores them separately.
- **The project page** is `p:project-<id>` (`pageForProject`). The
  instructions of the user are a separate part of it that only the user
  changes. Sleep keeps the other part: the understanding of the project by
  the agent, with citations of its notes and threads
  ([sleep.md](sleep.md#projects)). The notes of a project stay notes after
  they are on the page.
- **Recall from a project prefers the project.** A search from one of its
  threads (automatic recall and `recall`) gives 1.5 times more weight
  (`PROJECT_BOOST`) to its notes, its page and the entries of its threads
  among the nearest matches. This is a boost, not a filter. The other parts
  of the pool are still found, and nothing crosses pools.
- A branch of the project chat or of one of its threads is a thread of the
  project.
- When the user forgets a project with its threads, its page and the notes
  that came only from it are also forgotten.

**The project section.** Each thread of a project gets a **project
section** in its context (`projectSection`, approximately 2,500 tokens). It
contains, in sequence:

1. the goal
2. the instructions of the user
3. the notes of the project since the last sleep
4. in the project chat, its threads with their state
5. the project page, last. Thus a long page is the part that is cut.

The section of a private project comes only from the private pool.

**Looks.** A **look** of a project chat at its threads
([delegation.md](delegation.md#child-threads)) only quotes them.

- Thus it is not indexed, and it does not count as speech of the user
  (`lastUserMessage`).
- `read_memory` shows it as a pointer to the threads at which it looked
  (`lookPointer`).
- Recall and sleep get the words of the user from the thread where they
  were said.

## Threads that aren't logged

Each thread has a **Do not log thread in memory** checkbox. When it is
selected:

- The thread is not indexed. Thus no other thread can recall anything from
  it.
- Sleep skips it. Catch-up never extracts notes from it.
- The agent cannot write notes in it. `remember` is not offered. The prompt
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

- **When it is selected:** what is already consolidated stays in memory.
  Use "forget thread" to remove it.
- **When it is cleared:** entries that were written while it was selected
  are never logged, also later. Each entry records whether it was written
  while unlogged. A copy that is shared with a different user keeps that
  record (docs/daemon.md, "Share with").

## Local-only threads

A General thread that is set to **local-only** keeps its words from all
cloud models, for any purpose, also later (DESIGN.md, "Pools").

Its words are its entries and the notes that cite them. (A note that is
saved there cites its message.) The test is
`localOnlyWords(view, models.localOnlyThreads(user))`.

These words are indexed as all other General memory is, but:

- Recall, the `recall` tool and `read_memory` in a thread that is not
  local-only omit them. Its subagents do the same. This is the `keepOut` of
  lyricad, read at each use. Thus a change of the switch during a thread
  applies immediately.
- General sleep never sees them, with any models. Its material omits those
  threads and notes, and its tools hide them. Thus no page, WAKE or journal
  entry contains them.
- A cloud Embeddings model never embeds them (`unembedded`, above).

Local-only threads, private threads and their subagents can recall them.
When the switch is set to off, the words can go to cloud models from then.

## Deletion

| Level | Effect |
|---|---|
| **Archive** | The agent stops using the memory. The memory is kept, and the archive can be undone. |
| **Delete a memory** | The text and its revisions are removed, and also the dreams that read it ("Dreams" below). A tombstone stays. Pages that cited it are flagged, and the next sleep writes them again (see "A page resting on deleted memory" below). |
| **Forget a thread** | The thread and its entries are deleted. See "Forget a thread" below. |
| **Forget a topic** | Search, review the matches, then delete them together. |
| **Sleep's transcripts** | Not a level that the user selects. The threads of sleep are never indexed, thus recall cannot find the copy of a deleted memory in one. Each is forgotten 36 hours after it was made, and what it wrote is kept ([sleep.md](sleep.md#in-code)). |
| **Remove turns** | A rewind (Delete from here, Regenerate, Edit) removes entries from one entry on. See "Remove turns" below. |

### Forget a thread

- The thread and its entries are deleted. The notes whose only sources were
  in it, and the dreams that read it, are also deleted. The threads of its
  subagents are deleted by the same method.
- A note is compared against all that one delete removes (`forgetThreads`:
  the named threads, their subagents and, with `children`, their child
  threads). Thus a note whose sources were all in that set goes, also when
  the sources are in two of its threads.
- Each deleted note leaves a tombstone. Pages that cited those notes, or
  the thread and its entries directly, are flagged.
- Its child threads (those of the agent, branches, copies) also go with
  `forgetThread(id, author, { children: true })`. Without that option, they
  are kept, with no parent.
- With `keepMemories`, no note goes. With `children`, the page and the
  notes of the project also stay. The threads of its subagents and its
  child threads are forgotten by the same method. Each forgotten thread
  leaves a thread tombstone.
- Its files also go: its folder in the home workspace, and the snapshots
  that are kept to undo its changes. Its rows in user.db go too (its
  settings, model choices, call records, pins).

### Remove turns

A rewind removes entries as forgetting does (`truncateThread`, which also
counts the pins that it removes). What the turns did outside memory is in
daemon.md, "What removed turns did".

- Notes whose only sources were in the removed turns go, with tombstones.
  This includes notes whose sources were in those turns and in the subagent
  threads that started in them.
- Pages that cite those notes or the entries are flagged.
- Subagent threads that started in the turns are forgotten.
- The command output of their calls goes. The versions of the artifacts of
  the thread that were published since the first removed turn also go.
- A Code task that was set in the turns goes back to the task that was set
  before.
- Child threads that the turns started are also forgotten. Child threads
  that the turns only sent messages to are cut from that message on
  (docs/delegation.md). The user can keep each of them.
- An entry of which a branch still holds a copy keeps its notes and its
  search row. Its citations resolve through the copy.

### A page resting on deleted memory

A page that cites a deleted note, or a forgotten thread or entry, is
flagged as resting on deleted memory (`flagged = 2`). The flag of a
supersede is 1 and never decreases this flag.

**The page until the rewrite.**

- The earlier versions of the page are removed immediately.
- The version that is current then is removed by the next write of the page
  (the rewrite of sleep, or an edit or a restore by the user). Thus its
  History never contains what was deleted.
- Until that write, the page stays in use as it is, with or without a sleep
  run that night. The user can edit or delete it earlier from Memory.
- The words of the user on the page stay protected during this (the kept
  version contains them, `theirs`).
- An undo of the night of that rewrite leaves the page as it was written
  again.
- Sometimes an earlier version of a different memory cited what went (a
  page that removed the citation since, or a note). That memory keeps only
  its newest version, without a flag.
- An undo of a night that brings back a version that cites deleted memory
  also flags the page 2.

**The rewrite.** Sleep writes such a page again and never reads it. Thus
nothing that was deleted can continue.

- While a page rests on deleted memory, no sleep session of the two pools
  is shown its text, title or summary. This applies to the context of the
  agent (the page about the user, the page index, the pages of a folder),
  to `read_memory` and `recall`, and to the general page about the user in
  private sleep (`restingOnDeleted`, the `hide` of the phase).
- Consolidation gets only what still supports the page (`standing`: its
  citations that still lead to something, with a replaced note shown as the
  note that replaced it).
- Consolidation also gets the words that a user wrote on the page
  (`userWords`), which stay word for word. The version of a page by a user
  belongs to the user, independently of its contents, and only the user can
  change it.
- Plain code deletes a page with no remaining support and no words of a
  user before consolidation starts, with a tombstone. The page of a project
  with instructions is emptied and keeps the instructions.
- The agent can read the page again after sleep wrote it again.

**WAKE.** WAKE cites nothing, thus it cannot be flagged. It can still say
what was deleted (`staleWake`) in these cases:

- A note or a page was deleted after WAKE was written, in its pool or in a
  pool that its pool reads. A deleted journal entry does not count: WAKE
  never sees the journal. A thread that was forgotten
  with its memories kept does not count.
- A page in use still rests on deleted memory.
- Such a page was written again since (`deletedSince`). A thread or entries
  that were forgotten with no note leave no tombstone, only the flagged
  page.

Such a WAKE stays in use in conversation until the next sleep. But no sleep
session reads it. The WAKE of that night is written from the pages and the
notes since, with no draft.

Pool step 21 flagged, one time, each page that sleep wrote again after a
deletion before this rule applied (a revision by sleep with the `forgot`
mark). It also flagged each page whose text names the ID of a deleted note.

### Dreams

A dream cites nothing and cannot be written again from what stays. Thus a
journal entry goes with what its dream read.

**The record.** The entry of each dream keeps the IDs of the memory that
its session was shown (`dream_reads`, pool step 22, IDs only): its recall
hits, what `recall` and `read_memory` returned, and the folder pages and
the page about the user in its context. A message counts as its thread.

**What a deletion removes.** A deletion (a memory, a thread, a rewind)
deletes journal entries in the same transaction and leaves tombstones. It
deletes an entry when the two conditions that follow are true:

1. The dream read a memory or a thread that went, or a page that rested on
   one, at this time or in an earlier version.
2. The entry was written after the item that it read first existed.

The time at which an item first existed is:

| Item | Time |
|---|---|
| A thread | Its first logged message of its own |
| A rewind | The first removed message |
| A note or a dream | Its creation |
| A page or WAKE | Any time |
| A page that rested on what went | The time of what went |

- Each deleted memory keeps its own time. Thus a page and a newer note that
  are deleted together each remove their own dreams.
- A thread with nothing logged removes no dreams.
- A private dream that read general memory goes at the next sleep of the
  private pool, before a phase runs (`dreamsOnDeleted`). This occurs when
  the note, the page or the thread is gone, or when the page rests on
  deleted memory or was written again for that reason since.

**Not included.** These limits are stated here one time:

- A dream that was written before step 22, or that was imported, has no
  record and stays.
- What a dream got only through WAKE, or through the one-line summary of a
  page in the page index, is not recorded.
- A private dream that read a general thread stays when that thread is only
  rewound.

### Branches

`branchThread(threadId, n)` makes a child thread that contains the entries
up to `n` (and the results of its tool calls). The entries are copied as an
export copies them: each keeps the ID of its original in `orig`. Thus
citations resolve, and search and sleep see each entry one time, at its
source.

- A branch of an unlogged thread is unlogged.
- A rewind of the source keeps what the copy of a branch still holds. See
  Remove turns.

### Tombstones

A **tombstone** contains no text. It contains only the ID of the deleted
item, its type, the time of the deletion, who deleted it, and the IDs of
its source entries. Its one function is to stop a second extraction by
sleep of a deleted fact from a thread that still exists.

A **thread tombstone** (`t:<thread>`, type `thread`, no sources) is left by
a thread that was forgotten with `keepMemories`. Not even the title of the
thread is kept. With its ID, the user finds the memories that came from the
thread:

- The memories still cite `t:<thread>` and `e:<thread>#…`.
- `getThreadTombstone(id)` gives `{ deletedAt }`.
- `citingThread(id)` lists the notes and pages that cite the thread.

## Editing memories

Users can edit all of their memories: notes, pages, WAKE and the journal,
in the two pools.

- **Each edit is a revision.** The previous text is kept, with the author
  (`user:<id>`, `lyrica` or `sleep`) and the time. Each earlier version can
  be restored, and the restore is recorded as a new revision. The deletion
  of a memory still removes all of its revisions.
- **The one exception** is the undo of a night (docs/sleep.md, "Undo"). It
  removes the revisions of that night and puts back the version before
  them, as if the night never wrote.
- **Edits keep name tokens.** The editor shows each mention of a user as a
  chip with the current name, and saves it as the token. `{user}` can also
  be typed. A save never changes a token into plain text. Thus a later
  rename still applies.
- **A terminal is a second method.** `lyrica mem` searches, shows, edits,
  restores, archives, deletes, notes, forgets a topic and exports through
  the same routes (docs/daemon.md, "Terminal clients"). Its editor operates
  on the text in the process, with each mention as `{Name}`, and writes no
  file.
- **Lineage follows the text.** Citations are read from the edited text.
  Thus a citation that is added or removed updates "came from" and "used
  in". The search index is updated at the same time.
- **Sleep respects edits.** At the next sleep, the agent sees which pages
  and notes a user edited since the previous sleep. The agent treats those
  edits as authoritative:
  - The agent builds on them and does not revert them.
  - If newer conversation contradicts an edit, the agent asks and does not
    overwrite it.
- **The corrections of the agent** go through `remember` with `supersedes`.
  Thus the old note stays in history. The agent edits pages during sleep,
  not in conversation.

## Memories users add themselves

Users can write their own notes and pages, and not only edit those of the
agent.

- **Select a pool.** A memory that a user adds goes into their general pool
  or their private pool, selected when the memory is added. Thus the
  privacy rules apply as usual.
- **Connect it, or do not.** A user memory can link to any mixture of:
  - **threads**: a full thread (`[t:THREAD]`) or one message in it
    (`[e:THREAD#N]`)
  - **other memories**: notes (`[n:ID]`) or pages (`[p:SLUG]`)
  - **nothing**: the memory then has no links

  Links are inline references, as the citations in the notes of the agent
  are. Thus "Connected to" and "used in" operate in the same manner for the
  two.
- **"User introduced"** is a collection, not a separate privacy pool. Each
  memory that a user adds has that origin, and the browser can filter on
  it, in each pool. User memories with no links are there and in no other
  location.
- **The agent knows who wrote it.** When a user memory is recalled, it has
  the label "added by Sam" (with the current name).
  - The agent treats it as authoritative, as it treats a user edit. If
    newer conversation contradicts it, the agent asks and does not override
    it.
  - Sleep folds user notes into pages, but it never deletes a memory of a
    user and never writes one again. Only the user can do that.
- **Pages too.** A user can write a full page, for example a reference page
  about their homelab. Sleep can add to it, with citations of its own
  sources, but it keeps what the user wrote.

## The memory browser

The **Memory** page of the web UI (`web/src/Memory.tsx`, [web.md](web.md))
reads as a notebook. It has a browse pane and the memory that is read, in
the layout of the Files panel.

### Browsing

The browse pane has these controls:

- a search box
- a segmented control of the layers (Pages, Notes, WAKE, Journal, Recent)
- a pool select
- a **Sort** select on Pages, Notes and Recent
- **User introduced**
- **Hide superseded**, on Notes or a search. It is on by default: notes
  that a later note replaced stay out of the list and the tag counts.

**The list.**

- Without a search, the list is one layer, with the last changed first
  unless Sort says differently. More shows the next page of the list.
- A search replaces the list with hits across layers.
- The Notes layer shows the `about` words of the pool as tags above its
  list. A tap on a tag filters the list.
- The **Show general** and **Show private** display filters also apply
  here. A hidden pool is omitted from the lists, the facts and the lineage.
- The header gives the number of pages and notes and the time of the last
  sleep. It contains **Add a memory**.

**Sort.**

| Order | Meaning |
|---|---|
| Newest, Oldest | By the time of writing |
| Most used | By the Recall counts above. The count of a private thread for a general memory is added only while the two pools are shown. |
| Title | For pages |

Recent offers Newest and Oldest. The order is kept for each layer in the
storage of the browser. It is one word and contains no memory.

**Recent.** **Recent** is short-term memory: the logged messages from users
and from the agent that were written since sleep last completed
consolidation. Automatic recall can still find these messages before they
become notes and pages.

- Recent never shows a tool result, a turn that only calls tools, a message
  of an unlogged thread, a watch, a wake-up, the turn of a routine, or the
  message of a different thread to this one.
- A turn with words and calls shows only the words.
- A message that is read there is a memory of the type `entry`. It shows
  its text, who said it as its origin, its thread below Came from, and the
  notes that cite it below Used in.
- It cannot be edited, archived or deleted here, only in its thread.

### Journal

The browse pane of the Journal shows a preview of only the latest entry.
Show all, adjacent to the History eyebrow, opens Journal history. It keeps
the pool choice, and has server-side search and numbered pages. Each entry
links back to its memory page, whose versions use the same history pattern.

### Reading

**Citations.** The citations of a memory read as titles, never as IDs:

- a page link reads as the title of the page
- a thread citation reads as the title of the thread
- a note reads as a small dated source mark (notes have no title)

Each opens the cited memory in the same location, with a breadcrumb trail.
Each shows a preview of its first lines on hover or focus. The stored text
keeps the IDs.

**Came from and Used in.** **Came from** and **Used in** show one card for
each memory, with its title or first words, its date and the sentence that
cites it.

- Each shows a preview of four cards.
- Longer lists have Show all adjacent to the eyebrow. It expands the list
  in the same location, with its own scroll (a maximum of 320 px). Show
  less collapses it.
- An expansion hides History. An expansion of Came from also hides Used in.
  The memory and the earlier sections stay visible. A collapse restores the
  hidden sections.

**History.** **History** shows only the newest earlier version, open.
**Show all**, adjacent to the eyebrow, opens a history page with
server-side search and numbered pages. An older version shows its word
differences against the current text, calculated in the browser, with
**Restore**.

### Editing

- The user edits a memory where it is: an Edit | Preview segment, the
  textarea, Save and Cancel.
- `[[` offers pages and people. A page shows as `[[Title]]` in the editor
  and is saved as `[p:<slug>]`. A person is saved as their name token.
- No draft is kept in the browser.
- Edit, Archive and Delete are recorded as the user who made the change.
- Ctrl-click or Cmd-click selects two or more list rows. **Forget…**
  removes them as a topic.

### From a conversation

- A recall marker or a citation in the reply of the agent opens the memory
  in the panel adjacent to the thread. Below the split width, it opens the
  Memory page at that memory.
- The message of a recall marker opens as a Recent memory. Thus the
  recalled message reads there, and not only in its thread.
- **Remember this** in the menu of a message opens a labelled field below
  the message. Its **Remember** button writes a one-line user-introduced
  note that cites the message.

### Privacy and views

- Titles, snippets and citing sentences come only from the pools that the
  display shows.
- The detail of a general memory never contains the words of a private
  memory. A private citer of a general memory is listed as "Private page"
  or "Private note" with no sentence. A private link in a general text
  reads "Private is hidden".
- The browser operates through an **owner view**: the general pool and the
  private pool of the signed-in user, read and write. An owner view never
  goes into a conversation or the context of a model. Those use thread
  views only.

Users can also ask the agent to correct a memory in conversation, or use
`lyrica mem` in a terminal (above).

## Export and import

A user can export notes and pages as Markdown and import such a file back,
into their own memory or the memory of a different user
(`core/src/store/transfer.ts`).

### Export

Export (Export in the selection bar, or the ⋯ of a memory) builds one `.md`
file in memory and sends it to the browser, which saves it.

- The file is not encrypted: the user decided to take it out.
- Nothing is written or logged on the server.
- WAKE, the journal and messages are not included.

**The file.** Each memory is a header, then its text:

  ```text
  ---
  lyrica: memory 1
  kind: note
  pool: general
  id: n:20261009-k3f9
  origin: lyrica
  about: ["proxmox"]
  created: 2026-10-09T14:02:00.000Z
  cites:
    e:web/3f7a2c#41: "a message in the conversation “Homelab”, 9 Oct 2026"
  ---

  {user} wants the cluster off the old NAS. [e:web/3f7a2c#41]
  ```

- The mentions of the user who exports are written `{user}`. Mentions of
  other people are written as their name.
- `cites` says in words what each link points to, from the pool of the
  link. Thus the words of a private memory show only in the export of a
  private memory.
- `origin` says who made the memory (`user` or `lyrica`). Only the import
  of a Lyrica file reads it.
- A file with no header imports as one note.

### Import

Import writes each memory through the owner view as a memory that the user
added (origin `user`, with its creation time kept).

- The memory goes into the selected pool: As exported, General or Private.
  A file with no header goes to Private.
- Credentials are removed, and `{user}` becomes the token of the user who
  imports, as on each write.

**IDs and duplicates.**

- A note keeps its ID, and a page keeps its short name, when these are
  free. A note ID that the tombstone of a deletion holds is not used again.
- A duplicate is skipped. A duplicate is a note whose text is already in
  the pool, or a page whose short name already holds the same text. The
  text is compared as written, or with its links resolved as an earlier
  import of the file stored them.
- A clash with different text gets a new ID (for a page, `garden-2`).

**With a thread or a project.** A Lyrica file
(docs/daemon.md, "Export and import of threads and projects") contains, in this same format, the notes
that cite the exported threads and, for a project, its page.

- When they are imported with Memories selected, they keep their origin.
  Thus sleep still owns what it wrote. Their links to the threads that
  arrive with them stay, and follow a thread that gets a new ID.
- Sleep does not extract from the imported messages again. The messages
  keep their times, which are before its watermark.
- With Memories cleared, at export or at import, the thread is the
  conversation only, as a share is.

**Links.**

- A link to a memory in the same import follows the memory to its new ID.
- A link to something that exists in the target (a memory, a thread or a
  message) stays. From private, it is written `general/…`.
- All other links become words, `(from the page “Proxmox homelab”)`.
- A link from a memory that is imported into general to a private memory
  reads `(from a private note)`, with no words from the private memory.
  General never cites private.

## In code

### `core/src/store/`

`Memory` opens the pool databases with `keyring.subkey(userId, "pool:…")`.

- `openThreadView(userId, pool)` returns a `PoolView`. `own` is a
  `PoolStore` for the pool of the thread. In a private view, `reads` holds
  general memory as a read-only `PoolReader` (a read-only SQLite
  connection). In a general view, `reads` holds nothing.
- `searchView`, `resolve` and `readView` read across the pools of a view,
  with `general/` on IDs from the other pool.
- `openOwnerView(userId)` returns the two pools for the user. The extension
  refuses each view that `openThreadView` did not make (`isThreadView`).
- A thread view writes only as `lyrica` or `sleep`. An owner view writes
  only as `user:<id>`.
- `lyrica` and `sleep` cannot change or delete notes and pages that a user
  added. Sleep can extend a page that a user wrote or edited. But an edit
  that removes the latest text of the user is refused.
- The tombstone of a deletion keeps each source that any revision cited.
- A deletion of general memory from the owner view flags general pages
  only, not the private pages that cite it.

### `extension/src/`

- `tools.ts` registers the three tools. With `memoryTools: "read"`, it
  registers only `recall` and `read_memory`. It omits what `hide` and
  `keepOut` hide.
- `memory.ts` builds the prompt sections (an unlogged notice, WAKE, the
  about-user page, the page index, the pages for `folders()`, each less
  what `hide` hides) and the recall hits.
- `countRecalls` counts the notes and pages that recall, `recall` and
  `read_memory` reached. It is off for sleep (`countRecalls` in the
  context). `reached` is told their IDs; the dream of sleep keeps them.
- `record.ts` copies Pi entries into the thread at the end of each turn
  (`recordEntries`). Pi entry IDs make the copy idempotent.

## Guarantees, in one sentence

The deletion of a memory removes its text and revisions from the live
database, and the next sleep writes again the pages that cited it.
Encrypted backups keep it until they expire. We cannot control what was
already sent to a model provider.

## Not doing

- Relation graphs, receipts or audit logs.
- Code that detects contradictions. Sleep (the model) finds contradictions
  and asks.
- Memory tiers by model route.
