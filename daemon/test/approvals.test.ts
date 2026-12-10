import { describe, expect, it } from "vitest";
import { approvalSummary, commandGist } from "../src/approvals.ts";
import { HIDDEN } from "../src/redact.ts";

// What a waiting approval is for, as the watcher, the project's thread lines and card, and the notification say it.
describe("an approval's summary", () => {
  it("names the tool and the command's gist, without the cd, a long body or a commit SHA", () => {
    const merge = "cd /workspace/repos/lyrica && gh pr merge 1410 --merge --match-head-commit 8b7aa8735153480040b69f98ee8b5bd24745e18c --body \"Merged on green CI after an exact-head review with no findings.\"";
    expect(approvalSummary({ tool: "bash", args: { command: merge } })).toBe(`bash: gh pr merge 1410 --merge --match-head-commit ${HIDDEN} --body "…"`);
    expect(approvalSummary({ tool: "bash", args: { command: "du -sh /var/lib && df -h" }, machine: "nas" })).toBe("bash on nas: du -sh /var/lib && df -h");
  });

  it("says why a suspect command asks", () => {
    const close = "cd /workspace/repos/lyrica; git push -q origin --delete lyrica/x; git branch -D lyrica/x";
    expect(approvalSummary({ tool: "bash", args: { command: close }, warning: "This deletes a branch, or a stash with its changes." }))
      .toBe("bash: git push -q origin --delete lyrica/x; git branch -D lyrica/x — This deletes a branch, or a stash with its changes.");
  });

  it("names a file tool's path, never the text it would write", () => {
    expect(approvalSummary({ tool: "write", args: { path: "/workspace/notes.md", content: "Ada's private notes" } })).toBe("write: /workspace/notes.md");
    expect(approvalSummary({ tool: "propose_plan", args: { plan: "1. Dig" } })).toBe("a plan");
    expect(approvalSummary({ tool: "create_issue", args: { title: "Beds", body: "x" }, server: "github", serverTool: "create_issue", subagent: { runId: "r", threadId: "s", parentThreadId: "p", role: "coder" } }))
      .toBe("github's create_issue: Beds (for its coder subagent)");
  });

  it("never carries a token, a password or a key", () => {
    const token = "ghp_FAKEa1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    for (const command of [
      `curl -H "Authorization: Bearer ${token}" https://api.example.com`,
      `curl -H Authorization: Bearer ${token}`,
      `GITHUB_TOKEN=${token} gh issue create`,
      `git clone https://x-access-token:${token}@github.com/ada/beds.git`,
      `mysql --password ${token.slice(0, 8)} -e "select 1"`,
      `api --token=${token.slice(0, 8)}`,
      `echo ${token}`,
    ]) expect(commandGist(command), command).not.toMatch(/FAKE/);
  });

  it("keeps to one line, cut short", () => {
    expect(commandGist("gh pr create --title Beds --body \"line one\nline two of a long body\"\ngh pr view")).toBe("gh pr create --title Beds --body \"…\" …");
    expect(commandGist(`echo ${"a ".repeat(200)}`)!.length).toBe(120);
  });
});
