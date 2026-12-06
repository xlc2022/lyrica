# Brief: Claude on the user's plan as a chat model

**Status:** Merged: the backend as #1315 (189a7285) and the UI, from the
approved Models mockup (v44), as #1316 (156b6bcd). Still to do, a release
later: dropping `thread_workspaces.claude_code` (the contract step). Approved to build by the owner,
2026-12-04, after the spike and a clean Usage page. Antigravity is a
separate piece of work. Facts checked 2026-12-03 against the sources at
the end.

**Read first:** AGENTS.md, PRINCIPLES.md (1, 2, 3, 8),
[claude-code.md](claude-code.md), [claude-delegate.md](claude-delegate.md),
docs/models.md ("The Pi runtime", "Subscription plans"), docs/workspace.md
("Claude Code"), docs/delegation.md ("Claude Code"), docs/contracts.md
(`before_agent_start`, "The top stays as the model has it").

## The question

Today Claude Code is reached only through Lyrica's `claude` delegate role.
She rewrites the ask into `BRIEF.md`, runs `claude -p` in her sandbox, and
reads back `REPORT.md`. The person never talks to Claude, each job starts a
cold session, and lyricad holds the user's `setup-token` and swaps it into
each request at the relay (`core/src/workspace/relay.ts`). Anthropic's
legal page now says apps "may not collect, store, or intermediate Claude.ai
credentials or session tokens".

Can Claude on the user's plan instead be one more chat model in her picker,
with Claude Code holding its own sign-in, the credential never visible to a
thread, and the prompt cache kept warm?

## The approach: Claude Code as a Pi provider

The pi extension [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge)
(v0.13.2, 2026-11-30) already does this for Pi. Lyrica would do the same as
a plan endpoint (`api: "claude"`), registered in `modelRuntimeFor` like the
ChatGPT, Codex and Grok plans (`extension/src/plans.ts`), not as a Pi
extension, since her runtime is sealed.

- **Claude Code only answers.** Each call runs the unmodified `claude` binary
  through the Agent SDK's `query()` with `tools: []`, so it has none of its
  own tools, `strictMcpConfig`, no settings sources, hooks, plugins or
  skills, and no auto-compaction.
- **Her tools stay hers.** They are offered to Claude Code through an
  in-process MCP server. A tool call ends the Pi request like any model's,
  Pi runs the tool in her sandbox through her mode and approval cards, and
  the next request releases the parked query with the result.
- **The credential never enters a thread.** The `claude` process is a
  child of lyricad, outside every sandbox. Its `CLAUDE_CONFIG_DIR` is a
  folder of the user's encrypted home workspace that no thread's sandbox
  mounts. It signs in with Anthropic's own flow (`claude auth login`), and
  lyricad never reads, stores or relays the token.
- **One plan per user.** Each user's calls use only their own config
  folder. Nobody else's turns ever run on it, which is what both Anthropic's
  and Google's terms ask.

## Keeping the cache

The bridge resumes Claude Code's own session while Pi's history has only
grown, and imports the history into a fresh session when it changed
(model, system prompt, working folder, an edit far back). Her prompt is
already built for this: the top stays as the model has it, and recall, the
time and topic updates go into the transcript as `lyrica-turn` and
`lyrica-top` messages. Expected misses: a persona or tool change, a model
switch, a compaction, a Claude Code update. Usage comes from each answer's
`cache_read_input_tokens` and shows in the Tokens popover's **Cached** column.

## The plain prompt option

The owner's idea (2026-12-04): an option to send no system prompt of hers
with this model. Claude Code then gets only its own prompt, and her tools
reach it only through their MCP descriptions. The per-turn `lyrica-turn`
message is reduced to the time. It costs her persona, pinned messages and
automatic recall in those threads (she can still call `recall`), and buys
a request that looks like Claude Code with an MCP server, plus a prefix
shared by every thread, so a new thread can start from a warm cache.

Its home is a setting on the Claude plan endpoint in Models, not the thread
drawer, since it belongs to the model. It needs a row in docs/ux.md and the
owner's approval of the UI before it is built.

## The hard rules

- It is a cloud model: private threads and anything local-only along the
  chain refuse it, through the same check as every cloud endpoint
  (`isRestricted`). Nothing new is needed.
- Private memory never reaches it, as for any cloud model.
- Claude Code's session files and the bridge's pointers hold the
  conversation in plain text, so both live in the encrypted home workspace.
  While the home isn't mounted the model is unavailable, as Claude Code is
  today.
- The usage-limit wait (docs/models.md, "Subscription plans") applies: a
  limited plan waits for its reset, never falls back on its own.

## What it replaces

If the spike holds: the `claude` delegate role and its `BRIEF.md`/`REPORT.md`
(`extension/src/delegate/claude.ts`), the relay's Anthropic path, the
pasted `setup-token`, the thread drawer's Claude Code switch, and the
"Claude in words means Claude Code" routing (`meansClaude`), since a step
that asks for Claude simply uses this model. Her bash keeps no `claude`
command. Removing these is part of the build, not a follow-up.

## The spike

Runs on lunasa with the owner's plan (the owner said yes to spending plan
usage on it). Pi 1.6.0, pi-claude-bridge 0.13.2 and the installed Claude
Code, in a scratch folder, with a throwaway `CLAUDE_CONFIG_DIR`, not inside
Lyrica. The script and its README are in the project's files under
`claude-plan-spike/`.

1. A 12-turn conversation with a bash tool, run as one `pi --mode json`
   process per turn with `--continue`, so every turn also tests resuming
   after a restart. Once with a Lyrica-sized appended prompt, once plain.
2. Record per request: input, cache read, cache write, output.
3. Watch for the "extra usage" or third-party billing message, and check the
   plan's usage page before and after.

Done looks like: cache reads cover at least 80% of input from the third
turn on in both runs, and no billing notice. Either failing is a reason to
stop and report.

## Spike results (2026-12-04, lunasa)

Claude Code 2.1.310 on the machine, pi 1.6.0, pi-claude-bridge 0.13.2,
`claude-bridge/claude-sonnet-5-5` (every answer named that model), the
owner's plan signed in with `claude auth login` into a scratch folder,
deleted afterwards. Both 12-turn runs finished with no errors, and every
tool call ran through Pi.

| Run | Turn 1 cache write | Cache read by turn 12 | Cached share from turn 3 |
| --- | --- | --- | --- |
| Persona (repo SOUL.md and STYLE.md appended) | 5,589 | 7,489 | 98.5% |
| Plain (Claude Code's own prompt only) | 2,025, with 1,198 already cached | 5,039 | 97.7% |

- The cache held across a process restart on every turn, since each turn
  was its own `pi --continue` process.
- The plain run read 1,198 tokens from cache on its first request: the
  shared prefix across threads that the plain prompt option predicts.
- No billing or third-party words in any event or on stderr. Whether the
  plan's Usage page shows any extra-usage charge is left to the owner.
- Limits: a short conversation (under 8k tokens), Sonnet only, two tools,
  and a stand-in for her prompt rather than her real one.

## Open questions

1. Signing in on the server: the operator runs `claude auth login` with the
   user's `CLAUDE_CONFIG_DIR`, or Settings shows the CLI's own sign-in URL
   and passes the code back to it. The second is friendlier; whether it is
   still "Anthropic's own flow" needs a look.
2. Depend on the bridge pinned, or fork it: it refuses a per-request
   `CLAUDE_CONFIG_DIR`, and Lyrica needs one folder per user.
3. The bridge writes Claude Code's private session format and has broken on
   several Claude Code updates. Claude Code and the bridge would be pinned
   together and updated only together.

## Risks

- Anthropic reserves plan sign-in for "ordinary use of Claude Code" and
  tells Agent SDK developers to use API keys, while allowing a person to
  use the unmodified binary with their own plan. The bridge's author reads
  this as allowed. Anthropic runs a third-party billing check on prompts,
  so a persona prompt may be billed as extra usage or refused. The plain
  prompt option lowers this; nothing removes it.
- Plan limits are shared with the user's own Claude apps.

## Sources

- [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- [Claude Code prompt caching](https://code.claude.com/docs/en/prompt-caching)
- [Claude Code authentication](https://code.claude.com/docs/en/authentication)
- [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge), its README, CHANGELOG and `src/`
- [pi-claude-code](https://github.com/earendil-works/pi-claude-code), the
  alternative that rewrites requests on the wire (not chosen)

## Build plan

Measured 2026-12-04 against pi-claude-bridge 0.13.2 (`src/`, 5,036 lines)
and Claude Code 2.1.336.

**The bridge can't be used as-is**, so it is forked into
`extension/src/claude-plan/` (MIT; keep its licence header), pinned to
0.13.2 and its `@anthropic-ai/claude-agent-sdk` 0.3.321:

- It reads `process.env.CLAUDE_CONFIG_DIR` and Pi's `getAgentDir()` in about
  ten places (`cc-child.ts`, `session-store.ts`, `cache-trace.ts`,
  `index.ts`). lyricad serves several users in one process, so both become
  a per-user folder passed in: `claude-plan/config` and
  `claude-plan/sessions` in the user's encrypted home workspace.
- It writes plaintext logs: `debug.ts`, the diag log in `log-paths.ts`,
  `cache-trace.ts` and the stream recorder in `index.ts`. All are removed,
  not turned off (no plaintext memory).
- It registers itself as a Pi extension (`pi.registerProvider`,
  `pi.getAllTools`, eight `pi.on` hooks). Lyrica's runtime is sealed, so the
  fork exposes a provider factory that `modelRuntimeFor` registers for an
  endpoint of `api: "claude"`, next to `planProvider`, and takes the
  session's tools from the thread session instead of `getAllTools`.
- Its children run with Claude Code's own tools off (`tools: []`),
  `strictMcpConfig`, no setting sources, `persistSession` only into the
  user's folder, and an environment holding no Anthropic key, base URL or
  token.

**Sign-in** (`claude auth login --claudeai`, checked 2.1.336): with stdin
not a terminal it prints "If the browser didn't open, visit:" and a
`https://claude.ai/oauth/authorize?…` URL, then "Paste code here if
prompted >" and reads the code from stdin. lyricad runs it with the user's
`CLAUDE_CONFIG_DIR`, shows the URL, writes the code the user pastes to its
stdin, and waits for it to exit. It never reads the credential file. Sign
out runs `claude auth logout` the same way.

**The endpoint:** `api: "claude"` joins `isPlan` (always cloud, always the
user's own, no key in `user.db`; signed in when Claude Code's
`claude auth status` says so). Its models are Claude Code's aliases
(`sonnet`, `opus`, `haiku`) and the bridge's model list. The plan's usage
limit goes through `reportPlanLimit` like the other plans. The plain prompt
option is an endpoint setting read in `before_agent_start`: on, she sets no
`customPrompt` or sections, and `lyrica-turn` carries only the time.

**Removed in the same PR:** the `claude` delegate role
(`extension/src/delegate/claude.ts`, its branches in `runs.ts`, `roles.ts`,
`tool.ts`), `meansClaude` routing (a step naming Claude picks the Claude
plan model if the thread has it), the relay's Anthropic path and
`onClaudeCodeUsage`, the `claude` wrapper and its mount, `CLAUDE_CODE_LINE`,
`Workspace.claudeCodeFor`/`claudeFor`, the `claude_code.token` setting and
its routes, and the drawer switch. `thread_workspaces.claude_code` stops
being read now and is dropped a release later (migrations expand, then
contract). Claude Code stays installed: the provider runs it.

**Docs in the same PR:** docs/models.md (Subscription plans: Claude is now
offered), docs/workspace.md (Claude Code section goes), docs/delegation.md
(Claude Code section goes), docs/contracts.md, DESIGN.md where it says
Claude plans aren't offered, docs/ux.md (from the UI thread),
docs/briefs/claude-code.md and claude-delegate.md (superseded),
docs/briefs/lyrica-project.md if her instructions mention the `claude`
role, and the operator guides (sign-in moves from `setup-token` to Models).

**Tests:** the provider never passes an Anthropic key, base URL or token to
its child, and nothing it writes lands outside the user's folder; a
private or local-only thread can't use it; sign-in passes the code to the
CLI and stores nothing; a step naming Claude uses the plan model.

**Order:** backend and removals first (one PR, PR review: it touches the
agent loop, the cloud boundary and a migration), then the UI from the
Fable thread's approved mockup (UI review).

## Handoff

Done: research, the spike, the go-ahead, and the backend PR: the bridge
forked into `extension/src/claude-plan/` (per-user folders, no plaintext
logs), the `api: "claude"` plan with sign-in shown in place, Sign out for
every plan, Plain prompt, the removals listed above (user step 29 drops
the saved token), the docs, and the tests above
(`extension/test/claude-plan.test.ts`, `daemon/test/claude-plan.test.ts`).
On NixOS the module runs nixpkgs' `claude-code` (`claudeCodePackage`), not
the SDK's bundled copy, so its version can differ from the one the SDK was
built against.

The UI (Models' Claude plan kind, sign-in, Plain prompt, Sign out) merged
as #1316. Next: a release later, dropping
`thread_workspaces.claude_code` (the contract step).
