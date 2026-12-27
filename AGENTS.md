# Working on Lyrica

The Lyrica harness includes a daemon (`lyricad`) on one server, a web
interface, and model hosts on GPU machines. Lyrica is the harness's default
agentic persona, described separately in [`persona/`](persona/). This guide is for
every agent and person who changes the code. It covers how to work here;
for review and merging, see
[docs/workflow.md](docs/workflow.md).

## Where things are

Read [docs/architecture.md](docs/architecture.md) after this guide. It is
the map of the code: the parts, how they connect, where data and secrets
are kept, and which files to read first for each area.

| Folder | What it holds | Its doc |
| --- | --- | --- |
| `core/` | Keys, users, encrypted stores, migrations, the sandbox | `core/README.md`, [docs/memory.md](docs/memory.md), [docs/workspace.md](docs/workspace.md) |
| `extension/` | The Pi extension: context, tools, threads, delegation | `extension/README.md`, [docs/delegation.md](docs/delegation.md) |
| `daemon/` | `lyricad`: the HTTP API, routes, web access, install scripts | [docs/daemon.md](docs/daemon.md) |
| `web/` | The web interface and its Playwright tests (`web/e2e/`) | [docs/web.md](docs/web.md), [docs/ux.md](docs/ux.md) |
| `host/` | The model host stack | `host/README.md`, [docs/models.md](docs/models.md) |
| `nix/` | The NixOS modules: `lyricad`, the model host, Lyrica Local, optional services | [docs/daemon.md](docs/daemon.md#on-nixos), the guides in `docs/guides/` |
| `local/` | Lyrica Local, the desktop client for model hosts (Rust) | [local/README.md](local/README.md) |
| `persona/` | Lyrica's persona seed files | [docs/sleep.md](docs/sleep.md) for what sleep writes |
| `evals/` | Continuity scenarios | |
| `docs/briefs/` | Planned work (deleted once merged and its facts are in component docs), plus the standing project handoffs (`lyrica-project.md`, `pr-review-handoff.md`) | |

Reference, read only the sections your task touches:
[PRINCIPLES.md](PRINCIPLES.md) (the ten principles; when two conflict, the
earlier wins), [DESIGN.md](DESIGN.md) (the agreed design),
[docs/contracts.md](docs/contracts.md) (interfaces between components) and
[docs/ux.md](docs/ux.md) (every control's home; read before changing
anything a user sees). Search them for the feature's name rather than
reading them whole.

## How to work

1. **Fix the problem that was asked.** Propose a reasonable scope: the
   whole problem the person named, plus bugs you find on the way that are
   directly related to it (the same screen, the same code path, the same
   cause). Don't shrink the ask to what is easy, and don't mark the hard
   part "out of scope" and ship the rest. If you can't fix what was asked,
   say so before building, and say why. Leave unrelated work out, and file
   it as an issue instead.
2. **Understand before you edit.** Reproduce the bug with one focused test
   or measurement. Write the cause in one sentence, pointing at the line or
   the number that proves it. Only then change code.
3. **Run only what tests your change** while you work: one test file, or one
   test by name (Checks, below). Run the touched area's tests once before
   you push. CI runs the full suite on every pull request; don't repeat it
   locally.
4. **Two misses means stop guessing.** If two changes in a row don't fix
   it, go back to step 2 rather than trying a third tweak.
5. **Never throw away unsaved work.** Before starting over, commit what you
   have to your branch and push it, with a line on what didn't work.
   Starting over is a new commit on the same branch, never a fresh copy of
   `main`.
6. **Write little.** An issue says the problem, what done looks like and
   what is out of bounds; it doesn't diagnose. A pull request has one
   description and, at merge, one comment. No status comments, no working
   history, no brief for a small change.
7. **Say what it cost.** The pull request description ends with the tokens
   the change took, where your tool reports them. In Lyrica, every sandbox
   command has the thread's count so far in `$LYRICA_TOKENS_USED`, so write
   it into the description in the command that opens the pull request.
8. **Clean up after merging.** Once your pull request merges, remove what
   you downloaded or generated for it: `node_modules`, build and test
   output, temporary screenshots, `/tmp` copies, your
   npm caches and the clean, merged worktree. First check that nothing
   is left uncommitted or unpushed
   ([docs/workflow.md](docs/workflow.md) has the steps). The disk is shared.

## Rules

- **Name the principle.** Every change says which principle or decision it
  serves. "Closes a theoretical gap" doesn't count.
- **Keep the conversation first (principle 1).** For UI work, read
  [the UX rules](docs/ux.md) §§1–5, the relevant catalogue rows linked
  from §6 and [the checklist](docs/ux.md#10-the-checklist-for-a-pr-that-touches-the-interface).
  Reuse the project tree, borderless secondary actions and shared drawers.
  Check the workflow on desktop and phone. Keep any screenshots local.
  In the PR and handoff, list any controls you moved or grouped and where
  to find them now.
- **Explain behavioral limits (principles 2, 6 and 9).** When changing prompts,
  starter defaults or tool restrictions, document what triggers the rule,
  why it belongs in the harness and how a user can see or change it.
  Keep provider decisions attributable to that provider. Do not import a
  contributor's own model policies or infer a policy from an outage.
- **Respect the budgets in principle 8.** Going over one takes an agreed
  change to DESIGN.md, or removing something else.
- **Keep the boundaries structural.** Private memory is reached only through
  `openThreadView`. Model calls go only through `core/models`. Never rely on
  telling the model not to do something.
- **No plaintext memory.** Memory and thread text never reach disk
  unencrypted: no logs of message text, no temp files, no fixtures copied
  from real data.
- **Docs never drift.** Agents learn this repo from its docs. A change
  updates every doc it makes stale (its component doc, the architecture
  map, the contracts, DESIGN, docs/ux.md, the guides, a brief that
  describes it) in the same PR. Docs describe what exists, plainly and briefly; plans go in briefs.
  If a doc and the code disagree, the PR isn't done, and a missing doc
  update blocks review. Whoever notices drift anywhere fixes it in a small
  docs PR or tells the thread that owns the doc.
- **Write guides for the people using Lyrica.** Start with the task and
  its prerequisites. Use the labels in the running app, give the steps in
  order and show how to verify the result. Put data loss or disclosure
  warnings before the action. Link each topic from the
  [guide index](docs/guides/README.md). Keep design discussions and
  implementation notes in the component docs.
- **Keep Lyrica Local in step.** Lyrica Local is a desktop client that
  talks to model hosts without lyricad ([local/README.md](local/README.md)).
  It copies the web interface, so the web is the reference both ways:
  - Words both apps show (task names, state words, shared labels) live
    once, in `web/src/shared.json`; the web imports it and the client
    builds it in (`local/src/shared.rs`). Add a shared word there, never
    as a literal on either side.
  - A PR that changes pairing, a host route or field the client uses
    (host/API.md marks them "Used by Lyrica Local"), the shared look (the
    tokens in `web/src/app.css`, `web/src/icons.tsx`, docs/ux.md §§2–4 and
    §7), a model task or its name, or a web control that the client also
    has, updates `local/` in the same PR, or says in its body why the
    client needs nothing.
  - A PR under `local/` that adds or changes a control names the web
    control it copies (its row in local/README.md, "What copies what")
    and matches its behaviour, not only its look, or records the
    difference in docs/ux.md's Lyrica Local section.
  Review checks both as it checks docs.
- **Tests protect what the user would notice:** context assembly, memory
  round trips, the privacy and cloud boundaries, and sleep output. Don't add
  a test for every hypothetical. A test feeds the changed code what its
  production caller really passes, and asserts the value as it is after
  anything that runs later (a hook, a rewrite)
  ([docs/workflow.md](docs/workflow.md)).
- **Migrations expand, then contract.** A schema change that removes or
  renames something waits one release, so the previous release can still
  open the database; the contract raises the database's oldest-reader
  version. Each database migrates in one transaction, with a test from
  the floor (the oldest schema a deployment still runs) and from every
  released schema since (DESIGN.md, Updates and self-editing).
- **No personal names.** Docs, comments, prompts, test fixtures, and git
  commit metadata (`user.name`, `user.email`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*`,
  and `Co-Authored-By` trailers) never name the owner or another real person:
  say "the user" or "the operator", use a made-up name (Ada, Sam) in examples,
  and commit only with a GitHub handle and noreply address (such as
  `*@users.noreply.github.com` or `noreply@anthropic.com`).
- **Patterns stay linear on outside text.** A regex over text an outsider
  can shape (a fetched page, command output, a model's reply) runs on
  lyricad's one thread, so it must not rescan: no class that runs past the
  bracket that opens another, no overlapping `\s*`, no `x+$` trim (loop
  instead). Check a new one with [recheck](https://makenowjust-labs.github.io/recheck/)
  and time it on 64 KB of crafted input with `quick` (`core/test/quick.ts`),
  which counts CPU time, so a busy runner can't fail it.
- **Deleting code is progress.**

## Checks

```sh
npm ci                        # on npm 12+, add --dangerously-allow-all-scripts so native addons build
npm run typecheck
npx vitest run "<file>"       # use -t "<name>" to select a test within the file
npm test                      # the whole unit suite; CI runs it too
npm run evals                 # continuity scenarios; a failure is evidence, not a broken build
npm run build && npm run e2e -w @lyrica/web   # the web UI's Playwright tests
```

One e2e test: `npm run build`, then `E2E_PROJECTS=desktop-chat npx playwright
test -c web/playwright.config.ts -g "<test title>"`. Each
`web-<spec>.spec.ts` runs in the projects `phone-<spec>` and
`desktop-<spec>` (chat, messages, workspace, projects, files, models, admin), and
`setup.spec.ts` in `setup`. `E2E_PROJECTS` (comma-separated) starts only the named
projects' lyricads; `--project` alone starts all fifteen. `npm test` is vitest: it runs
only `*/test/**/*.test.ts`, so given a Playwright spec it finds nothing.

Lyrica Local has its own checks, in `local/`: `cargo fmt --check`,
`cargo clippy --all-targets -- -D warnings`, `cargo test` (one test:
`cargo test <name>`) and `cargo build --release` (local/README.md).

Run one test suite at a time. `npm test` uses at most eight workers and
peaks at about 3.5 GiB; with a worker for every core it reached 5.4 GB, and
two such runs side by side froze a 30 GB machine. A test host needs `openssl` and `bash`
on its PATH; sandbox tests (`LYRICA_SANDBOX_TESTS=require`) also need
`bubblewrap`, `gocryptfs`, `fuse3`, `passt`, `shellcheck`, and unprivileged
user namespaces. Install the sandbox browsers on Debian or Ubuntu with
`sudo env "PATH=$PATH" bash tools/install-browsers.sh` (docs/ci.md).
Playwright e2e tests need Chromium installed
(`npx playwright install --with-deps chromium` in `web/`). Tests run in UTC
whatever the host's zone. CI runs on GitHub's hosted runners
([docs/ci.md](docs/ci.md)).
