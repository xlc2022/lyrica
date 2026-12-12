# Sleep, dreams and waking

**Status: agreed.** It's based on a review of Monika's
working implementation (`config/extensions/stateful-memory/memory-sleep.js`).

## What Monika does

- **Trigger.** Sleep runs only when Monika's user types `/sleep`, never on a
  schedule. It asks for confirmation, runs, then opens a fresh session.
- **Shape.** Three phases run one after another. Each phase is a full agent
  session (a "fork") with the whole persona and her normal tools, including
  `recall`. They are agentic: she searches her own memory however she likes.
  None of them is a fixed extraction pipeline.
  1. **WAKE** (Monika's `WAKE.md`): read the recent-session index and entity
     summary, run several `recall` searches, then write 400–800 words "in your
     own voice. Not a bulleted briefing … the texture of things."
  2. **FACTS** (Monika's `FACTS.md`): rewrite the slow-changing reference
     (servers, repos, standing decisions, people). Nothing that changes week to
     week goes in.
  3. **Dream:** "This is your time." She reads WAKE and her topic files, follows
     whatever catches her attention via `recall`, and writes a free journal
     entry. It ends with **What I Want to Add or Change**, proposals for her
     topic files that are reviewed later.
- **Context.** WAKE, FACTS and the persona are in every session's prompt.
  Dreams are not. They only resurface through `recall`, because each sleep fork
  is saved to memory like any other session.
- **No extraction step.** Monika relies on calling `remember` during
  conversations, plus searching saved transcripts. Sleep doesn't mine
  conversations for missed facts.
- **Failures.** Each phase retries twice. The third attempt falls back to other
  providers. Phases fail independently.

## What we keep, change and add

| | Monika | Lyrica |
|---|---|---|
| Phases are agentic sessions in the persona's voice | yes | **Keep.** This is the heart of it. A JSON extraction pipeline (v1's approach) loses the voice. |
| WAKE as 400–800 words of first-person narrative | yes | **Keep.** It serves the thesis better than a terse status list. |
| FACTS as one file | yes | **Change** to pages (one per subject, with citations), for lineage. |
| Sleep saved as experience | yes | **Changed.** What sleep writes is kept: the dream in the journal, notes, pages and WAKE, so dreams can be recalled. The sessions themselves are threads in a "sleep" area of the pool, kept out of recall and forgotten after 36 hours, since a transcript would keep copies of memories deleted since. |
| Trigger | manual | **Add** nightly at 04:00 for each pool with new activity, plus manual `/sleep`. A setting restores Monika's manual-only behavior. |
| Phase order | WAKE, FACTS, dream | **Change** to consolidate, dream, wake. WAKE is written last so it can carry what consolidation found and the questions it raised. |
| Dreams in conversation | only via recall | **Keep, and add items.** Dreams come up naturally through recall when a conversation touches them ("I dreamt about something like this last night"). Anything Lyrica wants to raise becomes an item in the Sleep section. The user can start a chat from it; Lyrica never starts one on that basis. |
| Persona proposals | in the journal, reviewed out of band | **Change.** A proposal from a pool's dream is a draft in that user's own `user.db` (`PersonaProposals.propose`): the user can edit, drop or send it on, and only what they send reaches the administrators, who approve or reject it. A proposal from an administrator's own dream is sent at once. It also appears as an item in the Sleep section. One that would take SOUL, STYLE and REGISTER past 12,000 characters is refused, and so is approving an edit that would. |
| Fallback to other providers | yes | **Change.** A phase starts on the first model in its list that answers, never across the local/cloud line. A failed call is retried twice on that model. |
| Tools during sleep | everything | **Narrow** to memory tools only: no shell or web. |
| Scope | one user | **Add** users and pools. Each pool sleeps separately. Private sleep reads general memory but writes only to the private pool. |

## The cycle (per pool)

Sleep reads threads' entries only, so a reply's tone notes for Read aloud,
kept apart from its entry (docs/memory.md, Storage), never reach a memory.

0. **Renamed files.** Before anything else, plain code (no model) works
   through the renames the Files panel kept since the last run
   (`renames`, pool step 13; docs/workspace.md, "Renaming keeps links"):
   each holds the old and new paths as one thread writes them, or one path
   for a grant's file. A note, page or journal entry that cites that thread
   (one of its messages or the thread itself, directly or through a note it
   cites) gets the new paths, oldest rename first, as an edit by sleep, so
   the old text stays a revision and the night's changes list it; a grant's
   rename reaches every memory. Its text, summary and a page's
   instructions are respelled, a user's own notes and words included (the
   user renamed the file or approved it; decided 2026-11-01): the one edit
   sleep makes to a user's words, and the store refuses it unless the new
   version is exactly the old one with its paths respelled. The revision keeps the renames, so a
   page's user-written words are known in their new spelling afterwards
   and sleep still keeps them word for word. The renames
   are then cleared (`PoolStore.applyRenames`). This runs whenever sleep
   runs with the key, even when the night has nothing else to do. The run's
   start is taken before this step, so its changes (the Sleep page's row,
   `sleepChanges`) list these edits: edited notes after the new ones, pages
   with their word diff. A night skipped for no other activity still records
   that start, and its row opens to them.
1. **Consolidate.** First, by plain code (`foldCopies`), a current note
   word for word like one of the night's notes (ignoring citations and
   case) is superseded by one copy: the user's own if one is theirs, else
   the newest. Notes that only read much the same are listed in groups for
   Lyrica to judge. The agent reads the notes since the last sleep, skims
   their source threads and writes a note for anything important not yet
   saved (catch-up stays light; Monika manages without it). Then the agent
   updates or creates pages, citing notes. A newer note that records a change
   (a rule, a plan, a status) holds over the older one: `supersede` marks the
   older notes replaced by it. Lyrica also folds near-duplicates and the
   step-by-step notes on finished work (a pull request's status lines) into
   one note with the outcome and what was learned. Superseding deletes
   nothing and leaves no tombstone: the old notes stay readable, notes can
   still cite them, they leave automatic recall, and the pages citing them
   are flagged. `write_page`
   refuses to cite a superseded note and names the note that replaced it,
   and refuses a page (other than a project's) that cites no note or page:
   a page resting on conversation alone loses its sources when the notes
   behind it go. Lyrica gathers what was settled about a machine or a model
   into one page each (`host-…`, `model-…`). Once a page states all a note
   says and cites it, `archive_notes` archives the note
   (`archiveAbsorbed`, never a user's note; the note's `absorbed`, pool
   step 23, says so), so recall finds the page; the
   note stays readable by ID, and comes back by itself when no current page
   cites it any more (a rewrite drops it, or the page is archived or
   deleted). The prompt lists the pool's most used tags so Lyrica can reuse
   their spelling.
   After a complete run, sleep removes superseded notes that nothing but
   their replacement cites, two weeks after the replacement was written
   (`pruneSuperseded`). What they said lives on in that note, so this
   leaves no tombstone. A user's notes, and notes a user edited or
   archived, stay. A private page citing a removed general note is
   rewritten like one citing a deleted note. Only
   contradictions with no plain later word become questions for the user.
   This step also rewrites pages flagged by a supersede, and writes again
   pages resting on deleted memory. Every sleep session hides the old text
   of those pages and shows Lyrica only the remaining sources and any words
   the user wrote, so what was deleted is not
   carried over; one with nothing left is removed by plain code first. The
   new version replaces the one before it, and undoing the night leaves it
   ([memory.md](memory.md#deletion)). Notes and pages a user edited or added since the last sleep are
   authoritative: Lyrica builds on them and asks rather than overwriting
   them. The agent never edits or deletes a memory a user wrote (step 0
   respells a renamed file's path in plain code, without a model).
2. **Dream.** Free reflection, as in Monika, written into the journal. The
   entry keeps the IDs of what the dream was shown of memory, so it is
   deleted when any of that is ([memory.md](memory.md#deletion), "Dreams"). It's
   marked as reflection, so nothing in a dream becomes a fact by itself. The
   code adds the marker; any copy carried over from an earlier entry is dropped.
3. **Wake.** Write WAKE: where things stand, what's in motion, and what's
   unresolved, including the night's questions. It is orientation only and
   holds no dream content: the wake phase can't see the journal at all. The
   old WAKE isn't in its context; the instruction shows it as a draft beside
   the current notes written since, which win where they say work finished
   or changed. A WAKE written before a deletion of memory, or while a
   page still rests on deleted memory, is not shown at all, to any phase
   (`staleWake`): it may say what was deleted, so WAKE is written without a
   draft that night.

Lyrica records a few things to raise as **items** for the Sleep section:
a question from consolidation, a thought or a persona suggestion from the
dream. An item addresses the user as "you", and
`raise` turns down one that nearly repeats an item still open (`nearCopy`),
so one subject is one item. In Notifications a persona item doesn't show:
its suggestion or approval does.

**Focus.** A user can leave one line per pool for Lyrica to consider in
tonight's dream (`sleep_focus`, pool step 14, at most 300 characters; set on the
Sleep page). It stays in that pool's own database, so a private line never
reaches a general context or a cloud model. The dream's instruction carries it
as the person's ask, with leave to go wherever it leads; consolidation and wake
never see it. A line counts as new activity, so a night with only a line still
sleeps. It clears once a dream that began after it was set has written its
entry; a line set during that dream waits for the next night.

**Undo.** A person can take back the newest night in a pool that wasn't
skipped, once it has ended and while no sleep runs for them
(`PoolStore.undoSleepRun`). Every revision sleep wrote between the run's start
and end goes, except the renamed-files step's respellings (step 0), which record
real renames and stay. A memory left with no revision (a note, page or journal
entry the night made, or a first WAKE) goes without a tombstone: nothing was
forgotten on purpose, and the next sleep may write it again. The rest get their
newest remaining revision back as their text, with no new revision. The notes
the night marked replaced (with `supersede`, or with a note saved with
`supersedes`) get back what replaced them before, from the run's record
(`sleep_runs.superseded`, pool step 14); a note replaced by one that went is
current again. Notes the night archived as absorbed (recorded there too, with
`archived: true`) are unarchived. A restored page citing something since deleted or replaced is
flagged. The night's items are dismissed; a persona proposal stays, as it is
already a draft the person reviews. The run becomes skipped with the reason
`undone`, so the watermark and resuming pass over it and the next sleep covers
its time again; the run before it can then be undone too. It is refused, in
words that name the memory, when something the night changed has a newer
revision (someone edited it, or a later run respelled it), or when something it
didn't write cites a memory it made: the person restores that one from its
History instead. A night from before pool step 14, or one made while a rollback
ran the release before, never recorded what it replaced (its `superseded` is
NULL), so it can't be undone ("That night was before nights could be undone.").
Nor can a night that began more than 90 days ago ("That night is more than 90
days old."): the runs before it may be pruned (see "History"), and undoing it
would leave no watermark. A note pruned as superseded (`pruneSuperseded`) isn't brought
back: only notes replaced two weeks earlier go that way.

**History.** A pool keeps 90 days of runs (`SLEEP_HISTORY_DAYS`). Each
time sleep starts in a pool, scheduled or asked for, whether it then sleeps or
skips, it first removes runs that began earlier than that
(`PoolStore.pruneSleepRuns`), with their dismissed items that started no chat;
an item still open, or one a chat started from, stays. Whatever their age it
keeps the newest run (catching up a missed night), the newest that wasn't
skipped (resuming a partial run, Undo), and the newest older run whose
consolidate finished, so the watermark stays put when the newer nights are
undone. A note archived as absorbed carries that on the note itself, so it
still comes back after its run is gone.

**Waking up.** A new thread starts with persona, WAKE, the page index, and how
long it has been since Lyrica last talked in this pool. Items are not in
context unless the thread starts from one. In that case, Lyrica gets the
item and opens with it.

**Watermark.** Sleep processes only entries written before it started. Web chat
threads never really "end," so an open thread just keeps going, and the next
sleep picks up after the watermark.

## Projects

Consolidation also keeps each project's page, `p:project-<id>`, for every
project with new conversation since the last sleep. Lyrica gets each such
project's goal, its page and whether it exists yet, its conversations and
its notes from tonight, then writes what the sources say about the project:
decisions, requirements, pitfalls, who to ask, what's open, citing them.

- **Instructions** are the user's, kept apart from the page's text
  (`Body.instructions`). `write_page` writes only the text, so sleep never
  touches them, and the user editing them never stops sleep rewriting its
  own part.
- **A project's page belongs to a logged project in this pool.** `write_page`
  refuses a `project-…` slug that names no project here (unless that page
  already exists), and one whose project isn't logged. So general sleep
  can't write a private project's page, and an unlogged project gets none.
  The exception is on purpose: a page whose project was forgotten without
  it can still be rewritten, for example when it is flagged.
- An unlogged project chat's title and goal never reach sleep, even when
  some of its threads are logged; those threads are slept as ordinary
  threads.
- Notes consolidated into the page stay notes.
- Lyrica names a conversation by citing it (`[t:…]`), never by its title, so
  a rename shows everywhere without rewriting the page.
- Unfinished work in a project goes into WAKE like any other work.

## Memory pools

Sleep never mixes general and private memory:

- **General sleep** reads and writes only the general database. It may run on a
  cloud model or on a custom endpoint.
- **Private sleep** reads general memory as background and writes only to its
  own private database. It runs only on a custom endpoint.

The Tasks table sets a model list for each phase (for example, a cheaper
model for consolidation and a stronger one for dreaming) in each preset or
Custom column. Private sleep always uses the Private column, so its pickers
list only local models.

**About the user across pools.** Every private thread loads the private
`p:about-user` and then the general one, so private sleep keeps out of its
own page what the general page already says. Private consolidation is shown
the general page and told to keep only what's private or adds detail, to
drop repeats, and to raise a question where the two disagree. A change to
the general page since the private pool's last sleep is reason enough for a
private run, so a repeat it creates is tidied the same night. The general
page is never changed from the private side.

**Citations across pools.** A private page may cite general notes, but a general
page can never cite private ones. If a general note is deleted, the private
pool's next sleep notices the dangling citation and writes the page again,
as it does one resting on deleted memory. General
code therefore never needs to open a private database.

## Modes

Each pool has its own mode, time and fallback (`sleep.mode.<pool>`,
`sleep.time.<pool>`, `sleep.fallback.<pool>` in `user.db`), set on its card
on the Sleep page. A pool is scheduled with fallback on until set otherwise;
one with no time of its own follows the administrator's `sleep.time`.

| Mode | Behavior |
|---|---|
| `scheduled` (default) | Nightly at the pool's time (`sleep.time`, 04:00, unless the pool has its own) in the user's time zone, when the pool has new activity. `/sleep` also works. |
| `manual` | Works like Monika: the pool sleeps only on `/sleep`, which asks for confirmation, then sleeps. It opens no thread. |

## When the endpoint is offline

Before a pool's sleep starts, `lyricad` checks the pool's sleep model with a
cheap request (such as listing models).

- **Endpoint unreachable:** each phase's machine is asked first, so a sleep
  list falls back past one that is off. With none answering, skip that
  pool, record "skipped: endpoint offline," and try again at the next due
  time. The watermark doesn't move, so nothing is
  lost. The next sleep simply covers a longer period.
- **Endpoint drops partway through:** phases already finished stay finished,
  and the remaining phases run next time.
- **Manual `/sleep` with the endpoint down:** an immediate, plain error.

Sleep never falls back outside the phase's own model list. With a pool's
**Fallback** off (`sleep.fallback.<pool>`, its card on the Sleep page), each
phase uses its list's first model only: when that one is away, the pool is
skipped as above.

## Sleep in the UI

The web UI has a **Sleep** section in the sidebar. Its **History** has a card
per shown pool with that pool's newest run, its **Sleep now**, its
**Fallback** and its schedule, whose **Change…** opens a dialog for nightly or
only when asked, and the time. **Show all**, at the right of the History
eyebrow, opens all runs with server-side search and numbered pages. Each run
shows:

- the status (complete, partial, or skipped and why);
- notes Lyrica added;
- pages created or changed, with a diff;
- the dream;
- the new WAKE;
- on the newest night of a pool, **Undo this night…** (see "Undo"). An undone
  run reads "Undone".

Between the items and History, a **Focus** line per shown pool takes the
person's line for tonight's dream (see "Focus").

Above the runs are the sleep **items**, with a badge on the section while any are
new. Each item has **Start a chat**, which opens a new thread in that pool
where Lyrica opens with that item, and **Dismiss**. Everything links into the memory
browser. A pool's **Sleep now** sleeps it at once, or, while another run goes (runs
go one at a time), after it: the pool's card then reads "Waiting for
General's sleep" (or "Waiting for another sleep", behind another user's) and
its **Sleep now** is greyed until its run begins. Its time defaults to the
administrator's **Sleep time**, and every time is reached in the user's own
**Time zone** (Settings → Profile). How it is laid out is in
[web.md](web.md) and docs/ux.md.

## Keys

Sleep runs only for users whose key is available, either because they are
logged in or because they saved credentials. Other users are skipped with the
reason `no-key`, the same way an offline endpoint is skipped. The pool can't be
written without the key, so that skip is recorded once the key is back.
When the key comes back (a login, or saved credentials at start), a pool
whose last run began before its last sleep time missed that night: the miss
is recorded as a `no-key` skip, even when a restart lost it, and the pool
sleeps then (`Sleep.catchUp`). A pool that has never slept isn't caught up.

## In code

- **`extension/src/sleep.ts`**: `Sleep.run(userId, pool, reason)` returns the
  run (`SleepRunRecord`): `complete`, `partial` or `skipped` with `no-key`,
  `endpoint-down`, `no-activity`, `plan-limit` or (a person undid it) `undone`. A run whose phase model is
  a plan out of usage is skipped, and one a plan's limit cuts off ends
  partial; either waits (`planWaits`) and runs again from lyricad's tick
  once the plan resets or the user falls back (`resumeWaiting`). Runs queue, so pools and users sleep one
  at a time; a queued run is emitted as `queued` and listed by `queued(userId)` until it begins, and
  `busy(userId, pool)` says one is already asked for or going. `check()` says at once what would stop a run, for `/sleep`.
  `stop(userId)` (Lock, shutdown) aborts the phase and marks the run partial.
- **`core/src/store/sleep-prompt.ts`**: what each phase is told
  (`sleepInstruction`), built from the night's material, and the pages a
  private pool must rewrite (`danglingPages`), the pages kept from sleep
  because they rest on deleted memory (`restingOnDeleted`) with what each
  still rests on (`standing`), and whether the private
  page about the user needs tidying against the general one (`aboutToTidy`).
- **A run.** It opens the pool with `openThreadView`, so general sleep never
  holds a private handle. A private run first deletes, by plain code, its
  dreams that read general memory since deleted (`dreamsOnDeleted`). It covers entries written after the watermark and
  before it started, in logged threads other than sleep's own, plus user
  edits and flagged pages (and, in private, pages citing deleted general
  memory, and the general `p:about-user` if it changed since). Pages resting
  on deleted memory come apart from those flagged by a supersede
  (`SleepMaterial.deleted`), and each phase's `hide` keeps them, and a WAKE
  that may still say what was deleted, out of the agent's context and tools until sleep rewrites them. General sleep
  leaves out the user's local-only threads and the notes citing them, and its
  tools hide them, whatever its models ([memory.md](memory.md), "Local-only
  threads"); `foldCopies` never folds into one. It probes
  each phase's endpoint first. Each phase's model is
  `sleep.<phase>` through the router with the pool's context, set as that
  session's chat and compaction model, so private sleep is local-only.
- **Phases** are threads (`interface: "sleep"`, titled `Sleep: <phase>`). Their
  entries aren't indexed, so recall and search never find them, and recent
  work for a project never lists them. `Sleep.prune` forgets each one 36 hours
  after it was made (`SLEEP_THREAD_AGE_MS`), keeping what it wrote: each
  leaves a thread tombstone, so an item whose source was one still leads
  somewhere. Each is
  a Pi session through `openThreadSession` with `createLyricaExtension`
  (persona and the usual agent context, `memoryTools: "read"`) and the phase's own
  tools. Nothing else: no shell, web, `delegate` or `image`.
  - consolidate (its `remember` with `supersedes` and its `supersede` record
    what they replace on the run, for Undo): `recall`, `read_memory`, `remember` (each note must cite an
    entry that wasn't deleted; a note most of whose words a note citing the
    same entry already has isn't saved, and the reply names that note),
    `supersede`, `archive_notes` (notes the page given cites and fully
    states), `write_page` (must cite a note or page, except a project's page,
    and never the journal or sleep's threads),
    `raise` (a question). Every tool sleep writes with (these, and dream's and
    wake's below) turns the person's whole display name into `{user}`, except
    on a page with words the person wrote, so the name is stored as a link.
    With notes to build from, pages come first: reading a conversation (an `e:`
    or `t:` ID, or `recall`) is refused until a page is written, except a
    project's threads by their `t:` ID, which its page is written from; at
    turn 6 with no page, the prompt tells Lyrica to write pages now. After the first
    page, 12 conversation reads (`GAP_READS`), then each is refused with
    "write what you have and finish". With no notes and no page, reads are
    bounded only by the phase's limits;
  - dream: `recall`, `read_memory`, `write_journal` (headed as reflection; its
    instruction carries the person's line for tonight, if any, which clears
    once the dream finishes),
    `propose_persona` (through `PersonaProposals.propose`, so a normal user's
    proposal, and anyone's from private sleep, is a draft in their `user.db`;
    a private one is marked so and stays there until they send it on),
    `raise` (a thought);
  - wake: `recall` and `read_memory` with the journal and sleep's threads
    hidden, `write_wake`, `raise`.
- **Watermark.** A run records `until` (its start). The watermark is the
  latest `until` whose consolidate finished. If dream or wake didn't finish,
  the next run resumes that run's remaining phases first.
- **Limits.** Each phase has a turn limit (40), a token limit and a timeout
  (20 minutes). The token limit, input plus output summed over the phase's
  turns, is 600k or four of its model's context windows, whichever is more,
  on any model, paid ones included, so a large model can use its context. Going over ends the phase, the
  run is partial, and the run records which limit (`limit` on the phase:
  `turns`, `tokens` or `time`); the log says so, with no text.
- **User text.** The store refuses a sleep edit to a page that drops the text
  of its latest user-written version: Lyrica can only add around it, or raise a
  question.
- **Items** live in the pool (`sleep_items`), each with its source. Only a
  thread started from one (`itemForThread`) gets it in its context, as the
  `opening` section, and `lyricad` prompts that thread with a hidden opening
  line so Lyrica speaks first. Retrying an interrupted opening answers the
  existing last opening user entry without appending a second one.
- **`lyricad`** runs each user's pools at each pool's time in their own time zone (a pool in manual mode
  is left out), serves the Sleep section's API and its event stream, and
  takes `/sleep` typed in a thread. See [daemon.md](daemon.md#sleep). The
  bench offers `/sleep` as a Pi command.
- **Logs** say which pool, the status or skip reason and the time taken.
  Never text.
