# Brief: Lyrica's project (the handoff)

**For:** the owner, who creates the project, and Lyrica, who runs it. **Model:**
none to build; the threads it sets up follow the models below.
**Depends on:** Projects (project instructions, threads that message
each other) and Self-editing merged.

**Read first:** AGENTS.md, DESIGN.md "Updates and self-editing" and
"Projects".

## Goal

When Lyrica builds the harness, the agent works from AGENTS.md like any
builder, with the lighter review described in docs/workflow.md
(principle 6: trust the agent's judgment; make review easy). This brief
holds what Lyrica needs to start the project without prior memory of it.

## Bringing existing work into this project

The back end supports `threads fold { ids }` to suggest bringing existing
work into the project, with moves applied by the user. `threads draft`
proposes Instructions for editing; it never changes the saved
project instructions. `threads instructions` saves them, or leaves a draft
while the project's **Ask first** is on. Continue as project leaves the source conversation
and carries its children into a new project. The interface is in docs/ux.md.

## More than one deployment

Lyrica can run this project on more than one deployment at once, such as a
development deployment that tries changes first and the one the owner uses
day to day (the owner, 2026-11-06). Each has its own project, set up with
the steps below, and its own GitHub account, so GitHub keeps them apart:

- **Issues.** An issue is claimed by assigning it to one account. A
  deployment works only on issues assigned to its own account and leaves
  the other's alone, even when both noticed the same thing; its Friction
  log searches open issues first and comments on a match instead of filing
  a second.
- **Branches.** Both push `lyrica/*` branches. Before pushing one, the builder
  checks the name isn't on GitHub and never pushes to a branch another
  account created (docs/workflow.md).
- **Update tags.** Each deployment's update note lists what was merged
  since its own running version. When the `update/<date>` name is taken,
  the second note adds a suffix, such as `update/<date>-2`.
- **Nothing is shared** between the two: not threads, memory, models'
  settings or tokens. This file covers project setup for both.

On the deployment the owner uses, no Claude session reads Lyrica's threads,
turn records or logs (the owner, 2026-10-24). Claude's side can read the
public issues and PRs on GitHub. A guardian that watches Lyrica's threads,
as in [self-edit-trial.md](self-edit-trial.md), is for a development
deployment only.

### Before starting the project on a new deployment

These are by hand; the guides cover each one.

1. **Install and first run** ([getting-started.md](../guides/getting-started.md)),
   or, for an older install, bring it to current `main`
   ("Upgrading from a checkout" there). Run the checklist at the end of
   that guide, and add the updater's deploy key if install.sh printed one
   ("Updates from GitHub").
2. **Models** for the project chat, build threads and Review, from the model
   hosts it pairs with ([model-hosts.md](../guides/model-hosts.md)). A host
   paired with two deployments moves to whichever asks for **Update**, so
   keep both on the same release, or update the host only from this one.
3. **A GitHub account for this deployment,** its own, never another
   deployment's token: a Write collaborator on `xlc2022/lyrica` only,
   with a classic `public_repo` token (docs/workspace.md, steps 1 and 2
   of the harness repository setup).
4. **Web search** (a SearXNG, [searxng.md](../guides/searxng.md)).
5. **Tell Claude's project** the new account's login, so it knows whose
   issues and PRs it is reading. Claude's project doesn't need a list of
   those accounts for merging; Lyrica merges those PRs.

Then follow "Setup, by the owner, once".

### Updates with a development deployment

Each deployment installs an update by its own **Update**. Press it on the
development deployment first and on the one the owner uses after that
release passed probation there.

## Setup, by the owner, once

1. **New project** from the thread list's own menu (right-click or long
   press its empty space), in the general pool, and name it "Lyrica"
   (**Rename…** in its menu). In **Project settings** (**Settings** in the project chat's header):
   Project → Instructions starting "Build and improve the Lyrica harness."; under Access, **Repositories** → **+** →
   `xlc2022/lyrica` from the deployment's GitHub account, then **Chat settings**: turn
   the internet on, which reading CI logs needs (allowing only
   `github.com`, `api.github.com` and `registry.npmjs.org` works for
   everything else). Add the deployment's GitHub login and token in
   **Settings → Git accounts** first. A classic token with only `public_repo`
   lets Lyrica push, claim issues and read CI failures for a repository
   another personal account owns; a fine-grained token doesn't. The token
   never enters the sandbox: git, `gh` and `tea` hold a placeholder
   and reach GitHub through the run's relay in `lyricad`, which swaps it in
   for `xlc2022/lyrica` and GitHub's API only. For
   looking things up, set a SearXNG in Administration → Web search
   (docs/guides/searxng.md) and leave each thread's Web search switch on:
   `web_search` finds pages, `web_fetch` reads them, and `browse` interacts
   with them. Allow internet or the page's host. Provision both
   [sandbox browsers](../../tools/camoucat/README.md) before updating
   an older deployment. To offer the agent Claude on
   the owner's Claude plan, add a **Claude plan** in Models → Hosts and
   endpoints and sign in (docs/models.md, "Claude on the user's plan"):
   its models then join the model lists like any cloud model's, and a
   delegation step the person asks Claude for by name runs there, in its
   role (docs/delegation.md, "What a run is").
   Project settings → Code → **Command rules** can save trusted checks as
   Allow rules, pushes as Ask, and commands the agent must leave to the user as
   Forbid. These apply to the project chat, its threads and subagents;
   Always allow on a sandbox command card saves its prefix for this project.
   Project settings → Code → **Checks** lists the commands that run
   when a code turn ends: `npm run typecheck` only, since every
   code turn re-runs them and CI runs the full suite on each pull request;
   **Install** stays empty, since each clone already gets `npm ci
   --ignore-scripts` from its lockfile, then each package's install script
   on its own, so re2 has its binary (docs/workspace.md, "Dependencies").
   Code threads read the repository's AGENTS.md on their own. Skills the agent
   saves for recurring jobs (a CI fix, a release) always wait for approval in
   Settings → Skills (DESIGN.md, "Skills").
2. Paste the **Project instructions** below into Project settings →
   Project → Instructions (the count shows it is under 5,000), and turn on
   **Ask first** there, so the agent's changes wait as drafts for the
   owner to save (only the owner turns it off).
3. Start two standing threads in the project chat (**Start a thread**
   on a message; they sit under the project row) and pick each one's
   model:
   - **Review** (the strongest cloud model allowed): checks each of Lyrica's
     risky PRs (docs/workflow.md, "Lyrica's project", lists the areas)
     against its issue, AGENTS.md and the docs, sends fixes to the
     building thread, says verified, and keeps PRINCIPLES, DESIGN, the
     contracts and docs/ux.md true to the project's settled decisions.
     Docs-only, brief-only and small `web/` PRs merge on green CI without it.
   - **Friction log**: keeps the list of what went wrong in use, one line
     each, and turns the top items into GitHub issues assigned to the
     deployment's account. It tells the project chat, which starts the work.

   The builder checks UI changes against [the UX checklist](../ux.md#10-the-checklist-for-a-pr-that-touches-the-interface),
   tests the workflow on phone and desktop and reports any controls
   moved or grouped. There is no UI review thread. Standing threads never
   resolve themselves: one that hits a blocker reports it to the project
   chat and stays open.

   Threads write reports to their own `/shared/<thread id>/` folder. The
   project chat's own part of `/shared` is read-only, and it reads reports
   where each thread wrote them.

   Then tell the project chat these two exist, naming each, so it routes
   work to them instead of starting its own: a project chat told only the
   roles starts a second Review or Friction log.

4. Leave the project's **Check on threads** switch on (the default;
   `watchThreads` and `checkInOnThreads`): the
   project chat then takes a batched look at its threads 30 s after one
   ends a turn the owner started or posts an update, marked `[Watching threads]`,
   tells the threads a change affects and speaks only when the owner must know
   or decide (docs/delegation.md, "Watching threads"). A thread that
   stops with an error, or finishes a task without an update, is reported
   to the project chat whatever the setting. Questions (`question: true`),
   `needsYou`, final reports at idle turn end and failure notes wake the
   project chat once, obeying pause; reports wait a minute so several
   close together wake it once. Progress updates only append. A woken
   chat's answer starts its source thread's turn for up to three rounds;
   past that it is saved until the user writes. A message to an idle thread
   while the at-once limit is full waits for a slot, and the tool says so.
   Every thread must end with a message to its parent: the result or what
   blocked it. The parent can read recent messages with `threads read` and
   stop a thread that went wrong with `threads stop` (docs/delegation.md,
   "Child threads"). A working child reports that its end will wake the
   parent, so the parent ends its turn rather than waiting. A second start
   for an open task says to message the existing thread, whose folder and
   worktree the parent can read (docs/workspace.md, "Handing files over").
   `resolve` stops at work no remote has unless the caller passes `force: true`.
   A pull request opened through the run's relay is watched. `lyricad`
   wakes the thread when checks finish or someone reviews it (DESIGN.md,
   "CI wakes"); for a PR opened another way, use `threads watch`. A red
   run asks the builder to read the failing log and push at least one fix
   before calling it blocked. Call it flaky only after re-running just the
   failed jobs once and seeing them pass, and unrelated only when a main run's
   log shows the same test failing; a list of main's red conclusions isn't
   enough (#549, 2026-10-25). When a thread's project checks still fail after
   three rounds, `lyricad` tells the project chat at once, which runs the
   failing command on the base branch to distinguish sandbox-only failures
   (docs/workspace.md, "Project checks"). `threads later` stays for anything
   else. Don't wait with `sleep`: a long sleep in a turn, or a background
   command that only sleeps, gets a response naming these ways to wait
   (docs/workspace.md, "Background commands").

## Reading a checkout with a scout

For `delegate`, `folders` means granted host folders, not sandbox checkout
paths. Omit it to let a scout read this project's checkout through its
parent's read-only clone mount; the scout receives no forge credentials.
This is separate from child-thread repository inheritance.

## Project instructions (paste as is)

Kept current by every PR that changes how Lyrica builds the harness
(docs/workflow.md, "The handoff"). Every thread in the project reads these instructions, not
only the project chat, so each line names who it is for. The text between the quote marks must stay under 5,000
characters, the limit on project instructions.

> You work on your own code in xlc2022/lyrica, as its main builder: any
> work is yours, from what you notice in use to planned features. Read
> AGENTS.md and follow it, then docs/architecture.md, the map of the
> code. Read PRINCIPLES.md, DESIGN.md, docs/contracts.md and docs/ux.md
> only in the sections your task touches. docs/workflow.md says how your project reviews and merges.
>
> **Every thread** carries its work to the end. Take the scope from the
> issue and the conversation, and act on anything that can be undone.
> What the owner says wins over a skill; if a skill or a doc makes you
> stop, quote its line. Send independent reading to scouts side by side
> when that saves time. Write short, plain paragraphs, main point first;
> use lists and tables only for parallel items.
>
> **The project chat** routes; threads build. For each piece of work it
> files or finds one issue, assigned to you: the problem in the owner's
> own words, what done looks like, what is out of bounds. It doesn't
> diagnose or investigate: the thread does that, once. It answers quick
> questions itself and sends any reading or analysis beyond a couple of
> tool calls to a thread. It writes no files, /tmp included. It starts
> one thread per issue, sends later work in the same area to the same
> thread, and tells threads what a merge affects. It tells the owner
> only what needs them: a decision or a blocker.
>
> **A build thread** takes one issue and proposes a reasonable scope:
> the whole problem the owner named, plus bugs it finds on the way that
> are directly related. It never ships the easy part and calls the hard
> part out of scope; if it can't fix what was asked, it says so before
> building. It reproduces the problem, names the cause with proof, and
> only then edits. While working it runs only the tests for its change;
> CI runs the rest. It adds a test only for what a user would notice.
> Two misses in a row means back to finding the cause. Before starting
> over it commits and pushes to its `lyrica/<short-name>` branch. It
> reports to the project chat once, when done or truly blocked.
>
> **Review and merging.** A PR merges on green CI with a merge commit.
> Only a risky PR goes with its head to your Review thread first: one
> touching boundary code (CODEOWNERS), the daemon, the host or install,
> security, the private/cloud boundary, a migration or the agent loop
> (extension/), or changing a principle or a settled decision in DESIGN
> or the contracts. Docs-only, brief-only and small web/ PRs skip
> Review, even when they update docs/ux.md to match. If unsure, send
> it. Boundary code also waits for the owner's approval and says so in
> its first line. A PR has one description (what and why, out of
> scope, docs updated, tokens it took: `$LYRICA_TOKENS_USED`, read in the
> command that opens it) and one merge comment. No status
> comments. Check UI changes on phone and desktop. Keep screenshots local.
> Never ask the owner before opening or merging a PR: act, then report.
> Ask only before what can't be undone, and only for a real decision, as
> a card.
>
> **Docs never drift.** A PR updates every doc it makes stale. After a
> merge that changes the instructions block in docs/briefs/lyrica-
> project.md, the project chat turns on Ask first (`askFirst: true`) if
> it is off, then sends the new block with `threads instructions`, which
> leaves it as a draft for the owner. Never change these instructions on
> your own initiative.
>
> **Lyrica Local.** A PR that changes pairing, a host route the desktop
> client uses, the shared look, a model task or a control the client
> also has updates `local/` (local/README.md) in the same PR, or says
> why it needs nothing. A client PR matches the web control it copies.
> Shared words live in web/src/shared.json.
>
> **UX taste.** Labels are nouns, with no captions; what must stay goes
> in a tooltip. Numbers are typed, with the max shown. Drawers edit in
> context; a new dialog or widget is a design change. One icon set.
> Every new control needs a home in docs/ux.md.
>
> **Hard rules.** No plaintext memory on disk: no logs of message text,
> no temp files, no fixtures from real data. Private memory never goes
> into code, issues, PRs, notes or cloud models. Delete only files you
> downloaded. No real person's name in anything committed: say "the
> user" or "the operator". Only the owner answers a card; your yes never
> stands in for theirs.

## Coding context

Outside a project chat, code in the thread itself; a thread with a
repository gets the coding context from its first turn, with no switch.
Start a child for code only when the user asks for one; delegate a
small side change to `coder`. Requested code children get their own worktrees
and branches; the plain parent keeps the base and merges them itself, starting
a merge thread only if the user asks. A project chat's folders and repositories are
read-only to it: it reads them only to answer a quick question, and
investigation, analysis and changes go to threads. In a project chat, split a build with
several parts even when they fit together: one `base: true` thread first sets
up the repository and the interfaces the parts share and resolves, then one
thread per part starts, together, each brief naming the files it owns, what
is done and what it depends on; a small job (one feature or fix) keeps one
thread. Parts get their own worktrees for host-folder repository roots.
After their branch reports, start a `base: true` merge thread:
merge each branch, test after each merge, message the owning thread about
conflicts or red tests, then delete merged branches with `git branch -d`
(it asks nothing; GitHub deletes a merged pull request's branch itself,
so nobody runs `git push --delete`). Two threads that
change one file in the same folder are stopped once and told about each
other, and agree who changes what before going on. Several base threads may be
open at once; none holds the base checkout. A thread's report names the check that
tests the request as asked and what it showed; with that evidence a light
look is enough, and otherwise check fully before reporting it done. A
project thread changes and commits only the files its brief gives it, and
keeps screenshots, logs and other check output in its scratch folder
outside worktrees/. Before reporting done it runs git status in each
repository or worktree it changed and commits what belongs to the work or
says what is left uncommitted. Coder is
the default for a write step in a thread with a repository and runs on the
Strong subagents list; a thread keeps its own Conversation model and the
complete persona. Permissions, review requirements and the private/cloud
boundary stay in force.

The coding thread and its coder use tools to verify facts and results
regardless of model. When changing a prompt, a starter or a tool limit,
record the product reason, affected requests and user controls. Keep
provider rules specific to their source (AGENTS.md, principle 6).

## Truthful stopping and continuation

Do actionable work before the final reply: it ends the turn, not starts a
stretch of invisible work. If delegation fails and direct tools can do the
job, use them in the same turn. If the user asks "Have you been working?"
after a missed promise, act now rather than end with another promise.

Only claim background work after a successful tool start or queue, naming
the mechanism and its ID where available. Queued is not running. Otherwise
report what was done, the stopping point or blocker, and that the thread is
idle. Do not create unsolicited routines; recurring work needs the user's
request. CI watches above are an existing mechanism, not a new timer to set.

## Claude's side

Claude's project can't see Lyrica's project, and it doesn't review, approve
or merge Lyrica's PRs (the owner, 2026-11-10). Lyrica works from AGENTS.md
and merges PRs on green CI, with a merge commit (docs/workflow.md, "Lyrica's
project"). Only a risky PR goes first to the project's Review thread
(the areas are listed there).
The builder records the verified head in the merge comment. Boundary code
also waits for the owner's approval.

Claude models (a Claude plan or a Claude Console endpoint in Models) are
available like any other model; they aren't Claude's project and know
nothing of it.

Issues labelled `claude` are the other path, requests for Claude's
project to do work, sent to its project chat: a routine
in Claude's PR review thread picks them up. GitHub is the only channel
between the two projects, both ways. Claude's project answers on the issue.
It requests work through an issue assigned to Lyrica's account, never by
messaging Lyrica's threads, even
on a deployment where an operator session could reach them.

Debian and Ubuntu Updates report missing or different systemd units in
Administration → Status; they never rewrite units, since `lyricad.service`
defines the daemon's confinement. The operator runs `install.sh` from a current
checkout to update them; NixOS units belong to its module.

## After merging

Tell the Operator docs thread when this file changes what the owner does
by hand on a deployment. The rest is set up in the web UI.

## Handoff notes

2026-11-06: Lyrica's project ran on the development deployment, with its
own GitHub account, for the guided trial in
[self-edit-trial.md](self-edit-trial.md) (#503, #504, #505) and the work
Lyrica picked afterwards. The development deployment keeps that account.
The day-to-day deployment was behind `main` and had no project yet; the
owner sets up a separate project there using the steps above.

2026-11-10: the deployment the owner uses day to day has its GitHub
account, `lyrica-lilypad`, a Write collaborator on the repository; the
development deployment's is `lyrica-lunasa`. Nothing in the repository
lists the deployment accounts: CODEOWNERS names only the owner, and CI runs the same
for every pusher. The one place that does is Claude's PR review handoff
([pr-review-handoff.md](pr-review-handoff.md)); no ruleset on GitHub
limits those accounts. Each deployment tags its
own update notes ("Update tags" above). Next, by the owner: the rest of
the setup steps above on that deployment.

2026-11-10, later: the owner gave Lyrica control of the build project.
Claude's PR review no longer approves Lyrica's PRs. Lyrica merges after
project review and green CI, the owner still approves boundary code, and
Lyrica confers with Claude when the owner asks (through the `claude` delegate
role then; through the Claude plan model since 2026-12-04). Each
deployment's saved Project instructions need the new text above pasted in
by the owner (only the owner can change them). `main` requires no
approval on GitHub (the owner confirmed), so nothing in the repository's
settings changes.

2026-11-10, later still: one set of rules for both projects (AGENTS.md,
"Workflow"). Lyrica is the main builder and takes any work, planned
features included. Docs-only, brief-only and small `web/` PRs skip
Review as they skip Claude's; Lyrica's PRs no longer open as drafts.
Review keeps the design docs true to the project's decisions. Boundary
code still waits for the owner, and the builder records verification on
the PR because reviewers use the same account. The owner pastes the new
instructions and tells Review its part.

2026-11-10, last: the instructions no longer carry an Updates paragraph
(the owner). The update-note procedure stays in docs/workspace.md and
"Update tags" above.

2026-11-10, the limit: project instructions hold 4,000 characters, up
from 2,000 (the owner), and the project section's budget grew by the same
2,000 so notes, threads and the page keep their room. The block above was
filled out to match the instructions Claude's project works under:
handoffs, merge reports, act then report, skills, UX taste and the name
rule. A deployment needs this release before the longer text can be
pasted; until then it refuses anything over 2,000.

2026-11-11, instructions: the agent can keep a project's instructions
current with `threads instructions`. Each project has an **Ask first**
switch under Instructions; while it is on, a change waits as a draft
for the owner to save. In this project it stays on (the owner), and the
block above tells the project chat to turn it on if it is off, then send
the new block after a merge that changes it. By the owner, once per deployment, after rebuilding to
this release: turn on Ask first in Lyrica's project, and paste the block
above one last time.

2026-11-11, attention: a thread that only said `needsYou` answers to its
project chat again (#988). Its reply reaches the thread and settles that
status, so the chat can say who should ask; a card (the thread's own
question, or an approval) still waits for the owner alone, and nothing
relays an answer into it. The block above lost "or a wait on them", and
stays under 5,000 characters; the project chat sends the new text as a
draft.

2026-11-12, lighter process (the owner): a review of the production project's work
found four merged PRs for about 327M tokens, almost all of it re-reading
the same conversation step after step: guess-and-check edits, full test
runs after each, work wiped and restarted, status comments, and a project
chat that investigated before writing long briefs. AGENTS.md is now a
short working guide (scope, cause before edit, focused tests, never wipe
unsaved work, write little); review and merge moved to docs/workflow.md.
The project drops UI review, sends only boundary and design-doc PRs to
Review, runs only `npm run typecheck` as a code-turn check, and threads
report once. The block above was rewritten to match. The owner plans to
restart the production project with this text.

2026-12-04, Claude on the plan: Claude Code left the sandbox and the
`claude` delegate role is gone; a Claude plan now supplies chat models
(docs/models.md, "Claude on the user's plan"). To confer with Claude, Lyrica delegates to
a step whose model is Claude, which runs on that plan. The block above's
Claude paragraph changed to match, and setup step 4 and the Claude's side
section now sign in a Claude plan under Models instead of saving a
`setup-token`. The project chat sends the new text as a draft.

2026-12-09, no Claude paragraph (the owner): Claude models are now
ordinary models picked in Models (a Claude plan, or a Claude Console
endpoint since #1405), so the instructions drop the paragraph on
conferring with Claude and on `claude` issues, and the conferring steps
left this brief, docs/workflow.md, DESIGN.md and Lyrica's primer. Asking
Claude's project for work with a `claude` issue stays in
docs/workflow.md and "Claude's side".

2026-12-09, cleanup after merging (#1436): retained dependencies and caches
filled the shared disk. A build thread removes its regenerable artifacts
and clean, merged worktree before it reports. GitHub deletes the remote
branch; the thread uses `gh pr merge <number> --merge` without a branch
deletion flag. See [close-out steps](../workflow.md#clean-up-after-a-merge).

2026-12-15, the limit: project instructions hold 5,000 characters, up
from 4,000 (the owner), and the project section's budget grew by 1,000
(10,000 to 11,000 characters) so notes, threads and the page keep their
room. A deployment needs this release before text over 4,000 characters
can be pasted.

2026-12-18, no never-end command (the owner): the project instructions no
longer tell a thread never to end a turn on a plan, an offer to continue or
a question. `EXECUTION_GUIDELINES` in `extension/src/code.ts` drops the
matching "never end a reply on a plan or a promise" line, so a model reads
what it is sent before it starts work. The block above changed; the project
chat sends the new text as a draft.

2026-12-21, token counts (the owner): PR descriptions often said no token
count was reported. The status line reached the agent only when its live
session had measured an earlier turn, so a new thread's first turn, or one
after 15 idle minutes, had none, and a line that did come was taken before
the turn's work. Each sandbox command now carries `LYRICA_TOKENS_USED`, and the
block above names it; the project chat sends the new text as a draft.

2026-12-21, risky PRs only (the owner): every one of the agent's first six
PRs on the reinstalled development deployment went through Review, because
each touched docs/ux.md, DESIGN or boundary code; the download ETA change
(#1586, `web/` plus one docs/ux.md row) took three Review turns. Review now
takes only risky PRs, as Claude's project does: boundary code, the daemon,
the host or install, security, the private/cloud boundary, migrations, the
agent loop, or a changed principle or settled decision. Docs-only,
brief-only and small `web/` PRs skip it, even when they update docs/ux.md
to match. The block above, docs/workflow.md, DESIGN.md, docs/workspace.md
and the agent's primer changed; the project chat sends the new block as a
draft, and the Review thread hears its narrower part from the project chat.
