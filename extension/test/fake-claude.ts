import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in for Claude Code in tests of the Claude plan (docs/models.md,
// "Claude on the user's plan"). No request leaves this machine.

/**
 * The stand-in Claude Code: records its arguments, folder and environment in
 * `record`, writes a file where HOME, TMPDIR and CLAUDE_CONFIG_DIR say, then
 * plays `auth login` (prints the address, reads the code), `auth status`
 * and `auth logout`; a query records the first line it is sent, then exits 1.
 */
export function fakeClaude(record: string): string {
  const program = join(realpathSync(mkdtempSync(join(tmpdir(), "lyrica-fake-claude-"))), "claude");
  writeFileSync(program, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const note = (o) => fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(o) + "\\n");
note({ args, cwd: process.cwd(), env: process.env });
for (const v of ["HOME", "TMPDIR", "CLAUDE_CONFIG_DIR"]) if (process.env[v]) fs.writeFileSync(path.join(process.env[v], "touched-" + v), "x");
if (args[0] === "auth" && args[1] === "login") {
  console.log("Opening browser to sign in...");
  console.log("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=made-up");
  process.stdout.write("Paste code here if prompted > ");
  let input = "";
  process.stdin.on("data", (d) => { input += d; });
  process.stdin.on("end", () => {
    const code = input.trim();
    note({ code });
    if (code !== "good-code#state") { console.error("OAuth error: Invalid code"); process.exit(1); }
    fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
    console.log("Login successful.");
  });
} else if (args[0] === "auth" && args[1] === "status") {
  const on = fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"));
  console.log(JSON.stringify({ loggedIn: on, authMethod: on ? "claude.ai" : "none", ...(on ? { email: "ada@example.com" } : {}) }));
} else if (args[0] === "auth" && args[1] === "logout") {
  fs.rmSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), { force: true });
} else if (args[0] === "--version") {
  console.log("2.1.321 (Claude Code)");
} else {
  // A query: the first thing the Agent SDK sends (its initialize request, which carries the system prompt), then out.
  let first = "";
  process.stdin.on("data", (d) => { first += d; if (first.includes("\\n")) { note({ stdin: first.slice(0, first.indexOf("\\n")) }); process.exit(1); } });
  setTimeout(() => process.exit(1), 5000);
}
`);
  chmodSync(program, 0o755);
  return program;
}

export const recorded = (record: string) => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args?: string[]; cwd?: string; env?: Record<string, string>; code?: string; stdin?: string }) : []);

