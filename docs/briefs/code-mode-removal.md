# Brief: Remove Code mode

**Status:** Agreed by the owner, 2026-12-14. Built on
`claude/project-thread-doh2o3`; in review. It replaces
[code-mode.md](code-mode.md).

**Branch:** `feature/code-mode-removal`. **Area:** the agent loop, models and
a database schema, so PR review; the web UI, so UI review.
**Read first:** AGENTS.md; PRINCIPLES.md (1, 8, 9, and working rule 4);
DESIGN.md ("Code mode", "Delegation"); docs/contracts.md (Modes, Delegation,
`core/models`); docs/ux.md (the rows "Code mode", "A thread's models",
"Commands in the message box", "A project's settings, files and images");
`extension/src/code.ts`, `code-repositories.ts`, `checks.ts`, `index.ts`
(the `before_agent_start` handler), `threads.ts`; `core/src/models/index.ts`;
`daemon/src/children.ts`; `web/src/Settings.tsx`, `Project.tsx`, `Models.tsx`,
`Commands.tsx`.

## Why

Code mode is a switch that the agent sets to on before its first edit.
The switch changes the model, the persona and the tools of a thread in the
middle of a conversation. This caused model changes that nobody asked for
(#1451, #1480, #1499) and made a local model read the conversation again.

The owner compared it with the projects it borrowed from (2026-12-14):

- Claude Code and Codex have no such mode. The AGENTS.md of a repository
  carries the rules. A helper with a different model is a subagent.
- In opencode, an agent is a prompt and permissions. The session keeps its
  model when the agent changes.
- hermes-agent always puts the persona first and fixes the prompt when the
  session starts.
- The Code task and the evidence judge are a copy of `/goal` (the judge
  prompt came from the goal plugin of opencode). But `/goal` runs only when
  the user sets a condition, and it shows each verdict. Ours ran on each
  turn, on a goal that the agent wrote.

Thus Code mode is two borrowed ideas in one switch, and neither works as
its source does. The owner chose to remove it and to keep the full persona
in each thread.

Principles: 1 (the experience: one model for a conversation, no change
that the user did not make), 8 (one switch, one task, one tool action, one
slash command and one table fewer), 9 (the persona is the same in each
thread), and working rule 4 (deleting code counts as progress).

This ships with the reinstall of production from empty databases. It keeps
no fallback, no migration of old rows and no reader for old values.

## The design

### 1. A thread with a repository is a coding thread

A thread **has a repository** when `checkoutsOf` gives it one or more
checkouts that are Git repositories (a worktree, a clone, or a writable
granted folder in a repository). `lyricad` decides this; the model does not.

Such a thread gets, from its first turn:

- the AGENTS.md (or CLAUDE.md) of each checkout (`repoRules`);
- the five coding guidelines (`CODE_GUIDELINES`) and, on each model but
  Claude, the three execution guidelines;
- the summary of branches, commits and open pull requests, one time in
  each turn (`codeRepositories`);
- project checks at the end of a turn that changed something;
- the dependency setup of each clone.

A thread with no repository gets none of these. When the user adds or
removes a repository, the next turn follows. The model has no action that
changes it.

### 2. One conversation model

- Remove the `code` task: `TASKS`, `TASK_NAMES`, `NEW_PRESET`,
  `LATER_TASKS`, `conversationRoute`, the `Task` union of the daemon and
  `THREAD_TASKS`.
- A thread talks on its `chat` list. `taskModels` in `web/src/Settings.tsx`
  saves one task again.
- The `coder` role uses the Strong subagents list, as its tier says.

### 3. What is removed

- The thread setting `code` and the project setting `threadsCode`.
- The `threads` action `code`, the `code: true` argument of `threads
  start`, `CODING_GUIDELINE`'s instruction to set code mode to on, and
  `CODE_NUDGE`.
- The Code task: `code_tasks`, `codeTask`, `setCodeTask`, the Code task
  prompt section, `CODE_TASK_LIMITS`, and the field in thread export files.
  The task of a started thread is its first message. The task of a `coder`
  step is the `task` of the step; its `done` field goes.
- `CODE_TOOLS_OFF`. A thread with a repository keeps `models`,
  `download_model`, `model_files`, `image` and `react`. The Images switch
  stays the control for images.
- The persona cut. Each thread gets the complete persona. A subagent keeps
  its role prompt with no persona, as now.
- The memory rules of Code mode (`ctx.code` in `extension/src/memory.ts`,
  `codeMemoryThread`). The scope of the project in
  [project-memory.md](project-memory.md) replaces them. The memory build
  removes the `only` filter, the `working` tag and `recall({ everywhere:
  true })`; leave those to it, or agree the order with its thread.
- The evidence judge is already removed (2026-12-14). The syntax check
  after a write and the repair of tool calls stay.

### 4. What stays, with a new trigger

Where the code asks "is code mode on" (`opts.code()`, `host.code`,
`o.code()` in `checks.ts`), it asks "has the thread a repository".

- `CODING_GUIDELINE` keeps its second part: delegate a small change to the
  `coder` role, and children get their own worktrees and branches.
- A project chat still divides a build into threads, with a base thread
  and a merge thread. The threads are ordinary threads: the repositories of
  the project make them coding threads.
- The default role of a write step in a thread with a repository stays
  `coder`.

### 5. The web interface (approved by the owner, 2026-12-14)

Screenshots of the approved screens are with the owner's project files
(`code-mode-removal/after/`). No control is added.

- **Thread settings → Behaviour:** Mode, Web search, Images, Do not log
  thread in memory. The Code mode switch goes.
- **Project settings → Threads → New threads:** Model, Thinking, LoRAs,
  Fallback. The Code row goes. The tooltip of Model is "The model new
  threads talk on. Default keeps the inherited model."
- **Models → Tasks:** the Coding row goes.
- **Message box:** `/code` goes. `/model` always has the label
  Conversation. The slash-command count is nine, with `/sleep` ten of
  twelve.
- **One name.** The `chat` task is **Conversation** in each place: the row
  in Models → Tasks (now "Chat"), the select in the thread drawer, and the
  label that is now "Main conversation" (`TASK_LABELS`, `TASK_WORD`,
  the `= Chat` references in the Tasks table). UI review decides if the
  group heading "Conversation" above that row needs a different word.

### 6. The Goal box of a project goes (the owner chose this, 2026-12-14)

The Goal of a project is a line of text in the prompt ("Goal, in the
person's words: …") above the instructions. Nothing checks it, and it does
what a first line of Instructions does. Its name suggests `/goal`.

- **Project settings → Project** keeps Instructions (with its count, the
  Project page link and Ask first). The Goal box goes.
- Remove the `goal` of a project thread: the column, `setGoal`,
  `cleanGoal`, the `goal` of thread creation and of the settings route, the
  line in `projectSection` (`core/src/threads.ts`), in the watch prompt
  (`daemon/src/watch.ts`) and in the sleep prompt
  (`core/src/store/sleep-prompt.ts`), and the field in export files.
- `threads draft` drafts instructions only: its `goal` argument and
  `draft_goal` go. The "Project drafts" row of docs/ux.md says Instructions
  only.
- The word "goal" then names nothing in the harness, so a later `/goal`
  can use it.

## Out of scope

- A `/goal` command. The owner chose (2026-12-14) to design it later, as
  its own work with its own brief: the user sets the condition, each
  verdict shows, and it changes no model, prompt or tool.
- Mode, command rules, machine limits, worktrees and project checks
  themselves.
- New coding tools.

## Order with other work

- The evidence judge is removed. The removal of backwards compatibility
  has its own thread. Merge after it, or ask the project chat for the
  order.
- [project-memory.md](project-memory.md) says "SOUL only in Code mode" and
  "Code mode uses the scope of its project". With this brief, those lines
  become: each thread gets the complete persona, and a thread of a project
  uses the scope of its project. The thread that owns that brief is told.
- The baseline schema belongs to the thread that removes backwards
  compatibility. This work removes `thread_workspaces.code`, the project
  value `threads_code` and the table `code_tasks` from that baseline, or
  from the schema directly if the baseline has merged.

## Done when

- Scripted: a thread with a clone has the repository rules, the coding
  guidelines, the repository summary and the complete persona (SOUL, STYLE,
  REGISTER) in its first prompt, and all its tools. A thread with no
  repository has the persona and none of the coding sections. Adding a
  repository changes the next prompt.
- The stable prompt of a thread does not change between two turns when its
  repositories do not change.
- No model action, tool or slash command changes the model of a thread. A
  search of the source for `code mode`, `threadsCode`, `code_tasks` and the
  `code` task finds nothing.
- Project checks run at the end of a turn that changed a file in a thread
  with a repository, and not in a thread with none.
- A `coder` step with no role, in a thread with a repository, runs on the
  Strong subagents list.
- `evals/code-mode.eval.ts` becomes the eval of a thread with a
  repository: the same fixture, with no switch.
- The prompt of a project thread has the instructions and no goal line.
  `threads draft` with only instructions makes a draft; Project settings →
  Project shows no Goal box.
- Playwright: the screens at 1280 and 390 px (thread drawer, Project
  settings → Project and → Threads, Models → Tasks), with the old controls
  absent and the Conversation name in Models → Tasks.
- Docs in the same PR: DESIGN.md ("Code mode" becomes "Threads with a
  repository"; Delegation; the Project settings table), docs/contracts.md,
  docs/workspace.md, docs/delegation.md, docs/memory.md, docs/models.md,
  docs/web.md, docs/daemon.md, docs/ux.md (the rows above and the control
  word list), docs/guides/getting-started.md, docs/briefs/lyrica-project.md
  and the brief that names Code mode (pr-review-handoff.md).

## Handoff note

2026-12-14, build. Everything in sections 1 to 6 is built on
`claude/project-thread-doh2o3` (the session's branch, not
`feature/code-mode-removal`), with the docs. Notes for review:

- `hasRepository` (extension/src/code-repositories.ts) needs the target's
  `run` to test a writable grant; a target without it counts only
  worktrees and clones.
- Child threads now get worktrees whenever they have writable folders or
  repositories and are not base threads, since `code: true` no longer
  marks them.
- The memory store's `only` filter and the `working` tag are left to the
  memory rebuild (project-memory.md); nothing calls `only` now.
- `evals/code-mode.eval.ts` is now `evals/repository-thread.eval.ts`, with
  the fixture in `evals/fixtures/repository-thread/`.
- When the execution target can't be built (for example, the home
  workspace isn't mounted) and a writable folder must be looked at, the
  thread gets a notice saying so and `lyricad` logs the reason; that turn
  has no coding context. The persona, memory and project sections never
  depend on it. A thread with no writable folder never builds the target
  for this check.
- The baseline schemas no longer create `threads.goal`, `code_tasks`,
  `thread_workspaces.code` or `project_settings.draft_goal`. A database
  made before this change keeps those columns unused, and it still works
  because every INSERT names its columns.
- Every non-base child with a writable folder or repository gets
  worktrees (the owner chose this, 2026-12-14). A worktree shares `.git`
  and gets no dependency install.

Nothing is open with the owner. A `/goal` command is later work with its
own design.
