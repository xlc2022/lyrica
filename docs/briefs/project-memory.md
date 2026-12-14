# Brief: Recall once, and memory for each project

**Status:** Agreed in outline (2026-12-14); not built. Open questions are
in the Handoff.
**Thread:** Redesign Lyrica's memory recall.
**Model:** Opus builds; PR review reviews (the store, migrations, sleep,
the context assembly); UI review judges the one new control.

**Read first:** AGENTS.md; PRINCIPLES.md (2, 4, 5); docs/memory.md
("Retrieval", "Projects", "Narrowed search"); docs/sleep.md ("Projects",
"Memory pools"); DESIGN.md ("Memory", "Code mode", "The floor"). The code:
`memorySections` in `extension/src/memory.ts`, the `before_agent_start`
handler in `extension/src/index.ts`, `assemble.ts`, `search` in
`core/src/store/pool.ts`, `core/src/store/sleep-prompt.ts`,
`core/src/migrations.ts`.

## Goal (principle 5: invest in the quality of recall; principle 2: structure enforces a boundary)

The user reported two problems:

1. Memories are added to the conversation with every message. Most are
   off the subject, and they stay in the context.
2. Coding projects pick up the design rules of other projects, because all
   projects share one memory.

This work ships with a reinstall of production from empty databases. Thus
it replaces the old design. It keeps no fallback and no migration of old
memory.

## What is so today (main at 25e4ee0)

- Each run searches the pool: a message of the user, and also a hidden
  message (a report of a child thread, a delegate result, a nudge). A
  maximum of five hits (4,000 characters) goes into the `lyrica-turn`
  message. That message stays in the conversation until a compaction. A
  memory can be shown again on a later turn.
- Recall does not cost the prompt cache. The hits come after the
  conversation, and `top.ts` holds the top of the prompt. The cost is
  context and accuracy: 40% of hits were on topic in the measurement of
  2026-12-01 ([recall-rerank.md](recall-rerank.md)).
- A project is not a memory boundary. A thread of a project that is not in
  Code mode (the project chat included) gets WAKE, the page about the
  user, the full page index, and recall from the whole pool with a 1.5
  times weight for the project.
- Code mode keeps project items, and also each note with the `working`
  tag from any project. Sleep adds that tag to each note that states a
  coding preference. Thus a rule that the user gave for one repository is
  recalled in all repositories.

## What to build

### 1. Recall once (the user chose this, 2026-12-14)

- Automatic recall runs on the first message of the user in a thread, and
  on the first message of the user after a compaction. It runs at no other
  time. A run that a hidden message starts never recalls.
- Automatic recall shows notes and pages. It shows a past message only
  when the message is newer than the last sleep of its pool, because no
  note exists for it yet.
- After the first message, the agent uses `recall` and `read_memory`. The
  sections that are always in context (WAKE, the page about the user, the
  page index, the project section) tell the agent what exists.
- The instructions of the agent say when to call `recall`: when the
  subject changes, and before it says that it does not know something
  about the user or earlier work.
- Remove from automatic recall the special cases for past messages: the
  filter of short messages (`shortUser`), the "replying to" context, and
  the labels of speakers. The `recall` tool keeps them.
- **Check before merge:** add a continuity eval in which the subject
  changes in the middle of a thread, and run it on the local chat model of
  production. If that model does not call `recall`, stop and report. Do
  not add automatic recall back without the decision of the user.

### 2. Memory for each project

A project is in one pool. Its memory is in the database of that pool. A
setting of the project, **Outside memory**, lets its threads also read
memory from outside the project.

| Thread | Reads | Writes |
|---|---|---|
| Outside projects | What its pool reads today, without the memory of any project. Of each project that it can read, only the title and the one-line summary of its page, in the page index | The memory of its pool outside projects |
| In a project, **Outside memory** off | The memory of the project | The memory of the project |
| In a project, **Outside memory** on | The memory of the project, then what a thread outside projects in the same pool reads | The memory of the project |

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

- **A project mark.** Each note and each page has the project to which it
  belongs, or none. The mark is set when the item is written, from the
  thread that writes it. It replaces the membership that is calculated
  from citations (`projectNotes`, `inProject`).
- **The view enforces the scope.** `openThreadView` opens a thread with
  its project and its setting. Search, `read_memory`, the page index, WAKE
  and the section about the user take only that scope. The model has no
  parameter that widens it. A project never reads a different project.
- **A project can have more than one page.** Its open work goes on its own
  pages, not into the WAKE of the pool.
- **Sleep stays in the scope.** Sleep consolidates each project from the
  notes and threads of that project into the pages of that project. It
  never writes what a project said into the page about the user, WAKE or a
  general page. General sleep does not read the threads of projects.
- **Code mode** uses the same scope as each other thread of the project.
  Its own list of sections to omit is removed. It still omits STYLE,
  REGISTER and topic routing.
- **A move of a thread into a project** changes the mark of the notes that
  cite only that thread.
- **Forget, export and import** follow the mark.

### 3. The setting

One switch, **Outside memory**, in Project settings of a project in either
pool. It is off for a new project. The user must approve the control, and docs/ux.md must give it a
home, before it is built.

### 4. What is removed

- `PROJECT_BOOST` and the re-ranking of batches around it.
- The `working` tag: the `only` filter of search, `recall({ everywhere:
  true })`, and the instructions about the tag in `remember` and in the
  sleep prompt. A preference that holds in all projects is written by the
  user in the page about the user or in the instructions of a project.
- The special cases of automatic recall in part 1.
- **Migrations.** One baseline step for each kind of database at the new
  schema. The steps after the floor (self 5, user 30) and the old
  baselines are removed. DESIGN.md "The floor" gets the new date.
- **Code for old stored data** (the survey of 2026-12-07, section 4): the
  fallback for command output of old calls, users from before recovery
  copies, root cards from before the sudoers command, threads with no
  settings row, and saved Evidence judge `auto` rows.
- **Quiet fallbacks in recall.** A failed Embeddings model or Reranking
  model is shown as an error on the memory marker of the turn. Recall does
  not quietly use keywords alone or hits that are not ranked.

### 5. The dream is disconnected (the user chose this, 2026-12-14)

The dream stays as something that the user reads on the Sleep page.

- The journal is not in the search index. Recall, `recall`, `read_memory`,
  WAKE and each prompt never contain a journal entry.
- The dream raises no items and makes no persona suggestion.
- The record of what each dream read stays. Thus a dream is still deleted
  when memory that it read is deleted.
- Persona suggestions came only from the dream. Their new source is an
  open question (Handoff). Principle 9 names the dream journal and must be
  changed in the same PR.

## Out of bounds

- A database for each project. The reason for this boundary is relevance.
  Secrecy stays with the pools, which keep separate files and keys.
- A search across projects.
- The other quiet fallbacks of the survey (section 5).

## Docs to change in the same PR

docs/memory.md, docs/sleep.md, DESIGN.md (Memory, Code mode, Projects, The
floor), docs/contracts.md, docs/ux.md, docs/briefs/lyrica-project.md if
the instructions of the agent name the `working` tag, and the briefs
[projects.md](projects.md), [code-mode.md](code-mode.md),
[recall-relevance.md](recall-relevance.md) and
[recall-rerank.md](recall-rerank.md).

## Handoff

**Done.** The findings and the options, in this brief. The user chose
"first message, then the tool" for recall, and asked for separate project
memory and memory outside projects, with an option for a project to read
the memory outside it, in private projects also.

**Next.** Answers to the open questions; a mockup of the switch for the
user; then the build in two PRs (recall once; project memory with the
removals), both through PR review.

**Open questions for the user.**

1. Is the **Outside memory** switch off for a new project, as proposed?
2. Is the development deployment also reinstalled? If it keeps its
   databases, the new baseline waits one release for it.
3. Must an export file of a thread or of settings from before the
   reinstall be imported after it? If not, the import code for old formats
   is removed.
4. How does the persona change, now that the dream makes no suggestion?
5. Does a thread outside projects see the one-line summary of each
   project, as proposed, or nothing?
