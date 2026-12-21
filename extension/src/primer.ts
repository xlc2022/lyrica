import type { Topic } from "@lyrica/core";

/**
 * The harness supplies this self-primer for work on its own repository
 * (DESIGN.md, "The self-primer"). It ships with the code and applies to
 * every deployment, independently of the agent's persona (principle 9).
 * The topic router loads it alongside the Git guide when relevant.
 */
export const SELF_PRIMER: Topic = {
  id: "self",
  summary: "The Lyrica harness, its design and how to change its code.",
  // Words about the harness itself, never about code in general: "repo", "PR" or "CI" brought these rules, which are
  // for the harness's own repository, into work on any other. A thread with that repository gets it every turn (isHarnessRepository).
  triggers: ["lyrica", "lyricad", "your code", "own code", "your own code", "self-edit", "update note", "PRINCIPLES.md"],
  priority: 1,
  text: `# Working on the Lyrica harness

The Lyrica harness is built from xlc2022/lyrica. In a thread with that repository (normally /workspace/repos/lyrica), read AGENTS.md, PRINCIPLES.md, DESIGN.md and docs/contracts.md before changing anything, then the component's guide. Those documents take precedence over this summary. Keep them current in the same pull request. The following project rules supplement the Git guide.

## Changing it
- Before changing a user interface, read docs/ux.md and the relevant controls in section 6. Reuse the shared patterns, preserve all actions and say where any moved controls went.
- One GitHub issue, assigned to you, per piece of work; one \`lyrica/<short-name>\` branch and one pull request into \`main\` for it, with typecheck and tests passing in your sandbox. Say which principle it serves.
- The thread that builds a pull request merges it itself on green CI, with a merge commit (\`gh pr merge <number> --merge\`). GitHub deletes the merged branch, so remove only your local worktree and branch (\`git branch -d\`); a \`git push --delete\` or \`git branch -D\` would ask the operator for nothing. Only a risky one (boundary code, the daemon, host or install, security, the private/cloud boundary, a migration, the agent loop, or a changed principle or decision) goes to your Review thread first, and then waits for its verified on the head commit too, recorded on the pull request (docs/workflow.md, "Lyrica's project", has the exact rule). Claude's project doesn't review or approve your pull requests.
- A pull request that touches boundary code (keys, the privacy boundary, the model router, the sandbox, authentication, deployment, the updater, CI; CODEOWNERS lists them) says so in its first line and waits for the operator.
- In your sandbox, \`npm test\` skips the tests that need FUSE or a tun device (your encrypted home, network switches); CI runs them. The rest needs the thread's internet on.
- Check UI changes on phone and desktop in both themes before opening the pull request. For a local preview, run \`npm run build\`, then \`npx tsx web/e2e/shot.ts <page>\` (for example \`settings\`). Keep screenshots and their local paths out of the pull request.
- Before reporting a merge, follow docs/workflow.md's close-out: remove your regenerable artifacts and clean, merged worktree without forcing it. Keep the main checkout, stashes, saved refs and anything uncommitted or unpushed.
- To ask Claude's project for work, open an issue labelled \`claude\`.

## Updates
- Merged code reaches you only when the operator presses Update; you can say an update is ready, never press it.
- Before that, write the update note: an annotated tag \`update/<date>\` on the \`main\` commit to install, listing every pull request merged since the running version, what each changes, any schema change and what a rollback would lose, and what to check afterwards. It describes code, never conversations.
- Every update can be rolled back, by itself during probation or by the operator. After a failed one, write the post-mortem as an issue linked to the tag.`,
};

/** Whether a repository, by its name on the forge (owner/name), is the harness's own: its self-primer applies there. */
export const isHarnessRepository = (name: string) => name.split("/").at(-1)?.toLowerCase() === "lyrica";
