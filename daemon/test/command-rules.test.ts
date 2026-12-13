import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMAND_RULES, Sandbox, Workspace, type ExecutionTarget } from "@lyrica/core";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";
import type { EndpointInfo, MessagePage, PermissionRequest, ThreadSettings, ThreadSummary } from "../src/api.ts";

afterEach(() => vi.restoreAllMocks());
async function setup(runCommand = (_command: string) => Buffer.from("ran")) {
  const commands: string[] = [];
  const runs: string[][] = [];
  vi.spyOn(Workspace.prototype, "targetFor").mockImplementation(() => ({
    name: "sandbox", cwd: async () => "/workspace", folders: () => [],
    run: async (argv: string[]) => { runs.push(argv); return { code: 0, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) }; },
    ops: () => ({ bash: { exec: async (command: string, _cwd: string, opts: { onData: (b: Buffer) => void }) => { // A save before a command that throws work away (extension/src/workspace.ts) isn't one of hers.
      if (!command.includes("refs/lyrica/saved")) commands.push(command); opts.onData(runCommand(command)); return { exitCode: 0 }; } } }),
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

/** A request is the evidence judge's: its own prompt (with the turn's calls) or its question after the conversation. */
const judging = (c: { messages: unknown[] }) => JSON.stringify(c.messages).includes("<tool_calls>") || JSON.stringify(c.messages.at(-1) ?? "").includes("<evidence-judge>");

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
  it("are set on the project chat only, and run when a code thread of the project ends a turn that changed something", async () => {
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
    await s.ada.patch(`${s.childPath}/settings`, { code: true, mode: "auto", evidence: "auto" });
    // Code mode runs on the Coding model, the workers endpoint here; so does the evidence judge (Automatic, the model being local), which sees the turn's calls.
    let judged = 0;
    s.sub.respond(c => {
      if (judging(c)) return { text: ++judged === 1 ? '{"verdict":"continue","reason":"Nothing shows the build ran.","next":"Run it."}' : '{"verdict":"done"}' };
      return c.messages.some(m => m.role === "tool") ? { text: "Done." } : bash("echo built");
    });
    const stream = s.ada.events(`${s.childPath}/events`);
    await s.ada.post(`${s.childPath}/messages`, { text: "Build it" });
    await stream.until(e => e.type === "turn_end");
    stream.close();
    const notices = async () => (await s.ada.get<MessagePage>(`${s.childPath}/messages`)).body.messages.filter((m) => m.role === "notice").map((m) => m.parts[0]);
    // The checks ran on her reply, then the judge sent her back once, unseen, and her next reply was checked and judged again.
    await vi.waitFor(async () => expect(await notices()).toEqual([
      { type: "delegation", text: "`npm test`", status: "checks-passed" },
      { type: "delegation", text: "Nothing shows the build ran.", status: "evidence-not-shown" },
      { type: "delegation", text: "`npm test`", status: "checks-passed" },
      { type: "delegation", text: "The tool results bear the reply out.", status: "evidence-checked" },
    ]));
    expect(JSON.stringify(s.sub.requests)).toContain("isn't borne out by this turn's tool results: Nothing shows the build ran. Next: Run it.");
    expect(s.runs.filter((r) => r.some((a) => a.includes("npm test")))).toEqual([["sh", "-c", "npm test 2>&1"], ["sh", "-c", "npm test 2>&1"]]);
  });

  it("judges on Automatic only on a local code model, on On on any, and never on Off; a local-only thread's judge stays local", async () => {
    const s = await setup();
    const cloud = await fakeOpenAI({ models: [{ id: "cloud" }] });
    const u = `/api/u/${s.rt.ada.id}`;
    const gpt = { offeringId: (await s.ada.post<EndpointInfo>(`${u}/endpoints`, { name: "openrouter", kind: "cloud", baseUrl: cloud.baseUrl })).body.models[0]!.id };
    const worker = { offeringId: (await s.ada.get<EndpointInfo[]>(`${u}/endpoints`)).body.find((e) => e.name === "workers")!.models[0]!.id };
    expect((await s.ada.put(`${u}/columns/general/code`, { models: [gpt, worker] })).status).toBe(200);
    expect((await s.ada.put(`${u}/columns/private/code`, { model: worker })).status).toBe(200);
    const judgeRequests = (m: { requests: { messages: unknown[] }[] }) => m.requests.filter((c) => judging(c)).length;
    // Each turn runs a command, then says done; the judge is answered with a done verdict wherever it asks.
    const answer = (c: { messages: { role: string }[] }) => judging(c) ? { text: '{"verdict":"done"}' } : c.messages.at(-1)!.role === "tool" ? { text: "Done." } : bash("echo built");
    cloud.respond(answer);
    s.sub.respond(answer);
    // A new thread starts with the judge Off; Automatic is a choice.
    expect((await s.ada.patch<ThreadSettings>(`${s.childPath}/settings`, { code: true, mode: "auto" })).body.evidence).toBe("off");
    expect((await s.ada.patch<ThreadSettings>(`${s.childPath}/settings`, { evidence: "auto" })).body.evidence).toBe("auto");
    expect((await s.ada.patch(`${s.childPath}/settings`, { evidence: "sometimes" })).status).toBe(400);
    const messages = async () => (await s.ada.get<MessagePage>(`${s.childPath}/messages`)).body.messages;
    const judgements = async () => (await messages()).filter((m) => m.role === "notice" && m.parts[0]?.type === "delegation" && m.parts[0].status === "evidence-checked").length;
    // Each turn ends with her "Done."; the stream replays the last turn's end, so the reply count is what is waited on.
    const turn = async (n: number) => {
      await s.ada.post(`${s.childPath}/messages`, { text: "Build it" });
      await vi.waitFor(async () => expect((await messages()).filter((m) => m.role === "assistant" && m.parts[0]?.type === "text").length).toBe(n), { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 300)); // the judge's notice, if any, lands after the reply
    };
    // Automatic: the general list's first model is a cloud one, so the turn runs there and nothing is judged.
    await turn(1);
    expect([judgeRequests(cloud), judgeRequests(s.sub), await judgements()]).toEqual([0, 0, 0]);
    // On: the judge runs on the list's first model, the cloud one.
    expect((await s.ada.patch<ThreadSettings>(`${s.childPath}/settings`, { evidence: "on" })).body.evidence).toBe("on");
    await turn(2);
    expect([judgeRequests(cloud), judgeRequests(s.sub), await judgements()]).toEqual([1, 0, 1]);
    // The same thread switched to local-only, by its project chat, whose switch covers its threads: the judge's tool results and reply reach only the local model.
    expect((await s.ada.patch(`${s.childPath}/settings`, { localOnly: true })).status).toBe(400);
    expect((await s.ada.patch(`${s.path}/settings`, { localOnly: true })).status).toBe(200);
    expect((await s.ada.get<ThreadSettings>(`${s.childPath}/settings`)).body.localOnly).toBe(true);
    const cloudSaw = cloud.requests.length;
    await turn(3);
    expect([judgeRequests(cloud), judgeRequests(s.sub), await judgements()]).toEqual([1, 1, 2]);
    // The cloud model saw nothing of that turn, not its tool calls either.
    expect(cloud.requests.length).toBe(cloudSaw);
    // Off: nothing is judged, on any model.
    expect((await s.ada.patch<ThreadSettings>(`${s.childPath}/settings`, { evidence: "off" })).body.evidence).toBe("off");
    await turn(4);
    expect([judgeRequests(cloud), judgeRequests(s.sub), await judgements()]).toEqual([1, 1, 2]);
    // A project's New threads value is kept and cleared on the project, and refused when it isn't a setting.
    expect((await s.ada.patch<ThreadSummary>(s.path, { threadsEvidence: "off" })).body.projectSettings!.threadsEvidence).toBe("off");
    expect((await s.ada.patch<ThreadSummary>(s.path, { threadsThinking: "high" })).body.projectSettings!.threadsEvidence).toBe("off");
    expect((await s.ada.patch(s.path, { threadsEvidence: "always" })).status).toBe(400);
    expect((await s.ada.patch<ThreadSummary>(s.path, { threadsEvidence: null })).body.projectSettings!.threadsEvidence).toBeUndefined();
  });
});
