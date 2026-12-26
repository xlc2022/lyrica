# Delegation: subagents and child threads

The agent gives work to subagents with one tool, `delegate`. It starts
child threads with a different tool, `threads` ([below](#child-threads)).
The `delegate` tool is built on the SDK of Pi. It uses the role prompts and
the feature list of `pi-subagents`, not its runtime (see DESIGN.md
History). The code is in `extension/src/delegate/` and
`core/src/delegation.ts`.

## Guarantee

A subagent never reaches more than its parent does:

- Its model comes from the router with the rules of the parent.
- Its workspace is that of the parent, or narrower.
- An unlogged parent makes it unlogged.
- It can read memory but cannot write it.

The rules of the parent are read again before each turn, and before each
model request in it. Thus a parent that is set to local-only, made unlogged
or forgotten stops its cloud subagents or logged subagents before their next
request. A stop of a run does not undo
effects that already occurred (files that were written, commands that ran).

## What a run is

A **run** is one `delegate` call. It starts one or more **subagents**.

### Session and thread

- Each subagent is a Pi session in the same process (`openThreadSession`),
  never a separate `pi` process.
- Each subagent has its own thread, created with
  `createThread({ parent, subagent: true })`. Thus it belongs to its
  parent, and the UI shows it in its `delegate` card. Its entries are
  recorded as those of all threads are.
- Its title is `<role>: <title>`. The title is the optional `title` of the
  step. The tool asks for a small number of words, a maximum of 60
  characters, thus the user can identify each subagent. Without a `title`,
  it is the first line of the task, cut to 80 characters.

### Model

A subagent gets its model from
`childContext(parent, child, { tier } | { model })`, with the `CallContext`
of the parent as it is when the subagent starts.

- The model is the `subagent.cheap` model or the `subagent.strong` model of
  the parent. The coder uses the `subagent.strong` list, with the context
  limit of the parent.
- The agent selects a tier. It names a model only when the person, or a
  saved workflow that a user wrote, named one.
- A look at an image that the parent model cannot see goes to a subagent
  with no named model, which changes as described below.

**Named models.** The `model` of a step is an offering ID, an
`<endpoint>/<model>` label, or the words of the person.

- `matchModel` selects the one chat model that the parent can use whose
  model ID or label contains each word of the name.
- A name that agrees with no model, or with two or more, fails the run. The
  error gives the nearest models, thus the agent can ask the person which
  one they referred to.
- The name of a preset fails as a preset, not a model. Thus the agent names
  a model or gives a tier.
- A refused model fails the run before a thread is made.

**Local copies.** Sometimes a local endpoint serves a cloud model with the
same model name (`sameModelName`). The run then uses the local copy, unless
the latest message of the person singles out the cloud copy (`singledOut`:
its full label, or its own model name when no other model shares the name).

- The latest message of the person is the newest user entry of the thread
  that owns the run. It counts only without a mark (the message of a
  different thread, a wake-up, a routine).
- Thus a person who names the cloud copy in the project chat does not
  affect a run in a project thread. That run uses the local copy.

**Claude.** Some names refer to Claude itself in words ("Claude", "Claude
Opus", "Sonnet"; `meansClaude`), and not to one of the models of the thread
(by its offering ID or its full label).

- Such a step runs on a Claude plan model that the thread can use
  (`claudePlanModel`): the model that the name matches, or the model that
  its alias names, or the first one.
- It runs as an ordinary Pi session in the role that the step asked for,
  for all types of job. The person asked for Claude, and their plan is how
  the agent reaches Claude (docs/models.md, "Claude on the user's plan").
- A Claude that an endpoint serves (the API of Anthropic, OpenRouter;
  `isClaudeModel`) uses the money of the user. Thus, when it is named in
  words, it is refused with a request to check with the person first.
- The exception is when the latest message of the person singles it out
  (`singledOut`). A name by its full label is the signal that the agent
  checked.

**The list of models.** `delegate({ action: "models" })` lists the chat
models that the agent can name. It never lists a model that is set to off
in the list of its endpoint. Local models come first. Each model has the
mark local or cloud, and vision and paid where they apply. The models of
the Claude plan have their own mark.

**Models without vision.** A subagent whose model has no vision keeps its
model and gets the `look` tool, as a thread does. The Look at images model
(task `vision`) answers its questions about images and clips in words
(contracts.md, `createLookExtension`). A look runs in the context of the
subagent, which is made local-only when that of its parent is
(`lookContext`). Thus, in a private thread or a local-only thread, it is
always a local model.

### Workspace

A subagent gets its workspace from `inheritSettings`:

- It gets the folders of the parent, or the folders that were asked for.
- The folders are read-only for a read-only role or with `readOnly: true`.
- The internet is off if that was asked. Web search is then also off, thus
  the subagent has no `web_search` and no `web_fetch`.
- The workspace refuses anything wider.

**Machines.** A subagent gets the machines of the parent only when none of
those narrowings apply and it is not a writer in a worktree. The cause is
that bash on a machine follows none of them.

- A subagent without the machines of its parent is told their names in its
  prompt (`parentMachinesText`).
- It is told that, to have a command run on a machine, it asks the parent
  with `ask_parent`. The parent runs the command, or does not, with its own
  mode and approvals.

**MCP servers.** A subagent gets the MCP servers of the parent unless its
internet is off, its folders are narrowed, or it is a writer in a worktree.
The cause is that a server is reached outside the two.

- A read-only subagent keeps the servers. Thus a scout can look things up
  (NixOS options, eBay listings).
- A call that its server does not mark as read-only asks as that of its
  parent would: always. The exception is Bypass permissions with **Allow
  MCP bypass** on, which the person selected for exactly that (decided
  2026-11-17).
- A tool that the person allowed in this thread, or in a thread above it,
  runs without a question.
- With MCP servers, the subagent also gets `tool_search`.

### Prompt and tools

A subagent gets a short preamble plus the prompt of its role, in place of
the persona of Lyrica. It gets `recall` and `read_memory` (never
`remember`), `ask_parent`, and only the tools that its role lists.

A subagent keeps its top across its turns, as a thread does
(docs/contracts.md, "The top stays as the model has it"). A subagent can
go on after `ask_parent` or a `message`. Then the top stays as its model
has it, and a changed section (the project section, the parent's
machines) comes as an update in the turn. Thus a local model does not
read the whole conversation again.

## The tool

`delegate({ action?, ... })`. The default action, `run`, accepts exactly
one of these:

| Work | What happens |
|---|---|
| `task` (with `role` or `tier`) | One subagent. |
| `tasks: [...]` | Two or more at the same time, in the concurrency limit. The results come back together, each below its own heading. A failure of one does not stop the others. |
| `chain: [...]` | Steps in sequence. The task of each step gets the previous result at `{previous}`, or appended. |
| `loop: { task, worker?, reviewer?, rounds? }` | A worker does the task and a reviewer checks it, for a maximum of `rounds` (default 3, maximum 5), until the reply of the reviewer says `VERDICT: APPROVED`. The two keep their threads across rounds. |
| `council: { question }` | The question goes to a maximum of three of the models of the thread at the same time (oracle role): its subagent models, then other models that it permits. Then one strong oracle combines the answers. |
| `workflow: name` (with `input`) | A saved chain, loop or council, with `{input}` filled in. |

Each of them can add `background: true`, `folders`, `readOnly: true`,
`internet: false` or `cwd`.

**Foreground and background.**

- The runs of a project chat always go to the background. Thus the chat can
  tell the person what it started.
- In other threads, a foreground run holds the turn for a maximum of
  `foregroundMs`. A run that still works then continues in the background,
  and its result is delivered as a message.

**`folders`.** `folders` narrows granted **host folders**, not paths in the
sandbox such as `/workspace/repos/<name>`. Omit it when a scout must read
the repository checkouts of the parent.

- Read-only roles, narrowed runs (folders, read-only or no internet) and
  writers in a worktree share those clones read-only.
- Their forge credentials are read-only at the relay: fetch and the reads
  of the API are permitted, and a push or an API write is refused.
- A writer that is not narrowed keeps the repositories of the parent and
  their credentials.
- An invalid folder is refused. The error gives this difference and the
  alternative, which is to omit `folders`. An invalid folder is never
  changed into a host grant.

**Where commands start.** The sandbox commands of a subagent, and the
relative paths that its file tools accept, start in the folder that it was
given (`startFolder`, `startingIn`). That folder is the first of these that
applies:

1. the `cwd` of the run (a sandbox folder, relative to `/workspace`)
2. its one worktree, clone or granted folder, when it has exactly one
3. `/workspace`

A `cwd` that the subagent cannot reach fails the run. The workspace section
of the prompt and the `<cwd>` section of Pi name that folder. Thus
`grep -r x modules` in `/workspace/repos/<name>` operates as a person would
type it. Commands on a machine start where they always start.

**Fork.** A task with `fork: true` starts its subagent from a copy of the
stored conversation of the parent, then gives it its task.

- The copy is made with `copyEntries`, as an export is, entry for entry.
  Thus it is compacted as the conversation of the parent is.
- Each copy points to its original (`orig`) and is not indexed again. Thus
  search and sleep see the conversation one time.
- The `delegate` call that still waits for its result is omitted.
- The tool stores the current turn of the parent first.
- The fork keeps the tools and the prompt of its role, and the pool, the
  rules and the model limits of the parent.
- A fork of a private parent or a local-only parent is local-only. It stays
  local-only when it is continued.
- Fork is off by default: each fork costs the full conversation again.

**Other actions.** The other actions accept a run `id`:

| Action | What it does |
|---|---|
| `status` | Gives the runs of this thread (role, status, thread, model, tokens), the open questions, which runs can be continued, and the total for the thread. |
| `wait` | Waits until the run asks a question or ends. For a run that already ended, it gives how the run ended and the last reply of each subagent, from its thread. |
| `stop` | Aborts the model calls and the tools of the subagents of the run. This includes a command that runs in the sandbox. A subagent that waits for its concurrency slot sends nothing. |
| `message` | Speaks to one of the subagents of the run (below). |

**Results.** A **foreground** run returns its result, or its first
question, as the tool result. **Background** runs return an ID immediately.
When a background run asks a question or ends, a message is delivered into
the parent thread:

- **With a live parent session that is idle:** the message is appended
  immediately, for the next turn.
- **With a live parent session in a turn:** the message is a Pi follow-up.
  The exception is a `quiet` notice (that of a background command or a
  clip, docs/workspace.md) or that of a child thread. Such a notice arrives
  after the current step and starts no turn.
- **With no live session:** the message goes directly into the stored
  thread, after its last entry. Thus the next session loads it with the
  other entries.

## Talking with subagents

`delegate({ action: "message", id, message, thread? })` sends a message to
one subagent of the run (`Delegation.message`). The result depends on the
state of the subagent:

| State | Result |
|---|---|
| Working | The message joins the turn in progress (the steer of Pi), or the next turn if the subagent is between turns. |
| Waiting on `ask_parent` | The message is the answer. |
| Finished, failed, stopped or interrupted | The subagent continues in its own thread, with its full history, with the same run ID. |

**A continued subagent** is a new period of work:

- It has the usual timeout. It holds a concurrency slot while it works. It
  counts as one more against `runsPerRequest`.
- Its model and its workspace are calculated again from the settings of the
  parent as they are at that time. The calculation uses the tier (or the
  named model) and the narrowing that were recorded when the subagent
  started.
- A parent that became local-only gives a local model. A subagent that was
  local-only also gets a local model.
- A forgotten parent or an unlogged parent refuses.
- A writer gets the folders of the parent again (no worktree). If another
  writer holds them, the call goes on and the message waits. Stop on a
  foreground `message` that still waits also stops the run, and the message
  is not sent.
- This operates after a restart, from the stored thread. What a subagent is
  told is stored when it reads it. What it had not read when it ended is
  stored then, and it reads that first when it continues.

**Which subagent.** `thread` selects the subagent. Without it, a run with
one subagent that waits, or with only one subagent, is clear. All other
cases are an error that lists the threads. A subagent that ended while the
other subagents of its run still work cannot be continued until the run
ends.

The `message` of a foreground run waits as `wait` does. That of a
background run returns immediately, and the reply is delivered. When Stop
ends such a wait, the run continues, and its result is delivered too.

**Questions.** A subagent calls `ask_parent({ question })` and stops, also
when the same reply called other tools. A message that arrives while it
asks is the answer, and the subagent goes on.

- Its run waits for a message, which becomes the next message of the
  subagent.
- The time of the wait does not count against the timeout and holds no
  concurrency slot.
- The wait has no clock. Only an answer, Stop or a restart ends it. A
  restart ends the subagent, and a later message continues it in its
  thread.
- After the answer, the subagent can wait for a slot. More messages wait
  with it, and go after the answer.
- When a question ends the wait of a foreground run, what comes next is
  delivered to the parent, unless a later `message` or `wait` returns it.
- The drain of an update does not wait for a run whose subagents only wait
  for answers.

**Notes.** `ask_parent({ question, wait: false })` sends a note, and the
subagent continues to work. The note is delivered as a background result
is, and sent as a `note` event. A subagent can send `limits.notes` (default
3) notes in each period of work. After that, the tool refuses.

**The user.** A message of a user in the thread of a subagent goes through
the same `message`, with a mark that it is from the user.

- The subagent gets it as a custom message (`USER_MESSAGE`) that names the
  user. Only lyricad can make such a message.
- A short note goes to the parent thread: who wrote what to which subagent.
- A run to which a user sent a message delivers its questions and its
  result to the parent, because no tool call waits for them.

## Approvals

The file tools and command tools of a subagent go through the `tool_call`
hook of the workspace extension. The hook uses the mode of the parent as it
is at that time, or the mode of the subagent if that is stricter
(`WorkspaceSettings.effective`).

- Where that mode asks, the hook calls `DelegationOptions.approve` with the
  run, the thread and the role of the subagent, and the exact call. lyricad
  shows it in the thread of the subagent and in that of the parent.
- A deny, Stop, or a stop of the subagent refuses that one call. The
  subagent is told "Not approved", as the parent would be.
- With no `approve` (no lyricad), each such call is refused.
- Thus writers run in threads that ask first, and each parallel writer asks
  for its own calls.

**Plan mode.** In a thread in Plan mode, only read-only roles start. A
writer fails before a thread is made. The subagent is also in Plan mode:
its `bash`, and all other tools that Plan mode sets to off, are not
offered. The switches of the parent apply to it in the same manner.

**Held calls.** A call that nobody answers during the turn of the subagent
is held, in the thread of the subagent (docs/daemon.md, "Held requests").

- The subagent is told to end its turn and wait.
- The answer of the person wakes the parent, which continues the subagent
  with `message`.
- After a yes, that same call runs there one time without a question. In a
  background run the yes stays after the turn of the parent, until the
  subagent ends.
- The yes also stays while the parent cannot continue the subagent: others
  of its run still work, or it waits for the folders. After that, it stays
  until the end of the next turn of the parent.

**Command rules.** A subagent keeps the owning project through each depth
of delegation. Its `bash` hook reads the command rules of that project at
each call: Forbid refuses, Ask always asks, and Allow skips the mode
prompts of the sandbox. Always allow on its command card saves the prefix
that lyricad calculated for the full project.

**MCP calls.** An MCP call that its server does not mark as read-only asks
in the same manner in all modes, and shows in the two threads. The
exception is Bypass permissions for a server whose own **Allow bypass** is
on. **Allow in this thread** applies to that tool in the thread of the
subagent. An allow that was given in the thread of its parent, or higher,
also applies to the subagent.

**A machine's first call.** The first call of a subagent on one of its
machines asks, as in a thread (docs/workspace.md, "Machines"), unless the
person allowed that machine in the thread of the subagent, its parent or
higher.

## Roles

| Role | Tier | Tools | Writes |
|---|---|---|---|
| coder | strong, high thinking | read, write, edit, bash, recall, read_memory | yes |
| scout | cheap | read, bash, recall, read_memory | no |
| researcher | cheap | read, bash, recall, read_memory, web_search, web_fetch, browse | no |
| reviewer | cheap | read, bash, recall, read_memory, web_search, web_fetch | no |
| worker | strong | read, write, edit, bash, recall, read_memory | yes |
| oracle | strong | read, recall, read_memory | no |

**Prompts.** The prompts are adapted from `pi-subagents` 0.76.1 (MIT,
credited in `roles.ts`).

- The coder uses the five coding guidelines plus the rules of the worker
  on decisions, honest reports and its final report (`CODER_PROMPT`).
- On a model that is not Claude, the prompt of the coder also contains the
  two execution guidelines (`EXECUTION_GUIDELINES`, below).

**A task with no role.**

- It gets coder when the thread has a repository and the run permits
  writes. In other cases it gets worker.
- The folders and clones of a project chat are read-only to the chat, and
  thus to its subagents. A task there with no role gets worker.
- Custom coder roles also override the built-in role.

**The coder.**

- The coder runs on the Strong subagents list, as its tier says.
- It gets the project section, and recall through its existing thread
  view, as any subagent does.
- The task of its step is its first message.
- It gets no persona.

**Where the agent codes.** The prompt of each thread tells the agent to
code in the current thread (`CODING_GUIDELINE`); a project chat's prompt
leaves it out, since a project chat starts threads for changes.
There is no Code mode: a thread with a repository gets the coding context
from its first turn, and `lyricad`, not the model, decides that.

- The agent starts a child for code only when the user asks for one. It
  delegates a small side change to coder.
- A project chat divides a build with two or more parts, also when the
  parts fit together. First, one `base: true` thread sets up the repository
  and the shared interfaces. Then one thread for each part starts,
  together. Each brief names the files that the thread owns.
- A small job (one feature or one fix) gets one thread.
- The agent checks the full change before it reports that the change is
  done.
- A project thread changes and commits only the files that its brief gives
  it.

**The prompt of the parent.** The prompt lists the roles and the saved
workflows. Before them, a line (`SHARED_SANDBOX`) says that subagents and
child threads have the sandbox tools and the network access of the parent,
or less. Thus a brief asks for the result, not for a method to verify it.

**Custom roles and workflows** are stored in the `user.db` of the user
through `DelegationStore` (`setRole`, `removeRole`, `setWorkflow`,
`removeWorkflow`). A custom role sets its prompt, tier, tools, read-only
flag and thinking level. A custom role with the name of a built-in role
overrides it.

## Parallel writers

The helpers `makeWorktrees`, `worktreeGrants` and `removeWorktrees` are in
`core/src/workspace/worktree.ts`. They serve delegate writers and code
child threads. They change a repository's list of worktrees one at a time,
because git fails when an entry disappears while it reads the list.

**Code children.** Code children use their own thread folder, checkout and
branch.

- In projects, `base: true` keeps the original checkout for scaffold work
  or merge work, with no exclusive hold. Two or more base threads can be
  open.
- A start is refused when its title matches an open thread of the project
  (case and spaces at the ends are ignored), or when it names the same
  `#number` as one (a pull request or an issue). The refusal tells the
  agent to send a message to that thread, which has the work until then.
- `list` names the worktrees, the branch and the path of each thread. Each
  thread of the family can read them (docs/workspace.md, "Handing files
  over").

Other threads and delegate writers keep the rules below.

**Delegate writers.** Two delegate writers never share a folder. A writer
holds the folders of its parent thread while it lives. Thus the writers
from all runs of that thread go one at a time. The worker and the reviewer
of a `loop` take turns, thus a reviewer that can write shares the hold of
its worker.

The exception is a run that starts two or more writers at the same time
when each writable folder of the parent is the top of a git repository
(sandbox target only):

- Each writer gets a `git worktree` of each repository below
  `worktrees/<run>-<n>/` in the folder of the parent in the home workspace,
  on the branch `lyrica/<run>-<n>`. Git runs where the tools of the parent
  run, with the hooks of the repository off.
- The grant of the writer for the repository becomes its `.git` folder (for
  commits). Its task names the worktree.
- When the writer ends, its worktree is removed and its branch is kept. The
  result names the branch, which is the one checked out at the end.
- A worktree is kept when it has changes that were not committed, when its
  last commit is on no branch, or when git cannot remove it. The result says
  where it is and why.

In other cases, the writers go one at a time, and the result says why.
Writers share only the scratch folder of the thread (`/workspace`).

## Limits and accounting

`new Delegation({ ..., limits })` has these limits:

| Limit | Default | Meaning |
|---|---|---|
| `depth` | 1 | How deep subagents nest. With 1, subagents cannot delegate. The maximum is 3. Below the limit, a subagent also gets `delegate`. |
| `concurrency` | 2 | The subagents that work at the same time for each parent thread. |
| `runsPerRequest` | 8 | The subagents that one message to the parent can start, with those that its subagents start included. |
| `timeoutMs` | 90 minutes | For each period of work, also when the subagent is busy. |
| `idleMs` | 5 minutes | How long a subagent can go with no sign of work (a streamed token, a tool call or a result). |
| `readMs` | 30 minutes (`HOST_ANSWER_MS`) | The same until the first token of a request to a local model, which can load the model and read a long prompt first. |
| `notes` | 3 | Notes in each period of work. |
| `foregroundMs` | 5 minutes | How long a foreground run holds the turn of its parent. |

- **Slots.** A subagent holds a slot only while it works on a turn. Thus a
  loop or a paused subagent never blocks the others.
- **`workers`.** A run that starts with `workers` (1 to 8, set only when
  the person asks for more or fewer) has its own slots, to a maximum of
  `runsPerRequest`, outside those of the thread. Two such runs in one
  thread can each have that number of subagents at work.
- **A request** is a run that a prompt starts (the message of the person, a
  routine, a wake-up). A run that a hidden message starts (a delegate
  result, the report of a child, a nudge) continues the request before it
  and gets no new budget.
- **Idle time.** A pending approval, or a tool call that still runs (a
  build that prints nothing), does not count as idle. The timeout of the
  tool and `timeoutMs` bound those.
- **Waits for a slot.** None of `timeoutMs`, `idleMs` and `readMs` counts
  the time of a wait for a slot.
- **Over a limit.** A subagent that exceeds one of them is stopped, with
  the cause in its result.

**The journal.** The journal gets one line when a subagent starts (run,
thread, role and model), completes, or is stopped (with the cause). It
never gets the text of the subagent.

**Tokens.**

- The tokens of each subagent are stored after each answer of its model
  (`Subagent.count`). Thus a subagent at work, or one that a restart
  interrupted, counts what it used until then.
- `usage(thread)` adds the direct runs of a parent thread.
- `Models.usage` follows their descendants at each depth, for the token
  shares of the thread and the project, in the requested pool. These shares
  use the input plus the output tokens of `subagent_runs` one time. A run
  with none has no row.
- The turns of a subagent are also measured on its own call record
  (`recordPace`, as for the parent). Thus the speed of its endpoint counts
  them.
- But `Models.usage` uses only the GPU time of a local subagent from those
  records, and omits their tokens. Thus a project tree that lists a
  subagent counts it one time.
- Cost is not tracked: each model is declared free to Pi.

## Records and restarts

`user.db` holds `delegate_roles`, `delegate_workflows` and `subagent_runs`.
`subagent_runs` has one row for each subagent: the run, the parent, the
role, the model label and the offering ID, the status, the tokens, the
times, and how to continue it (its tier or named model, and the narrowing
of its run). No conversation text goes there. Tasks, answers and results
are in the threads, in the database of their pool.

**Restarts.** Runs are not durable.

- The first time that the runs of a user are touched in a new process, each
  subagent that is still recorded as running or asking gets the mark
  **interrupted**.
- An `interrupted` event is sent. The parent thread gets a message that
  names the run and its kept threads, unless the parent was forgotten.
- A `message` continues the subagent from its thread. It is not possible to
  resume in the middle of a turn.
- `stopAll(userId?)` stops live runs, for Lock and shutdown. A tool call
  that ignores the stop can outlive a Lock. Its run then ends without a
  record, the folders become free, and the next login marks it interrupted.

**Forgotten threads and removed turns.**

- When a thread is forgotten, the threads of its subagents are also
  forgotten (`forgetThread`), because they hold its tasks and results.
- `forget(userId, pool, threadId)`, which is called first, stops the runs
  that the thread started and removes their records.
- The removal of turns (a rewind) forgets the subagent threads that started
  in them by the same method. `forgetSubagents(userId, pool, threads)`
  stops each run with a subagent among them, with the reason
  `parent_changed`, and removes their records.
- The subagents are found by their start time. Thus a run from a kept turn
  that started a subagent after the cut is also stopped.

## Events

`delegation.events` is a typed `EventEmitter`. Each event contains
`userId`, `pool`, `parentThreadId`, `runId` and `threadId`. It is emitted
with its type and with `"event"`:

| Type | Extra fields |
|---|---|
| `started` | `role`, `model`, `title` |
| `output` | `delta` (text as it streams) |
| `tool_call` | `toolName`, `args` |
| `question` | `question` |
| `note` | `note` |
| `finished` | `status`: `finished` or `failed` |
| `stopped` | `reason`: `stopped`, `timeout` or `parent_changed` |
| `interrupted` | |
| `usage` | `inputTokens`, `outputTokens` (running totals) |

## Child threads

A subagent gives the parent a bounded answer that it needs to continue. A
**child thread** is a stream of work that the user can open, follow and
steer.

- It uses the persona of Lyrica, the memory tools, `delegate` and the tools
  that its settings permit.
- `lyricad` hosts it as it hosts all threads, and it works in the
  background.
- The tool guidance gives the rule. `evals/subagent-or-child.eval.ts`
  checks that the rule reaches the agent and, with a real model, which tool
  the agent selects.
- The code is in `extension/src/threads.ts` (the tool) and
  `daemon/src/children.ts` (hosting).

### The `threads` tool

The tool is `threads({ action, ... })`. Its actions follow.

#### `start`

`start({ title, task, request?, folders?, readOnly?, internet?, code?, preset?, model? })`
creates the child (`createThread({ parent, child: true })`) and sends it
the task. Then it returns the ID of the child immediately, as `[t:<id>]`.
The agent can use this ID to mention the child. If the first turn of the
child cannot start, the child is forgotten.

**`request`.** Only a project chat has `request`. It is the words of the
person for the work, quoted exactly from their message or messages in the
chat.

- Its maximum is `REQUEST_MAX`, 8,000 characters, with attachment paths
  included.
- It must be a substring of the recent messages of the person there,
  whitespace ignored (`quotesPerson`). If it is not, the start is refused.
- The first message of the child then starts with two parts: the request in
  the words of the person, then the brief of the project chat, "its reading
  of the request, not the request itself" (`handoff`). Thus the thread can
  tell what was asked from what the chat understands of it.
- Paths that the chat names in its own folder are written as the thread
  sees them (`/shared/…`). Thus they point at the same files where the
  thread reads them.
- A start without a request contains only the task, as before.
- The request is checked again at the start (`ChildThreads.start`), with
  the limit, the no-file check and this source. The entry point enforces
  all of it. Thus no caller before it can get a refused request into a
  thread.
- Only the messages of the person count. The words of a sibling, a look, a
  wake-up or a routine are not those of the person.

**What the child inherits.**

- It gets the model context of the parent (`models.inheritContext`: pool,
  local-only, preset, thinking, models).
- It gets the workspace of the parent (`inheritSettings`), narrowed by
  `folders`, `readOnly` and `internet: false`. With one of those, it also
  gets no machines and no MCP servers.
- The workspace refuses anything wider. A folder that the parent does not
  have is refused.
- It inherits "Do not log" from the store.

**Worktrees.** A child that is not a base thread and has writable folders
or repositories gets its own worktrees and branches.

**The model for new threads of a project.** An explicit New threads › Model
of a project sets the Conversation model of each new thread. This includes
new threads that routines open. It can be changed later in the thread.
Default keeps the inherited model. An explicit `model` or `preset` at the
start has precedence. When the selected model is switched off, a new thread
keeps the inherited model. The result of the start says so, for the agent to
tell the user. The Clean up tab of the Models page also says so, until the user
dismisses the line.

**`preset`.** The agent gives `preset` only when the user names one. It is
a model preset by name (case ignored, a "preset" at the end ignored) or by
ID.

- The child follows it in place of the preset of the parent. The model
  selections that it copied from the parent (which would override the
  preset) are cleared.
- Its local-only switch stays as inherited. Thus a child of a private
  thread or a local-only thread accepts only a private preset. The name of
  a preset never sets local-only to on.
- A child cannot change the switch itself. It follows the switch of its
  parent each time that changes, because they send messages to each other.
- An unknown preset, or one with no model on which the child can talk, is
  refused before the child is made.
- A `preset` that names no preset, but is one of its models (or looks like
  one, `endpoint/model`), is refused with a pointer to `model`.

**`model`.** The agent gives `model` only when the user names one. It is
matched as `threads model` matches it.

- It becomes the Conversation model of the child, in place of New threads
  › Model.
- A cloud model is refused for a private child or a local-only child.
- The name of a preset gets a pointer to `preset`.
- The two refusals occur before the child is made.
- `threads model` and the `model` of `delegate` also refuse the name of a
  preset, because it is not a model.

#### `message`

**To a child.** `message({ id, text })` sends a message to one of the
children of the thread. The child is named by its ID or its current title
(`pickThread`). A title that two children share is refused.

- The message starts a turn there. If the child is busy, it joins the turn
  in progress as a Pi steer, taken after the current tool call (daemon.md,
  "Threads").
- It has a mark that it is from the parent: a first line
  `[From t:<parent>]`.
- Only `ChildThreads` sends that mark
  (`HostedThread.send(text, { fromParent })`). `send` refuses all other
  text that starts with it. Thus a user cannot type it.
- The UI shows it as a message from Lyrica only in a child thread.
- The message of a sibling in a project, and a look, reach a busy thread in
  the same manner.
- If the turn is stopped or fails before it takes the message, the message
  is appended to the stored messages of the thread. Thus it is never lost.

**Messages with the person's words.** A project chat can pass on what the
person wrote to one of its threads: `message({ id, request, text? })`.

- `request` is checked as the `request` of `start` is: at most
  `REQUEST_MAX`, no file in it, and a quote of the person's recent messages
  in the chat (`quotesPerson`). The check is in `ChildThreads.message`, the
  entry point.
- Only a project chat sends it, and only to its own threads. A sibling, a
  plain parent or a child is refused (`FORWARD_SOURCE_REFUSED`).
- The thread gets two parts (`forwarded`, `core/src/forwarded.ts`): "The
  person's words, forwarded from the project chat", then the chat's note
  (`text`), which may be left out.
- Any other message, and the task of any start, that carries that heading
  anywhere is refused (`posesAsForward`, format characters such as a
  zero-width space removed first; `FORWARD_MARK_REFUSED`). Thus the chat
  cannot pass its own words off as the person's.
- A forward answers the thread's open question card, as words the person
  types in the thread do, only when it quotes the person's latest message
  in the chat (`latestPersonWords`), written after the card opened. A quote of an earlier message is held
  while the card is open, as any message is. A permission card always holds
  it: a quote cannot say which call it allows.
- The UI shows it as **Forwarded from <thread>** (docs/ux.md).

**To the parent.** `message({ to: "parent", text, question? })` from a
child posts an update.

- The update is delivered as the result of a background subagent is
  (`Delegation.deliver`, a `notice` with the status `update` that names the
  child), into the live parent or its stored thread.
- Ordinary progress updates start no turn.
- `question: true` (a question that needs an answer), or the
  `needsYou: true` of a project, wakes an idle parent.
- When a child becomes idle after a message to its parent, that report also
  wakes the parent. This includes when the user started the turn of the
  child.
- The report wakes the parent after one minute (`CHILD_WAKE_MS`). Thus
  reports from two or more children that are near in time wake it one time.
- A question, `needsYou` or a failure note wakes the parent immediately and
  brings the waiting reports with it.
- The parent runs with `triggerTurn: true`. Subagent results keep their
  existing delivery.

**Wakes of the parent.**

- One pending or running child wake for each parent collects further
  notices.
- A question, `needsYou` or a failure note during that wake joins its turn
  in progress as a Pi steer. All other notices are stored and cost the turn
  no model call. A report among them wakes the parent again, in a batch,
  when that turn ends.
- A wake goes only while a notice of one of its children came after the
  last reply of the parent. A turn that ran in that time (that of the
  person, or the next step of the woken turn, which a notice delivered
  during the turn reaches) already read the notice. Thus the wake is
  dropped, not sent with nothing new. A reply that failed read nothing.
- Wakes wait while the project is paused or hidden.
- Wakes use no child slot. A parent that waits for a slot that its own
  children hold would never answer them.
- The reply of a parent to a child that woke it starts the turn of the
  child, for a maximum of three rounds (`MAX_WAKE_ROUNDS`) until the person
  writes in one of the two threads. After that, the reply is saved and does
  not start the child, which sees it on its next turn.
- A parent sends nothing to a child that has not answered it yet.
  `ChildThreads.message` refuses a parent's message to a child when the
  parent's last message (or the start's task) came in an earlier turn of
  the parent, the child has sent the parent nothing since (no update,
  report or notice about it), and no turn of the parent carried the
  person's words since. More messages in the same turn still go (a long
  one in parts), and so does a forward of the person's words. A look's
  lines and siblings' messages are not counted. The record is held in
  memory; a rewind of the parent clears it for the threads it reached.
- Pending wake metadata is held in memory. Notices stay encrypted in the
  thread. At unlock, a parent wakes for a notice that asked for a wake and
  that it has not answered (`ChildThreads.recover`).
- A message that was saved while all slots were in use is kept in the
  thread. But after a restart its thread is not woken for it. The thread
  sees the message on its next turn.

**What `message` returns.** `message` tells the calling agent what occurred:

- the thread started a turn
- the thread took the message into its turn in progress
- the thread waits for a slot (the at-once limit is full: the message is
  saved in the thread, and the thread wakes when a slot becomes free)
- the message was only saved

The message of a child to its parent says if it wakes the parent. An
ordinary update tells the child to use `question: true` when it needs an
answer before it continues.

#### `list`

`list` gives the children, with their status (working, waiting for
approval, idle) and their last update. A thread that waits for an approval
says what the approval is for: the tool and a one-line summary of the call.
It does not quote arbitrary arguments (`daemon/src/approvals.ts`).

#### `read`

`read({ id, last? })` gives the latest `last` messages (10 by default, a
maximum of 30) of a thread that `list` shows.

- Tool results are omitted. Each message is cut as `read_memory` cuts an
  entry.
- The read is as from a different thread. Thus entries that were written
  unlogged are omitted, and an unlogged thread is refused.
- A child that is not the thread of a project cannot read.

#### `model`

`model({ model })` changes the calling thread to a chat model that the
person named. The daemon side is in `ChildThreads.model` (see
contracts.md).

- The turn that asked ends on the old model. Then a turn on the new model
  starts by itself with "You now run on <model>. Go on with what you were
  doing." (`ThreadHost.reload(…, goOn)`).
- No such turn starts if the turn that asked was stopped or failed, or if a
  message is next.
- A change that is made in such a go-on turn waits for the next message of
  the person, and the tool says so. Thus changes never follow each other
  unattended.
- The model on which the thread already runs changes nothing, and the tool
  says so. Thus the agent continues in the same turn.
- A name that agrees with no model is refused with the nearest matches.
  Thus the agent can ask which one the user referred to.
- Claude in words goes to the Claude plan, and a paid Claude in words is
  refused, as for a step ("Claude", above). The person's latest message in
  the thread is the one that can single out the paid copy. The same holds
  for the `model` of `start`, with the latest message in the parent.
- Each hosted thread has this action, but not the thread of a subagent.

#### `stop`

`stop({ id })` stops one of the children of the thread (in a project chat,
one of its threads) as Pause does: the turn in progress is aborted and the
child is idle. A message of the user that waits there stays in the thread,
without an answer. The threads of a project cannot stop each other.

#### `ask`

`ask({ question, options, recommended, context? })` puts one question card
in front of the user. It is available in hosted plain chats, project chats
and project threads, never in ordinary children or subagents.

- The card has two to four unique options. Each option has a label and a
  consequence. One option is recommended.
- `ASK_LIMITS` and `cleanAsk` enforce the limits before anything is stored.
- A project thread asks the project chat (`message`, `question: true`) what
  the chat can decide, such as how work is divided or merged. It asks the
  user only what the user must decide.
- The agent asks only for a decision that changes the goal, a visible
  output or a step that cannot be undone.
- The agent asks one time on the card and recommends the first option. It
  continues to work where the work can be undone and stops where it cannot.
- The answer arrives as an ordinary user message: in a later turn, or in
  the turn in progress when the person answers while the agent still
  writes.
- A new question that replaces an open one, the Stop of the person, or
  Resolve withdraws the question. The Stop of a parent, a lock and a
  project pause keep it.

#### `compact`

`compact({ summary })` compacts the calling thread with the summary of the
agent (daemon.md, "Compacting the current thread"). Child threads also have
it.

#### Mistakes in a call

For `ask` and `steps`, clear slips are accepted: an array sent as a JSON
string, the recommended option named by its label, near-synonyms for the
state of a step. All other mistakes get an error that says exactly what to
correct. Thus a weaker model can correct the call in the same turn
(contracts.md).

A reply that ends with a question and 2 to 4 listed options, with no card,
gets one hidden follow-up. The follow-up asks the agent to put the question
on a card if the decision blocks further work.

`evals/question-card.eval.ts` and `evals/checklist.eval.ts` show how well a
given model uses the two. They use a fake model by default, or a real one
through `LYRICA_EVAL_*` (`LYRICA_EVAL_KIND=local` for a local server).

#### Other actions

The tool also has these actions:

- `later`, `routine` and `steps` (below).
- `watch`: the CI results and the reviews of a pull request wake the thread
  (DESIGN.md "CI wakes"). It is offered only to a thread with a repository
  and a usable Git account.
- `suggest`, `resolve` and `reopen`, in projects.

Each thread is sent only the actions that it can use, with their fields.
Thus a definition that is sent again with each reply contains nothing that
the thread cannot call. The tool of an ordinary child has no `start`,
`list` or `read`. An action that a thread does not have fails the
validation of Pi.

### Who has the tool

The thread of a subagent never gets the tool.

An ordinary child can send messages to its parent, set wake-ups, manage
routines, keep a checklist and compact itself. Its prompt says these
things:

- It is a child thread.
- It posts updates at milestones, not after each step.
- It always ends with a message to the parent: the result, or what blocked
  it.

The thread of a project posts no progress updates. It sends one message to
the project chat, when it is done or fully blocked. After code work, the
message names its branch and what is not committed or pushed.

**Depth 1.** The store refuses a child of a child. A child can delegate.
The user talks in a child as in all threads, and the parent is not told.
Its approvals operate as in all threads.

### Wake-ups

The code is in `daemon/src/wakeups.ts`.

- `later({ minutes, note })` wakes the calling thread (each thread with the
  tool). The note becomes its next turn, with the mark
  `[Wake-up, set <time>]`, or joins a turn in progress as a steer.
- `later({ cancel: true })` drops its pending wake-ups.

**Limits** (`WAKEUP_LIMITS`):

- A wake-up is 1 minute to 7 days in the future. Other values are clamped.
- A thread has a maximum of 3 pending wake-ups.
- Wake-ups and routines together fire a maximum of 24 times for each thread
  in a rolling day. At that limit, pending wake-ups wait and new ones are
  refused.

**Storage and timing.**

- The note is stored in the pool of the thread (step 4, `wakeups`). Thus it
  is encrypted and stays after a restart.
- Due times are held in memory while the user is unlocked.
- The 20-second tick of lyricad fires them, but not while an update drains.
- The wake-ups of a locked user fire at the first tick after unlock, with a
  mark that says when they were due.

**Wake-ups that wait or drop.**

- A child above the at-once limit, a queued thread, and the thread of a
  paused project or a hidden project wait.
- A CI wake or a review wake reopens a resolved project thread.
- A wake-up that the agent set is dropped when the thread is resolved. Thus
  an old reminder does not reopen finished work.

The views get only times and IDs, never the note. The user removes a
wake-up from the facts line.

### Routines

The action is `threads routine`, and the code is in
`daemon/src/routines.ts`. `threads({ action: "routine", routineAction, ... })`
manages only the routines of the calling thread. Routines are for what the
user asked to occur regularly. A single later event is a wake-up.

| `routineAction` | What it does |
|---|---|
| `add` | Accepts `schedule`, `note`, optional `newThread` (false by default), `title` (80 characters, one line) and `description` (300 characters). |
| `edit` | Accepts `routineId` and one or the two labels. It keeps omitted fields, the note, the schedule, the destination, the pause state and the firing times. An empty label clears it. |
| `list` | Returns IDs, labels, schedules in words, active next times, the paused state, and if they open a thread. It returns no notes. |
| `pause`, `resume`, `remove` | Accept a numeric `routineId`. |

- The labels (`title` and `description`) explain the task to the user,
  apart from the note that the routine executes.
- Labels that are given to `add` must be text that is not empty. All labels
  are validated after credential removal.
- In `list`, a row without a title is only its ID. A row without a
  description says that it runs the saved instructions here or in a new
  thread. It is never made from parsed notes.
- A thread has a maximum of 10 routines, paused ones included.

**Schedules.** `parseSchedule` checks schedules and gives errors in plain
words. A schedule is one of these:

- `{ kind: "daily" | "weekdays", time: "HH:MM" }`
- `{ kind: "weekly", day: 0..6, time }` (Sunday is 0)
- `{ kind: "yearly", date: "MM-DD", time }`
- `{ kind: "every", hours: 1..168 }`, counted from when it was added

Calendar times use the time zone of the user (that of the server when it is
not set).

- A time that a clock change skips fires at the next valid minute.
- A time that comes two times fires one time.
- A routine that is set for 29 February runs on the 28th in other years.

**Storage.** The `routines` table of pool step 6 keeps each schedule and
note encrypted with the pool. Step 15, which only expands, adds a nullable
title and description. It changes no minimum reader and rewrites no
execution state.

**Firing.** The same 20-second tick as for wake-ups starts a due turn with
the mark `[Routine, <schedule in words>]` and its note.

- When the routine opens a new thread, the tick starts one in the project
  or the thread list of the source. The new thread inherits the workspace
  and the model privacy of the source, and the new-thread selections of the
  project.
- Paused routines do not fire. A resumed routine schedules its next run
  from that time, with no catch-up for the paused period.
- A queued thread, and the thread of a paused project or a hidden project,
  wait.
- Turns share the at-once budget of children. A resolved project thread
  reopens.
- If the last run still works, or its note still waits for a model, the run
  is skipped and `next_at` moves on.
- Missed runs fire one time, and say how many were due.
- Lock stops firing until unlock.

**The daily ledger.** Wake-ups and routines share the daily ledger, which
holds no text. At 24 fires for each source thread in a rolling day, a
routine moves on and a wake-up waits. The resume after a plan limit does
not wait.

Last-run tracking is in memory and is cleared on Lock or restart. This
extends the existing tool, and serves principles 1 and 8.

### Checklist

The action is `threads steps`. Each thread with the tool keeps a checklist
of its own work.

- `steps({ steps })` replaces the full list. Each step is a small number of
  words with its state (`todo`, `doing`, `done`).
- The list has a maximum of 12 steps (`STEPS_LIMITS`). Each step is cut to
  80 characters. An empty list clears the checklist.
- The guidance tells the agent to keep a checklist on work of two or more
  steps that runs for some time, and to leave each step at its real end
  state.
- The checklist is stored in the pool of the thread (step 5,
  `thread_steps`). Thus it is encrypted.
- Open views get a `steps` event. The summary of the thread contains the
  checklist. The card of the project chat updates. The `list` of a parent
  shows where each thread is ("1 of 3 steps done, now: …").

**The Checklists switch.** The **Checklists** display switch of the person
(`Display.checklists`, on by default) sets the checklist to off. Sessions
then open again without the description and the guidance of the action, a
call is refused, and summaries contain no steps.

### Told when a child ends

A child that works on a task from its parent owes the parent a report. A
task is a `start`, a queued start that began, or a `message` of the parent.
The line of a look is not a task.

When the turn of the child ends and the child is idle, the parent gets a
note. The note wakes the idle parent with the same guards.

- **An error.** If the turn ended with an error, the note says "stopped
  with an error". "The error:" follows, with the error message as the
  person saw it in the child (the words of the provider, a maximum of 1,000
  characters). Thus the parent can say why.
- **No report.** If the child sent no `message to: "parent"` since the
  task, its last message goes to the parent as its report. The mark is
  "ended without a report; its last message, as its report". The message is
  cut to 4,000 characters. When there is no text, the mark is "finished
  without a report". The words of an unlogged thread are never sent. This
  brings no look.
- **One time for each task.** Each task gets this one time. Thus a parent
  that sends the child a new message is also told of the next end.
- **Errors are told one time.** After a note, the next error of the child
  tells nobody until the child sends a message to the parent or the user
  writes in the child. Thus a child that fails each time cannot keep its
  parent in turns.
- **Nobody is told** of a stopped turn, nor of a turn that the user started
  in the child.

Which children owe a report is kept in `child_threads.owes_report`. After a
restart, the parent of a child that worked is told that it was interrupted.
An idle child that owes a report still owes it: it waits as below.

#### A turn that ends only to wait

A turn that ends without a report only to wait is a progress pause, not a
report. This applies when the child still has something that will wake it
(`ChildOptions.waits`) and no question card open. Something that will wake
it is one of these:

- a background command that runs
- a watched pull request, when the child was not told of the checks of its
  head
- a watched pull request that the watcher did not poll since the turn
  ended, because a push can move its head
- a wake-up

In that case, the parent is not told, and the child continues to owe the
report.

- The wake starts the next turn of the child. The end of that turn decides
  again: a report, a new wait, or its last message as the report when
  nothing is left.
- The card of the child says what it waits on ("Waiting on background
  command j1 (e2e), CI on owner/repo#12."; `ThreadSummary.waitsOn`, also in
  `list` and in the thread lines of the project chat).
- An error, a question, `needsYou` or the tool limit tell the parent as
  before.

**A message that waits for a model** (docs/daemon.md, No model reachable) is
not a turn that ended. The child continues to owe the report, and the turn
that takes the message decides. If the model's context window is not known,
the parent is told immediately that the child waits on the person.

**A wait cannot go silent.** The tick of lyricad (`watchWaits`) looks at
each child that waits:

- **Idle with nothing left** on two looks 15 seconds apart: its last
  message goes as its report. Examples are a command that lyricad stopped
  (which wakes nobody), a wake-up that the user removed, and a CI wake
  above its daily limit.
- **Still waiting after one hour** (`WAIT_REPORT_MS`): the parent is told
  "has waited <n> minutes on <what> without a report", with the last
  message of the child. Examples are checks that never complete and a token
  that cannot poll.
- **No model for one hour**: the parent is told "has waited 60 minutes for
  a model that can answer. It carries on by itself once one can". The child
  still owes the report.

#### The usage limit of a plan

A child that waits for the usage limit of its plan (docs/models.md,
Subscription plans) tells its parent one time for each reset, without a
wake: "is waiting for <plan>'s usage limit, which resets at YYYY-MM-DD HH:MM UTC; it
carries on then by itself". The error of its turn then asks nobody to nudge
it.

#### The tool limit of a turn

A turn that the turn tool limits stopped (extension/src/turn-tools.ts)
wakes the parent immediately, if the child owed a report or not. The note
is "stopped at its turn's tool limit, so its work may not be finished, and
is idle", with the last message of the child (its summary). Thus the parent
looks and sends it a message to continue. The parent does not wait on an
idle thread.

### Check on threads

This is the project setting `checkInOnThreads`, on by default. It is the
`check_in` column of the project's `project_settings` row. The one switch of the web
UI sets it together with `watchThreads`.

When it is off:

- No look goes (below).
- The project chat cannot wait in a turn. A `sleep` alone there is refused
  with `WAIT_FOR_REPORTS` (`createWaitForReportsExtension`). The refusal
  tells the chat to end its turn, because each sleep is followed by one
  more request that reads its full context again.
- The reports, questions and errors of its threads wake the chat as given
  above.
- Commands that do more than sleep are not changed.

### Idle projects

The 20-second tick of lyricad also monitors projects. A project gets a turn
of its project chat when all of these are true:

- Its checklist (that of the chat or of a thread) has a step that is not
  done.
- Nothing runs and nothing is queued.
- Nothing waits for an approval or for the person (an open question card or
  a needs-you thread).
- Nothing waits on something that will wake it (a background command, CI or
  a wake-up, as given above).
- Nothing was written for 10 minutes.

The turn has the note "Nothing in this project is running, and its
checklist isn't finished. Carry on, or tell the person what you're waiting
for."

- The tick wakes a project a maximum of two times until the person writes
  in the chat or in one of its threads. What the threads do in that time
  never resets the count. Thus the project cannot run unattended.
- It never wakes a project while the project is paused or hidden, or while
  an update drains.
- It never wakes a project after the person stopped its last turn, until a
  turn there ends in a different manner.
- What it woke is held in memory.

### Limits

**Starts for each request.** The limits count the `start` calls for each
request to the parent:

- `perRequest`, default 3.
- `cloudPerRequest`, default 6. It applies when the chat model of the
  thread resolves to a cloud endpoint at
  that time, because a cloud model uses no local GPU.

The count is made before each start. Thus parallel calls cannot go above
the limit. When the **Thread starts** of a project is set (Project settings
→ Threads, 1 to 32), a project chat uses it in place of the two.

A request is what a prompt starts (the message of the person, a routine, a
wake-up). A run that the report of a child or a delegate result starts
continues the request before it.

Each start says how many more can follow. A start above the limit says what
counts. It also tells the agent to send a message to a started thread, or
to tell the person what is left.

**Children at work at the same time.** The limit for each user is
`concurrency`, default 32, which has room for two or more cloud models. It
is only a ceiling.

- Each model already accepts as many requests at the same time as it can
  serve, and queues the others (models.md, "Local servers"). Thus children
  on different backends do not wait for each other.
- `start` checks the limit. A message that would start the turn of an idle
  child also checks it. Above the limit, the message is saved and the child
  wakes when a slot becomes free.
- Routines share that budget. Parent wakes do not.

The option is `LyricadOptions.threads`.

### Child records and restarts

`user.db` has the table `child_threads`: the pool, the thread, the parent,
if a turn was in progress, and the updates that were not seen. It holds no
text.

- The start and the end of a turn set `working`. A thread that shutdown
  closes keeps it.
- When the key of a user first becomes available in a new process, each
  child that still has the mark working becomes idle. It is never resumed,
  and its parent gets a note that names it.
- Lock stops the children that work first, and tells their parents in the
  same manner. A parent in a turn is stopped before the note. Thus the note
  is stored. A thread that is queued or waits for a slot does not start
  into the lock. Its task leaves memory, and its parent gets a note.
- Each update has its own ID. Thus two identical updates both show.
- When a person opens the messages of a child, its updates become seen.

### Code threads

Outside a project, a plain thread codes in place and keeps the base.
Children that the user asks for get their own worktrees and branches. The
parent merges them itself. It starts a merge thread only when the user asks.

**Projects.** A build with two or more parts runs in three stages:

1. **Scaffold.** Start one `base: true` scaffold thread.
   Resolve it after it reports.
2. **Parts.** Start the parts together, each in its own
   worktree.
3. **Merge.** Start one `base: true` merge thread when the
   parts report their branches.

The merge thread merges each branch and runs the tests after each merge. It
sends conflicts or failed tests to the thread that owns them. It deletes
merged branches with `git branch -d`, which asks nothing.

- The project chat stays read-only and gets no merge tool.
- A resolved queued thread does not start until it is reopened.
- When a part is resolved or forgotten, the shared cleanup runs. Its branch
  stays. A worktree with changes that were not committed stays, and its
  path is reported.

### Project threads

The child threads of a project chat are the threads of the project
(`daemon/src/projects.ts` and `children.ts`; the rule is in DESIGN.md,
"Projects").

#### Start and queue

`start` there records the **anchor** of the thread, which is the first
entry that the calling turn writes.

- Above the at-once limit, `start` **queues** the thread. It does not
  refuse. The queued threads start, oldest first, while a slot is free: when
  a turn ends, a thread is deleted, or a project resumes.
- A thread whose project is paused while its folders are set up is queued
  too, and starts when the project resumes.
- The queued task is held only in memory. After a restart, the project chat
  is told that the thread did not start, and a message starts it.

#### Messages between threads

A thread of a project can **send a message to a different thread of the
same project** (`message({ id, text })`, a maximum of 3 for each request to
one thread). The message has the `[From t:<sender>]` line of the sender.
`list` shows the thread the other threads of the project. A thread outside
the project is refused.

#### Questions to the user

`ask({ question, options, recommended, context? })` asks the user on a
question card. A root step also does this (`run_as_root`,
docs/workspace.md). The thread gets the mark **waiting on the user**, and
the project chat is woken one time.

- `ask` replaces `message({ to: "parent", needsYou: true })` for questions
  to the user. That older flag still operates.
- A tap or a typed answer clears `needs_you` immediately. It does not wait
  for the next update of the thread.
- Only the user clears a card. While a card is open (their question, or a
  permission), a message from the project chat or a different thread is
  saved in the thread (`held`). It starts no turn and steers none. The
  thread reads it when the user answers.
- The project chat cannot resolve the thread. The `stop` of the project
  chat leaves the question open.
- A yes from a different thread never replaces that of the user. The
  user's latest words, forwarded by the project chat ("Messages with the
  person's words"), answer a question card; a permission card still holds
  them.
- The `needsYou` flag alone is status, not a card. The message of the
  project chat reaches that thread and settles it. Thus a builder can ask
  who must put the decision on a card.

#### States

The states are working, waiting (an approval, or `needsYou`), queued, idle
and resolved.

- **Resolve.** These resolve a thread: `resolve` (an agent tool), the API,
  and the nightly tick for a thread that was idle for 7 days.
- **A wait ends with it.** A message that waits there for a model or a slot
  stays in the thread, without an answer. It starts nothing.
- **Who resolves.** With `resolve`, a thread resolves only itself. The
  project chat resolves each of its threads.
- **Work that no remote has.** `resolve` stops at work that no remote has,
  unless `force: true`. Such work is files that are not committed, or
  commits that are not pushed, in the worktrees of the thread or in the
  base checkout that it holds.
- **Reopen.** These reopen a thread: `reopen`, the API, a message in it, or
  the message of a sibling.
- **The record.** `child_threads` keeps `anchor`, `resolved_at`,
  `needs_you` and `queued` (no text).

#### `suggest`

`suggest({ threads })` proposes threads on a card and makes none. The user
starts them from the card, each one time.

- A suggestion from a project chat can contain its `request`: the words of
  the person, checked as that of a start is. The card shows the request
  above the brief. The started thread gets it apart from the brief.
- The card shows a suggestion only when its call ran without an error. A
  refused suggestion shows as the failed call that it is, and the start
  route has no rows for it.
- A thread of a project (the Plan thread) also suggests. The card is in
  that thread, and its threads start in the project. Its suggestions
  contain no request.

#### `fold`

`fold({ ids })` proposes to bring existing work of the same pool into the
project. The user applies one or all from the call, each one time.

- Local-only work needs a local-only project chat.
- Existing child threads and branches, and theirs, become siblings. They keep their state, their
  checklists and their wake-ups.

#### `draft`

`draft({ instructions })` keeps project instructions that are not saved
and can be edited, in the encrypted user.db.

- Only the user saves or discards them. They are never applied silently.
- Selected recent work is a bounded read for one turn. It never widens
  `threads read` past project membership.

#### Paused or hidden projects

- Threads that work stop, nothing new starts, and messages to the threads
  of the project are refused.
- The threads and the project chat accept no wake-up, no routine, no wake
  of a background command and no plan-limit resume
  (`ChildThreads.mayWake`). Those wait, and their notices stay stored,
  until the project resumes.
- The message of the person to the project chat still runs.

#### Rewind

A rewind of the project chat (or of a thread with child threads) undoes
what the removed turns told its threads. Thus it cannot come back in a
report.

- **A thread that the removed turns started** is deleted. This is a thread
  from a `threads start` there, or one with an anchor at or after the first
  removed entry.
- **A thread that they only sent a message to** is stopped. It loses
  everything from the first `[From t:…]` message that the parent sent it at
  or after the start of the removed turns. Its files stay.
- Each is a `PlanThread` in the removal plan, with a tick. A thread whose
  tick the user clears stays. A kept thread whose anchor was removed stays
  without an anchor.
- Marked messages from them that wait in the parent are dropped. A parent
  wake that waits only on them is also dropped (`undoThreads` in
  `daemon/src/routes/conversation.ts`).

#### Watching threads

The code is in `daemon/src/watch.ts`. The project setting is
`watchThreads`, on by default. Looks go only while `checkInOnThreads` is
also on.

**When a look goes.** A **look** follows 30 s after one of these in a
logged thread of the project, in a batch across threads:

- a turn that the user started there ends
- the thread posts to the project chat
- its turn ends with an error (one time for each turn)
- it starts to wait for a permission answer (one time for each turn)

A look is one `watching` call (see docs/daemon.md).

**When no look goes.**

- A local-only thread is omitted unless the project chat is also local-only
  (or private), because the call quotes the user.
- A look waits until a turn in progress in the chat ends.
- Nothing is sent while the project is paused, hidden or locked, or while
  one of the two settings is off.
- After 3 looks of all types with no message from the user anywhere in the
  project, the messages and updates of the user wait for one. Thus threads
  cannot keep each other in work. A failure or a wait still brings a look,
  which tells no thread but can raise.

**When a look fails.** A call that fails, or an answer that is not the JSON
asked for, is tried one more time. After a second failure, the look is
dropped, and `projectSettings.watchFailed` (time and reason, in memory only)
shows by the **Check on threads** switch until a look succeeds. The log
gets the name of the error only.

**What a look says.**

- A look reports a failure or a wait only while it is still true. A turn
  that starts in the thread drops its failure. A wait whose approval was
  answered is omitted.
- A wait names what it waits for in one line (`bash: gh pr merge #7`: the
  tool and the type of call, without its free-form arguments).
- A raise that is built on a failure or a wait that changed during the call
  is not sent. The look is kept with `Not raised, since …` in its place.
- A look never tells a thread that the look was about it, unless that
  thread asked something.
- A look that tells no thread and raises nothing is not kept in the
  project chat. The chat shows only looks that did something.

**Stop.** Stop pressed in the project chat stops its runs, drops a pending
look and holds each look until the user writes in the project again.

Pending looks and the one-time-for-each-turn flags are held only in memory.

### Forgetting

When a parent is forgotten, its child threads are also forgotten when that
is asked (the default in the UI). If not, they are kept as threads of their
own:

- They are detached from the workspace of the parent.
- They keep the settings that they have, and copies of their files
  (Detaching, below).
- A kept child is no longer a child: `child` is cleared and its
  `child_threads` row is dropped. Thus it can start child threads of its
  own.

### Detaching

Detach in the thread menu (`POST …/detach`) does the same for one child
thread, branch, fork or copy while its parent lives.

- The thread becomes a top-level thread with its messages as they are.
- `child` and `parent` are cleared and its `child_threads` row is dropped.
  Thus neither thread can send a message to the other.
- What its settings permit at that time becomes its own (never wider). A
  local-only parent leaves it local-only.

**Files.** Its workspace folder and `/shared` are its own from then on.
Thus it first makes copies of the files that it would lose
(`Workspace.keepFiles`):

- The files are each file in the folder of its parent, or in the `/shared`
  of the family, that its messages name or that it wrote there.
- Each file is copied to the same path in its own folder (its own `shared/`
  for `/shared`), with its thumbnail or the poster of a clip. Thus its
  images, clips and links still open.
- The originals stay. Thus the links of the parent also operate.
- A child that is kept when its parent is deleted makes its copies in the
  same manner, before the folder of the parent is removed. If the copy
  fails, the delete stops with nothing removed.

**Refused.** The thread of a subagent, the thread of a project, and a
thread whose turn is in progress are refused (`409`).

## Not here

- Child threads of child threads, and the move of a child to a different
  pool.
- External coding CLIs, such as Claude Code or Codex, as subagents. They
  would send agent work outside the router.
- A watchdog or LSP checks. Use the reviewer role or a loop.
- Durable runs that continue to work across a restart, and missions.
