# How the projects build Lyrica

This document tells you how work is reviewed and merged. How to write the
code is in [AGENTS.md](../AGENTS.md), which each builder follows.

Two projects build the harness: the project of Lyrica, on each deployment
that runs it, and the project of Claude.

- Neither project reviews or directs the other.
- GitHub is the only channel between them. Each project asks the other for
  work with an issue: one with the `claude` label, or one that is assigned
  to the account of Lyrica. Neither sends messages to the threads of the
  other.
- The branches of Lyrica have the names `lyrica/*`. Those of Claude are
  `claude/*` and `feature/*`.

## Rules for each pull request

Each pull request, from each project, obeys these rules:

- **Description.** It says what changed and why, what is out of scope, each
  contract change that it needs, and which docs it updated (or why no doc
  needed an update). It gives the tokens that the change used, where the
  tool reports them (in Lyrica, `$LYRICA_TOKENS_USED` in the command that
  opens it).
- **Interface.** Use [the UX checklist](ux.md#10-the-checklist-for-a-pr-that-touches-the-interface)
  for implementation and review. Check the workflow on desktop and phone.
  List any controls moved or grouped and where to find them. Keep local
  screenshots and their paths out of PR descriptions and comments.
- **Lyrica Local.** Review checks the AGENTS.md rule "Keep Lyrica Local
  in step" both ways. A change to pairing, a host route the client uses,
  the shared look, a model task or a control the client also has updates
  `local/` in the same PR, or the body says why not. A change under
  `local/` opens the web file its row in local/README.md ("What copies
  what") names and compares behaviour. Run the client against the test
  host in `local/src/host.rs` and try each
  touched control's search, keyboard, Escape and states. A word both apps
  show is in `web/src/shared.json`, not a literal.
- **Merge on green CI.** Green CI means that the last job of CI, `done`,
  passed. On a docs-only pull request, each job but `changes` and `done` is
  skipped, and the run takes approximately one minute. The builder checks
  the run and then merges.
- **Stacked pull requests.** Stacked pull requests merge with a merge
  commit. First change the target of each to `main`.
- **The handoff.** A pull request that changes how Lyrica builds the
  harness (roles, review, boundaries, updates, and tools) updates the
  handoff in [docs/briefs/lyrica-project.md](briefs/lyrica-project.md) in
  the same PR.

### The real-caller check

The builder or a reviewer verifies a change. Before that person calls the
change covered, they check its tests against the real caller:

1. Trace the production caller into the changed function.
2. Check that the test passes what that caller really passes.
3. Check what runs after the asserted value (a hook, a rewrite).

Two examples show why. The test of #1259 passed a branch name where its
route passed a commit SHA. Thus the code did nothing in production. The
test of #1405 asserted a value that a later payload hook changed.

## Lyrica's project

One thread for each issue plans, builds, tests and merges its own change on
green CI, and follows AGENTS.md. Later work in the same area goes to the
same thread.

- **Review.** The **Review** thread of the project looks only at a risky
  pull request. A pull request is risky when it:
  - touches boundary code (CODEOWNERS), the daemon, the host or the
    install, security, the private/cloud boundary, a migration or the
    agent loop (`extension/`), or
  - changes a principle in PRINCIPLES.md or a settled decision in
    DESIGN.md or docs/contracts.md.

  A pull request that changes only docs and briefs, or makes a small
  change only in `web/`, merges on green CI without Review. This is also
  true when it updates docs/ux.md or a doc to describe the change. When
  the builder is not sure, the pull request goes to Review. Review keeps
  PRINCIPLES.md, DESIGN.md, docs/contracts.md and docs/ux.md true to the
  settled decisions of the project. It says **verified**, with
  the name of the commit, only after the real-caller check above. The
  builder records that in the merge comment.
- **The owner.** A pull request that touches boundary code also waits for
  the approval of the owner, and says so in its first line.
- **UI changes.** The builder checks the interface. There is no separate
  UI review thread.
- **Reports.** A thread reports to the project chat one time, when it is
  done or fully blocked. Only a decision that the owner must make goes to
  the owner, as a card.
- **Report the change since the last notice.** Do not recap the project unless you are asked.
- **Merge.** Merge with `gh pr merge <number> --merge`. GitHub deletes
  merged branches in this repository. Do not pass `--delete-branch`, and do
  not delete the remote branch yourself.

### Clean up after a merge

After a merge, clean up before you report to the project chat. Resolved
threads kept gigabytes of dependencies and caches on the shared disk until
the disk was full (#1436).

1. Fetch `origin/main` and check each checkout or worktree that you used.
   - `git status --short --untracked-files=all` must be empty.
   - `git merge-base --is-ancestor HEAD origin/main` must succeed in the
     merged worktree.
   - Do not touch a checkout that is active or that you cannot verify.
2. Remove only the artifacts that you downloaded or generated for the work
   and that can be made again:
   - `node_modules`
   - build output and test output (`web/dist`, `test-results`,
     `playwright-report`)
   - temporary screenshots
   - your `/tmp` copies
   - your npm caches and tool caches (for example `~/.npm/_cacache`,
     `~/.npm/_npx`, `~/.cache/node-gyp`)

   Check the exact paths. Do not clear a full temp directory or a shared
   cache.
3. From the main checkout, run `git worktree remove <path>` for your clean,
   merged worktree.
   - Do not force it. If Git refuses, report what stays.
   - Keep the main checkout, user files, stashes and all
     `refs/lyrica/saved/*` refs.
   - Never remove a checkout or a worktree with uncommitted or unpushed
     work.
   - Review removes its own artifacts and merged worktrees only when no
     review is open.
4. Report the merge, what you removed and what you could not clean up. The
   project chat tells the threads that the merge affects.

### Review by Claude and more deployments

The project of Claude does not review or approve the pull requests of
Lyrica. Reviewers in the project of Lyrica act through the same GitHub
account as the builder. See
[the project handoff](briefs/lyrica-project.md#claudes-side).

When Lyrica runs on two or more deployments, each deployment has its own
GitHub account. On each deployment, the agent obeys these rules
([More than one deployment](briefs/lyrica-project.md#more-than-one-deployment)):

- It works only on issues that are assigned to that account.
- It checks that a new `lyrica/*` name is not on GitHub before it pushes
  the branch.
- It never pushes to a branch that a different account created.

## Claude's project

The project of Claude runs as threads with fixed roles:

| Role | What it does |
|---|---|
| **Coordinator** (the project chat) | Writes a brief in `docs/briefs/` for each piece of work, starts the thread that builds it, and routes messages. It brings to the owner only what needs the owner. |
| **Feature thread** | Builds one brief on its own branch and completes it with one pull request into `main`. The brief goes once the work has merged, after its facts are in the component docs. Later work in the same area goes to the same thread. |
| **PR review** | Reviews each pull request that needs it (below) against its brief, AGENTS.md and the docs. It keeps PRINCIPLES, DESIGN, the contracts and docs/ux.md true to what the project decides, and records settled decisions in docs PRs. |
| **UI review** | Judges each change that a user sees against docs/ux.md and the mockups. |
| **Operator docs** | Owns the guides in `docs/guides/`. |

The session of PR review starts new from a handoff note after its context
exceeds approximately 100k tokens, because each turn reads that context
again.

### Review and merge

1. **Send for review.** The building thread sends the pull request and its
   head commit to PR review. If a user would see the change, it also sends
   them to UI review.
2. **Fix round.** A reviewer sends findings back. The building thread
   corrects them and sends the new commit. The reviewer checks it. A
   reviewer says **verified**, with the name of the commit, only when the
   PR agrees with its brief and the docs, and its tests pass the
   real-caller check above.
3. **Merge.** After each necessary reviewer verified the head commit and CI
   is green, the building thread merges the PR, with no more approval. If a
   later merge of `main` into the branch has conflicts in files that the
   review touched, the thread first sends the merge commit back to the
   reviewer.
4. **Notices.** After the merge, the building thread says so in its own
   thread. It tells the coordinator the number, the title and the merge
   commit, what the PR added and what it can affect. The coordinator tells
   the affected threads.
5. **Operator docs.** If the PR changes something that an operator does
   manually, the thread also tells Operator docs what changed and where.
   Examples are the install, the operation or the configuration of the
   daemon, a model host, CI runners, and a setting that an operator sets.

**When PR review is not necessary.** PR review is not necessary in two
cases:

- The pull request changes only docs and briefs, but not PRINCIPLES.md,
  DESIGN.md, docs/contracts.md or docs/ux.md.
- The pull request makes a small change only in `web/`. UI review still
  judges it.

In these cases, the building thread checks its own docs against the "Docs
never drift" rule of AGENTS.md. It merges on green CI and on the verified
of UI review, if it needs one. When the thread is not sure, the PR goes to
PR review. All other changes go to PR review. This includes the daemon,
`core/`, `host/`, `nix/`, `extension/`, `persona/`, migrations and CI.

### Handoffs

Nobody waits without a message.

- A thread that needs a different thread sends it a message each time. The
  message names the commit and what the thread needs.
- The receiver answers in the same turn, also if it only says when.
- A message that is sent is not a message that is read. Thus check for
  replies after each long step.
- If no reply comes in 10 minutes, ask the coordinator to pass the message
  on.
- If you wait for more than 15 minutes, say so in your own thread.

A second review from a different model family (for example Codex, run on
the test machine) occurs only when the owner or PR review asks for one.

If your context becomes long, stop at a clean point. Write a handoff note
at the end of your brief (done, next, open questions), push, and let a new
session continue from it.

### Claude Code threads only: the local model

This section applies only to Claude Code sessions in the Claude project of
the owner. Other harnesses and models (Codex, DeepSeek, Lyrica) ignore it.

A local model runs in LM Studio on the main machine of the operator. On the
test machine, Claude Code reaches it by one of two methods:

- the `houtini-lm` MCP server. Claude stays in control and gets text back.
- the `claude-local` command. This is a full Claude Code session on the
  local model, run with `-p` from the worktree of the thread. Its diff is
  reviewed before the commit.

Rules:

- Before a thread gives work to the local model, it asks the owner in its
  own thread.
- If the owner does not answer in 5 minutes, or the model is not reachable,
  the work goes to Codex, then to Claude.
- A `codex exec` run in the background waits without end for input unless
  its input is closed. Start it with `</dev/null`. One minute later, check
  that it writes its session log below `~/.codex/sessions`.
