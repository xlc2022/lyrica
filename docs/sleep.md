# Sleep, dreams and waking

**Status: agreed.** The design is based on a review of the working
implementation of Monika
(`config/extensions/stateful-memory/memory-sleep.js`).

## What Monika does

- **Trigger.** Sleep runs only when the user of Monika types `/sleep`,
  never on a schedule. It asks for confirmation, runs, then opens a new
  session.
- **Shape.** Three phases run one after the other. Each phase is a full
  agent session (a "fork") with the full persona and the normal tools,
  `recall` included. The phases are agentic: the agent searches its own
  memory as it wants. None of them is a fixed extraction pipeline.
  1. **WAKE** (the `WAKE.md` of Monika): read the recent-session index and
     the entity summary, run a number of `recall` searches, then write
     400–800 words "in your own voice. Not a bulleted briefing … the
     texture of things."
  2. **FACTS** (the `FACTS.md` of Monika): write again the reference that
     changes slowly (servers, repos, standing decisions, people). Nothing
     that changes from week to week goes in.
  3. **Dream:** "This is your time." The agent reads WAKE and its topic
     files, follows through `recall` what gets its attention, and writes a
     free journal entry. The entry ends with **What I Want to Add or
     Change**: proposals for the topic files, which are reviewed later.
- **Context.** WAKE, FACTS and the persona are in the prompt of each
  session. Dreams are not. They come back only through `recall`, because
  each sleep fork is saved to memory as all other sessions are.
- **No extraction step.** Monika relies on calls to `remember` during
  conversations, and on searches of saved transcripts. Sleep does not
  search conversations for missed facts.
- **Failures.** Each phase tries again two times. The third attempt falls
  back to other providers. Phases fail independently.

## What we keep, change and add

| | Monika | Lyrica |
|---|---|---|
| Phases are agentic sessions in the voice of the persona | yes | **Keep.** This is the most important part. A JSON extraction pipeline (the approach of v1) loses the voice. |
| WAKE as 400–800 words of first-person narrative | yes | **Keep.** It serves the thesis better than a short status list. |
| FACTS as one file | yes | **Change** to pages (one for each subject, with citations), for lineage. |
| Sleep saved as experience | yes | **Changed.** What sleep writes is kept: notes, pages and WAKE, which threads can recall, and the dream in the journal, which only the user reads. The sessions are threads in a "sleep" area of the pool. They are kept out of recall and forgotten after 36 hours, because a transcript would keep copies of memories that were deleted since. |
| Trigger | manual | **Add** a run each night at 04:00 for each pool with new activity, plus manual `/sleep`. A setting restores the manual-only behavior of Monika. |
| Phase order | WAKE, FACTS, dream | **Change** to consolidate, dream, wake. WAKE is written last. Thus it can contain what consolidation found and the questions that it raised. |
| Dreams in conversation | only through recall | **Change.** The dream is disconnected (decided 2026-12-14, [project-memory.md](briefs/project-memory.md)). The journal is for the user to read. No recall, search, `read_memory`, prompt or WAKE contains it, and it cites nothing. Its only output to the rest of the harness is a persona suggestion. A question from consolidation, or a thought from wake, becomes an item in the Sleep section. The user can start a chat from it. The agent never starts one from it. |
| Persona proposals | in the journal, reviewed out of band | **Change.** A proposal from the dream of a pool is a draft in the `user.db` of that user (`PersonaProposals.propose`). The user can edit it, discard it or send it on. Only what the user sends goes to the administrators, who approve or reject it. A proposal from the dream of an administrator is sent immediately. It also shows as an item in the Sleep section. A proposal that would make SOUL, STYLE and REGISTER larger than 12,000 characters is refused. The approval of an edit that would do so is also refused. |
| Fallback to other providers | yes | **Change.** A phase starts on the first model in its list that answers, never across the boundary between local and cloud. A failed call is tried again two times on that model. |
| Tools during sleep | all | **Narrow** to memory tools only: no shell and no web. |
| Scope | one user | **Add** users and pools. Each pool sleeps separately. Private sleep reads general memory but writes only to the private pool. |

## The cycle (per pool)

Sleep reads only the entries of threads. The tone notes of a reply for Read
aloud are kept apart from its entry (docs/memory.md, Storage). Thus they
never go into a memory.

### Step 0: renamed files

Before all other steps, plain code (no model) processes the renames that
the Files panel kept since the last run (`renames`, pool step 13;
docs/workspace.md, "Renaming keeps links").

- Each rename holds the old path and the new path as one thread writes
  them, or one path for the file of a grant.
- A note or a page that cites that thread gets the new
  paths, with the oldest rename first. A citation of one of the messages of
  the thread, of the thread, or through a note that the memory cites, all
  count.
- The change is an edit by sleep. Thus the old text stays a revision, and
  the changes of the night list it.
- The rename of a grant applies to each memory.
- The text, the summary and the instructions of a page are respelled. This
  includes the notes and the words of a user, because the user renamed the
  file or approved the rename (decided 2026-11-01).
- This is the one edit that sleep makes to the words of a user. The store
  refuses it unless the new version is exactly the old version with its
  paths respelled.
- The revision keeps the renames. Thus the words that a user wrote on a
  page are known in their new spelling after that, and sleep still keeps
  them word for word.
- The renames are then cleared (`PoolStore.applyRenames`).

This step runs each time sleep runs with the key, also when the night has
nothing else to do.

- The start of the run is recorded before this step. Thus the changes of
  the run (the row of the Sleep page, `sleepChanges`) list these edits:
  edited notes after the new notes, and pages with their word diff.
- A night that is skipped for no other activity still records that start,
  and its row opens to show the edits.

### Step 1: consolidate

**Exact copies.** First, plain code (`foldCopies`) finds each current note
that is word for word the same as one of the notes of the night (citations
and case are ignored). One copy supersedes the others: the copy of the
user if there is one, or the newest copy. Notes that are only almost the
same are listed in groups, and the agent judges them.

**Notes.** The agent reads the notes since the last sleep and looks quickly
through their source threads. It writes a note for each important thing
that is not yet saved. This catch-up stays light; Monika operates without
it.

**Pages.** Then the agent updates or creates pages, and cites notes.

- The agent collects what was decided about a machine or a model into one
  page for each (`host-…`, `model-…`).
- `write_page` refuses to cite a superseded note, and names the note that
  replaced it.
- `write_page` refuses a page (other than the page of a project) that cites
  no note and no page. A page that is based on conversation only loses its
  sources when its notes go.
- The prompt lists the most used tags of the pool. Thus the agent can use
  their spelling again.

**Supersede.**

- A newer note that records a change (a rule, a plan, a status) has
  priority over the older note. `supersede` marks the older notes as
  replaced by it.
- The agent also folds near-duplicates into one note. It folds the
  step-by-step notes on completed work (the status lines of a pull request)
  into one note with the result and what was learned.
- A supersede deletes nothing and leaves no tombstone. The old notes stay
  readable, and notes can still cite them. They leave automatic recall, and
  the pages that cite them are flagged.

**Archive.**

- After a page states all that a note says and cites the note,
  `archive_notes` archives the note (`archiveAbsorbed`). The `absorbed`
  field of the note (pool step 23) records this. Thus recall finds the
  page.
- This never applies to a note of a user.
- The note stays readable by ID. It comes back automatically when no
  current page cites it: a rewrite removed the citation, or the page was
  archived or deleted.

**Prune.**

- After a complete run, sleep removes superseded notes that only their
  replacement cites, two weeks after the replacement was written
  (`pruneSuperseded`).
- What these notes said continues in the replacement. Thus this leaves no
  tombstone.
- The notes of a user, and notes that a user edited or archived, stay.
- A private page that cites a removed general note is written again, as a
  page that cites a deleted note is.

**Questions.** Only contradictions with no plain later word become
questions for the user.

**Rewrites.** This step also writes again the pages that a supersede
flagged and the pages that are based on deleted memory.

- Each sleep session hides the old text of those pages. It shows the agent
  only the sources that stay and the words that the user wrote. Thus what
  was deleted does not continue.
- Plain code first removes a page with nothing left.
- The new version replaces the version before it. An undo of the night does
  not bring the old version back ([memory.md](memory.md#deletion)).

**The words of the user.**

- Notes and pages that a user edited or added since the last sleep are
  authoritative. The agent builds on them. It asks, and does not overwrite
  them.
- The agent never edits or deletes a memory that a user wrote. (Step 0
  respells the path of a renamed file in plain code, without a model.)

### Step 2: dream

The dream is free reflection, as in Monika, written into the journal for
the user to read. It is disconnected from the rest of memory:

- The journal is not in the search index, and its entries have no
  citations. Recall, `recall`, `read_memory`, WAKE and each prompt never
  contain a journal entry. `readView` refuses a journal ID, and the threads
  of sleep (`e:sleep/…`, `t:sleep/…`), where the dream was written.
- A persona suggestion (`propose_persona`) is its only output. The dream
  has no `raise`. A deleted journal entry does not make WAKE stale.
- The entry keeps the IDs of the memory that the dream was shown. Thus the
  entry is deleted when any of that memory is deleted
  ([memory.md](memory.md#deletion), "Dreams").
- The dream still reads all memory of its pool, projects included. The brief
  ([project-memory.md](briefs/project-memory.md), part 3) keeps it to the
  memory outside projects once pages carry a project mark.

### Step 3: wake

The agent writes WAKE: the current status, the work in progress, and what
is not resolved, the questions of the night included.

- WAKE is orientation only and contains no dream content. No thread can
  see the journal.
- The old WAKE is not in the context of the phase. The instruction shows it
  as a draft, adjacent to the current notes that were written since. Those
  notes have priority where they say that work was completed or changed.
- Some old WAKE texts are not shown to any phase (`staleWake`): a WAKE that
  was written before a deletion of memory, or while a page is still based
  on deleted memory. Such a WAKE can say what was deleted. Thus WAKE is
  written without a draft that night.

### Items

The agent records a small number of things to raise as **items** for the
Sleep section: a question from consolidation, a thought from wake, or a
persona suggestion from the dream.

- An item addresses the user as "you".
- `raise` refuses an item that almost repeats an item that is still open
  (`nearCopy`). Thus one subject is one item.
- A persona item does not show in Notifications. Its suggestion or its
  approval shows there.

### Focus

A user can leave one line for each pool for the agent to consider in the
dream of tonight (`sleep_focus`, pool step 14, a maximum of 300 characters;
set on the Sleep page).

- The line stays in the database of that pool. Thus a private line never
  goes to a general context or a cloud model.
- The instruction of the dream contains the line as the request of the
  person, with permission to go where it leads. Consolidation and wake
  never see it.
- A line counts as new activity. Thus a night with only a line still
  sleeps.
- The line clears after a dream that started after the line was set writes
  its entry. A line that is set during that dream waits for the next night.

### Undo

A person can take back the newest night in a pool that was not skipped.
This is possible after the night ended and while no sleep runs for that
person (`PoolStore.undoSleepRun`).

**What an undo does.** An undo takes the night's revisions away; it does
not add a revision that restores the text. A restoring revision would be
the person's, so the next sleep would treat the whole page as the person's
words. That is why undo is the one exception to "every edit is a revision".

- Each revision that sleep wrote between the start and the end of the run
  goes. The exception is the respellings of the renamed-files step (step
  0). They record real renames and stay.
- A memory that is left with no revision goes without a tombstone. Examples
  are a note, a page or a journal entry that the night made, or a first
  WAKE. Nothing was forgotten deliberately, and the next sleep can write it
  again.
- The other memories get their newest remaining revision back as their
  text, with no new revision.
- The notes that the night marked as replaced (with `supersede`, or with a
  note saved with `supersedes`) get back what replaced them before. This
  comes from the record of the run (`sleep_runs.superseded`, pool step 14).
  A note that was replaced by a note that went is current again.
- Notes that the night archived as absorbed (also recorded there, with
  `archived: true`) are unarchived.
- A restored page that cites something that was deleted or replaced since
  is flagged.
- The items of the night are dismissed. A persona proposal stays, because
  it is already a draft that the person reviews.
- The run becomes skipped with the reason `undone`. Thus the watermark and
  the resume ignore it, and the next sleep includes its time again. The run
  before it can then also be undone.

**When an undo is refused.** The refusal names the memory. The person
restores that memory from its History.

- Something that the night changed has a newer revision (a person edited
  it, or a later run respelled it).
- Something that the night did not write cites a memory that the night
  made.

**Nights that cannot be undone.**

- A night from before pool step 14, or a night that was made while a
  rollback ran the release before, never recorded what it replaced (its
  `superseded` is NULL). The message is "That night was before nights could
  be undone."
- A night that started more than 90 days ago. The message is "That night is
  more than 90 days old." The runs before it can be pruned (see "History"),
  and an undo would leave no watermark.

A note that was pruned as superseded (`pruneSuperseded`) is not brought
back. Only notes that were replaced two weeks earlier are pruned.

### History

A pool keeps 90 days of runs (`SLEEP_HISTORY_DAYS`).

- Each time sleep starts in a pool, it first removes the runs that started
  earlier than that (`PoolStore.pruneSleepRuns`). This applies to a
  scheduled start and a requested start, and to a run that then sleeps or
  skips.
- It also removes their dismissed items that started no chat. An item that
  is still open, or one from which a chat started, stays.
- Independently of their age, it keeps three runs:
  - the newest run (to catch up a missed night)
  - the newest run that was not skipped (to resume a partial run, and for
    Undo)
  - the newest older run whose consolidate completed. Thus the watermark
    does not move when the newer nights are undone.
- A note that was archived as absorbed has that record on the note. Thus it
  still comes back after its run is gone.

### Waking up

A new thread starts with the persona, WAKE, the page index, and the time
since the agent last talked in this pool. Items are not in the context
unless the thread starts from one. In that case, the agent gets the item
and starts with it.

### Watermark

Sleep processes only entries that were written before it started. Web chat
threads never really "end". Thus an open thread continues, and the next
sleep starts after the watermark.

## Projects

Consolidation also keeps the page of each project, `p:project-<id>`, for
each project with new conversation since the last sleep. The agent gets
these items for each such project: its goal, its page and whether the page
exists yet, its conversations, and its notes from tonight. It then writes
what the sources say about the project, and cites them: decisions,
requirements, pitfalls, who to ask, and what is open.

- **Instructions** belong to the user. They are kept apart from the text of
  the page (`Body.instructions`). `write_page` writes only the text. Thus
  sleep never changes them, and an edit of them by the user never stops the
  rewrite of the other part by sleep.
- **The page of a project belongs to a logged project in this pool.**
  `write_page` refuses a `project-…` slug that names no project here
  (unless that page already exists), and one whose project is not logged.
  Thus general sleep cannot write the page of a private project, and an
  unlogged project gets no page.
- The exception is deliberate. A page whose project was forgotten without
  it can still be written again, for example when it is flagged.
- The title and the goal of an unlogged project chat never go to sleep,
  also when some of its threads are logged. Those threads are slept as
  ordinary threads.
- Notes that are consolidated into the page stay notes.
- The agent names a conversation by a citation (`[t:…]`), never by its
  title. Thus a rename shows in all locations without a rewrite of the
  page.
- Work in a project that is not complete goes into WAKE as all other work
  does.

## Memory pools

Sleep never mixes general memory and private memory:

- **General sleep** reads and writes only the general database. It can run
  on a cloud model or on a custom endpoint.
- **Private sleep** reads general memory as background and writes only to
  its own private database. It runs only on a custom endpoint.

The Tasks table sets a model list for each phase in each preset or Custom
column. For example, consolidation can use a cheaper model and the dream a
stronger model. Private sleep always uses the Private column. Thus its
pickers list only local models.

**About the user across pools.** Each private thread loads the private
`p:about-user` and then the general one. Thus private sleep keeps out of
its own page what the general page already says.

- Private consolidation is shown the general page. It is told to keep only
  what is private or adds detail, to remove repeats, and to raise a
  question where the two disagree.
- A change to the general page since the last sleep of the private pool is
  a sufficient reason for a private run. Thus a repeat that the change
  causes is removed the same night.
- The general page is never changed from the private side.

**Citations across pools.** A private page can cite general notes, but a
general page can never cite private notes. If a general note is deleted,
the next sleep of the private pool finds the dangling citation. It writes
the page again, as it does for a page that is based on deleted memory. Thus
general code never needs to open a private database.

## Modes

Each pool has its own mode, time and fallback (`sleep.mode.<pool>`,
`sleep.time.<pool>`, `sleep.fallback.<pool>` in `user.db`), set on its card
on the Sleep page. A pool is scheduled, with fallback on, until it is set
differently. A pool with no time of its own follows the `sleep.time` of the
administrator.

| Mode | Behavior |
|---|---|
| `scheduled` (default) | Each night at the time of the pool (`sleep.time`, 04:00, unless the pool has its own) in the time zone of the user, when the pool has new activity. `/sleep` also operates. |
| `manual` | Operates as Monika does: the pool sleeps only on `/sleep`, which asks for confirmation, then sleeps. It opens no thread. |

## When the endpoint is offline

Before the sleep of a pool starts, `lyricad` checks the sleep model of the
pool with a cheap request (for example, a list of models).

- **Endpoint unreachable:** the machine of each phase is asked first. Thus
  a sleep list falls back past a machine that is off. If none answers,
  sleep skips that pool, records "skipped: endpoint offline," and tries
  again at the next due time. The watermark does not move, thus nothing is
  lost. The next sleep includes a longer period.
- **Endpoint drops during the run:** phases that are already complete stay
  complete. The other phases run next time.
- **Manual `/sleep` with the endpoint down:** an immediate, plain error.

Sleep never falls back outside the model list of the phase. With the
**Fallback** of a pool off (`sleep.fallback.<pool>`, its card on the Sleep
page), each phase uses only the first model of its list. When that model is
away, the pool is skipped as above.

## Sleep in the UI

The web UI has a **Sleep** section in the sidebar.

**History.** Its **History** has a card for each shown pool. The card has:

- the newest run of that pool
- its **Sleep now**
- its **Fallback**
- its schedule. **Change…** opens a dialog for nightly or only when asked,
  and the time.

**Show all**, at the right of the History eyebrow, opens all runs with
server-side search and numbered pages. Each run shows:

- the status (complete, partial, or skipped and why);
- notes Lyrica added;
- pages created or changed, with a diff;
- the dream;
- the new WAKE;
- on the newest night of a pool, **Undo this night…** (see "Undo"). An
  undone run reads "Undone".

**Focus.** Between the items and History, a **Focus** line for each shown
pool accepts the line of the person for the dream of tonight (see "Focus").

**Items.** The sleep **items** are above the runs. The section has a badge
while any item is new. Each item has **Start a chat** and **Dismiss**.
Start a chat opens a new thread in that pool, where the agent starts with
that item. All items link into the memory browser.

**Sleep now.** The **Sleep now** of a pool starts its sleep immediately.
Runs go one at a time. While a different run goes, the pool sleeps after
it. The card of the pool then reads "Waiting for General's sleep" (or
"Waiting for another sleep", behind a run of a different user). Its **Sleep
now** is greyed until its run starts.

**Time.** The time of a pool defaults to the **Sleep time** of the
administrator. Each time is in the **Time zone** of the user (Settings →
Profile).

The layout is in [web.md](web.md) and docs/ux.md.

## Keys

Sleep runs only for users whose key is available: they are logged in, or
they saved credentials.

- Other users are skipped with the reason `no-key`, as an offline endpoint
  is skipped.
- The pool cannot be written without the key. Thus that skip is recorded
  after the key is back.
- The key comes back at a login, or with saved credentials at start. A pool
  whose last run started before its last sleep time missed that night. The
  miss is recorded as a `no-key` skip, also when a restart lost it, and the
  pool sleeps then (`Sleep.catchUp`).
- A pool that never slept is not caught up.

## In code

### `extension/src/sleep.ts`

`Sleep.run(userId, pool, reason)` returns the run (`SleepRunRecord`). The
status is `complete`, `partial` or `skipped`. The skip reasons are `no-key`,
`endpoint-down`, `no-activity`, `plan-limit` and `undone` (a person undid
the run).

- **Plans.** A run is skipped when the model of a phase is a plan with no
  usage left. A run that the limit of a plan stops ends partial. Each of
  them waits (`planWaits`). It runs again from the tick of `lyricad` after
  the plan resets or the user falls back (`resumeWaiting`).
- **Queue.** Runs queue. Thus pools and users sleep one at a time. A queued
  run is emitted as `queued` and listed by `queued(userId)` until it
  starts. `busy(userId, pool)` says that a run is already requested or in
  progress.
- **`check()`** says immediately what would stop a run, for `/sleep`.
- **`stop(userId)`** (Lock, shutdown) aborts the phase and marks the run
  partial.

### `core/src/store/sleep-prompt.ts`

This file builds these things:

- what each phase is told (`sleepInstruction`), built from the material of
  the night
- the pages that a private pool must write again (`danglingPages`)
- the pages that are kept from sleep because they are based on deleted
  memory (`restingOnDeleted`), with what still supports each
  (`standing`)
- whether the private page about the user must be tidied against the
  general page (`aboutToTidy`)

### A run

- A run opens the pool with `openThreadView`. Thus general sleep never
  holds a private handle.
- A private run first deletes, by plain code, its dreams that read general
  memory that was deleted since (`dreamsOnDeleted`).
- A run includes the entries that were written after the watermark and
  before it started, in logged threads other than the threads of sleep. It
  also includes user edits and flagged pages.
- A private run also includes pages that cite deleted general memory, and
  the general `p:about-user` if it changed since.
- Pages that are based on deleted memory are separate from the pages that a
  supersede flagged (`SleepMaterial.deleted`). The `hide` of each phase
  keeps them out of the context and the tools of the agent until sleep
  writes them again. It does the same for a WAKE that can still say what
  was deleted.
- General sleep omits the local-only threads of the user and the notes that
  cite them. Its tools hide them, with any models
  ([memory.md](memory.md), "Local-only threads"). `foldCopies` never folds
  into one.
- A run probes the endpoint of each phase first.
- The model of each phase is `sleep.<phase>` through the router, with the
  context of the pool. It is set as the chat model and the compaction model
  of that session. Thus private sleep is local-only.

### Phases

Phases are threads (`interface: "sleep"`, with the title `Sleep: <phase>`).

- Their entries are not indexed. Thus recall and search never find them,
  and the recent work of a project never lists them.
- `Sleep.prune` forgets each one 36 hours after it was made
  (`SLEEP_THREAD_AGE_MS`), and keeps what it wrote. Each leaves a thread
  tombstone. Thus an item whose source was a phase thread still leads to
  something.
- Each phase is a Pi session through `openThreadSession` with
  `createLyricaExtension` (the persona and the usual agent context,
  `memoryTools: "read"`) and the tools of the phase. It has nothing else:
  no shell, web, `delegate` or `image`.

**All phases.** Each tool with which sleep writes changes the full display
name of the person into `{user}`. Thus the name is stored as a link. The
exception is a page with words that the person wrote.

**Consolidate** has these tools:

| Tool | Rules |
|---|---|
| `recall`, `read_memory` | |
| `remember` | Each note must cite an entry that was not deleted. A note is not saved when most of its words are already in a note that cites the same entry. The reply names that note. |
| `supersede` | |
| `archive_notes` | For notes that the given page cites and fully states. |
| `write_page` | Must cite a note or a page, except for the page of a project. |
| `raise` | A question. |

- `remember` with `supersedes`, and `supersede`, record on the run what
  they replace, for Undo.
- With notes to build from, pages come first. A read of a conversation (an
  `e:` or `t:` ID, or `recall`) is refused until a page is written. The
  exception is the threads of a project by their `t:` ID, from which the
  page of the project is written.
- At turn 6 with no page, the prompt tells the agent to write pages now.
- After the first page, 12 conversation reads are permitted (`GAP_READS`).
  Then each read is refused with "write what you have and finish".
- With no notes and no page, only the limits of the phase bound the reads.

**Dream** has these tools:

| Tool | Rules |
|---|---|
| `recall`, `read_memory` | |
| `write_journal` | The instruction contains the line of the person for tonight, if there is one. The line clears after the dream completes. |
| `propose_persona` | Goes through `PersonaProposals.propose`. Thus the proposal of a normal user, and the proposal of any user from private sleep, is a draft in their `user.db`. A private proposal has a mark and stays there until the user sends it on. |

**Wake** has `recall` and `read_memory` with the old WAKE hidden,
`write_wake`, and `raise` (a thought).

### Watermark, limits and user text

- **Watermark.** A run records `until` (its start). The watermark is the
  latest `until` whose consolidate completed. If dream or wake did not
  complete, the next run first resumes the remaining phases of that run.
- **Limits.** Each phase has a turn limit (40), a token limit and a timeout
  (20 minutes).
- **Token limit.** The limit applies to the input plus the output, added
  across the turns of the phase. It is 600k tokens, or four context windows
  of its model if that is more. This applies to all models, paid models
  included. Thus a large model can use its context.
- **Over a limit.** When a phase exceeds a limit, the phase ends and the
  run is partial. The run records which limit (`limit` on the phase:
  `turns`, `tokens` or `time`). The log says so, with no text.
- **User text.** The store refuses a sleep edit to a page that removes the
  text of its latest user-written version. The agent can only add text
  around it, or raise a question.

### Items, `lyricad` and logs

- **Items** are in the pool (`sleep_items`), each with its source. Only a
  thread that started from an item (`itemForThread`) gets the item in its
  context, as the `opening` section. `lyricad` prompts that thread with a
  hidden opening line. Thus the agent speaks first.
- A retry of an interrupted opening answers the existing last opening user
  entry. It does not append a second one.
- **`lyricad`** runs the pools of each user at the time of each pool, in
  the time zone of the user. A pool in manual mode is omitted. `lyricad`
  serves the API of the Sleep section and its event stream. It accepts
  `/sleep` typed in a thread. See [daemon.md](daemon.md#sleep).
- The bench offers `/sleep` as a Pi command.
- **Logs** say which pool, the status or the skip reason, and the time that
  the run took. They never contain text.
