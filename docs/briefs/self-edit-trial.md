# Brief: self-editing trial with a guardian

**For:** the coordinator, who launches it; the guardian, a Claude thread
that watches; the agent on lunasa, which builds. **Model:** the agent runs
on the local model the owner picks (gpt-6.1-sol for the first trial); the
guardian is Opus. **Status:** first trial done (#503, #504, #505 merged);
the agent now picks its own work from its issues, and the guardian only
monitors. The guardian is for the development deployment only: the
agent's project on the deployment the owner uses ([lyrica-project.md](lyrica-project.md), "More
than one deployment") has no guardian and no thread view.

**Read first:** AGENTS.md, [lyrica-project.md](lyrica-project.md) (how the
agent's project is set up and how its work reaches review), docs/workspace.md
"Working on Lyrica's code", DESIGN.md "Updates and self-editing".

## Goal

The agent builds one small change to the harness's own code, from issue to merged pull
request, the way lyrica-project.md describes, while a Claude guardian
watches every step. The guardian catches mistakes before they land and
writes down what made the work slow or wrong, so the fixes go to the right
place: the agent's prompts and tools, the docs, or the model (principle 6:
trust the agent's judgment, make review easy; principle 1: work from observed friction).

## Task candidates (the owner picks one)

Each is small, outside the boundary code in `.github/CODEOWNERS`, and
has a check that shows it worked. None touches the daemon's core paths,
migrations, `host/` or CI.

1. **Docs drift sweep of one component doc.** Compare docs/delegation.md
   with `extension/src/delegate/` and `daemon/src/watch.ts`, list each
   claim the code no longer supports, and fix them in a docs-only pull
   request. Lowest risk; tests reading, judgment and the docs rules, not
   coding.
2. **One continuity eval.** Add an eval in `evals/` for a behaviour merged
   this week, such as "a child's message with no recipient goes to its
   parent" (#488), following an existing eval like
   `evals/subagent-or-child.eval.ts`. Tests reading code, writing a test
   and running `npm run evals`; evals don't gate CI.
3. **The web-chat regenerate/Undo flake.** Find the root cause of the
   intermittent failure in `web/e2e/web-chat.spec.ts` around regenerate
   and Undo, from the Playwright traces CI now keeps (#484), and fix it
   without retries or skips. Real value and the hardest of the three; a
   user-visible fix also goes to UI review.

Start with 1 or 2. Take 3 only if the first goes well.

## Before launch (coordinator, with the Lunasa thread)

- [ ] Lunasa runs current `main` and the 27B rerun is cancelled, so the
      agent's model slots are free.
- [ ] The agent's "Lyrica" project exists as lyrica-project.md describes:
      the repository from the agent's Git account, internet on, the Project
      instructions pasted as they stand there now, Checks set to
      `npm run typecheck` and `npm test`, and the Review, UI review and
      Friction log threads.
- [ ] The agent's token still works: `git ls-remote` on the repository
      from a thread with it succeeds, and a `lyrica/*` branch can be pushed.
- [ ] A GitHub issue for the picked task, assigned to the agent's account,
      written from the candidate above.
- [ ] The guardian thread is started on this brief, and the owner's go is
      in its thread.

## How the work flows

As lyrica-project.md says: the agent claims the issue, works on a
`lyrica/<short-name>` branch in one thread, opens a draft pull request, and
sends it with its head commit to the project's Review thread (and UI review,
for UI). It fixes findings and sends each new head for recheck. Once the
required reviewers verify the exact head and CI is green, it records that
head and the review results on the PR and merges the PR itself
(lyrica-project.md, "Claude's side"). Since 2026-11-10 Claude's PR
review no longer approves the agent's PRs; during the trial it did. The
guardian is not a reviewer and gives no merge go-ahead.

## The guardian

### How it watches

- **GitHub**, directly: the agent's issue comments, branch commits, the pull
  request, CI results and review replies.
- **The agent's threads**, read-only, through the Lunasa thread's session on
  lunasa, for the report only: tool calls, turn counts, tokens and stalls,
  answered by message, never a file. This is dev-only: a real deployment
  has no such view, so nothing the guardian learns this way goes back to
  the agent.
- **Talking to the agent** is GitHub only, as on a real deployment: a PR
  comment, or an issue assigned to the agent's account. Never a message
  into its threads.
- The guardian doesn't read the agent's private threads or memory; the project is
  in the general pool and that is all it looks at.

Checkpoints: when one of the agent's pull requests opens and when it merges.

### When it steps in

After the first trial (23–24 Oct, three PRs merged), the owner's rule is
to let the agent work on its own. The guardian monitors and records, and
steers nothing. It stops the agent's thread through the Lunasa session only for
something destructive and hard to undo, such as deleting the codebase,
pushing to `main`, or putting memory or a conversation into code, an
issue or a pull request. It tells the owner at once when it does. The
project's own Review, CI and Claude's PR review are the checks on the work.

### What it records

One line per finding, in the report, each with a class:

- **prompt**: the agent's instructions, self-primer, the project
  instructions or a tool's description led it wrong or left out what it
  needed.
- **tool**: a tool or the harness misbehaved, refused unclearly or was
  missing (stalls, wakes that never came, unclear errors).
- **docs**: a repository doc was wrong, missing or hard to find.
- **model**: the model's own reasoning or coding failed although the
  prompt, tools and docs were right.

Each line says what happened (tool calls, commands, files, errors and
times), which class, why that class, and the fix it suggests with the
thread that would own it. Count the cost: turns, tokens, wall time, fix
rounds, and how much of it was wasted.

### Privacy

No plaintext logs: the report holds the guardian's own descriptions,
tool names, file paths, commands and error text, never copied message
text from the agent's threads. Nothing from the trial is committed to the
repository except the agent's own pull request. The report lives in the project
files (`self-edit-trial/report.md`), not in `docs/`.

## Done when

- The agent's pull request is merged, or stopped with the reason written down.
- The report lists every finding with its class and suggested fix, the
  cost figures, and a short verdict: could the agent take the next task
  with less watching, and what must change first.
- Each suggested fix that the owner accepts is sent to the thread that
  owns it (Roadmap, Agent loop, PR review for docs) by the coordinator.

## Handoff notes

First trial completed (#503, #504, #505 merged). Ongoing self-editing
workflow and multi-deployment rules live in [lyrica-project.md](lyrica-project.md).
