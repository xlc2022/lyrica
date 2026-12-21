# Brief: Memory as pages of cited lines

**Status:** Agreed (2026-12-14). Parts 2 to 5 are merged (#1521, #1539,
#1545). Parts 1 and 6, the eval runs, are not run yet (Handoff).
**Thread:** Redesign Lyrica's memory recall (design, Fable). Build threads
(Opus) take the parts in "Build plan".
**Review:** PR review for each part (the store, migrations, sleep, the
context assembly). UI review for part 5.

**Read first:** AGENTS.md; PRINCIPLES.md (2, 4, 5, 7, 9); docs/memory.md;
docs/sleep.md; DESIGN.md ("Memory", "Threads with a repository", "The floor"). The code:
`core/src/store/pool.ts`, `schema.ts`, `sleep-prompt.ts`,
`core/src/migrations.ts`; `extension/src/memory.ts`, `tools.ts`,
`sleep.ts`, `assemble.ts`, and the `before_agent_start` handler in
`extension/src/index.ts`.

## Goal (principle 5: invest in the curator, not the ledger; principle 2: structure enforces a boundary)

The user is not satisfied with memory. The reports and measurements so far:

- Recall shows the wrong things. 40% of recalled memories were on topic
  (2026-12-01, [recall-rerank.md](recall-rerank.md)). Past messages from
  other threads were recalled and read as directions.
- Notes do not become knowledge. On one deployment (2026-11-15): 147 notes,
  a third never cited, a third test results, 5 ever corrected, 129 tags.
- One fact is in several layers (message, note, page, WAKE), and each
  layer is a rewrite by a model of the layer below.
- Memory is made at night. 14 of 24 sleep runs completed on that
  deployment.
- Coding projects pick up the design rules of other projects.
- A dream can be recalled in a coding thread.

This work ships with a reinstall of production from empty databases. Thus
it replaces the old design. It keeps no fallback, no migration of old
memory and no reader for old export files.

## The design

### 1. Pages and lines

Memory is two things: the threads (what was said) and pages (what the
agent knows). The `notes` layer is removed.

- A **page** is one subject: the user, a project, a machine, a person. It
  has a title, a one-line summary, and an ordered list of lines.
- A **line** is one short fact. It belongs to exactly one page. It cites
  the thread entry from which it came, or it is marked as written by the
  user.
- **`remember`** takes a page and the text of the line. The agent selects
  the page from the page index in its prompt, or gives a title and a
  summary for a new page. The source of the line is the current entry.
  `replaces` names a line that the new line corrects.
- The agent writes lines in conversation, when it learns something. Pages
  are current without sleep.
- **A correction is an edit.** The line is replaced in its position, and
  the old text stays in `revisions`.
- **Caps are enforced when memory is written.** A line, a page, the page
  about the user and the page index each have a maximum size, set in one
  location in the code. A write that goes above a maximum is refused with
  a message that says what to merge or shorten. Nothing is cut silently
  when a prompt is built.
- **What is not saved** (the user chose this, 2026-12-14). The
  instructions of `remember` and of sleep say to omit what a repository
  already records (its code, its history, its AGENTS.md) and the steps of
  a test. A rule for coding belongs in the instructions of a project or in
  the AGENTS.md of a repository, not in memory.
- **The words of the user.** A line or a page that a user wrote or edited
  is authoritative. Sleep and the agent never change it.
- **Lineage** is the citation of each line, as before. A line that sleep
  merges from two lines cites the sources of the two.

### 2. Deletion

- When a thread is forgotten, or turns are removed, plain code deletes
  each line that cites a removed entry. A merged line is deleted if one of
  its sources is removed. No model writes a page again, and no page is
  flagged.
- A page with no lines left, and no words of the user, is deleted.
- A tombstone (IDs only, no text) stays for a line that the user deleted
  while its thread remains. Thus the catch-up of sleep does not write the
  line again from those entries.
- The guarantee in one sentence: "Forgetting a thread deletes its entries,
  its index rows, the lines that cite it and the dreams that read them.
  Backups, and anything already sent to a model provider, are not
  covered."

### 3. Projects and pools

A project is in one pool. Its pages are in the database of that pool, with
a mark for the project. A setting of the project, **Outside memory**, lets
its threads also read memory from outside the project.

| Thread | Reads | Writes |
|---|---|---|
| Outside projects | What its pool reads today, without the pages of any project. Of each project that it can read, only the title and the one-line summary of its main page, in the page index | Pages of its pool outside projects |
| In a project, **Outside memory** off | The pages and the threads of the project | Pages of the project |
| In a project, **Outside memory** on | The pages and the threads of the project, then what a thread outside projects in the same pool reads | Pages of the project |

- The rule of the pools does not change. A General thread reads General
  memory only. A Private thread reads Private memory and General memory.
- Thus a private project with **Outside memory** on reads its own memory,
  then Private memory outside projects, then General memory outside
  projects. With the setting off, it reads only its own memory.
- A project never reads a different project, in either pool.
- A General thread never learns that a private project exists.
- A private project and its memory never go to a cloud model, with either
  value of the setting. A local-only thread still keeps its words from
  cloud models.
- **The view enforces the scope.** `openThreadView` opens a thread with
  its project and its setting. Search, `read_memory`, the page index and
  the prompt sections take only that scope. The model has no parameter
  that widens it.
- **Each thread of a project uses the scope of its project**, a thread
  with a repository included. Code mode is removed (#1529), and each
  thread gets the
  complete persona.
- A project has a main page (`p:project-<id>`) for its state and its open
  work. The instructions of the user stay a separate part that only the
  user changes.
- A move of a thread into a project moves the lines that cite only that
  thread to a page of the project.
- **The setting** is one switch, **Outside memory**, in Project settings of
  a project in either pool. It is off for a new project.

### 4. What a thread gets

| | Always in the prompt | On the first message | On demand |
|---|---|---|---|
| Outside projects | The persona, the page about the user (complete), WAKE, the page index | The sections of pages that match the message | `recall`, `read_memory` |
| In a project | The persona, the instructions of the project, its main page, its page index. With **Outside memory** on: also the page about the user and the page index from outside | The same, in the scope of the thread | The same, in the scope of the thread |

- **Recall once** (the user chose this, 2026-12-14). Automatic recall runs
  on the first message of the user in a thread, and on the first message
  of the user after a compaction. It runs at no other time. A run that a
  hidden message starts (a report of a child thread, a delegate result, a
  nudge) never recalls.
- Automatic recall shows page sections only, not past messages.
- The instructions of the agent say when to call `recall`: when the
  subject changes, and before it says that it does not know something
  about the user or earlier work.

### 5. Search

- The index holds lines and thread entries. Search is by words (FTS5) and
  by meaning (vectors), merged by rank, as today.
- A hit on a line gives the section of its page around the line, with the
  title of the page. Thus the model reads a fact with its subject.
- `recall` also searches past threads of the scope. `read_memory` opens a
  page or a window of a thread.
- **The Embeddings model is necessary for memory.** When no model is set
  or it does not answer, the memory marker of the turn and Status say so.
  Search then uses words and says that it did; it never does so quietly.
- The Reranking task stays optional, for the first-message recall only.

### 6. Sleep

| Phase | What it does |
|---|---|
| **Tidy** | For each scope with new conversation (the pool outside projects, then each project): adds the lines that the conversations of the day missed; merges lines that repeat; divides a page that is near its maximum; corrects the one-line summary of each page that changed. It works only on pages that changed since the last sleep. |
| **Dream** | Writes a journal entry for the user to read on the Sleep page. See below. |
| **Wake** | Writes WAKE for the pool outside projects, as today. A project has no WAKE; its open work is on its main page. |

- A night that fails or is missed costs tidiness, not memory.
- The undo of a night stays, through `revisions`.

**The dream is disconnected** (the user chose this, 2026-12-14).

- The journal is not in the search index. Recall, `recall`, `read_memory`,
  WAKE and each prompt never contain a journal entry.
- A persona suggestion is the only output of the dream to the other parts
  of the harness. An administrator still approves each suggestion. The
  dream raises no other items.
- The dream reads the memory of its pool outside projects. It does not
  read the memory of a project.
- The record of what each dream read stays. Thus a dream is still deleted
  when memory that it read is deleted.

### 7. What is removed

- The `notes` table and what serves it: supersede chains, `absorbed`,
  archive and prune of notes, exact-copy and near-copy folding, tags
  (`about`), and the folding of a note hit into its page.
- Pages that are flagged for a rewrite after a deletion, and the handling
  of a stale WAKE.
- `PROJECT_BOOST`, the `only` filter, the `working` tag,
  `recall({ everywhere: true })`, and project membership that is
  calculated from citations.
- The word rules of automatic recall: lists of filler, the count of common
  words, the minimum of two words, the filter of short messages, the
  "replying to" context and the labels of speakers. The `recall` tool
  keeps the labels of speakers for thread hits.
- Journal entries in search, and the items of a dream other than persona
  suggestions.
- The narrowed memory of Code mode (no WAKE, no page about the user, no
  page index). The scope of the project replaces it; #1529 removed Code
  mode.
- **Migrations.** One baseline step for the pool database at the new
  schema. The pool steps before it are removed, and DESIGN.md "The floor"
  gets the new date. The baselines of `self.db` and `user.db` belong to
  the thread that removes backwards compatibility in the other parts of
  the repository.
- **The memory export file** (the user chose this, 2026-12-14). Memory
  travels in the `.lyrica` file, and the separate export and import of
  memory is removed.
  - The file of a project holds the pages of the project with its threads.
  - The file of a thread holds the lines that cite the thread, with the
    page of each line.
  - The pages of a pool outside projects are exported as a `.lyrica` file
    that holds pages only.
  - An import keeps the rule of the pools: a file from a private pool is
    imported only into a private pool.
  - The settings backup stays a separate file, because it holds sealed
    secrets.
  - No reader for an export file from before this work.

## Build plan

Each part is one PR, or a stack of PRs with merge commits. Each part
updates the docs that it makes stale.

1. **A yardstick.** Continuity evals for five abilities: recall of a fact,
   use of facts from two threads, use of the newest version of a fact,
   reasoning about dates, and "I do not know" for something never said
   (the abilities of LongMemEval, arXiv 2410.10813). One more eval changes
   the subject in the middle of a thread, and passes when the agent calls
   `recall`. Run them on current `main` with the local chat model of
   production, and record the numbers in this brief. Evals only; no change
   to the product.
2. **The dream is disconnected.** Small and independent of the other
   parts.
3. **The store and the tools.** The schema (pages, lines, the project
   mark, the baseline step), deletion, the scope in `openThreadView`,
   search, `remember`, `recall`, `read_memory`, the prompt sections and
   recall once. The **Outside memory** setting is stored and obeyed here;
   its control comes in part 5.
4. **Sleep.** Tidy and Wake on the new store.
5. **The web interface.** The memory browser (pages, lines with their
   sources, revisions, edits by the user), the **Outside memory** switch,
   and the Export dialog with memory in the `.lyrica` file. Build the
   screens of "Part 5: the screens" below, which the user approved, and
   give each control a home in docs/ux.md.
6. **The yardstick again.** Run the evals of part 1 on the result and
   record the numbers here. If the local model does not call `recall`
   after a change of subject, report to the user before any change to
   recall once. Then compare automatic recall four ways, with the chat
   model, the privacy boundaries and the `recall` budget the same in each:
   search alone, search with the reranker (bar 0.8), and both after the
   retrieval and packing fixes of the memory review (2026-12-16). A
   freshness tie-break (for questions about current work, dates or
   changing plans, never for lasting preferences) is a fifth run only if
   the four leave room for it. No tags, importance scores or promotion by
   recall counts. Add cases for short requests, long pasted text,
   corrections, no match, hits on one page, project isolation, private
   threads and models that are away. Measure:
   - whether a useful fact was among the ten candidates, and whether it
     reached the prompt;
   - whether the answer was better;
   - how often an unrelated memory came up on a turn with no match;
   - characters shown twice (in recall and elsewhere in the prompt);
   - the judge's outcomes (`details.recalled.judge` of each turn);
   - p95 time to the first token;
   - visibility violations, which must be zero.
   Calibrate a model's bar only on representative cases that the user
   approves, run locally, with aggregate numbers only. Made-up cases are
   for correctness.

Parts 3 and 4 can not merge apart, because sleep reads the store. Build
them as one stack.

## Part 5: the screens

The user approved these screens on 2026-12-14. The numbers of the caps
below are the values of part 3 (docs/memory.md, Caps). Each
control gets its home in docs/ux.md in the PR that builds it. Tooltips
hold the explanations; a label is a noun. The strings follow the rule
"Explanations state the effect" of docs/ux.md, section 4, and each new
string must follow it too.

**Memory page.**

- The **Memory** header groups **General**, **Private** and **Projects**.
  The first two show page and line counts, **New page** and the memory
  actions menu with **Export…** and **Import…**. A project's pages travel
  with its own export.
- General and Private show **Search memory**, **Pages**, **WAKE** and
  **Journal**. Sort pages by Last changed or Title. The page about the
  user comes first under **Always read**.
- **Projects** has a searchable list with a lock on private projects.
  Each row shows a title, last change, summary and counts. Sort by
  Last changed, Title or Most lines. The main page shows **Always read**
  lines above **Other pages**. **Search project memory** opens a search
  for lines and messages in that project. On phones **Projects** returns
  to the list and **New page** sits beside **Other pages**.
- **Edit** changes the title and summary. On project pages it also shows
  the page size, last change, project link and **Delete…** for secondary
  pages. The main page stays with the project.
- **Add line** sits beside the line count. Each line has its source,
  revision history when available and a **⋯** menu with **Edit**,
  **History** when available and **Delete…**.
- The source mark of a line from a thread is the date in mono. On hover
  or focus it shows "Thread · <title> · <date>" and the quoted entry, and
  it opens the thread at that entry. A line that the user wrote or edited
  shows **yours** or, on project pages, **Written by you** in its menu.
- **Edit** changes the line in its position: a text box, the count
  "<n> of 500" in mono, Cancel and **Save**. **Add line** is the same box
  at the end of the page, with **Add**. A write above a cap is refused
  with one sentence under the box that says what to shorten.
- **History** opens under the line: one row for each revision, newest
  first (the time, who wrote it: the agent, sleep or you, and the thread
  it came from), the changed words marked, and **Restore**.
- **Delete…** on a line is a dialog: "Delete this line?", the line in
  quotation marks, "The agent won't write it again from the same messages.
  The thread stays.", Cancel and **Delete**. This is the tombstone of the
  design, section 2.
- Search shows hits in the pane in two groups, "<n> lines" and
  "<n> threads". A line hit shows the title of its page and the line with
  the matched words marked; it opens the page at that line.
- When the Embeddings model is not set or does not answer, a line in the
  warning colour under the search box says "Embeddings model not
  answering. Searching by words only." with a link **Models**.

**Outside memory switch.** Project settings → Project gets a row
**Memory** after Instructions: the switch **Outside memory** and a link
**Project memory**, which opens the Memory page at the scope of the
project. The tooltip of the switch: "Threads of this project also read
General memory from outside the project. Another project's memory is never
read." For a private
project it says "Private and General memory". The Save of the
section saves the switch.

**Export and import.**

- The Export dialog of a thread keeps its checkboxes. **Memories** shows
  its count at the right in mono ("9 lines"; tooltip "Lines written from this
  thread, each with its page's title."). For a project it
  shows "6 pages" (tooltip "The project's pages.").
- **Export…** on the Memory page is a dialog: "Export General memory?"
  (or Private), "The pages outside projects, to import again here or on
  another server.", "Please note exported memory is plaintext.", the
  counts in mono, Cancel and **Export**.
- **Import…** on the Memory page, and the Import… of the thread list,
  read the same file. For a file of pages only the dialog is "Import
  General memory?": the facts of the file on one mono line, the **Pool**
  select (only Private for a file from a private pool), "A page with the
  same title gets the lines it doesn't have yet. Nothing is deleted.",
  Cancel and **Import**.
- The selection bar of the old browser (Export as Markdown, Forget…) and
  **Add a memory** (Write, Import) are removed.

**In a thread.**

- The recall marker reads "Recalled <n> pages". Open, it shows each page
  title as a link and the lines of the section under it.
- When the agent writes a line, a marker reads "Remembered in <page>".
  Open, it shows the line, a link **Open page** and **Undo**, which
  deletes the line as Delete… does, without the dialog.
- When recall used words only, the marker adds "· by words only" in the
  warning colour.

## Out of bounds

- A database for each project. The reason for the project boundary is
  relevance. Secrecy stays with the pools, which keep separate files and
  keys.
- A search across projects.
- The persona files and the approval of persona changes.
- The evidence judge, which a different thread removes.
- The quiet fallbacks outside memory (the survey of 2026-12-07, section 5).

## Docs to change

docs/memory.md and docs/sleep.md (both written again, shorter);
PRINCIPLES.md (principle 4 names notes and the journal as memory;
principle 7 quotes the old guarantee); DESIGN.md (Memory, Threads with a repository,
Projects, The floor); docs/contracts.md; docs/ux.md;
docs/briefs/lyrica-project.md where the instructions of the agent name
notes or the `working` tag; the brief
[recall-rerank.md](recall-rerank.md) and docs/sleep.md, each with a line that this brief replaces the
part that changed.

## Handoff

**Done.** The design above, agreed by the user on 2026-12-14: recall once;
pages of cited lines in place of notes; memory for each project with the
**Outside memory** switch, off for a new project, in both pools; the dream
kept for the user to read, with persona suggestions as its only output;
what a repository records is not saved; no backwards compatibility.

**Part 1 (the yardstick).** `evals/memory-continuity.eval.ts` holds the
six scenarios. Memory holds only made-up past conversations, dated before
the run: no notes, pages or WAKE, so the same eval measures the current
design and the redesign. Each scenario passes on the words of the reply
(a regular expression); the subject change passes when the agent calls
`recall` in the turn of the question, and its answer is counted apart.
Run it on a real model with:

```sh
LYRICA_EVAL_BASE_URL=<OpenAI-compatible /v1 URL> LYRICA_EVAL_MODEL=<model id> \
LYRICA_EVAL_KIND=local LYRICA_EVAL_RUNS=5 \
LYRICA_EVAL_EMBED_BASE_URL=<embedding /v1 URL> LYRICA_EVAL_EMBED_MODEL=<model id> \
npx vitest --run -c vitest.evals.config.ts --silent=false evals/memory-continuity.eval.ts
```

Without the two `EMBED` variables, recall searches by words only. The run
prints counts only.

| Ability | Current `main` | After the redesign |
|---|---|---|
| Recall of a fact | (not run yet) | |
| Facts from two threads | (not run yet) | |
| Newest version of a fact | (not run yet) | |
| Dates | (not run yet) | |
| "I do not know" | (not run yet) | |
| Subject change: calls `recall` | (not run yet) | |
| Subject change: right answer | (not run yet) | |

**Part 2 built** (branch `claude/project-thread-oio0wj`). The journal has no
search row and no citations; `readView` refuses a journal ID and the threads
of sleep; the dream has no `raise` and no reflection heading; a deleted
journal entry does not make WAKE stale; renames no longer respell the
journal. Left to part 3: "the dream does not read the memory of a project".
Notes carry no project mark yet, so the dream's view gets that scope from
`openThreadView` with the rest of part 3.

**Parts 3 and 4 built** (branch `claude/project-thread-qhhcgo`, one PR,
because sleep reads the store). docs/memory.md and docs/sleep.md describe
what exists; read them, not sections 1 to 7 above, for the details. In
short:

- The store: `pages` and `lines` with revisions for each line (author,
  source thread), restore of a revision, a text-free tombstone for a
  deleted line, undo of a line just written, counts for each scope, and an
  import that adds the missing lines to a page of the same title. Part 5
  needs no more from the store.
- The caps (`MEMORY_CAPS` in `core/src/store/caps.ts`): line 500, page
  16,000, the page about the user 16,000, one page index 25,000 (raised
  toward Claude's limits at the user's request, 2026-12-15). docs/memory.md,
  Caps, gives the source of each value.
- No tags (the user, 2026-12-15): a page is the only way to group memory.
  Two tests fail if a tag column or a tag parameter comes back
  (docs/memory.md, No tags).
- One pool baseline at step 25; the floor is self 5, user 31, pool 25.
- Sleep is Renamed files, Tidy (one session for each scope), Dream, Wake.
  The task roles are `sleep.tidy`, `sleep.dream` and `sleep.wake`.
- The export format of memory is `lyrica: memory 2`.
- The web interface is an interim one: the old Memory page on the new
  store (Pages, WAKE, Journal, Recent; a page edited as its lines). It has
  no history for each line and no **Outside memory** switch; part 5
  replaces it. **Remember this** on a message is removed, because it wrote
  a note; part 5 can bring it back as a line if the user wants it.
- The reranker stays optional, in automatic recall only. The user asked
  (2026-12-15) if the new store still needs it. Part 6 measures recall with
  and without it; remove it then if the numbers show no difference.

**Next.** The run of part 1 with the local chat model of production, and
its numbers in the table above; part 6.

**Part 6 eval built (2026-12-21).** `evals/memory-pages.eval.ts`: recall
over pages of lines with and without the reranker, the same from a
private thread with the memory in general memory, a local-only thread
that sends nothing to General's cloud models, and Tidy correcting a line
in place. Scripted, it checks its own counts; with a host's embedding,
reranker and chat models (the variables at its top) it measures. Its
numbers are not recorded yet: record them here and in docs/memory.md
("Reranking") after the first run on a host.

**Answered.** The development deployment also starts from empty
databases (the user, 2026-12-14): its old install is archived, and a new
install goes in a different directory. Thus no deployment keeps an old
database, and the baseline step of part 3 needs no wait.

**Part 5 built** (branch `claude/project-thread-p4m6qv`) to the screens
the user approved on 2026-12-14. docs/ux.md ("A user's memory",
"Exporting and importing memory", the markers, Project settings) and
docs/web.md (Memory) describe what exists. In short:

- The Memory page groups General, Private and Projects, with
  Always read, links to pages, lines with attribution, each line's
  history and Restore, Edit and Add line in one line box, and Delete… with
  the tombstone sentence. The interim page, Recent, User introduced, the
  selection bar and Add a memory are gone.
- The browser uses `GET memory/projects` (visible project summaries and
  counts), `GET memory?pool=&project=` (scope counts and the caps),
  `GET memory/find` (search by meaning and words in a scope, with
  `wordsOnly`), `POST memory/:pool/:page/lines`, `GET memory/:pool/marked`
  (the markers' lines). The Memory page's Export… and Import… use a
  Lyrica file of pages only (`kind: "memory"`; `GET
  memory/export/lyrica`, `POST memory/import` with the file as the body),
  as "The memory export file" above says; the Markdown export and import
  of memory are gone, except `lyrica mem export` (`POST memory/export
  { items }`). The pages' format inside has `exported`.
- The thread markers work on lines: "Recalled <n> pages", "· by words
  only", "Remembered in <page>" with Open page and Undo. Before part 5 the
  remember marker looked for note IDs and never showed.
- Project settings → Project has the Memory row (Outside memory, Project
  memory). The Export dialog counts a thread's lines or a project's pages.
- Left as it was: a closed earlier revision in a line's History shows
  its Restore once opened; WAKE and journal history work as before.

**Open questions for the user.**

1. The values of the caps are proposed and built (above). The run of
   part 6 is the measure for a change.
