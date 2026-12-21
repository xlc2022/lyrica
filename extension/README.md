# extension

This is the Lyrica Pi extension. `createLyricaExtension(thread, options)`
returns a Pi `ExtensionFactory` for one thread.

## Context and memory

### `before_agent_start`

**`before_agent_start`** routes topics for the message of the user and
assembles the context of the agent. It never replaces the full system
prompt. It does three things.

**1. It edits the `systemPromptOptions` of Pi.**

- The persona core becomes `customPrompt`, which also drops the coding
  preamble of Pi.
- Topics, WAKE, the page index and "who you're talking with" become
  `sections`.

**2. It builds the tools section again.** The default tool list and the
rules of Pi are dropped with the preamble. Thus `toolGuidance` builds them
again into a `tools` section, from the own snippet and guidelines of each
tool. It does so in `finish`, the extension's last step, registered after
every extension that turns tools on or off, so the section lists the tools
on at the turn's start.

The prompt of Lyrica (never that of a subagent) also gets operational
continuation rules:

- Act before the final reply, which ends the turn.
- After a failed delegation, use direct tools if they are available.
- Name a background mechanism that was started or queued successfully, and
  say if it is queued or in progress.
- In other cases, report the point at which the work stopped, and go idle.
- Routines need a user request for recurring work.

This is guidance, not an autonomous continuation loop.

The prompt of Lyrica and that of each subagent also get `WORK_GUIDELINES`:

- Independent tool calls go together in one reply.
- A file that was already read is not read again unless it changed, and in
  a large file only the part needed is read.
- Long command output goes to a file (`OUTPUT_TO_FILE`), only where `bash`
  doesn't keep it already (no `jobs` tool, as in subagents).

**3. It returns the content that changes on each turn** (recall and the
time) as a hidden `lyrica-turn` message.

Because only the turn message changes, the system prompt stays
byte-identical from turn to turn when nothing in it changed. A local model
does not accept a system message after the conversation starts, so Pi puts
each change into the top of the prompt, and the model must read the full
conversation again. `top.ts` prevents this: it keeps the sections and tools
that the model has, and tells the changes in the turn message. A tool that
is off now stays in the list, and a call to it is refused. The selected
recent work goes after the conversation for the same reason. Thus the
prompt prefix stays cacheable.

### `routing.ts`

A topic gets a score from trigger overlap (whole words, simple plurals)
plus its priority.

- A maximum of 3 topics load for each turn.
- A triggered topic stays for 3 more turns with a score that decays.
- Only a new trigger resets its count. Thus it always expires.

### `assemble.ts`

`assemble.ts` builds these pieces:

- **Stable:** the persona core, topic addenda, WAKE, the page about the
  user (`p:about-user`), the page index, and the current conversation
  partner of Lyrica (display name, pronouns, previous names with dates).
- **For each turn:** recall, and the time, with the time since you last
  talked.

Each piece has a character budget (`DEFAULT_BUDGETS`). A piece that is
above its budget is cut at a line break.

### `memory.ts`

`memory.ts` reads the `PoolView` of the thread.

**Into the system prompt** go:

- an unlogged notice
- WAKE
- the about-user page (private first, then general)
- the page index
- pages about the `folders()` of the thread

**Into the turn message** go:

- The recall hits for the message. They are found by its words and, through
  the `embed` of the thread, by its meaning. The own memories of a user
  have the label "added by Sam". With the `rerank` of the thread, only the
  hits that the Reranking model says are about the message stay
  (`aboutMessage`).
- The time since the user last spoke.

### `tools.ts`

`tools.ts` registers `remember`, `recall` and `read_memory`, each with a
snippet and guidelines.

- `recall` embeds its query in the same manner and falls back to keywords
  only.
- In an unlogged thread, `remember` is removed from the active tools. This
  goes through `gate.ts`, which different reasons share to set tools to
  off.
- Subagents and sleep get only `recall` and `read_memory` from here. Sleep
  registers its own `remember` and writing tools.

### `record.ts`

`record.ts` stores the entries of Pi in the thread (`recordEntries`).

### `tone.ts`

While the Read aloud model accepts a tone, `tone.ts` asks the agent for
`<tone>…</tone>` notes. It removes them from each reply as the reply
streams (`Tones`, wrapped round the stream function of the session).
`record.ts` keeps them apart from the entry, for Read aloud only
(docs/daemon.md, Speech).

### `context.ts`, `react.ts`, `threads.ts`

These files hold:

- how full the context is, and the model pace
- the prompt to compact
- user reactions in the turn message
- the `threads` tool (child threads and project actions, wake-ups,
  routines, checklists, and compaction with the summary of the agent)

### `sleep.ts`

`Sleep` runs tidy, dream and wake as Pi sessions with the memory
tools and the persona tools. See [docs/sleep.md](../docs/sleep.md).

### `primer.ts`

The harness ships its repository guidance in `primer.ts`. The topic
router selects it when the turn names the harness, and on every turn of a
thread with the Lyrica repository (`isHarnessRepository`, passed as
`LyricaOptions.harnessRepository`), regardless of the deployment's
persona. Other repositories never bring it. Its UI guidance points to [the design rules](../docs/ux.md).

### Checks of the factory

- The factory throws unless `thread.view` came from `openThreadView` for
  the pool of the thread.
- With `debugPrompt: true`, each turn shows the routed topics, the section
  sizes, and the full system prompt plus the turn message (a TUI
  notification, or stderr in print mode).

## Tools and sessions

### `workspace.ts`

`createWorkspaceExtension(tools)` registers `read`, `write`, `edit`, `bash`
and `page`. Where the thread has them, it also registers `proxmox`,
`add_repository`, `propose_plan` and `jobs`. The tools are routed to the
execution target of the thread (see
[docs/workspace.md](../docs/workspace.md)).

- It enforces the permission mode of the thread in `tool_call`.
- It sends `!` commands to the same target.
- It adds a short `workspace` prompt section.
- `LyricaOptions.folders()` gives the folders of the thread to Memory.

### `images.ts`

`createImageExtension` adds the one `image` tool (create, edit, upscale,
and clips).

- It saves results through `Workspace.imageFiles` at full size.
- It returns Pi image content that is fitted to 2,000 x 2,000 pixels
  (`fitImage`, from `look.ts`). This keeps stored threads small enough to
  load, and lyricad does not stall.
- Its parameters are one object with `action`, never a top-level union. LM
  Studio refuses a top-level union, and small models cannot read one.
- A failed call names the model or the recipe that it reached.
- The Images switch of the workspace and Plan mode gate the tool. See
  [docs/workspace.md](../docs/workspace.md#images).
- Exact layouts and diagrams use HTML/SVG and the offline Chromium command
  of the sandbox from that doc.
- Its image description and guidance stay short. Principle 8 counts each
  context token on each turn.

### `look.ts`

`createLookExtension` adds the `look` tool. The tool is on only while the
model of the thread has no vision.

- The Look at images model gets the images (or the stills of a clip) and
  the question of the agent. Then it answers in words.
- The guard in `vision.ts` tells a model without vision to call the tool,
  and not to describe an image that it cannot see.

### `models.ts`

`modelRuntimeFor(models, call)` builds the Pi `ModelRuntime` for a thread
from the router. `piModelFor` resolves a task to a Pi model. See
[docs/models.md](../docs/models.md).

- Claude Console streams through the native Anthropic adapter of Pi with
  the keyed transport of core. It does not go through the Claude Code
  bridge of the Claude plan.
- The streams of local servers and model hosts go through
  `inline-thinking.ts` and `tool-stream.ts`. `tool-stream.ts` sends the
  parameters of each tool as an object, and stops a reply with more than 32
  tool calls.

### `session.ts`

`openThreadSession` hosts one thread in process. The session has:

- the stored entries of the thread
- the given extensions
- the built-in tools of Pi set to off
- the runtime and the chat model of the router
- entries that are recorded as turns end

A hosted turn keeps its first attempt provisional until the runtime gives
the request to the provider. Thus a model route that was replaced leaves no
stored entries and no call.

### `delegate/`

`new Delegation({ users, memory, models, workspace, cwd })`, one for each
process, runs subagents and emits their events.
`createDelegateExtension(thread, delegation)` registers `delegate` for a
thread. See [docs/delegation.md](../docs/delegation.md).

### The `/sleep` command

The one command is `/sleep`. It is registered when the host passes `sleep`
(the bench does).

## Running it: `bin/lyrica`

In a checkout, the command is `bin/lyrica`. On a machine that was set up
with install.sh, it is `lyrica`, which runs as the `lyrica` user with the
state folder of the harness.

```sh
bin/lyrica admin setup-code            # first run: the setup page's code, addresses and fingerprint
bin/lyrica admin init                  # self.db passphrase, first administrator
bin/lyrica admin passphrase | wipe     # lyricad stopped
bin/lyrica admin user add <login> [--admin]
bin/lyrica admin user list | set-admin <login> on|off | passwd <login> | profile <login> | remove <login>
bin/lyrica dev --init <dir>            # development runtime with test administrator "tester"
bin/lyrica dev --runtime <dir> --user <login> [--private | --local-only] [--debug-prompt]
bin/lyrica admin grants add|remove --user <login> --pool general|private <path>
bin/lyrica admin grants list --user <login>
bin/lyrica admin ssh add --user <login> <name> <account>@<host>[:<port>] [--root <path>] [--pool general|private] [--limit ask|acceptEdits|auto]
bin/lyrica admin ssh list|remove --user <login> [<name>]    # every machine, Proxmox ones too
bin/lyrica admin proxmox add --user <login> <name> https://<host>[:<port>] [--pool general|private] [--limit ask|acceptEdits|auto]
bin/lyrica admin net show --user <login>
bin/lyrica admin net set --user <login> --pool general|private internet|services|uploads|pagereader|mullvad on|off
bin/lyrica admin net hosts add|remove --user <login> --pool general|private <host>
bin/lyrica admin models endpoints add <name> cloud|local <base-url> [--shared | --user <login>]
bin/lyrica admin models endpoints list|remove|probe [<name>] [--shared | --user <login>]
bin/lyrica admin models endpoints model <name> <model-id> [--context <tokens>] [--tools] [--shared | --user <login>]
bin/lyrica admin models preset list|show|use|set|save|add|rename|remove … --user <login>
bin/lyrica serve [--port <port>]       # lyricad (default 7340)
bin/lyrica version [--json]
bin/lyrica smoke-test <empty dir> [--port <port>]
```

**General rules.**

- `serve` and the admin commands use `--runtime <dir>`. Without it, they
  use `LYRICA_HOME`, and then `./runtime`.
- Passwords and passphrases are read only at a hidden terminal prompt.

**`dev`.** `dev` is a developer bench. It refuses a directory without the
`LYRICA_DEVELOPMENT_RUNTIME` marker that `dev --init` writes.

- Each run is a new thread in the development runtime (`bin/bench.ts`). It
  is general by default, private with `--private`, or local-only with
  `--local-only`.
- Its entries are recorded there. Thus `remember` and `recall` stay between
  bench sessions.
- It runs the TUI of Pi on a session from `openThreadSession`. The session
  has the model runtime of the router (never the own model config of Pi,
  `auth.json` or environment keys). It has no Pi session files, context
  files, skills, prompt templates, MCP or other extensions.
- At startup, it prints the model and the endpoint that were selected for
  each task.
- It loads the routed tools of Lyrica and `delegate`. It mounts the home
  workspace of the user. It grants each folder that the user can grant in
  that pool, read-write.

**`chat` and `mem`.** `chat` (a terminal thread) and `mem` (memory at the
prompt) talk to a lyricad in operation through its socket. They still ask
for the password of the user.
