import { describe, expect, it } from "vitest";
import { approvalSummary } from "../src/approvals.ts";

const bash = (command: string) => approvalSummary({ tool: "bash", args: { command } });

describe("an approval's summary", () => {
  it("distinguishes the commands the project chat had to open threads to see", () => {
    expect(bash('cd "/workspace/repos/beds" && gh pr merge 7 --merge --body "Private notes"')).toBe("bash: gh pr merge #7");
    expect(bash('gh issue create --title "Beds" --body "Private notes"')).toBe("bash: gh issue create");
    expect(bash("du -sh /var/lib && df -h")).toBe("bash: du (disk usage)");
    expect(bash("cd /thread-workspaces/web%2Ffake/repos/beds && git status")).toBe("bash: git status in another thread’s workspace");
    expect(approvalSummary({ tool: "bash", args: { command: "git push origin --delete lyrica/beds" }, suspect: true, warning: "This deletes a branch, or a stash with its changes." })).toBe("bash: git push (branch or stash deletion)");
  });

  it("does not repeat a short body, a secret in a path, or a value in an unknown tool's arguments", () => {
    expect(bash('gh issue create --body "PRIVATE"')).toBe("bash: gh issue create");
    expect(bash('curl --header "Authorization: Bearer PRIVATE" https://example.test/token/PRIVATE')).toBe("bash: shell command");
    expect(bash("echo PRIVATE\ngh pr merge 7")).toBe("bash: shell command");
    expect(approvalSummary({ tool: "read", args: { path: "/thread-workspaces/web%2Ffake/PRIVATE" } })).toBe("read: file in another thread’s workspace");
    expect(approvalSummary({ tool: "write", args: { path: "/tmp/PRIVATE", content: "PRIVATE" } })).toBe("write: file");
    expect(approvalSummary({ tool: "browse", args: { browse: "Send form with PRIVATE" } })).toBe("browse: browser action");
    expect(approvalSummary({ tool: "create_issue", args: { body: "PRIVATE" }, serverTool: "create_issue" })).toBe("create_issue");
    expect(approvalSummary({ tool: "propose_plan", args: { plan: "PRIVATE" } })).toBe("Plan");
  });
});
