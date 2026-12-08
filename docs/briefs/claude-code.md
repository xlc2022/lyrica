# Brief: Claude Code on the owner's Claude plan

**Status:** Merged as #186 (6b0e99a). Superseded on 2026-12-04 by
[claude-plan-model.md](claude-plan-model.md): Claude Code left the sandbox
and runs as the Claude plan chat model; what follows is history.

**Thread:** Subscription logins (Opus). The owner asked on 2026-10-12 for
Claude logins alongside API keys. Claude plan sign-in in other apps is
forbidden (docs/briefs/subscription-logins.md), so the same day they
approved this instead: the `claude` program in her sandbox, with its
permission prompts skipped and installed by default on NixOS. How it works
is in docs/workspace.md, "Claude Code"; this brief keeps the reasons and
what's left.

## Why

Anthropic's Claude Code legal page
(code.claude.com/docs/en/legal-and-compliance) forbids other apps from
offering Claude.ai sign-in, or collecting or relaying its tokens. It
allows a person to use the unmodified `claude` program with their own
plan. So Lyrica can't *speak* through the owner's Claude plan, but she can
hand Claude Code a coding job, the way she hands work to a subagent, and
the job runs on that plan. The owner notices it in the self-editing project
and in coding threads (principle 1). It is Anthropic's agent, not one of
ours (principle 3), and adds no model-facing tool (principle 8).

## Decisions

- **She decides when to use it**, from one prompt line, like a strong
  subagent: coding and repository jobs worth the plan, never conversation,
  and any job the person asks Claude for by name (a step whose model is
  Claude, Opus, Sonnet or Haiku runs there in its role; docs/delegation.md,
  "Claude Code").
- **The owner's own sign-in.** `claude setup-token` runs on their own
  computer, in Anthropic's flow; Lyrica only keeps the token it prints.
- **Off by default per thread**, never in a private or local-only thread.
- **No prompts of its own** (`bypassPermissions`), the owner's explicit
  choice: the sandbox is the fence, and her `bash` call already went
  through the thread's mode and approval card.
- **Installed by default.** On NixOS, nixpkgs' `claude-code` is unfree;
  it is allowed by itself in its own import, so no machine configuration
  changes. On Debian and Ubuntu, `install.sh` installs the version NixOS
  packages.
- **The token never enters the sandbox** (the credential audit of
  2026-10-12 and PR review): everything in a run shares one user and its
  namespaces, so no process there can hold a secret the others can't
  read, and a prompt injection could run `env`. Each run reaches
  Anthropic through its own relay in `lyricad` with a random capability,
  so the worst an injected command can do is spend the plan during that
  run, which skipping prompts allows anyway. Claude Code honours
  `ANTHROPIC_BASE_URL` with a plan token (checked with 2.1.296).
- **Its notes stay encrypted:** `CLAUDE_CONFIG_DIR` is in the thread's
  folder of the encrypted home workspace.

## Built

- Settings → Claude Code and Codex (token, Remove, Not installed) and the thread
  drawer's Claude Code switch.
- `thread_workspaces.claude_code`, user step 4 (dropped by user step 30, 2026-12-07); the token in `settings`.
- `Workspace.claudeCodeFor` / `claudeFor`: a run gets Claude Code only in
  a general thread that isn't local-only along its chain, with the switch
  on, a token saved and `api.anthropic.com` reachable.
- The per-run relay (now part of `core/src/workspace/relay.ts`).
- The `claude` wrapper (`core/src/workspace/claude.sh`) and the prompt line.
- Tests: `core/test/claude-code.test.ts` (who gets Claude Code; the
  relay; the wrapper), `daemon/test/claude-code.test.ts` (routes, local-only),
  a run's environment holding no token in `core/test/sandbox.test.ts`, the prompt line in
  `extension/test/workspace.test.ts`.

## Budgets

No model-facing tool. One schema step that only adds. About 150 lines of
code and two UI rows.

## Risks

- The plan's limits are shared with the owner's Claude app, and Anthropic
  says they assume "ordinary, individual usage". Heavy automated use could
  hit them or draw attention, and Anthropic can change its rules.
- What Claude Code reads goes to Anthropic under the owner's account
  settings.

## Open

- After deploy: a real run on the owner's plan, from a general thread and
  from a thread in the self-editing project.
- A long `claude -p` job holds her `bash` call until it ends; whether jobs
  need a time limit or to run in the background is for use to show.
