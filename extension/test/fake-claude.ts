import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledClaudeExecutable } from "../src/claude-plan/cc-child.ts";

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

/**
 * A stand-in Claude Code that answers "Noted." to each message, and keeps the session's transcript where the real one
 * does (under CLAUDE_CONFIG_DIR/projects). Records its arguments and what it is sent in `record`, as fakeClaude does.
 * With `refusal`, it ends each message with that error instead, and exits 1.
 */
export function answeringClaude(record: string, refusal?: string): string {
  const program = join(realpathSync(mkdtempSync(join(tmpdir(), "lyrica-fake-claude-"))), "claude");
  writeFileSync(program, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { randomUUID } = require("node:crypto");
const args = process.argv.slice(2);
const flag = (name) => { const i = args.findIndex((a) => a === name || a.startsWith(name + "=")); return i < 0 ? undefined : args[i].includes("=") ? args[i].slice(name.length + 1) : args[i + 1]; };
const note = (o) => fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(o) + "\\n");
note({ args });
const session_id = flag("--session-id") ?? flag("--resume");
const file = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), session_id + ".jsonl");
let last = null;
const keep = (type, message, uuid) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type, message, uuid, parentUuid: last, sessionId: session_id, cwd: process.cwd(), isSidechain: false, timestamp: new Date().toISOString() }) + "\\n");
  last = uuid;
};
const say = (o) => process.stdout.write(JSON.stringify({ session_id, uuid: randomUUID(), ...o }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  note({ stdin: line });
  if (m.type === "control_request") { say({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: m.request.settings ? { settings_applied: true } : {} } }); return; }
  if (m.type !== "user") return;
  say({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model: "made-up", permissionMode: "bypassPermissions", slash_commands: [], apiKeySource: "none" });
  keep("user", m.message, m.uuid);
  say({ type: "user", message: m.message, parent_tool_use_id: null, uuid: m.uuid, isReplay: true });
  const refusal = ${JSON.stringify(refusal ?? null)};
  if (refusal) { say({ type: "result", subtype: "success", is_error: true, result: refusal, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, permission_denials: [] }); setTimeout(() => process.exit(1), 20); return; }
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const reply = { id: "msg_" + randomUUID(), type: "message", role: "assistant", model: "made-up", content: [{ type: "text", text: "Noted." }], stop_reason: "end_turn", stop_sequence: null, usage };
  const uuid = randomUUID();
  keep("assistant", reply, uuid);
  say({ type: "assistant", message: reply, parent_tool_use_id: null, uuid });
  say({ type: "result", subtype: "success", is_error: false, result: "Noted.", duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage, permission_denials: [] });
}).on("close", () => process.exit(0));
`);
  chmodSync(program, 0o755);
  return program;
}

export const recorded = (record: string) => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args?: string[]; cwd?: string; env?: Record<string, string>; code?: string; stdin?: string }) : []);


interface SentMessage { role: string; content: string | { type: string; text?: string; content?: unknown }[] }

/**
 * The real Claude Code that the Agent SDK bundles, with a made-up Anthropic API on 127.0.0.1 in place of the real one:
 * for what Claude Code itself does with a message. `sent` holds each request's messages. The API calls the first tool
 * it is given once, and answers "Noted." to everything else.
 */
export async function bundledClaude() {
  const sent: SentMessage[][] = [];
  let called = false;
  const api = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      if (req.method !== "POST" || new URL(req.url!, "http://x").pathname !== "/v1/messages") return void res.writeHead(404).end("{}");
      const body = JSON.parse(raw) as { messages: SentMessage[]; tools?: { name: string }[] };
      sent.push(body.messages);
      const tool = called ? undefined : body.tools?.[0]?.name;
      if (tool) called = true;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const say = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
      say("message_start", { message: { id: `msg_${sent.length}`, type: "message", role: "assistant", model: "made-up", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      say("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: "toolu_1", name: tool, input: {} } : { type: "text", text: "" } });
      say("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: "Noted." } });
      say("content_block_stop", { index: 0 });
      say("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      say("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  const program = join(realpathSync(mkdtempSync(join(tmpdir(), "lyrica-bundled-claude-"))), "claude");
  // IS_SANDBOX: Claude Code refuses to skip its own permission prompts as root, which some test machines run as.
  writeFileSync(program, `#!/bin/sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:${(api.address() as AddressInfo).port} ANTHROPIC_API_KEY=made-up IS_SANDBOX=1 NO_PROXY=127.0.0.1
exec "${bundledClaudeExecutable()}" "$@"
`);
  chmodSync(program, 0o755);
  return { program, sent, close: () => new Promise<void>((done) => { api.closeAllConnections(); api.close(() => done()); }) };
}
