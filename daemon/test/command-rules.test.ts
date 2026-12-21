import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMAND_RULES, Sandbox, Workspace, type ExecutionTarget } from "@lyrica/core";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";
import type { EndpointInfo, MessagePage, PermissionRequest, ThreadSettings, ThreadSummary } from "../src/api.ts";
import { approvalSummary } from "../src/approvals.ts";

afterEach(() => vi.restoreAllMocks());
async function setup(runCommand = (_command: string) => Buffer.from("ran")) {
  const commands: string[] = [];
  const runs: string[][] = [];
  vi.spyOn(Workspace.prototype, "targetFor").mockImplementation(() => ({
    name: "sandbox", cwd: async () => "/workspace", folders: () => [],
    run: async (argv: string[]) => { runs.push(argv); return { code: 0, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) }; },
    ops: () => ({ bash: { exec: async (command: string, _cwd: string, opts: { onData: (b: Buffer) => void }) => { // A save before a command that throws work away, or the check that a deleted folder is build output (extension/src/workspace.ts), isn't one of the agent's.
      if (!command.includes("refs/lyrica/saved") && !command.startsWith("regenerable() (")) commands.push(command); opts.onData(runCommand(command)); return { exitCode: 0 }; } } }),
  } as unknown as ExecutionTarget));
  const rt = await runtime();
  const dm = await daemon(rt, { delegation: { depth: 3 } });
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ models: [{ id: "chat" }] });
  const sub = await fakeOpenAI({ models: [{ id: "worker" }] });
  await localModel(ada, rt.ada.id, model.baseUrl, "chat");
  const endpoint = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "workers", kind: "local", baseUrl: sub.baseUrl })).body;
  for (const tier of ["strong", "cheap"]) await ada.put(`/api/u/${rt.ada.id}/columns/general/subagent.${tier}`, { model: { offeringId: endpoint.models[0]!.id } });
  const u = `/api/u/${rt.ada.id}/threads/general`;
  const project = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", project: true })).body;
  const path = `${u}/${enc(project.id)}`;
  await ada.patch(path, { watchThreads: false });
  const view = dm.d.services!.memory.openThreadView(rt.ada.id, "general");
  const child = view.own.createThread({ interface: "web", parent: project.id, child: true, title: "Work" });
  view.close();
  dm.d.services!.workspace.inheritSettings({ userId: rt.ada.id, pool: "general", threadId: project.id }, child.id);
  return { ...dm, rt, ada, model, sub, path, childPath: `${u}/${enc(child.id)}`, commands, runs, project, child };
}
const bash = (command: string) => ({ tools: [{ name: "bash", args: { command } }] });


describe("same-file notices through lyricad", () => {
  it("ignores a sibling's read-only file, but still tells the earlier writer of a possible edit in shared writable work", async () => {
    let file: string, common: string, replacement: string;
    const s = await setup((command) => {
      if (command.startsWith("cat ")) return execFileSync("cat", [file]);
      if (command.startsWith("cp ")) return execFileSync("cp", [replacement, common]);
      writeFileSync(file, "synthetic handoff");
      writeFileSync(common, "old");
      return Buffer.alloc(0);
    });
    const view = s.d.services!.memory.openThreadView(s.rt.ada.id, "general");
    const reader = view.own.createThread({ interface: "web", parent: s.project.id, child: true, title: "Reader" });
    view.close();
    s.d.services!.workspace.inheritSettings({ userId: s.rt.ada.id, pool: "general", threadId: s.project.id }, reader.id);
    const readerPath = `${s.path.slice(0, s.path.lastIndexOf("/"))}/${enc(reader.id)}`;
    file = join(s.rt.home, "handoff.md");
    common = join(s.rt.home, "common.md");
    replacement = join(s.rt.home, "replacement.md");
    writeFileSync(replacement, "new");
    const path = `/shared/${enc(s.child.id)}/handoff.md`;
    const editable = "/workspace/common.md";
    vi.spyOn(Workspace.prototype, "threadDir").mockReturnValue(s.rt.home);
    // Substitute the mounted search, not the hosted callback. Both candidates
    // are newer during their search; only one falls in the supplied writable roots.
    vi.spyOn(Sandbox.prototype, "run").mockImplementation(async (argv) => {
      const command = s.commands.at(-1);
      const candidate = command?.startsWith("cat ") ? path : command?.startsWith("cp ") ? editable : undefined;
      const visible = candidate && argv.slice(5).some(root => candidate.startsWith(`${root}/`));
      return { code: 0, signal: null, stdout: Buffer.from(visible ? `${candidate}\0` : ""), stderr: Buffer.alloc(0) };
    });
    const sweep = vi.spyOn(Workspace.prototype, "madeDuring");
    const run = async (thread: string, command: string, n: number) => {
      s.model.reply(bash(command), { text: "Done." });
      const stream = s.ada.events(`${thread}/events`);
      try {
        await s.ada.post(`${thread}/messages`, { text: "Run the command" });
        await stream.until(e => e.type === "turn_end");
        await vi.waitFor(() => expect(sweep.mock.settledResults[n]?.type).toBe("fulfilled"));
      } finally { stream.close(); }
    };
    await run(s.childPath, `printf handoff > ${path}; printf old > ${editable}`, 0);
    const before = statSync(file).mtimeMs;
    await run(readerPath, `cat ${path}`, 1);
    expect(statSync(file).mtimeMs).toBe(before);
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("synthetic handoff");
    const messages = async (thread: string) => {
      const entries = await s.ada.get<MessagePage>(`${thread}/messages`);
      expect(entries.status).toBe(200);
      return JSON.stringify(entries.body.messages);
    };
    for (const thread of [readerPath, s.childPath]) expect(await messages(thread)).not.toContain(`changed ${path}`);
    await run(readerPath, `cp /workspace/replacement.md ${editable}`, 2);
    expect(readFileSync(common, "utf8")).toBe("new");
    // Only the thread that changed it first hears, and the reader isn't asked to answer for a timestamp.
    expect(await messages(s.childPath)).toContain(`ran a command, ${editable} changed`);
    expect(await messages(readerPath)).not.toContain(`${editable} changed`);
  });
});

describe("project command rules through lyricad", () => {
  it("forbids in Auto in the project chat and its thread, preserving rules across other settings", async () => {
    const s = await setup();
    expect((await s.ada.patch(s.path, { commandRules: [{ prefix: "git push", decision: "forbid" }] })).status).toBe(200);
    const changed = await s.ada.patch<ThreadSummary>(s.path, { threadsThinking: "high" });
    expect(changed.body.projectSettings!.commandRules).toEqual([{ prefix: "git push", decision: "forbid" }]);
    for (const path of [s.path, s.childPath]) {
      s.model.respond(c => c.messages.some(m => m.role === "tool") ? { text: "Refused." } : bash("ls && git push"));
      const stream = s.ada.events(`${path}/events`);
      await s.ada.post(`${path}/messages`, { text: "Try the command" });
      await stream.until(e => e.type === "turn_end");
      expect(stream.events.some(e => e.event.type === "permission")).toBe(false);
      expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("The command rules forbid");
      stream.close();
    }
    expect(s.commands).toEqual([]);
    expect((await s.ada.patch(s.childPath, { commandRules: [] })).status).toBe(400);
  });
  it("a new project starts with the default rules, which forbid a force push without a card", async () => {
    const s = await setup();
    expect((await s.ada.get<ThreadSummary>(s.path)).body.projectSettings!.commandRules).toEqual(DEFAULT_COMMAND_RULES);
    s.model.respond(c => c.messages.some(m => m.role === "tool") ? { text: "Refused." } : bash("git push --force origin main"));
    const stream = s.ada.events(`${s.path}/events`);
    await s.ada.post(`${s.path}/messages`, { text: "Push it" });
    await stream.until(e => e.type === "turn_end");
    expect(stream.events.some(e => e.event.type === "permission")).toBe(false);
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("The command rules forbid `git push --force`");
    expect(s.commands).toEqual([]);
    stream.close();
  });
  it("a suspect sandbox command asks in Auto with its warning and no Always allow; Allow in this thread stops the asking", async () => {
    const s = await setup();
    await s.ada.patch(s.path, { commandRules: [] });
    s.model.reply(bash("rm -rf dist"), { text: "Gone." });
    const stream = s.ada.events(`${s.path}/events`);
    await s.ada.post(`${s.path}/messages`, { text: "Clean up" });
    await stream.until(e => e.type === "permission");
    const p = stream.events.find(e => e.event.type === "permission")!.event as PermissionRequest;
    expect(p).toMatchObject({ tool: "bash", suspect: true, warning: "This deletes a folder and everything in it." });
    expect(p.machine).toBeUndefined();
    expect(p.alwaysAllow).toBeUndefined();
    expect((await s.ada.post(`${s.path}/permissions/${p.requestId}`, { allow: true, allowInThread: true })).status).toBe(200);
    await stream.until(e => e.type === "turn_end");
    const from = stream.events.length;
    s.model.reply(bash("rm -rf dist"), { text: "Gone again." });
    await s.ada.post(`${s.path}/messages`, { text: "Clean up again" });
    await stream.until(e => e.type === "turn_end", from);
    expect(stream.events.slice(from).some(e => e.event.type === "permission")).toBe(false);
    expect(s.commands).toEqual(["rm -rf dist", "rm -rf dist"]);
    stream.close();
  });
  it("Always allow stores the server prefix, then runs the next match in Ask without a card", async () => {
    const s = await setup();
    await s.ada.patch(`${s.path}/settings`, { mode: "ask" });
    s.model.reply(bash("npm run test"), { text: "First done." });
    const stream = s.ada.events(`${s.path}/events`);
    await s.ada.post(`${s.path}/messages`, { text: "Test" });
    await stream.until(e => e.type === "permission");
    const p = stream.events.find(e => e.event.type === "permission")!.event as PermissionRequest;
    expect(p.alwaysAllow).toBe("npm run test");
    expect((await s.ada.post(`${s.path}/permissions/${p.requestId}`, { allow: true, alwaysAllow: true, prefix: "git push" })).status).toBe(200);
    await stream.until(e => e.type === "turn_end");
    // Into the project's own list, beside the rules a new project starts with; the user's own is left empty.
    expect((await s.ada.get<ThreadSummary>(s.path)).body.projectSettings!.commandRules).toEqual([...DEFAULT_COMMAND_RULES, { prefix: "npm run test", decision: "allow" }]);
    expect((await s.ada.get(`/api/u/${s.rt.ada.id}/command-rules`)).body).toEqual([]);
    const from = stream.events.length;
    s.model.reply(bash("npm run test -- --watch=false"), { text: "Next done." });
    await s.ada.post(`${s.path}/messages`, { text: "Test again" });
    await stream.until(e => e.type === "turn_end", from);
    expect(stream.events.slice(from).some(e => e.event.type === "permission")).toBe(false);
    expect(s.commands).toEqual(["npm run test", "npm run test -- --watch=false"]);
    stream.close();
  });
  it("a project thread's worker inherits forbid and allow, and Always allow belongs to the project", async () => {
    const s = await setup();
    await s.ada.patch(s.path, { commandRules: [{ prefix: "git push", decision: "forbid" }, { prefix: "npm test", decision: "allow" }] });
    await s.ada.patch(`${s.path}/settings`, { mode: "ask" });
    s.model.reply({ tools: [{ name: "delegate", args: { task: "Run commands", role: "worker", background: true } }] }, { text: "Started." });
    s.sub.reply(bash("git push"), bash("npm test"), bash("npm run test"), bash("npm run test -- --coverage"), { text: "Done." });
    const stream = s.ada.events(`${s.childPath}/events`);
    await s.ada.post(`${s.childPath}/messages`, { text: "Start a worker" });
    await stream.until(e => e.type === "permission");
    const p = stream.events.find(e => e.event.type === "permission")!.event as PermissionRequest;
    expect(p).toMatchObject({ alwaysAllow: "npm run test", subagent: { role: "worker" } });
    expect(JSON.stringify(s.sub.requests)).toContain("The command rules forbid");
    expect(s.commands).toEqual(["npm test"]);
    await s.ada.post(`${s.childPath}/permissions/${p.requestId}`, { allow: true, alwaysAllow: true });
    await stream.until(e => e.type === "notice" && e.status === "finished");
    expect(stream.events.filter(e => e.event.type === "permission")).toHaveLength(1);
    expect(s.commands).toEqual(["npm test", "npm run test", "npm run test -- --coverage"]);
    expect((await s.ada.get<ThreadSummary>(s.path)).body.projectSettings!.commandRules).toContainEqual({ prefix: "npm run test", decision: "allow" });
    stream.close();
  });
  it("in a project both lists apply and the strictest wins: a project's longer Allow doesn't lift the user's Forbid", async () => {
    const s = await setup();
    const own = `/api/u/${s.rt.ada.id}/command-rules`;
    expect((await s.ada.put(own, [{ prefix: "git push", decision: "forbid" }])).status).toBe(200);
    await s.ada.patch(s.path, { commandRules: [{ prefix: "git push origin", decision: "allow" }] });
    s.model.respond(c => c.messages.some(m => m.role === "tool") ? { text: "Refused." } : bash("git push origin main"));
    const stream = s.ada.events(`${s.path}/events`);
    await s.ada.post(`${s.path}/messages`, { text: "Push it" });
    await stream.until(e => e.type === "turn_end");
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("The command rules forbid `git push`");
    expect(s.commands).toEqual([]);
    stream.close();
  });

  it("the user's own list: empty until saved, checked on save, and it rules a thread outside a project, where Always allow adds to it", async () => {
    const s = await setup();
    const own = `/api/u/${s.rt.ada.id}/command-rules`;
    expect((await s.ada.get(own)).body).toEqual([]);
    expect((await s.ada.put(own, [{ prefix: "git\u0001push", decision: "ask" }])).status).toBe(400);
    expect((await s.ada.put(own, { prefix: "ls" })).status).toBe(400);
    expect((await s.ada.put(own, [{ prefix: " git  push ", decision: "forbid" }])).body).toEqual([{ prefix: "git push", decision: "forbid" }]);
    expect((await s.ada.get(own)).body).toEqual([{ prefix: "git push", decision: "forbid" }]);
    const thread = (await s.ada.post<ThreadSummary>(`/api/u/${s.rt.ada.id}/threads`, { pool: "general" })).body;
    const path = `/api/u/${s.rt.ada.id}/threads/general/${enc(thread.id)}`;
    await s.ada.patch(`${path}/settings`, { mode: "ask" });
    s.model.reply(bash("git push"), { text: "Refused." }, bash("npm run test"), { text: "Done." });
    const stream = s.ada.events(`${path}/events`);
    await s.ada.post(`${path}/messages`, { text: "Push it" });
    await stream.until(e => e.type === "turn_end");
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("The command rules forbid `git push`");
    const from = stream.events.length;
    await s.ada.post(`${path}/messages`, { text: "Test" });
    await stream.until(e => e.type === "permission", from);
    const p = stream.events.slice(from).find(e => e.event.type === "permission")!.event as PermissionRequest;
    expect(p.alwaysAllow).toBe("npm run test");
    expect((await s.ada.post(`${path}/permissions/${p.requestId}`, { allow: true, alwaysAllow: true })).status).toBe(200);
    await stream.until(e => e.type === "turn_end", from);
    expect((await s.ada.get(own)).body).toEqual([{ prefix: "git push", decision: "forbid" }, { prefix: "npm run test", decision: "allow" }]);
    expect(s.commands).toEqual(["npm run test"]);
    // Saving an empty list empties it again.
    expect((await s.ada.put(own, [])).body).toEqual([]);
    expect((await s.ada.get(own)).body).toEqual([]);
    stream.close();
  });

  it("nested subagents keep live project rules at every depth", async () => {
    const s = await setup();
    await s.ada.patch(s.path, { commandRules: [{ prefix: "git push", decision: "forbid" }, { prefix: "npm test", decision: "allow" }] });
    await s.ada.patch(`${s.path}/settings`, { mode: "ask" });
    s.model.reply({ tools: [{ name: "delegate", args: { task: "Outer", role: "scout" } }] }, { text: "Done." });
    s.sub.respond(c => {
      const text = JSON.stringify(c.messages.filter(m => m.role === "user"));
      const results = c.messages.filter(m => m.role === "tool").length;
      if (text.includes("Inner")) return results === 0 ? bash("git push") : results === 1 ? bash("npm test") : { text: "Inner done." };
      return results === 0 ? { tools: [{ name: "delegate", args: { task: "Inner", role: "scout" } }] } : { text: "Outer done." };
    });
    const stream = s.ada.events(`${s.childPath}/events`);
    await s.ada.post(`${s.childPath}/messages`, { text: "Delegate twice" });
    await stream.until(e => e.type === "turn_end");
    expect(JSON.stringify(s.sub.requests)).toContain("The command rules forbid");
    expect(s.commands).toEqual(["npm test"]);
    expect(stream.events.some(e => e.event.type === "permission")).toBe(false);
    stream.close();
  });

});

describe("project checks through lyricad", () => {
  it("are set on the project chat only, and run when a thread of the project with a repository ends a turn that changed something", async () => {
    const s = await setup();
    expect((await s.ada.patch(s.path, { checks: ["npm test\nrm -rf x"] })).status).toBe(400);
    expect((await s.ada.patch(s.childPath, { checks: ["npm test"] })).status).toBe(400);
    const set = await s.ada.patch<ThreadSummary>(s.path, { checks: ["npm test", " "] });
    expect(set.body.projectSettings!.checks).toEqual(["npm test"]);
    expect((await s.ada.patch<ThreadSummary>(s.path, { threadsThinking: "high" })).body.projectSettings!.checks).toEqual(["npm test"]);
    expect((await s.ada.patch(s.path, { setup: "make\ndeps" })).status).toBe(400);
    expect((await s.ada.patch(s.childPath, { setup: "make deps" })).status).toBe(400);
    expect((await s.ada.patch<ThreadSummary>(s.path, { setup: " make deps " })).body.projectSettings!.setup).toBe("make deps");
    expect((await s.ada.patch<ThreadSummary>(s.path, { setup: null })).body.projectSettings!.setup).toBeUndefined();
    await s.ada.patch(`${s.childPath}/settings`, { mode: "auto" });
    // The thread has a repository (a clone), so the checks run on its turn.
    const repositoriesFor = Workspace.prototype.repositoriesFor;
    vi.spyOn(Workspace.prototype, "repositoriesFor").mockImplementation(function (this: Workspace, t) {
      return t.threadId === s.child.id ? [{ name: "garden", account: "forge", kind: "forgejo", host: "git.example", path: "/workspace/repos/garden", reachable: true }] as ReturnType<typeof repositoriesFor> : repositoriesFor.call(this, t);
    });
    s.model.respond(c => c.messages.some(m => m.role === "tool") ? { text: "Done." } : bash("echo built"));
    const stream = s.ada.events(`${s.childPath}/events`);
    await s.ada.post(`${s.childPath}/messages`, { text: "Build it" });
    await stream.until(e => e.type === "turn_end");
    stream.close();
    const notices = async () => (await s.ada.get<MessagePage>(`${s.childPath}/messages`)).body.messages.filter((m) => m.role === "notice").map((m) => m.parts[0]);
    // The checks ran once on the agent's reply, and passed.
    await vi.waitFor(async () => expect(await notices()).toEqual([{ type: "delegation", text: "`npm test`", status: "checks-passed" }]));
    expect(s.runs.filter((r) => r.some((a) => a.includes("npm test")))).toEqual([["sh", "-c", "cd \"$1\" && sh -c \"$2\" 2>&1", "sh", "/workspace/repos/garden", "npm test"]]);
  });
});

const summary = (command: string) => approvalSummary({ tool: "bash", args: { command } });

describe("an approval's summary", () => {
  it("distinguishes the commands the project chat had to open threads to see", () => {
    expect(summary('cd "/workspace/repos/beds" && gh pr merge 7 --merge --body "Private notes"')).toBe("bash: gh pr merge #7");
    expect(summary('gh issue create --title "Beds" --body "Private notes"')).toBe("bash: gh issue create");
    expect(summary("du -sh /var/lib && df -h")).toBe("bash: du (disk usage)");
    expect(summary("cd /thread-workspaces/web%2Ffake/repos/beds && git status")).toBe("bash: git status in another thread’s workspace");
    expect(approvalSummary({ tool: "bash", args: { command: "git push origin --delete lyrica/beds" }, suspect: true, warning: "This deletes a branch, or a stash with its changes." })).toBe("bash: git push (branch or stash deletion)");
  });

  it("does not repeat a short body, a secret in a path, or a value in an unknown tool's arguments", () => {
    expect(summary('gh issue create --body "PRIVATE"')).toBe("bash: gh issue create");
    expect(summary('curl --header "Authorization: Bearer PRIVATE" https://example.test/token/PRIVATE')).toBe("bash: shell command");
    expect(summary("echo PRIVATE\ngh pr merge 7")).toBe("bash: shell command");
    expect(approvalSummary({ tool: "read", args: { path: "/thread-workspaces/web%2Ffake/PRIVATE" } })).toBe("read: file in another thread’s workspace");
    expect(approvalSummary({ tool: "write", args: { path: "/tmp/PRIVATE", content: "PRIVATE" } })).toBe("write: file");
    expect(approvalSummary({ tool: "browse", args: { browse: "Send form with PRIVATE" } })).toBe("browse: browser action");
    expect(approvalSummary({ tool: "create_issue", args: { body: "PRIVATE" }, serverTool: "create_issue" })).toBe("create_issue");
    expect(approvalSummary({ tool: "propose_plan", args: { plan: "PRIVATE" } })).toBe("Plan");
  });
});
