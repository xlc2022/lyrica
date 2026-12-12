# Memory

**Status: agreed.** The sleep cycle is in [sleep.md](sleep.md).

The requirements:

1. Lyrica decides what to save without asking.
2. The agent retrieves it when it's relevant, without being told to look.
3. The user can search and edit the agent's memories.
4. For any memory, you can see where it came from and what it was consolidated
   into.

## Layers

Each layer cites the one below it by ID, inline in its text. Reading the
citations downward gives a memory's sources. Reverse lookups ("what was this
consolidated into?") are computed from the same citations, so there is only one
source of truth.

| Layer | What it is | Written by | Cites |
|---|---|---|---|
| **Threads** | Pi session entries: what was actually said | Pi, stored by `lyricad` | none |
| **Notes** | Small, dated observations: one fact, event, preference or decision each | Lyrica in conversation (`remember`), or sleep for anything important not yet saved | Thread entries |
| **Pages** | The agent's current understanding of one subject (a project, a person, an area of the user's life, or the persona) | Sleep | Notes |
| **WAKE** | First-person orientation: what's in motion, what's unresolved, what to bring up | Sleep | Pages and notes |
| **Journal** | Sleep's reflection and dreams, including persona proposals | Sleep | Anything |

Pages replace Monika's single `FACTS.md`. One large file can't show which
sentence came from where. Pages split the same content by subject and keep
citations.

## Storage

Memory lives in encrypted SQLite (SQLCipher), with separate databases for each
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

Each user (one of the owner's personas) has their own databases, endpoint
settings and memory pools. Lyrica's persona is the only thing shared between
users.

- **Two pools per user.** The **general** pool may use cloud models or a
  custom endpoint. The **private** pool may use only a custom endpoint. Nothing
  in the private pool ever reaches a cloud model.
- **Separate files, separate keys.** A general thread's code only ever opens
  `general.db`, so private memory can't reach a general context by mistake. A
  private thread opens both: it reads general memory and writes only to its
  own database. That's safe because private threads run only on a custom
  endpoint.
- **Threads are stored in the database too.** The daemon runs Pi sessions with
  an in-memory session manager (`SessionManager.inMemory(cwd, opts, entries)`
  in Pi 1.6). It loads entries from the database and writes new ones back.
  Every interface goes through `lyricad`, so no thread is ever written as a
  plaintext file.
- **Full-text search lives inside the encrypted database** (FTS5), and so do
  the vectors for recall by meaning (`vectors`). There is no plaintext index
  and no index server.
- **Unlocking.** The `lyricad` passphrase unlocks `self.db`. As a service,
  `lyricad` starts locked and the web UI shows an unlock page. Each user's
  databases are unlocked by that user's password at login. A recovery copy of
  each user's key, kept in `self.db`, lets an administrator set a new
  password without losing data, so whoever can unlock `self.db` can open any
  user's memory, private pool included (DESIGN.md, "Users"). "Save credentials"
  (for `lyricad` or for a user) keeps the key with systemd credentials, sealed
  to the TPM if one exists. That trades protection for convenience, and the
  settings page says so.
- **Backups** are encrypted (restic or borg). Memory never goes into a git
  repository.
- **Tone notes are not memory.** When the Read aloud model takes a tone,
  tone notes for agent replies (docs/daemon.md, Speech) are kept in the pool's
  `tones` table by entry, never in the entry. Everything that reads a
  thread (the agent's context, recall, search, sleep, export, the web) reads
  entries, so none of them sees a note; Read aloud is the one reader
  (`PoolStore.tones`), and a note goes when its entry does.

Tables in a pool database (`core/src/store/schema.ts`, one line of reason
each): `threads`, `entries`, `notes`, `pages`, `wake`, `journal`,
`revisions`, `citations`, `tombstones`, `sleep_runs`, `sleep_items`, and the
FTS5 table `search`, and `code_tasks` (the latest coding task and progress
for a thread, pool step 9). That file is step 1; every later change is a numbered
pool step in `core/src/migrations.ts` (step 2 adds `entries.reactions`, step 3
the table `drafts`: the composer's unsent text, one row per thread; step 4 the
table `wakeups`; step 5 `thread_steps` for checklists; step 6 `routines`
for recurring turns; step 7 `watches`; step 8 `questions`; step 10 `skills`;
step 12 `vectors`; step 13 `renames`, files renamed in the Files panel until
sleep respells the memories citing their threads; step 14 `sleep_runs.superseded`,
the notes a run marked replaced and what replaced them before, so the night can
be undone, and `sleep_focus`, the person's line for tonight's dream; step 15
adds nullable `routines.title` and `routines.description`; step 16 `recalls`,
the Recall counts below; step 17 adds
`artifacts`, a published or imported page's title, kind, thread and path, and
`artifact_versions`, each version's bytes and who made it; step 18
`command_outputs`, each bash call's and background job's kept output,
docs/workspace.md "Command output"; step 20 `tones`, a reply's tone notes
for Read aloud, below; step 21 flags, once, the pages sleep rewrote after a
deletion while it could still read them, "A page resting on deleted memory"
below; step 22 `dream_reads`, what each dream read, "Dreams" below; step 23
`notes.absorbed`, a note sleep archived as absorbed by a page, so its run can be
pruned, docs/sleep.md "History"), never DDL in the
memory module. Routine labels stay encrypted in their own pool: an optional
one-line title (80 characters) and description (300 characters), checked after
credential removal. Metadata edits preserve omitted fields, clear a label
given as empty, and never change
execution notes, schedules, destinations, paused state or firing times. Existing
routines keep absent labels; labels are never extracted from their notes. Step 15
only expands the schema, leaving the minimum reader unchanged.
`citations` and `search` are derived from the text. Deleting runs with
`secure_delete` on and merges the index, so removed text doesn't linger in
free pages.

IDs: `t:<thread>`, `e:<thread>#<n>`, `n:<date>-<hex>`, `p:<slug>`,
`j:<date>-<hex>` and `wake`. Thread IDs look like `web/3f7a2c9b`.

A subagent's thread is created with its parent and `subagent: true`, so the
UI can nest it: `listThreads({ parent })` returns a thread's subagents, and
`listThreads({ parent, children: true })` its other child threads. A child thread
Lyrica starts has `child: true`; the store refuses a child of a child.

Entry numbers are never reused: after a rewind removes the last entries, the
next one takes a number past them (`threads.cut`), so a tombstone or a
citation for a removed entry can never mean a new one.

A note's text carries inline citations such as `[e:web/3f7a2c#41]`, and a
page's text carries citations such as `[n:20261009-k3f9]`. The `citations`
table is derived from the text, so "came from" and "used in" are cheap queries.

Example note:

```text
id: n:20261009-k3f9   created: 2026-10-09T14:02Z   about: proxmox, backups
[[u:7c1e]] wants the Proxmox cluster off the old NAS before winter, and
[[u:7c1e]] is worried about the backup job on node 2. [e:web/3f7a2c#41]
```

Its `about` tags are saved in the spelling the pool already uses most when
they differ only in case, spaces, hyphens or underscores ("ui-review" is
saved as "UI review"), so one tag doesn't drift into several.

It is stored with a user token (see [Names and pronouns](#names-and-pronouns)).
Everyone who reads it, Lyrica included, sees it with the current name: "Sam
wants the Proxmox cluster…".

Example page ("Proxmox homelab"):

```text
The cluster has three nodes [n:20261002-a81c]. Migration off the old NAS
should finish before winter [n:20261009-k3f9]; the node-2 backup job is the
open risk [n:20261009-k3f9].
```

## Names and pronouns

Users can change their display name and pronouns at any time in settings. Stored
memory never needs rewriting when they do.

**In storage**, notes and pages refer to users by token, never by name:

| Token | Renders as (for she/her) | Renders as (for they/them) |
|---|---|---|
| `[[u:ID]]` | Sam | Sam |
| `[[u:ID:obj]]` | her | them |
| `[[u:ID:poss]]` | her | their |
| `[[u:ID:poss-pro]]` | hers | theirs |
| `[[u:ID:refl]]` | herself | themself |

- **No subject-pronoun token.** "She is" versus "they are" would need the verb
  to change as well. In the subject position, memory text uses the name token
  instead. The other pronoun forms never change the verb, so they can be
  swapped freely.
- **Writing.** Lyrica uses `{user}`, `{user:obj}` and so on for the user in
  the current conversation, as specified in the agent's instructions and
  the `remember` tool's description. The store turns these into `[[u:ID…]]`
  tokens on write. Mentions of people who aren't users are plain text.
  A conversation is mentioned by ID (`[t:THREAD]`, `[e:THREAD#N]`), never by
  its title, so a rename never leaves stale text.
- **Reading.** Every read path (context assembly, tools, the memory browser)
  renders tokens with the user's current profile. Lyrica and the user both see
  natural text. A token for a deleted user renders as "a former user", and
  its pronoun forms as they/them. The stored token form shows only in the browser's "raw" view.
- **WAKE and journal are plain text.** They are rewritten every sleep, so
  tokens would only make the narrative voice clunky. After a change they catch
  up at the next sleep.
- **Threads are never rewritten.** They are the record of what was said, old
  name included. The context's "who you're talking with" section lists the
  current name and pronouns, plus previous names with dates. When an old
  transcript uses a previous name, Lyrica can tell who that is.

Tokens are rendered from the profile, so a rename takes effect everywhere
immediately. Nothing is rewritten, re-indexed or re-slept.

Search works on the stored text. Before searching, any user name in the query
(current or previous) is turned into that user's token, so searching for "Sam"
finds notes stored as `[[u:7c1e]]`.

<a id="retrieval-how-she-knows-to-look"></a>

## Retrieval: how the agent knows to look

The cheapest mechanism comes first:

1. **Always in context** for the thread's pool: persona, WAKE, and a **page
   index** with each page's title and one-line summary. The index lets Lyrica
   recognize that there are notes on a topic without being prompted to look.
   The index lists pages newest first and is cut at
   its budget (3,000 characters), so the oldest pages drop off first.
   Also always in context: the **page about the user**, `p:about-user` (who
   they are, what they like and can't stand), so a preference doesn't depend
   on the next message sharing its words. A private thread loads the private
   page first, then the general one if the section's budget (1,500
   characters) has room. A general thread loads only the general page. No
   page means no section. Sleep creates and keeps it, citing notes. A user can
   also write it in the memory browser (a page with the short name
   `about-user`); what they write is authoritative, and sleep only adds
   around it. Private sleep keeps out of the private page what the general
   one already says ([sleep.md](sleep.md#memory-pools)).
   Also always in context: the thread's **pinned messages**, word for word,
   oldest first (`pins(threadId)`, a `pinned` section of about 2,000
   tokens). They're read from the store, not from what Pi keeps, so
   compaction can't summarise them away; the context meter counts them as its
   `pinned` part. Over budget, the oldest are cut to their first line, and if
   that isn't enough the oldest are left out. Pins live on the entry
   (`pinned`), in the thread's pool: a branch copies them, removing the
   entry removes the pin and the rewind counts it, and sleep's material lists
   which new entries were pinned, as a sign they matter.
2. **Automatic recall on every user turn.** Search notes, pages and past
   threads in the pool using the user's message, by its words and, with an
   Embeddings model set, by its meaning (below), and inject up to five hits
   (with a Reranking model set, only those it says are about the message,
   so fewer or none: "Reranking" below) as
   short snippets with their IDs and dates (at most 4,000 characters). A
   message hit says who said it (`entry by Ada` or `entry by you`) and a
   journal hit says `your journal` (in the `recall` tool, a tool result says `tool result`), so the model doesn't blend what the user
   asked with the agent's replies and dreams. (A thread shared from another user
   is the recipient's from then on, so its messages read as theirs.) A
   message hit also names its thread (`thread "Fixing the bike"`), and a
   short one that isn't a question (at most 120 characters) carries the
   message it answered, its last 200 characters (`replying to you: "…"`),
   so "Yes, it is completely clean." from another conversation isn't read
   as being about this one (`inContext` in `extension/src/memory.ts`; the
   `recall` tool shows hits the same way). Automatic recall leaves out the
   user's own short messages (the same 120 characters) that aren't
   questions, found by words or by meaning (`shortUser`): "Continue" or
   "Your job was accidentally killed." directs the thread it was said in,
   and recalled into another it would read as a direction there. What lasts
   in such a message reaches memory as sleep's notes; the `recall` tool and
   the memory browser still find it. The
   search leaves out the agent's name, which nearly everything mentions, and the
   filler of a question ("some", "should", "try", "something"), which says
   nothing about what it is about. When the message has three words or more
   (after stopwords), a hit must hold at least two of them (each as the same
   word, its stem, or a longer word starting with it, where a word under five
   letters grows by at most two: "drink" counts in "drinks" and "recipes" in
   "recipe", but "some" not in "sometimes"; a user's name counts
   once, written or as a mention). A word in more than 2% of the index (and
   more than 20 items) is common: it still finds and ranks hits but doesn't
   count, so a hit must hold two of the message's other words (or all of
   them, or one for a short message), and a message of only common words
   ("create another one") recalls nothing. Automatic recall finds only what
   was said: it leaves out tool results and matches a message on its text,
   never its tool calls (the `recall` tool still finds both). One shared word
   in a longer message doesn't bring up an unrelated conversation. The agent's
   instructions treat recall and WAKE as background: the user's request takes
   priority, Lyrica raises other work only when the message is about it, and a topic the person asked to drop is
   left without naming it and stays dropped (and unread) until they bring it back.
   `evals/drop-topic.eval.ts` checks this with a real model.
3. **Deliberate lookup** through tools. `recall(query)` searches.
   `read_memory(id)` opens a page, a note, or a window of a past thread around an
   entry (four either side); with `page: "back"` or `"on"` it reads the nine
   entries just before or just after it. In a private thread, recall shows
   general memory as `general/…`; a bare ID the thread's pool doesn't hold is
   tried in the other pools the thread can read, so dropping the prefix still opens
   it, and the entries it shows carry the pool. A general thread has no other
   pool to try. The thread's memory marker links to where it was found, and a
   read that found nothing leaves no marker.
   After a compaction, entries in the current thread before the first one it
   kept are out of context, so `recall` searches them too (`keepBefore`), and
   the prompt gets an `earlier` section naming them
   (`e:<thread>#1` to the last one summarized) until the next compaction.

Search is FTS5 (BM25). A query is its words, minus common stopwords,
greetings and filler, OR'd together (a deliberate search of only such words,
in the browser or the `recall` tool, searches them as they are; automatic
recall finds nothing for one); a word with an English ending ("recipes",
"interesting") adds its stem as a prefix ("recipe*", "interest*"), since the
index has no stemmer; a user's name in it adds that user's token as one more alternative.
Indexed: notes, pages, the journal, and logged thread entries (what was said,
tool calls, and the first 2,000 characters of each tool result). Not indexed:
entries written unlogged, copied entries (exports and forks, `copyEntries`),
the per-turn context message, and
calls to the memory tools themselves, so recall never finds its own echoes.
Automatic recall leaves out superseded notes and the current thread; the
`recall` tool leaves out the current thread's entries still in context.

**Recall by meaning** ([briefs/recall-meaning.md](briefs/recall-meaning.md),
2026-11-01). Beside the words, each search can carry the query as a vector
from the **Embeddings** task's model (`vector: { model, values }`). The
pool keeps a `vectors` table, derived from the index: one row per indexed
item and the model that made it, the vector as float32, or none for an
item the model skips (a tool result, a message with no spoken words).
`nearest(model, vec, limit)` scans them by cosine and keeps those at or
above `VECTOR_FLOOR` (0.5). The scan runs in memory (`store/vector-cache.ts`):
a pool's first search by meaning reads its vectors once and keeps each as a
unit vector at one byte per number (about 1 KiB a message for a 1,024-number
model), shared by every connection to that file. Each writable pool
connection carries temporary triggers that name the vector rows it changes
(`watchVectors`, set by `Memory`), and the next search re-reads only those.
The rounded scores pick the candidates; the best few are scored again from
their stored float32, so results and scores are exactly a scan of the table.
All pools together stay under `VECTOR_CACHE_BYTES` (2 GiB, counting a copy
while it grows): the least recently used pool goes first, and a pool too
big alone is scanned from disk as before. A pool's vectors leave memory after
15 minutes unused, when its user locks, is deleted or its pools are wiped.
`search` fuses that list with the keyword list
by reciprocal rank (`RRF_K` 60), so an item found both ways comes first and
one that shares no word with the question still comes up. The keyword
rules (`minWords`, common words, `said`, `current`, project boost) apply to
the keyword side; `said`, `shortUser`, `current`, `kinds` and `only` to both. Vectors
compare only within one model: `putVectors(model, rows)` drops any other
model's rows, so a changed Embeddings list re-embeds the pool from the
start, keyword recall working meanwhile. A row carrying `seen` and `row` (the
index text and row `unembedded` read) is stored only if that row still holds
the same id and text (a point lookup, right even when FTS5 reuses a row number),
so an item deleted or rewritten while the model worked gets no vector rather
than one that outlives it or describes its old words; pool step 19 dropped,
once, the vectors left by that race before (any with no index row, and those
of every note, page or journal entry edited since it was written).
`unembedded(model, limit, excludeThreads)` lists
what has no vector yet (a message by its spoken words, at most 1,500
characters of any item; never sleep's entries, nor those of the threads
named and the notes citing them, which the embedder uses to keep a
local-only thread's words from a cloud model), and `vectorCount(model)` how far along it is, which
Administration → Status shows per pool on its Memory line. Embedding calls
aren't recorded in Model calls: each turn makes one for its query and the
embedder one a batch, bookkeeping rather than calls chosen by the agent.
Automatic recall and the `recall` tool embed their text through the
thread's `embed` (lyricad: `models.embed(call, [text], { query: true })`,
eight seconds at most); an embedding model that is away, slow or unset
means keywords alone. lyricad's embedder fills the table in the background
(docs/daemon.md, "The embedder"). The memory browser's search stays
keyword-only, and sleep doesn't use vectors.

**Reranking** ([briefs/recall-rerank.md](briefs/recall-rerank.md)). Words
and vectors find what is near a message, not what is about it: on a real
memory most of the five nearest hits were off the subject, and no cut-off
on their scores told the two apart. So with a model in the **Reranking**
task's list, automatic recall takes the ten best hits (`RERANK_FROM`)
with their whole text (`search`'s `text` option; never stored or logged),
a message's preceded by its thread's title and the message it answered as
above, and asks the model about each (`aboutMessage` in
`extension/src/memory.ts`, through the thread's `rerank`: lyricad's
`models.rerank(call, message, texts)`). The model is a Qwen3-Reranker,
which answers one prompt with "yes" or "no"
(`core/src/models/rerank.ts`: the model card's prompt with Lyrica's own
instruction, the first 2,000 characters of the message and 1,500 of the
memory, sent to `/v1/completions` for one token and its alternatives); the
score is p(yes) / (p(yes) + p(no)). Hits scoring at least `RERANK_BAR`
(0.8) are shown, the surest first, at most five; a message nothing is
about brings up nothing. With no Reranking model, or one that is away, has
no room beside its host's chat model (the host never unloads a chat model
for a reranker's request, host/API.md) or hasn't answered in five seconds, the first five hits are shown as found.
A private or local-only thread uses the Private column's list, so its
memory is judged by a local model or not at all. Like embedding, a rerank
isn't recorded in Model calls. The `recall` tool and the memory browser
don't rerank: those are deliberate searches by the agent or the user.

**Pages before notes.** A page is Lyrica's consolidated understanding of a
subject and cites the notes it was built from, so a note and its page
often match the same message, and the pieces would crowd out the whole.
Automatic recall and the `recall` tool search with `pages: true`: a note
hit that a current page cites comes up as that page, once, at the note's
rank (the latest written page, when several cite it). A note changed
since the page was last written comes up itself, since the page may not
say what it says now, and so does a note whose page the thread must not
see. Notes stay: they carry where each fact came from, which forgetting a
thread and the deletion rules follow, and sleep rewrites pages from them.
Sleep also archives a note once a page states all of it (docs/sleep.md);
this covers the many notes a page only summarizes. Code mode's narrowed
search (`only`, below) and the memory browser show notes as themselves.

Core search accepts `only: { project: true, about: "working" }` to retain
project items or notes tagged with the whole `working` word. It reuses
project membership and the memory browser's whole-tag matching. Filtering
happens before the candidate cut, so unrelated high-ranked hits cannot
crowd out project memory. It scans candidates in doubling batches, at
most 2,000 per search. Every search filters this way, so hits automatic
recall drops (tool calls, common words) don't crowd out the ones it keeps. Without project membership, including in the
general pool read by a private view, only tagged notes pass. Omitting
`only` leaves ordinary search unchanged.

Code-mode turns and coder subagents apply this filter to automatic recall
and `recall`; `everywhere: true` opts out for one deliberate search. A coder
uses its nearest ordinary ancestor's project, through its existing thread
view. Code turns retain project context, folder pages and pins but omit
WAKE, about-user, the page index and sleep-item opening. They add each
checkout's AGENTS.md or CLAUDE.md as `repo_rules`, read from the checkout,
not memory (docs/contracts.md, extension). The persona is
SOUL alone. `remember` asks for `working` on stated coding and workflow
preferences, worded as a fact about the user rather than an order (an order
reads later as a command that outranks the current request); consolidation
keeps that tag when merging notes and may add it to clear preferences, with
the same wording.

`codeTask(threadId)` and `setCodeTask(threadId, task, done)` read and replace
the latest task (up to 600 characters) and progress (up to 1,200), with its
time. Thread bundle import keeps these fields up to the same limits.
These words stay in encrypted pool.db's `code_tasks`, never user.db,
and disappear when their thread is forgotten. Removing turns in which
`threads code` calls set it restores what the last earlier call set, or
removes it when none did, so the prompt never carries progress from removed
turns.

**Recall counts** (Status's Memory use card, and the Memory page's Most used order). Each pool keeps how often Lyrica
reached each note and page, per hour, in `recalls`: `recalled` when automatic
recall brought it into a turn, `searched` when a `recall` search found it,
`opened` when `read_memory` opened it whole. IDs and numbers only, never the
message, the query or the memory's text. A private thread's count of a
general memory stays in the private pool, as `general/n:…`, so the general
pool learns nothing of private threads. Messages, journal entries and WAKE
aren't counted, nor sleep's threads, nor a thread that isn't remembered;
deleting a memory deletes its counts, and rows older than 31 days go on the
next write. Nothing reads the counts back into recall or sleep: they are
telemetry for the person, not a ranking signal. Its sibling, **Cited by**, is
the citations table counted: the notes, pages and journal entries citing a
memory now.

## Writing

Before storing notes, pages, WAKE, journal entries, sleep items or memory edits,
the store replaces recognized credentials with `[secret removed]`, including
private-key blocks, known provider tokens, JWTs, authorization values and
secret-named assignments, a value in Markdown backticks included
(password: `x`). This also covers titles, summaries, tags, project
instructions, revisions and search text. Account names and environment variable
names alone stay. Conversation entries are unchanged. The shared detector is
`core/src/secrets.ts`; it recognizes credential shapes, not arbitrary unlabeled
secrets, and does not rewrite memory already stored. It takes time linear in
the text's length, so crafted text can't hold lyricad's thread; its test
checks it against the earlier patterns on random text. A secret-named label followed by a colon also matches some prose ("Auth: OAuth via GitHub"); in memory that loss is accepted.

- `remember(notes: [{ text, about?, supersedes? }])` writes notes. Their
  source is the current thread entry. Superseded notes stay but drop out of
  automatic recall. A note with the same words as a current note (ignoring case,
  citations and spacing) isn't saved again, even when it sets `supersedes`:
  the notes it names are pointed at the existing copy instead, so a repeated
  correction can't pile up current copies. One that only reads much the
  same (`nearCopy`) may change it, so it is saved, and the result names the
  near match so Lyrica can set `supersedes`. The agent's instructions say to
  keep progress on work in flight with the work and note what it settled.
  Notes are Markdown: the instructions say to put paths, commands, settings
  and their values in backticks, so they read as code.
- **One fact per note, and plenty of notes.** Small notes keep lineage and
  deletion precise. Small notes must never mean fewer notes, so:
  - one `remember` call can save several notes at once, so splitting a moment
    into facts needs no extra calls;
  - the agent's instructions say to save liberally: when in doubt, note it.
    Notes are cheap, and sleep consolidates and prunes;
  - sleep's catch-up writes notes for what went unsaved and reports how many.
    A count that stays high means Lyrica is noting too little in conversation,
    which is a signal to adjust the instructions;
  - the continuity evals include "was it noted at all?" scenarios.
- **A note that something doesn't work** (a tool, a token, an access)
  says what failed and why. Before relying on the note, Lyrica tries the
  thing once and corrects the note if it works now.
- In conversation, Lyrica writes only notes. Pages change during sleep, or
  when a user edits them. See [sleep.md](sleep.md) and
  [Editing memories](#editing-memories).
- Each change to a note, page, WAKE or journal entry keeps the previous text
  in `revisions`, with an author of `lyrica`, `sleep` or `user:<id>`.

Model-facing memory tools: `remember`, `recall`, `read_memory`. That's three of the
50-tool budget. `read_memory` also opens a skill by `s:<name>` (DESIGN.md,
"Skills"), and `save_skill` saves one; skills live in their pool's database, like
notes.

## Workspace activity is memory too

Workspace activity is remembered alongside conversation:
- **Tool calls and results are thread entries.** Files read, edits made,
  commands and their output are stored and searchable like the rest of the
  conversation, and so is the error a reply ended in (up to 1,000
  characters), so `threads read` and `read_memory` show why a turn stopped. Large outputs are indexed in truncated form. The full text
  stays in the thread entry, encrypted with everything else.
- **Notes can be about work.** Lyrica notes what matters, for example "Changed
  the node-2 backup job to keep 14 days [e:…]". Each note cites the tool-call
  entry it came from.
- **Sleep consolidates work.** It turns what happened in workspaces into pages
  about each project or folder: what it is, its current state, recent changes,
  and what's unfinished. Unfinished work goes into WAKE.
- **Opening a folder brings its page into context.** When a thread is
  granted a folder that a page describes, that page is loaded with the thread's
  context, the same way a relevant page comes up in conversation. A folder on
  an SSH machine is written `<name>:<path>`, so it never matches the same path
  on the host or on another machine.
- **Copies of files are not memory.** File contents stay in the thread entry
  for the read. Notes and pages hold the agent's conclusions, with
  citations.

## Projects

A project chat is marked in the store (`threads.project`, with the user's
goal), and its threads are its child threads. Its memory is ordinary memory,
found by where it came from:
- **Project notes** are the notes citing the project chat or one of its
  threads (`projectNotes`). Nothing stores them apart.
- **The project page** is `p:project-<id>` (`pageForProject`). The user's
  instructions are a separate part of it that only they change.
  Sleep keeps the rest: the agent's understanding of the project, citing its notes
  and threads ([sleep.md](sleep.md#projects)). A project's notes stay notes
  once they are on the page.
- **Recall from inside a project favours it.** Searching from one of its
  threads (automatic recall and `recall`) weighs its notes, its page and its
  threads' entries 1.5 times higher (`PROJECT_BOOST`) among the closest
  matches. It's a boost, not a filter: the rest of the pool still comes up,
  and nothing crosses pools.
- A branch of the project chat or of one of its threads is a thread of the
  project.
- Forgetting a project with its threads also forgets its page and the notes
  that came only from it.

Every thread of a project gets a **project section** in its context
(`projectSection`, about 2,500 tokens): the goal, the user's instructions,
the project's notes since the last sleep, in the project chat its threads
with their state, and last the project page, so a long page is what gets
cut. A private project's section comes only from the private
pool.

A project chat's **look** at its threads ([delegation.md](delegation.md#child-threads))
only quotes them, so it isn't indexed, doesn't count as the user talking
(`lastUserMessage`), and `read_memory` shows it as a pointer to the
threads it looked at (`lookPointer`). Recall and sleep take the user's
words from the thread where they were said.

## Threads that aren't logged

Each thread has a **Do not log thread in memory** checkbox. When it is on:
- the thread isn't indexed, so no other thread can recall anything from it;
- sleep skips it, and catch-up never extracts notes from it;
- the agent can't write notes in it: `remember` isn't offered, and the prompt
  says the thread isn't being remembered so Lyrica doesn't promise to save it;
- the agent can still *read* existing memory in it;
- the thread itself is still kept, encrypted, so you can scroll back. You can
  forget it like any other thread.

**Subagent threads, forks and copies inherit the setting.** When their
parent is unlogged, so are its subagent threads, forks and copies exported
to another interface. Their checkbox can't be turned off. The store refuses to create
a logged descendant of an unlogged thread, so this doesn't depend on the
interface getting it right.

**Exported copies aren't processed twice.** A thread copied to another
interface keeps the original entries' IDs. Sleep and search treat those
entries as already processed, so only new entries in the copy are new
material.

**Changing the setting part-way through** only affects what comes after:
- **Turning it on:** anything already consolidated stays in memory. Use
  "forget thread" to remove it.
- **Turning it off:** entries written while it was on are never logged, even
  later. Each entry records whether it was written while unlogged, and keeps
  it in a copy shared with another user (docs/daemon.md, "Share with").

## Local-only threads

A General thread switched to **local-only** keeps its words off every cloud
model, for any purpose, even later (DESIGN.md, "Pools"). Its words are its
entries and the notes citing them (a note saved there cites its message);
`localOnlyWords(view, models.localOnlyThreads(user))` is that test. They are
indexed like any other General memory, but:
- recall, the `recall` tool and `read_memory` in a thread that isn't
  local-only leave them out (lyricad's `keepOut`, read at each use, so a
  switch changed mid-thread applies at once), and so do its subagents;
- general sleep never sees them, whatever its models: its material drops
  those threads and notes, and its tools hide them, so no page, WAKE or
  journal entry holds them;
- a cloud Embeddings model never embeds them (`unembedded`, below).

Local-only threads, private threads and their subagents may recall them.
Turning the switch off lets them reach cloud models from then on.

## Deletion

| Level | Effect |
|---|---|
| **Archive** | Lyrica stops using the memory. It is kept, and archiving can be undone. |
| **Delete a memory** | The text and its revisions are removed, and the dreams that read it ("Dreams" below). A tombstone is left. Pages that cited it are flagged, and the next sleep rewrites them (see "A page resting on deleted memory" below). |
| **Forget a thread** | The thread and its entries are deleted, along with notes whose only sources were in it and the dreams that read it, and its subagents' threads the same way. A note is weighed against everything one delete takes (`forgetThreads`: the threads named, their subagents and, with `children`, their child threads), so a note whose sources were all in that set goes even when they span two of its threads. Each deleted note leaves a tombstone, and pages that cited them, or the thread and its entries directly, are flagged. Its child threads (Lyrica's, branches, copies) go too with `forgetThread(id, author, { children: true })`; otherwise they are kept, with no parent. With `keepMemories` no note goes (nor, with `children`, the project's page and notes), its subagents' and child threads are forgotten the same way, and each forgotten thread leaves a thread tombstone. Its files go too: its folder in the home workspace, and the snapshots kept to undo its changes, and so do its rows in user.db (its settings, model choices, call records, pins). |
| **Forget a topic** | Search, review the matches, then delete them in bulk. |
| **Sleep's transcripts** | Not a level the user picks: sleep's own threads are never indexed, so recall can't find a deleted memory's copy in one, and each is forgotten 36 hours after it was made, keeping what it wrote ([sleep.md](sleep.md#in-code)). |
| **Remove turns** | A rewind (Delete from here, Regenerate, Edit) removes entries from one onwards as forgetting does (`truncateThread`, which also counts the pins it takes); what the turns did outside memory is in daemon.md, "What removed turns did": notes whose only sources were in them, or in them and the subagent threads started in them, go with tombstones, pages citing those notes or the entries are flagged, and subagent threads started in them are forgotten; the command output of their calls and the versions of the thread's artifacts published since the first of them go too; a Code task set in them goes back to the one set before; child threads they started are forgotten too, and those they only messaged are truncated from that message on (docs/delegation.md), unless the user keeps them. An entry a branch still holds a copy of keeps its notes and search row, and its citations resolve through the copy. |

**A page resting on deleted memory.** A page citing a deleted note, or a
forgotten thread or entry, is flagged as resting on deleted memory
(`flagged = 2`; a supersede's flag is 1 and never lowers it). Its earlier
versions are removed at once, and the version current then is removed by
the next write of the page (sleep's rewrite, or the user's edit or
restore), so its History never holds what was deleted. Until that write the
page stays in use as it is, whether sleep runs that night or not: the user
can edit or delete it sooner from Memory. The user's own words on the page
stay protected through this (the kept version carries them, `theirs`), and
undoing the night of that rewrite leaves the page as rewritten. Any other
memory whose earlier version cited what went (a page that since dropped the
citation, a note) keeps only its newest version, unflagged. Undoing a night
that brings back a version citing deleted memory flags the page 2 too.

Sleep writes such a page again without ever reading it, so nothing that was
deleted can be carried over. While a page rests on deleted memory, no sleep
session of either pool is shown its text, title or summary: not in the
agent's context (the page about the user, the page index, a folder's pages), not
through `read_memory` or `recall`, and not as general's page about the user
in private sleep (`restingOnDeleted`, the phase's `hide`). Consolidation is
given only what the page still rests on (`standing`: its citations that
still lead somewhere, a replaced note as the note that replaced it) and the
words a user wrote on it (`userWords`), which stay word for word; a user's
version of a page is theirs whatever it says, and only they can change it.
A page with nothing left behind it and no words of a user's is deleted by
plain code before consolidation starts, with a tombstone; a project's page
with instructions is emptied instead and keeps them. Lyrica can read the
page again once sleep has rewritten it.

WAKE cites nothing, so it can't be flagged. It may still say what was
deleted (`staleWake`) when a note, page or journal entry was deleted after
it was written, in its pool or one that pool reads (a thread forgotten with
its memories kept doesn't count), when a page in use still rests on deleted
memory, or when one was written again since (`deletedSince`: a thread or
entries forgotten with no note leave no tombstone, only the flagged page).
Such a WAKE stays in use in conversation until the next sleep, but no sleep
session reads it, and that night's WAKE is written from the pages and the
notes since, with no draft.

**Dreams.** A dream cites nothing and can't be written again from what is
left, so a journal entry goes with what its dream read. Each dream's entry
keeps the IDs of what its session was shown of memory (`dream_reads`, pool
step 22, IDs only): its recall hits, what `recall` and `read_memory`
returned, folder pages and the page about the user in its context; a
message counts as its thread. A deletion (a memory, a thread, a rewind)
deletes, in the same transaction and leaving tombstones, the entries whose
dream read a memory or thread that went, or a page that rested on one, now
or in an earlier version, when the entry was written after what it read
first existed: a thread's first logged message of its own, the first
removed message, a note's or a dream's creation, any time for a page or
WAKE, and for a page that rested on what went, the time of what went. Each
deleted memory keeps its own time, so a page and a newer note deleted
together each take their dreams; a thread with nothing logged takes none.
A dream that read a deleted dream goes too, and so on until none is left. A private dream that read general memory goes
at the private pool's next sleep, before any phase runs (`dreamsOnDeleted`:
the note, page or thread is gone, or the page rests on deleted memory or
was written again for it since). Not covered, and stated here once: a dream
written before step 22 or imported has no record and stays; what reached a
dream only through WAKE or a page's one-line summary in the page index
isn't recorded; and a private dream that read a general thread stays when
that thread is only rewound.

Pool step 21 flagged, once, every page sleep had rewritten after a deletion
before this held (a revision by sleep marked `forgot`), and every page whose
text names a deleted note's ID.

**Branches.** `branchThread(threadId, n)` makes a child thread holding the
entries up to `n` (and the results of its tool calls), copied as an export
copies them: each keeps its original's ID in `orig`, so citations resolve
and search and sleep see it once, at its source. A branch of an unlogged
thread is unlogged. Rewinding the source keeps what a branch's copy still
holds: see Remove turns.

A **tombstone** holds no text: only the deleted item's ID, its kind, when it was
deleted, who deleted it, and the IDs of its source entries. Its one job is to
stop sleep from re-extracting a deleted fact from a thread that still exists.

A **thread tombstone** (`t:<thread>`, kind `thread`, no sources) is left by a
thread forgotten with `keepMemories`, not even its title is kept. Its ID is how the
user finds the memories that came from it: they still cite `t:<thread>` and
`e:<thread>#…`, `getThreadTombstone(id)` gives `{ deletedAt }` and
`citingThread(id)` lists the notes and pages that cite it.

## Editing memories

Users can edit any of their memories: notes, pages, WAKE and the journal, in
both pools.

- **Every edit is a revision.** The previous text is kept, with the author
  (`user:<id>`, `lyrica` or `sleep`) and the time. Any earlier version can be
  restored, which is itself recorded as a new revision. Deleting a memory
  still removes all of its revisions. Undoing a night (docs/sleep.md, "Undo")
  is the one exception: it removes that night's revisions and puts the version
  before them back, as if the night never wrote.
- **Edits keep name tokens.** The editor shows each mention of a user as a
  chip with their current name, and saves it as the token. Typing `{user}`
  also works. Saving never turns a token into plain text, so a later rename
  still applies.
- **A terminal is a second way.** `lyrica mem` searches, shows, edits,
  restores, archives, deletes, notes, forgets a topic and exports through the
  same routes (docs/daemon.md, "Terminal clients"). Its editor works on the
  text in the process, with each mention as `{Name}`, and writes no file.
- **Lineage follows the text.** Citations are read from the edited text, so
  adding or removing a citation updates "came from" and "used in". The search
  index is refreshed at the same moment.
- **Sleep respects edits.** At the next sleep, Lyrica sees which pages and
  notes a user edited since the previous sleep. The agent treats those
  edits as authoritative:
  - Lyrica builds on them and doesn't revert them;
  - if newer conversation contradicts an edit, Lyrica asks rather than
    overwriting it.
- **Lyrica's own corrections** go through `remember` with `supersedes`, so the
  old note stays in history. The agent edits pages during sleep, not in
  conversation.

## Memories users add themselves

Users can write their own notes and pages, not only edit the agent's.

- **Pick a pool.** A memory a user adds goes into their general or private
  pool, chosen when it's added, so the privacy rules apply as usual.
- **Connect it, or don't.** A user memory can link to any mix of:
  - **threads**, a whole thread (`[t:THREAD]`) or one message in it
    (`[e:THREAD#N]`);
  - **other memories**, notes (`[n:ID]`) or pages (`[p:SLUG]`);
  - **nothing**, so it's free-floating.

  Links are inline references, like the citations in the agent's notes. "Connected
  to" and "used in" therefore work the same way for both.
- **"User introduced"** is a collection, not a separate privacy pool. Every
  memory a user adds carries that origin, and the browser can filter on it, in
  either pool. Free-floating user memories live there and nowhere else.
- **Lyrica knows who wrote it.** When a user memory is recalled, it's labelled
  "added by Sam" (with the current name).
  - Lyrica treats it as authoritative, like a user edit. If newer conversation
    contradicts it, the agent asks rather than overriding it.
  - Sleep folds user notes into pages, but never deletes or rewrites a user's
    memory. Only the user can do that.
- **Pages too.** A user can write a whole page, for example a reference page
  about their homelab. Sleep may add to it, citing its own sources, but keeps
  what the user wrote.

## The memory browser

The web UI's **Memory** page (`web/src/Memory.tsx`, [web.md](web.md)) reads
like a notebook: a browse pane and the memory being read, laid out like the
Files panel.

- **Browsing.** A search box, a segmented control of the layers (Pages,
  Notes, WAKE, Journal, Recent), a pool select, a **Sort** select on Pages,
  Notes and Recent, **User introduced** and, on Notes or a search, **Hide
  superseded** (on by default: notes a later note replaced stay out of the
  list and the tag counts). Without a search the list is one layer, last
  changed first unless Sort says otherwise (Newest or Oldest by when it was
  written; Most used by the Recall counts below, a private thread's count of
  a general memory adding only while both pools are shown; Title for pages;
  Recent offers Newest and Oldest), paged with More; the order is kept per
  layer in the browser's own storage, a word with no memory in it. A search
  replaces the list with hits across layers. **Recent** is short-term
  memory: logged messages from users and from Lyrica (never a tool result,
  a turn that only calls tools, an unlogged thread's, a watch, a wake-up, a routine's turn or another
  thread's message to this one; a turn with words and calls shows only the
  words) written since sleep last finished consolidating,
  the ones automatic recall can still find before they become notes and
  pages. A message read there is a memory of kind `entry`: its text, who
  said it as its origin, its thread under Came from and the notes citing it
  under Used in; it can't be edited, archived or deleted here, only in its
  thread. The Notes layer shows the pool's
  `about` words as tags above its list, and a tapped tag filters it. The
  **Show general** and **Show private** display filters apply here too: a
  hidden pool is left out of the lists, the facts and the lineage. The header
  states how many pages and notes there are and when sleep last ran, and
  holds **Add a memory**.
- **Journal.** Its browse pane previews only the latest entry; Show all
  beside the History eyebrow opens Journal history, carrying the pool
  choice, with server-side search and numbered pages. Each entry links back
  to its memory page, whose versions use the same history pattern.
- **Reading.** A memory's citations read as titles, never IDs: a page link
  by the page's title, a thread citation by the thread's title, a note by a
  small dated source mark (notes have no title). Each opens the cited memory
  in place, with a breadcrumb trail, and previews its first lines on hover or
  focus. The stored text keeps the IDs. **Came from** and **Used in** show a
  card per memory with its title or first words, its date and the sentence
  that cites it. Each previews four cards; longer lists have Show all beside
  the eyebrow, expanding in place with their own scroll (maximum 320 px)
  and Show less to collapse. Expansion hides History, and Came from
  expansion also hides Used in; the memory and earlier sections stay visible.
  Collapsing restores the hidden sections. **History** shows only the newest earlier version, open. **Show all** beside
  the eyebrow opens a history page with server-side search and numbered
  pages. An older version shows its word differences against the current
  text, computed in the browser, with **Restore**.
- **Editing** happens in place: an Edit | Preview segment, the textarea,
  Save and Cancel. Typing `[[` offers pages and people; a page is shown as
  `[[Title]]` in the editor and saved as `[p:<slug>]`, a person as their name
  token. No draft is kept in the browser. Edit, Archive and Delete are
  recorded as the user who made the change; Ctrl- or Cmd-click selects
  several list rows and **Forget…** removes them as a topic.
- **From a conversation.** A recall marker or a citation in the agent's reply opens
  the memory in the panel beside the thread (the Memory page at that memory
  below the split width). A recall marker's message opens as a Recent
  memory, so the recalled message reads in place rather than only in its
  thread. **Remember this** in a message's menu opens a
  labelled field under the message whose **Remember** button writes a
  one-line user-introduced note citing the message.
- **Privacy.** Titles, snippets and citing sentences come only from pools
  the display shows, and a general memory's detail never carries a private
  memory's words: a private citer of a general memory is listed as
  "Private page" or "Private note" with no sentence, and a private link in a
  general text reads "Private is hidden".
- The browser works through an **owner view**: the signed-in user's own
  general and private pools, read and write. An owner view never goes into a
  conversation or a model's context. Those use thread views only.

Users can also ask Lyrica to correct a memory in conversation, or use
`lyrica mem` in a terminal (above).

## Export and import

A user can export notes and pages as Markdown and import such a file back,
into their own memory or another user's (`core/src/store/transfer.ts`).

- **Export** (Export in the selection bar, or a memory's ⋯) builds one `.md`
  file in memory and sends it to the browser, which saves it. It is not
  encrypted: the user chose to take it out. Nothing is written or logged on
  the server. WAKE, the journal and messages stay out.
- **The file.** Each memory is a header, then its text:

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

  The exporting user's mentions are written `{user}`, anyone else's as their
  name. `cites` says in words what each link points at, from the pool the
  link is in, so a private memory's words appear only in a private memory's
  export. `origin` says who made it (`user` or `lyrica`); only a Lyrica
  file's import reads it. A file with no header imports as one note.
- **Import** writes each memory through the owner view as one the user added
  (origin `user`, keeping its creation time), into the pool picked (As
  exported, General or Private; a file with no header goes to Private).
  Credentials are removed and `{user}` becomes the importing user's token,
  as on any write.
- **IDs and duplicates.** A note keeps its ID and a page its short name when
  free; a note ID a deletion's tombstone holds is not reused. A note whose
  text is already in the pool, or a page whose short name already holds the
  same text (as written, or with its links resolved as an earlier import of
  the file stored them), is a duplicate and is skipped. A clash with different text
  gets a new ID (a page `garden-2`).
- **With a thread or a project.** A Lyrica file (docs/briefs/thread-export.md)
  carries, in this same format, the notes that cite the exported threads
  and, for a project, its page. Imported with Memories ticked they keep
  their origin, so sleep still owns what it wrote, and their links to the
  threads arriving with them stay, following a thread that gets a new ID.
  Sleep doesn't extract from the imported messages again: they keep their
  times, which are behind its watermark. With Memories unticked, at export
  or at import, the thread is the conversation alone, as a share is.
- **Links.** A link to a memory in the same import follows it to its new ID.
  A link to anything that exists in the target (a memory, a thread or a
  message) stays, written `general/…` from private. Anything else becomes
  words, `(from the page “Proxmox homelab”)`. A link from a memory imported
  into general to a private memory reads `(from a private note)`, with no
  words from it, since general never cites private.

## In code

- **`core/src/store/`**: `Memory` opens the pool databases with
  `keyring.subkey(userId, "pool:…")`.
  - `openThreadView(userId, pool)` returns a `PoolView`: `own` is a
    `PoolStore` for the thread's pool, and `reads` holds general memory as a
    read-only `PoolReader` (a read-only SQLite connection) in a private view,
    and nothing in a general view. `searchView`, `resolve` and `readView` read
    across a view's pools, with `general/` on IDs from the other pool.
  - `openOwnerView(userId)` returns both pools for the user. The extension
    refuses any view `openThreadView` didn't make (`isThreadView`).
  - A thread view writes only as `lyrica` or `sleep`; an owner view only as
    `user:<id>`. Notes and pages a user added can't be changed or deleted by
    `lyrica` or `sleep`. Sleep may extend a page a user wrote or edited, but
    an edit that drops the user's latest text is refused.
  - A deletion's tombstone keeps every source that any revision cited.
    Deleting general memory from the owner view flags general pages only, not
    private pages that cite it.
- **`extension/src/`**: `tools.ts` registers the three tools (only `recall`
  and `read_memory` with `memoryTools: "read"`, and minus whatever `hide`
  and `keepOut` hide); `memory.ts`
  builds the prompt sections (an unlogged notice, WAKE, the about-user page,
  page index, pages for `folders()`, each minus what `hide` hides) and the recall hits, and `countRecalls` counts the notes and pages
  recall, `recall` and `read_memory` reached (off for sleep, `countRecalls` in the context), and `reached` is told their IDs (sleep's dream keeps them); `record.ts` copies Pi entries into the
  thread at each turn end (`recordEntries`). Pi entry IDs make copying
  idempotent.

## Guarantees, in one sentence

Deleting a memory removes its text and revisions from the live database, and
the next sleep rewrites pages that cited it. Encrypted backups keep it until
they expire. Anything already sent to a model provider is out of our hands.

## Not doing

- Relation graphs, receipts or audit logs.
- Contradiction-detection code. Sleep (the model) notices contradictions and
  asks.
- Memory tiers by model route.
