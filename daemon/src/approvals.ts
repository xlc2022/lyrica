import type { PermissionRequest } from "./api.ts";

/** A summary may go to the project chat or in a notification. Only the registered tool name and a recognised
 * call shape go there, never shell operands, arbitrary argument strings, file paths or warning text. */
export function approvalSummary(r: Pick<PermissionRequest, "tool" | "args" | "machine" | "serverTool" | "suspect" | "warning">): string {
  if (r.tool === "propose_plan") return "Plan";
  const name = r.serverTool ?? r.tool;
  const tool = /^[a-zA-Z0-9_-]{1,48}$/.test(name) ? name : "Tool call";
  const args = r.args as { command?: unknown; path?: unknown } | null;
  const gist = r.tool === "bash" && typeof args?.command === "string" ? bashGist(args.command)
    : r.tool === "read" || r.tool === "write" || r.tool === "edit" ? fileGist(args?.path)
      : r.tool === "browse" ? "browser action"
        : r.tool === "models" ? "model settings change"
          : r.tool === "download_model" ? "model download" : undefined;
  const reason = r.suspect ? r.warning === "This deletes a branch, or a stash with its changes." ? " (branch or stash deletion)" : " (suspect)" : "";
  return `${tool}${r.machine ? " on a machine" : ""}${gist ? `: ${gist}` : ""}${reason}`;
}

function fileGist(path: unknown): string {
  return typeof path === "string" && (path.startsWith("/thread-workspaces/") || path.startsWith("../thread-workspaces/"))
    ? "file in another thread’s workspace" : "file";
}

// Classify only a bounded first line. The leading cd (as used by code threads) is not part of the gist.
// A failed match stays generic, rather than guessing what part of free text is safe to copy.
function bashGist(command: string): string {
  const line = command.slice(0, 1024).split(/[\r\n]/, 1)[0]!.trimStart();
  const cd = /^cd[ \t]+(?:"[^"\\]*"|'[^']*'|[^ \t&;]+)[ \t]*(?:&&|;)[ \t]*/.exec(line);
  const words = line.slice(cd?.[0].length ?? 0).split(/[ \t;&|]+/, 5);
  const [cmd, sub, action, operand] = words;
  if (cmd === "gh" && sub === "pr" && /^(merge|view|checks|create|list)$/.test(action ?? "")) {
    // A bare decimal PR number is an identifier here, not a body or an arbitrary option value.
    return `gh pr ${action}${action !== "list" && action !== "create" && /^[1-9][0-9]{0,8}$/.test(operand ?? "") ? ` #${operand}` : ""}`;
  }
  if (cmd === "gh" && sub === "issue" && /^(create|view|list)$/.test(action ?? "")) return `gh issue ${action}`;
  if (cmd === "git" && /^(branch|diff|fetch|log|merge|pull|push|status|worktree)$/.test(sub ?? "")) {
    return `git ${sub}${cd && /^cd[ \t]+["']?\/thread-workspaces\//.test(line) ? " in another thread’s workspace" : ""}`;
  }
  if (cmd === "du" || cmd === "df") return `${cmd} (disk usage)`;
  if (cmd === "ls" || cmd === "pwd" || cmd === "stat" || cmd === "find") return `${cmd} (file listing)`;
  return "shell command";
}

/** More than one approval can be waiting in the same thread (for example, from its subagents). */
export function waitingApproval(requests: PermissionRequest[]): string | undefined {
  if (!requests.length) return undefined;
  return `${approvalSummary(requests[0]!)}${requests.length > 1 ? ` (+${requests.length - 1} more)` : ""}`;
}
