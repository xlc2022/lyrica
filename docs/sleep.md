# Sleep, dreams and waking

**Status: agreed.** The design is based on a review of the working
implementation of Monika
(`config/extensions/stateful-memory/memory-sleep.js`). Memory itself is in
[memory.md](memory.md).

A night that fails or is missed costs tidiness, not memory. The agent
saves lines during conversation, and each thread reads the pages directly.
Sleep keeps the pages short and correct, writes the dream and writes WAKE.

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
| Phases are agentic sessions in the voice of the persona | yes | **Keep.** A JSON extraction pipeline loses the voice. |
| WAKE as 400–800 words of first-person narrative | yes | **Keep.** It serves the thesis better than a short status list. |
| FACTS as one file | yes | **Change** to pages of short lines, one page for each subject, each line with its source. The agent writes them during conversation. Sleep tidies them. |
| Sleep saved as experience | yes | **Changed.** What sleep writes is kept: lines, pages and WAKE, and the dream in the journal, which only the user reads. The sessions are threads in a "sleep" area of the pool. They are kept out of recall and forgotten after 36 hours, because a transcript would keep copies of memories that were deleted since. |
| Trigger | manual | **Add** a run each night at 04:00 for each pool with new activity, plus manual `/sleep`. A setting restores the manual-only behavior of Monika. |
| Phase order | WAKE, FACTS, dream | **Change** to Tidy, Dream, Wake. WAKE is written last. Thus it can contain what Tidy changed and the questions that it raised. |
| Dreams in conversation | only through recall | **Change.** The dream is disconnected (decided 2026-12-14). The journal is for the user to read. No recall, search, `read_memory`, prompt or WAKE contains it. Its only output to the rest of the harness is a persona suggestion. A question from Tidy, or a thought from Wake, becomes an item in the Sleep section. The user can start a chat from it. The agent never starts one from it. |
| Persona proposals | in the journal, reviewed out of band | **Change.** A proposal from the dream of a pool is a draft in the `user.db` of that user (`PersonaProposals.propose`). The user can edit it, discard it or send it on. Only what the user sends goes to the administrators, who approve or reject it. A proposal from the dream of an administrator is sent immediately. It also shows as an item in the Sleep section. A proposal that would make SOUL, STYLE and REGISTER larger than 12,000 characters is refused. The approval of an edit that would do so is also refused. |
| Fallback to other providers | yes | **Change.** A phase starts on the first model in its list that answers, never across the boundary between local and cloud. A failed call is tried again two times on that model. |
| Tools during sleep | all | **Narrow** to memory tools only: no shell and no web. |
| Scope | one user | **Add** users, pools and projects. Each pool sleeps separately. Private sleep reads general memory but writes only to the private pool. Tidy runs one time for the memory outside projects and one time for each project, and each run reads and writes only its own scope. |

## The cycle (per pool)

| Phase | What it does |
|---|---|
| **Renamed files** | Plain code. Lines that cite a thread with a renamed file get the new paths. |
| **Tidy** | One session for each scope with something new: the memory outside projects, then each project alone. |
| **Dream** | Free reflection into the journal. Disconnected. |
| **Wake** | Writes WAKE for the pool outside projects. A project has no WAKE: its open work is on its main page. |

Sleep reads only the entries of threads. The tone notes of a reply for Read
aloud are kept apart from its entry (docs/memory.md, Storage). Thus they
never go into a memory.

### Renamed files

Before all other steps, plain code (no model) processes the renames that
the Files panel kept since the last run (`renames`; docs/workspace.md,
"Renaming keeps links").

- Each rename holds the old path and the new path as one thread writes
  them, or one path for the file of a grant.
- A line that has that thread, or one of its messages, as a source gets
  the new paths, with the oldest rename first. The rename of a grant
  applies to each line.
- The change is an edit by sleep. Thus the old text stays a revision, and
  the changes of the night list it.
- The lines of a user follow too, because the user renamed the file or
  approved the rename (decided 2026-11-01). The line stays a line of the
  user.
- The journal is not respelled.
- The renames are then cleared (`PoolStore.applyRenames`).

A respelled line's page counts as changed, as for each other edit of a line.
The step makes one rewriter for each set of renames, and reads only the
lines that a rename reaches.

A respelling is applied even when it makes a line longer than its cap
(`MEMORY_CAPS.line`): a link to the old path would be wrong, and plain code
cannot shorten a fact. The next write to that page shows Tidy the size.

This step runs each time sleep runs with the key, also when the night has
nothing else to do. The start of the run is recorded before this step.
Thus the changes of the run list these edits, and a night that is skipped
for no other activity still opens to show them.

### Tidy

Tidy is one session for each scope that has something new since the last
sleep (`tidyScopes`): first the memory outside projects, then each project
alone. A scope has something new when one of its conversations has new
messages, or the user changed one of its pages or lines. A page that only
the agent changed is not enough. Its change came from a conversation, which
is already new. A change by sleep is last night's Tidy: if it counted, each
Tidy would make work for the next one.

A session reads and writes only its scope. The session of a project sees
the pages and the conversations of that project and nothing else, and the
session for the memory outside projects sees no page of a project.

**What the agent is shown** (`sleepInstruction`):

- the conversations of the scope with new messages, with the messages
  that the user pinned
- the memory that the user changed or added, which is authoritative
- outside projects, the page about the user, whole, with its lines,
  changed or not; in private Tidy, also the text of the general page about
  the user
- the pages that changed since the last sleep, with their lines and their
  size against the cap (whole until they come to 48,000 characters, the
  page about the user included; `read_memory` has the others)
- the other pages of the scope, as index lines

The system prompt of a Tidy session has no WAKE, page about the user or
page index (the `omit` option of `createLyricaExtension`). The instruction
holds the page about the user and the page index, with the IDs of the
lines, and WAKE is of no use to Tidy. Each turn sends the system prompt and
the instruction again, so a copy in both would cost its size on each turn.
The dream and Wake keep these sections in their system prompts, as a
conversation does.

**What the agent does:**

1. It looks quickly through the conversations for something worth keeping
   that no line says yet, and adds it with `remember`. This stays light: the
   agent already saved during the conversation. It does not save what a
   repository already records.
2. It folds lines that say the same thing, or that follow one piece of work
   step by step, into one line (`merge_lines`).
3. When a newer line records a change, the newer line holds. The agent
   corrects the older line in place (`remember` with `replaces`).
4. It divides a page that is near its cap: a new page for the narrower
   subject (`write_page`), then `move_lines`.
5. It corrects the summary of a page that no longer says what the page
   holds (`write_page`).
6. It never changes or folds what the user wrote or edited. If a newer
   conversation contradicts such a line, it raises a question.
7. Outside projects, it keeps `p:about-user` current. In a project, it
   keeps on the main page what each thread of the project must know.

All three sleep phases skip messages that supplied a deleted line. The
filter applies to new entries and pins, search results, the context of
short replies and `read_memory` windows. Other saved lines from those
messages stay available. See [Tombstones](memory.md#tombstones).

**The tools of Tidy:**

| Tool | Rules |
|---|---|
| `recall`, `read_memory` | In the scope of the session. |
| `remember` | Each line needs a readable source message in the scope. Deleting a memory excludes each of its source messages from all future extraction. The store checks again at write time. `replaces` names a line of the scope. |
| `merge_lines` | Lines of one page. The new line takes the place of the first and keeps each source that the lines had. A line of the user is refused. |
| `move_lines` | To the end of a different page of the scope. |
| `write_page` | Makes a page with no lines, or corrects a title or a summary. |
| `raise` | A question for the person. |

Each write obeys the caps ([memory.md](memory.md), "Caps"). A write past a
cap is refused with what to merge or shorten.

**Private Tidy and the page about the user.** Each private thread reads
the private `p:about-user` and then the general one. Private Tidy is told
that its page holds only what the general page does not say. The general
page is never changed from the private side.

### Dream

The dream is free reflection, as in Monika, written into the journal for
the user to read. It is disconnected from the rest of memory:

- The journal is not in the search index, and its entries have no
  citations. Recall, `recall`, `read_memory`, WAKE and each prompt never
  contain a journal entry. `readView` refuses a journal ID, and the threads
  of sleep (`e:sleep/…`, `t:sleep/…`), where the dream was written.
- A persona suggestion (`propose_persona`) is its only output. The dream
  has no `raise`.
- The dream reads the memory of its pool outside projects. It does not
  read the memory of a project.
- The entry keeps the IDs of the memory that the dream was shown, each line
  of a page included (`dream_reads`). Thus the entry is deleted when any of that memory is
  deleted ([memory.md](memory.md#deletion), "Dreams").

### Wake

The agent writes WAKE: where things are, what is in motion, and what is
not resolved, the questions of the night included.

- WAKE is for a conversation outside a project. A thread of a project does
  not get it. The work of a project is in WAKE at most as the one line of
  its page index entry.
- WAKE is orientation only and contains no dream content.
- The old WAKE is not in the context of the phase (`hideFromWake`). The
  instruction shows it as a draft, adjacent to the lines that were written
  since (the newest 150). Those lines have priority where they say that
  work was completed or changed.
- Wake has `recall`, `read_memory`, `write_wake` and `raise` (a thought).
- An empty WAKE is refused, and so is an empty journal entry. Thus the old
  WAKE stays, and a night without one is not complete.

### Items

The agent records a small number of things to raise as **items** for the
Sleep section: a question from Tidy, a thought from Wake, or a persona
suggestion from the dream.

- An item addresses the user as "you".
- `raise` refuses an item that almost repeats an item that is still open
  (`nearCopy`). Thus one subject is one item.
- **A question from the Tidy of a project stays in that project**
  (`sleep_items.project`). Wake is not given it, so it never reaches WAKE.
  **Start a chat** on it makes a thread of that project. If the project is
  gone, the chat starts outside projects.
- An item goes when the memory, the message or the thread that it is about is
  deleted ([memory.md](memory.md#deletion)).
- A persona item does not show in Notifications. Its suggestion or its
  approval shows there.

### Focus

A user can leave one line for each pool for the agent to consider in the
dream of tonight (`sleep_focus`, a maximum of 300 characters;
set on the Sleep page).

- The line stays in the database of that pool. Thus a private line never
  goes to a general context or a cloud model.
- The instruction of the dream contains the line as the request of the
  person, with permission to go where it leads. Tidy and Wake never see
  it.
- A line counts as new activity. Thus a night with only a line still
  sleeps.
- The line clears after a dream that started after the line was set writes
  its entry. A line that is set during that dream waits for the next night.

### Undo

A person can take back the newest night in a pool that was not skipped.
This is possible after the night ended and while no sleep runs for that
person (`PoolStore.undoSleepRun`).

**What an undo does.** Before sleep changes a line, a page or WAKE, the run
records how it was (`sleep_runs.undo`). An undo puts each back:

- A line, a page or WAKE that the night changed holds what it held before,
  with no new revision. The revisions of the night go.
- A line or a page that the night made goes without a tombstone. Nothing
  was forgotten deliberately, and the next sleep can write it again.
- A line that the night merged away, or a page that it emptied, comes back
  with its history.
- The journal entries of the night go. That is not a deletion by the
  user, so the night before it stays undoable.
- The lines of a page whose title is put back are searched under that
  title again.
- The respellings of the renamed-files step stay. They record real
  renames.
- The items of the night are dismissed. A persona proposal stays, because
  it is already a draft that the person reviews.
- The run becomes skipped with the reason `undone`. Thus the watermark and
  the resume ignore it, and the next sleep includes its time again. The run
  before it can then also be undone.

**When an undo is refused.** The refusal says why.

- A line, a page's title or summary, or WAKE that the night changed was
  changed again since, or was changed by a person or a conversation while
  that sleep was still running. The refusal names it, and the person restores it
  from its History. (A page's own time moves with its lines, so its title
  and summary are judged by its newest revision.)
- A line has no page to go back to: a conversation saved it on a page that
  the night made, and the night then moved it and emptied the page.
- Memory was deleted after the night. Sleep that empties a page, or folds
  lines, deletes nothing. The record of the run is cleared at
  each deletion by the user, so an undo can never bring deleted words
  back. The message is "Memory was deleted after that night, so it can't
  be undone."
- The night started more than 90 days ago. The runs before it can be pruned
  (see "History"), and an undo would leave no watermark.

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
  - the newest older run whose Tidy completed. Thus the watermark does
    not move when the newer nights are undone.

### Waking up

A new thread outside a project starts with the persona, the page about the
user, WAKE, the page index, and the time since the agent last talked in
this pool. A thread of a project starts with the instructions and the main
page of the project ([memory.md](memory.md), "What a conversation is
given"). Items are not in the context unless the thread starts from one.
In that case, the agent gets the item and starts with it.

### Watermark

Sleep processes only entries that were written before it started. Web chat
threads never really "end". Thus an open thread continues, and the next
sleep starts after the watermark.

## Memory pools

Sleep never mixes general memory and private memory:

- **General sleep** reads and writes only the general database. It can run
  on a cloud model or on a custom endpoint.
- **Private sleep** reads general memory as background and writes only to
  its own private database. It runs only on a custom endpoint.

The Tasks table sets a model list for each phase (`sleep.tidy`,
`sleep.dream`, `sleep.wake`) in each preset or Custom column. For example,
Tidy can use a cheaper model and the dream a stronger model. Private sleep
always uses the Private column. Thus its pickers list only local models.

A private dream that read general memory that was deleted since is deleted
by plain code at the start of the next private run (`dreamsOnDeleted`).
Thus general code never needs to open a private database.

## Modes

Each pool has its own mode, time and fallback (`sleep.mode.<pool>`,
`sleep.time.<pool>`, `sleep.fallback.<pool>` in `user.db`), set on its card
on the Sleep page. A pool is scheduled, with fallback on, until it is set
differently. A pool with no time of its own follows the `sleep.time` of the
administrator.

| Mode | Behavior |
|---|---|
| `scheduled` (default) | Each night at the time of the pool (`sleep.time`, 04:00, unless the pool has its own) in the time zone of the user, when the pool has new activity or the user deleted memory. `/sleep` also operates. |
| `manual` | Operates as Monika does: the pool sleeps only on `/sleep`, which asks for confirmation, then sleeps. It opens no thread. |

## When the endpoint is offline

Before the sleep of a pool starts, `lyricad` checks the sleep model of the
pool with a cheap request (for example, a list of models).

- **Endpoint unreachable:** the machine of each phase is asked first. Thus
  a sleep list falls back past a machine that is off. If none answers,
  sleep skips that pool, records "skipped: endpoint offline," and tries
  again at the next due time. The watermark does not move, thus nothing is
  lost. The next sleep includes a longer period.
- **No usable model:** when a phase has no model that it is allowed to use,
  sleep skips that pool and records "skipped: no usable model".
- **Endpoint drops during the run:** phases that are already complete stay
  complete, and so do the scopes of Tidy that completed. The other phases
  run next time.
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
- the lines that sleep added;
- the lines that sleep rewrote, merged or moved, marked "changed". A move
  comes from the undo data of the run, so a run before a deletion of memory
  does not show its moves;
- the pages that changed;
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
The two pools of a user sleep one at a time. While the other pool sleeps,
the pool sleeps after it, and its card reads "Waiting for General's sleep"
(or Private's). Its **Sleep now** is greyed until its run starts. A run of
a different user never holds it up.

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
  whose last run ended before its last sleep time missed that night. The
  miss is recorded as a `no-key` skip, also when a restart lost it, and the
  pool sleeps then (`Sleep.catchUp`).
- A pool that never slept is not caught up.

## In code

### `extension/src/sleep.ts`

`Sleep.run(userId, pool, reason)` returns the run (`SleepRunRecord`). The
status is `complete`, `partial` or `skipped`. The skip reasons are `no-key`,
`no-model`, `endpoint-down`, `no-activity`, `plan-limit` and `undone` (a
person undid the run). A phase that did not finish has its `limit`, or the
`error` that ended it, such as the answer of the model's server. The Sleep
page shows it ("Stopped early: turn limit"). The error of a server can
quote text, thus it stays out of the log, and a deletion of memory removes
it from each run.

- **Plans.** A run is skipped when the model of a phase is a plan with no
  usage left. A run that the limit of a plan stops ends partial. Each of
  them waits (`planWaits`). It runs again from the tick of `lyricad` after
  the plan resets or the user falls back (`resumeWaiting`).
- **Queue.** Each user has a queue. Thus the two pools of a user sleep one
  at a time, and different users sleep side by side. One user's long night
  never holds up another user. Where two users' phases use one model host,
  the host queues the work for its GPUs, as it does for two conversations.
  A queued run is emitted as `queued` and listed by `queued(userId)` until
  it starts. `busy(userId, pool)` says that a run is already requested or
  in progress.
- **`check()`** says immediately what would stop a run, for `/sleep`.
- **`stop(userId)`** (Lock, shutdown) aborts the phase and marks the run
  partial. It also drops the runs of that user that wait in the queue, and
  records nothing for them. Thus `catchUp` finds that night missed at the
  next unlock, and makes it up.

### `core/src/store/sleep-prompt.ts`

This file builds what each phase is told (`sleepInstruction`), from the
material of the night, and says which scopes Tidy runs for (`tidyScopes`,
`tidyScope`).

### A run

- A run opens the pool with `openThreadView`. Thus general sleep never
  holds a private handle.
- It first removes old runs from History, applies the renames, and deletes
  the dreams that read memory that was deleted since.
- The material (`sleepMaterial`) is the logged threads, other than the
  threads of sleep, with entries after the watermark and before the start;
  the memory that the user edited; and the pages that changed.
- General sleep omits the local-only threads of the user and the lines
  that cite them. Its prompts and its tools hide them, with any models
  ([memory.md](memory.md), "Local-only threads"). A session of general sleep
  stops before its next request if a thread became local-only after the
  session started. The run is then partial, and the next sleep reads that
  material again without the thread.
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
  `createLyricaExtension` (the persona, the scope that sleep gives it, no
  automatic recall, `memoryTools: "read"`) and the tools of the phase
  (`sleepTools`). It has nothing else: no shell, web, `delegate` or
  `image`.
- Each tool with which sleep writes changes the full display name of the
  person into `{user}`. Thus the name is stored as a link.
- **Dream** has `recall`, `read_memory`, `write_journal` and
  `propose_persona`. `propose_persona` goes through
  `PersonaProposals.propose`. Thus the proposal of a normal user, and the
  proposal of any user from private sleep, is a draft in their `user.db`.
  A private proposal has a mark and stays there until the user sends it on.

### Watermark and limits

- **Watermark.** A run records `until` (its start). The watermark is the
  latest `until` whose Tidy completed (each of its sessions).
- **What the next run does** (`plan`):
  - When something is new since the watermark, a whole night over it. A run
    that stopped after its Tidy stays partial: the Dream and Wake of this
    night cover its time too. Thus the new material does not wait one more
    night behind the old run.
  - When nothing is new and the last run stopped after its Tidy, the
    remaining phases of that run. For a run that a deletion caused (below),
    that is Wake alone.
  - When only a deletion is new (a line, a page, a thread or turns that
    anyone but sleep deleted since the watermark), Tidy and Wake, with no dream. Tidy has no scope
    and completes, so the watermark moves. Wake writes WAKE again, so WAKE
    stops saying what went.
- **A Tidy that stopped part way.** As each scope completes, the run records
  it in `phases.tidy.scopes` with the time that its material ran to
  (`until`). The next run shows that scope only what came after that time,
  and visits it only if something is new there. Other scopes start again
  from the watermark.
- **Limits.** Each session has a turn limit (40), a token limit and a
  timeout (20 minutes).
- **Token limit.** The limit applies to the input plus the output, added
  across the turns of the session. It is 600k tokens, or four context
  windows of its model if that is more. This applies to all models, paid
  models included. Thus a large model can use its context.
- **Over a limit.** When a session exceeds a limit, it ends and the run is
  partial. The run records which limit (`limit` on the phase: `turns`,
  `tokens` or `time`). The log says so, with no text.
- **A Tidy over a limit** does not hold up the rest of the night: its other
  scopes, Dream and Wake still run. The watermark stays, and the scope that
  was too much starts again the next night. An error, Lock or a stop ends
  the run instead.

### Items, `lyricad` and logs

- **Items** are in the pool (`sleep_items`), each with its source. Only a
  thread that started from an item (`itemForThread`) gets the item in its
  context, as the `opening` section, until the agent has answered with text. `lyricad` prompts that thread with a
  hidden opening line. Thus the agent speaks first.
- A retry of an interrupted opening answers the existing last opening user
  entry. It does not append a second one.
- **`lyricad`** runs the pools of each user at the time of each pool, in
  the time zone of the user. A pool is due when a tick comes within 15
  minutes after that time (`SLEEP_DUE_MS`), once for that time. Thus a tick
  that a stalled event loop holds up, or a time that the clocks skip at the
  start of summer time, still sleeps. It is also due when its time passed
  between two ticks, however long ago. Thus a machine that was suspended at
  that time sleeps the pool when it wakes. A time changed to one more than 15
  minutes in the past waits for the next night. A pool in manual mode is
  omitted, and so is a pool whose run is already asked for. `lyricad`
  serves the API of the Sleep section and its event stream. It accepts
  `/sleep` typed in a thread. See [daemon.md](daemon.md#sleep).
- The bench offers `/sleep` as a Pi command.
- **Logs** say which pool, the status or the skip reason, and the time that
  the run took. They never contain text.
