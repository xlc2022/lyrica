import { describe, expect, it, vi } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { testMcpServer } from "../../core/test/mcp-server.ts";
import type { DelegationEvent, EndpointInfo, McpServerInfo, MessagePage, NotificationPage, PermissionRequest, Subagents, ThreadEvent, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

/**
 * Ada with a thread whose chat model and subagent models are on two fake
 * servers, so the parent's and the subagents' scripted replies never mix.
 */
async function setup(opts: Parameters<typeof daemon>[1] = {}) {
  const rt = await runtime();
  const dm = await daemon(rt, opts);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const parent = await fakeOpenAI({ label: "parent", models: [{ id: "chat-model" }] });
  const sub = await fakeOpenAI({ label: "sub", models: [{ id: "sub-model" }] });
  await localModel(ada, rt.ada.id, parent.baseUrl, "chat-model");
  const subs = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "subs", kind: "local", baseUrl: sub.baseUrl })).body;
  for (const task of ["subagent.cheap", "subagent.strong"]) await ada.put(`/api/u/${rt.ada.id}/columns/general/${task}`, { model: { offeringId: subs.models[0]!.id } });
  const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "parent" })).body;
  const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
  return { rt, ...dm, ada, parent, sub, thread, path };
}

const is = (type: ThreadEvent["type"]) => (e: ThreadEvent) => e.type === type;
const delegation = (type: DelegationEvent["type"]) => (e: ThreadEvent) => e.type === "delegation" && e.event.type === type;
const background = (task: string) => ({ tools: [{ name: "delegate", args: { task, role: "scout", background: true } }] });

describe("delegation in lyricad", () => {
  it("streams a background run's events, and delivers its result into the live thread", async () => {
    const { rt, d, ada, parent, sub, path, thread } = await setup();
    parent.reply(background("find the seed list"), { text: "I've sent a scout." });
    sub.reply({ text: "The seed list is in the shed." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "where's the seed list?" });
    await stream.until(is("notice"));
    const started = stream.events.find((e) => e.event.type === "delegation" && e.event.event.type === "started")!.event as Extract<ThreadEvent, { type: "delegation" }>;
    expect(started.event).toMatchObject({ parentThreadId: thread.id, role: "scout" });
    await stream.until(delegation("finished"));
    const notice = stream.events.find((e) => e.event.type === "notice")!.event;
    expect(notice).toMatchObject({ type: "notice", text: expect.stringContaining("The seed list is in the shed."), status: "finished" });
    stream.close();

    // Stored too, as a notice, and the subagent's thread lists under its parent with its usage.
    // The stored delegate call and the delivered result name the subagent's thread, so their cards can open it.
    // (Live, a background call returns before its subagents exist; their `started` events carry each thread.)
    const ref = { pool: "general", id: started.event.threadId };
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    const parts = page.messages.flatMap((m) => m.parts);
    expect(parts.find((p) => p.type === "tool" && p.name === "delegate")).toMatchObject({ threads: [ref] });
    expect(parts.find((p) => p.type === "delegation")).toMatchObject({ threads: [ref] });
    expect(page.messages.filter((m) => m.role === "notice")).toEqual([
      expect.objectContaining({ parts: [expect.objectContaining({ type: "delegation", status: "finished", text: expect.stringContaining("in the shed") })] }),
    ]);
    const subs = (await ada.get<Subagents>(`${path}/subagents`)).body;
    // Its title is its thread's, after the role.
    expect(subs.runs).toEqual([expect.objectContaining({ role: "scout", status: "finished", thread: started.event.threadId, title: "find the seed list" })]);
    expect(subs.usage.inputTokens).toBeGreaterThan(0);
    // Subagents live in their delegate cards, not the thread list; a child thread (a fork) nests under its parent.
    const own = d.services!.memory.openThreadView(rt.ada.id, "general");
    const fork = own.own.createThread({ interface: "web", parent: thread.id, title: "a fork" });
    own.close();
    const list = (await ada.get<ThreadSummary[]>(`/api/u/${rt.ada.id}/threads`)).body;
    expect(list.map((t) => t.id)).toEqual([thread.id]);
    expect(list[0]!.children.map((c) => c.id)).toEqual([fork.id]);

    // The agent's next turn sees the result.
    parent.reply({ text: "It's in the shed." });
    const next = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "so?" });
    await next.until(is("turn_end"));
    next.close();
    expect(JSON.stringify(parent.requests.at(-1)!.messages)).toContain("The seed list is in the shed.");
  });

  it("names a foreground run's subagent threads, with their role and model, on the delegate call as it ends and once stored", async () => {
    const { ada, parent, sub, path } = await setup();
    parent.reply({ tools: [{ name: "delegate", args: { task: "check the shed", role: "scout" } }] }, { text: "Checked." });
    sub.reply({ text: "Seeds found." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "check" });
    await stream.until(is("turn_end"));
    const child = (stream.events.find((e) => e.event.type === "delegation")!.event as Extract<ThreadEvent, { type: "delegation" }>).event.threadId;
    const started = stream.events.map((e) => e.event).filter((e): e is Extract<ThreadEvent, { type: "delegation" }> => e.type === "delegation").map((e) => e.event).find((e) => e.type === "started");
    expect(started).toMatchObject({ role: "scout", model: expect.any(String) });
    const ref = { pool: "general", id: child, role: "scout", model: (started as { model: string }).model };
    expect(stream.events.find((e) => e.event.type === "tool_end")!.event).toMatchObject({ name: "delegate", threads: [ref] });
    stream.close();
    const stored = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.name === "delegate");
    expect(stored).toMatchObject({ threads: [ref] });
  });

  it("Lock stops the user's runs", async () => {
    const { rt, base, ada, parent, sub, path } = await setup();
    parent.reply(background("ask me something"), { text: "Sent." });
    sub.reply({ tools: [{ name: "ask_parent", args: { question: "Which shed?" } }] });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "go" });
    await stream.until(delegation("question"));
    stream.close();
    await ada.post(`/api/u/${rt.ada.id}/lock`);
    const again = await login(base, "ada", "pw");
    const subs = (await again.get<Subagents>(`${path}/subagents`)).body;
    expect(subs.runs.map((r) => r.status)).toEqual(["stopped"]);
  });

  it("forgetting a parent forgets its subagents' threads and records", async () => {
    const { rt, ada, parent, sub, path } = await setup();
    parent.reply(background("look around"), { text: "Sent." });
    sub.reply({ text: "Done looking." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "look around" });
    await stream.until(delegation("finished"));
    const child = (stream.events.find((e) => e.event.type === "delegation")!.event as Extract<ThreadEvent, { type: "delegation" }>).event.threadId;
    stream.close();

    expect((await ada.del(path)).status).toBe(200);
    expect((await ada.get(`/api/u/${rt.ada.id}/threads/general/${enc(child)}`)).status).toBe(404);
    const all = (await ada.get<ThreadSummary[]>(`/api/u/${rt.ada.id}/threads?all=1`)).body;
    expect(all).toEqual([]);
    // Done: no delete runs for the dialog to show, and deleting it again finds nothing.
    expect((await ada.get(`${path}/deleting`)).status).toBe(404);
    expect((await ada.del(path)).status).toBe(404);
  });

  it("keeps roles and saved workflows per user", async () => {
    const { rt, ada } = await setup();
    const roles = `/api/u/${rt.ada.id}/roles`;
    const put = await ada.put<{ name: string; custom: boolean }[]>(`${roles}/gardener`, {
      description: "Knows plants", prompt: "You know plants.", tier: "cheap", tools: ["read"], readOnly: true, thinking: "off",
    });
    expect(put.body.find((r) => r.name === "gardener")).toMatchObject({ custom: true });
    expect(put.body.find((r) => r.name === "scout")).toMatchObject({ custom: false });
    // Bad values are refused with the reason, never a 500.
    const ok = { description: "", prompt: "x", tier: "cheap", tools: [], readOnly: false, thinking: "off" };
    for (const [name, bad, why] of [
      ["Bad Name", {}, /role names/], ["x", { tier: "huge" }, /tier/], ["x", { thinking: "lots" }, /thinking/],
      ["x", { tier: undefined }, /tier/], ["x", { prompt: "" }, /prompt/], ["x", { tools: "read" }, /tools/],
    ] as const) {
      const r = await ada.put<{ error: string }>(`${roles}/${encodeURIComponent(name)}`, { ...ok, ...bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.error).toMatch(why);
    }
    expect((await ada.del<{ name: string }[]>(`${roles}/gardener`)).body.map((r) => r.name)).not.toContain("gardener");

    const flows = `/api/u/${rt.ada.id}/workflows`;
    const saved = await ada.put<{ name: string }[]>(`${flows}/review`, { description: "Write then check", spec: { loop: { task: "{input}" } } });
    expect(saved.body.map((w) => w.name)).toEqual(["review"]);
    expect((await ada.put(`${flows}/empty`, { description: "", spec: { chain: [] } })).status).toBe(400);
    // A model named by its label is saved by its offering ID, so renaming the endpoint breaks nothing.
    const named = await ada.put<{ name: string; spec: { chain: { model?: string }[] } }[]>(`${flows}/named`, { description: "", spec: { chain: [{ task: "{input}", model: "subs/sub-model" }] } });
    const subs = (await ada.get<EndpointInfo[]>(`/api/u/${rt.ada.id}/endpoints`)).body.find((e) => e.name === "subs")!;
    expect(named.body.find((w) => w.name === "named")!.spec.chain[0]!.model).toBe(subs.models[0]!.id);
    expect((await ada.put<{ error: string }>(`${flows}/nope`, { description: "", spec: { chain: [{ task: "x", model: "subs/nothing" }] } })).body.error).toMatch(/no model subs\/nothing/);
  });
});

describe("talking with subagents in lyricad", () => {
  const started = (stream: { events: { event: ThreadEvent }[] }) =>
    (stream.events.find((e) => e.event.type === "delegation" && e.event.event.type === "started")!.event as Extract<ThreadEvent, { type: "delegation" }>).event;
  const permission = (stream: { events: { event: ThreadEvent }[] }) => stream.events.find((e) => e.event.type === "permission")!.event as PermissionRequest;

  it("asks for a writer subagent's command in its thread and its parent's; the first answer wins", async () => {
    const { rt, ada, parent, sub, path } = await setup();
    await ada.patch(`${path}/settings`, { mode: "acceptEdits" });
    parent.reply({ tools: [{ name: "delegate", args: { task: "run two commands", role: "worker", background: true } }] }, { text: "A worker is on it." });
    sub.respond((r) => {
      const results = r.messages.filter((m) => m.role === "tool").length;
      return results < 2 ? { tools: [{ name: "bash", args: { command: `echo ${results + 1}` } }] } : { text: "Ran what I could." };
    });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "start the worker" });
    await stream.until(is("permission"));
    const a = permission(stream);
    expect(a).toMatchObject({ tool: "bash", args: { command: "echo 1" }, subagent: { role: "worker", runId: expect.any(String), parentThreadId: expect.any(String) } });
    expect(a.subagent!.threadId).toBe(started(stream).threadId);
    expect(sub.requests).toHaveLength(1);

    // The subagent's own thread shows the same request, and either view may answer it.
    const childPath = `/api/u/${rt.ada.id}/threads/general/${enc(a.subagent!.threadId)}`;
    const child = ada.events(`${childPath}/events`);
    await child.until(is("hello"));
    expect((child.events[0]!.event as { permissions: PermissionRequest[] }).permissions.map((p) => p.requestId)).toEqual([a.requestId]);
    // One notification for it, opening the parent.
    const asks = (await ada.get<NotificationPage>(`/api/u/${rt.ada.id}/notifications?type=permission`)).body.items;
    expect(asks.map((n) => [n.id, n.thread?.id])).toEqual([[`permission:${a.requestId}`, a.subagent!.parentThreadId]]);
    expect((await ada.post(`${childPath}/permissions/${a.requestId}`, { allow: true })).status).toBe(200);
    expect((await ada.post(`${path}/permissions/${a.requestId}`, { allow: false })).status).toBe(404);
    await stream.until((e) => e.type === "permission_end" && e.requestId === a.requestId);
    await child.until((e) => e.type === "permission_end" && e.requestId === a.requestId);
    for (const s of [stream, child]) expect(s.events.find((e) => e.event.type === "permission_end")!.event).toMatchObject({ allowed: true, reason: "answered" });

    // The next is denied from the parent's view: that call alone is refused, and the subagent is told.
    await child.until((e) => e.type === "permission" && e.requestId !== a.requestId);
    const b = child.events.map((e) => e.event).find((e): e is Extract<ThreadEvent, { type: "permission" }> => e.type === "permission" && e.requestId !== a.requestId)!;
    expect(b.args).toEqual({ command: "echo 2" });
    await ada.post(`${path}/permissions/${b.requestId}`, { allow: false });
    await stream.until((e) => e.type === "notice" && e.status === "finished");
    child.close();
    stream.close();
    const results = sub.requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
    expect(results).toHaveLength(2);
    expect(results[0]).not.toContain("Not approved");
    expect(results[1]).toContain("Not approved");
  });

  it("asks for a writer subagent's writing MCP call in both threads, and Allow in this thread holds only in the subagent's", async () => {
    const house = await testMcpServer();
    try {
      const { rt, d, ada, parent, sub, path } = await setup();
      const added = await ada.post<McpServerInfo>(`/api/u/${rt.ada.id}/mcp-servers`, { name: "house", url: house.url, pool: "general" });
      expect(added.body).toMatchObject({ name: "house", tools: 2, state: { kind: "online" }, hasToken: false });
      // A server is a URL or a command, checked as one or the other before anything is saved.
      expect((await ada.post<{ error: string }>(`/api/u/${rt.ada.id}/mcp-servers`, { name: "local", url: house.url, command: "npx", pool: "general" })).body.error).toMatch(/not both/);
      expect((await ada.post<{ error: string }>(`/api/u/${rt.ada.id}/mcp-servers`, { name: "local", command: "$HOME/server", env: "KEY", pool: "general" })).body.error).toMatch(/needs a value|sandbox's PATH/);
      await ada.patch(`${path}/settings`, { mode: "auto", mcpServers: ["house"] });
      parent.reply({ tools: [{ name: "delegate", args: { task: "turn on the lamp twice", role: "worker", background: true } }] }, { text: "A worker is on it." });
      sub.respond((r) => {
        const results = r.messages.filter((m) => m.role === "tool").length;
        if (results === 0) return { tools: [{ name: "tool_search", args: { query: "turn on" } }] };
        return results < 3 ? { tools: [{ name: "mcp__house__turn_on", args: { entity: "lamp" } }] } : { text: "The lamp is on." };
      });
      const stream = ada.events(`${path}/events`);
      await ada.post(`${path}/messages`, { text: "lamp please" });
      await stream.until(is("permission"));
      const a = permission(stream);
      expect(a).toMatchObject({ tool: "mcp__house__turn_on", server: "house", serverTool: "turn_on", args: { entity: "lamp" }, subagent: { role: "worker" } });
      const childPath = `/api/u/${rt.ada.id}/threads/general/${enc(a.subagent!.threadId)}`;
      const child = ada.events(`${childPath}/events`);
      await child.until(is("hello"));
      expect((child.events[0]!.event as { permissions: PermissionRequest[] }).permissions.map((p) => p.requestId)).toEqual([a.requestId]);
      // One notification for it, opening the parent.
      const asks = (await ada.get<NotificationPage>(`/api/u/${rt.ada.id}/notifications?type=permission`)).body.items;
      expect(asks.map((n) => [n.id, n.thread?.id])).toEqual([[`permission:${a.requestId}`, a.subagent!.parentThreadId]]);
      // Allowed in this thread: the second call runs without asking, and the parent's thread didn't gain it.
      expect((await ada.post(`${path}/permissions/${a.requestId}`, { allow: true, allowInThread: true })).status).toBe(200);
      await stream.until((e) => e.type === "notice" && e.status === "finished");
      child.close();
      stream.close();
      expect(house.calls.map((c) => c.tool)).toEqual(["turn_on", "turn_on"]);
      expect(stream.events.filter((e) => e.event.type === "permission")).toHaveLength(1);
      const ws = d.services!.workspace.settings(rt.ada.id);
      expect(ws.toolAllowedInThread(a.subagent!.threadId, "house", "turn_on")).toBe(true);
      expect(ws.toolAllowedInThread(a.subagent!.parentThreadId, "house", "turn_on")).toBe(false);
    } finally {
      await house.close();
    }
  });

  it("gives a read-only subagent its parent's MCP servers, and an offline one none", async () => {
    const house = await testMcpServer();
    try {
      const { rt, d, ada, parent, sub, path } = await setup();
      await ada.post(`/api/u/${rt.ada.id}/mcp-servers`, { name: "house", url: house.url, pool: "general" });
      await ada.patch(`${path}/settings`, { mcpServers: ["house"] });
      const ws = d.services!.workspace.settings(rt.ada.id);
      const run = async (args: Record<string, unknown>, text: string) => {
        parent.reply({ tools: [{ name: "delegate", args: { task: "look at the lamp", role: "scout", ...args } }] }, { text: "Done." });
        sub.reply({ text: "Looked." });
        const stream = ada.events(`${path}/events`);
        await ada.post(`${path}/messages`, { text });
        await stream.until(is("turn_end"));
        stream.close();
        return { offered: (sub.requests.at(-1)!.tools ?? []).map((t) => t.function.name), servers: ws.thread(started(stream).threadId).mcpServers };
      };
      // Read-only: the server and tool_search, so it can look things up; a call not marked read-only still asks.
      const scout = await run({}, "look");
      expect(scout.offered).toContain("tool_search");
      expect(scout.servers).toEqual(["house"]);
      // Offline: none, since a server is reached outside its sandbox's network.
      const offline = await run({ internet: false }, "look offline");
      expect(offline.offered.some((t) => t === "tool_search" || t.startsWith("mcp__"))).toBe(false);
      expect(offline.servers).toEqual([]);
    } finally {
      await house.close();
    }
  });

  it("runs a read-only subagent's MCP call without a card when the tool is allowed in its parent's thread", async () => {
    const house = await testMcpServer();
    try {
      const { rt, d, ada, parent, sub, path, thread } = await setup();
      await ada.post(`/api/u/${rt.ada.id}/mcp-servers`, { name: "house", url: house.url, pool: "general" });
      await ada.patch(`${path}/settings`, { mode: "auto", mcpServers: ["house"] });
      const scout = async (text: string) => {
        parent.reply({ tools: [{ name: "delegate", args: { task: "look at the lamp", role: "scout" } }] }, { text: "Done." });
        sub.respond((r) => {
          const results = r.messages.filter((m) => m.role === "tool").length;
          if (results === 0) return { tools: [{ name: "tool_search", args: { query: "turn on" } }] };
          return results < 2 ? { tools: [{ name: "mcp__house__turn_on", args: { entity: "lamp" } }] } : { text: "Looked." };
        });
        const stream = ada.events(`${path}/events`);
        await ada.post(`${path}/messages`, { text });
        await stream.until(is("turn_end"));
        stream.close();
        return stream.events.filter((e) => e.event.type === "permission").length;
      };
      // Allowed in the parent's thread: the person's yes covers the scout working for it.
      d.services!.workspace.settings(rt.ada.id).allowToolInThread(thread.id, "house", "turn_on");
      expect(await scout("look")).toBe(0);
      expect(house.calls).toHaveLength(1);
    } finally {
      await house.close();
    }
  });

  it("runs a read-only subagent's MCP call without a card in Bypass with the server's Allow bypass on", async () => {
    const house = await testMcpServer();
    try {
      const { rt, ada, parent, sub, path } = await setup();
      await ada.post(`/api/u/${rt.ada.id}/mcp-servers`, { name: "house", url: house.url, pool: "general" });
      await ada.put(`/api/u/${rt.ada.id}/mode`, { bypass: true });
      await ada.patch(`/api/u/${rt.ada.id}/mcp-servers/house`, { bypass: true });
      await ada.patch(`${path}/settings`, { mode: "bypass", mcpServers: ["house"] });
      parent.reply({ tools: [{ name: "delegate", args: { task: "look at the lamp", role: "scout" } }] }, { text: "Done." });
      sub.respond((r) => {
        const results = r.messages.filter((m) => m.role === "tool").length;
        if (results === 0) return { tools: [{ name: "tool_search", args: { query: "turn on" } }] };
        return results < 2 ? { tools: [{ name: "mcp__house__turn_on", args: { entity: "lamp" } }] } : { text: "Looked." };
      });
      const stream = ada.events(`${path}/events`);
      await ada.post(`${path}/messages`, { text: "look" });
      await stream.until(is("turn_end"));
      stream.close();
      expect(stream.events.some((e) => e.event.type === "permission")).toBe(false);
      expect(house.calls).toHaveLength(1);
    } finally {
      await house.close();
    }
  });

  it("holds a subagent's call nobody answers during its turn, and the person's yes tells the parent, which continues it and the call runs once", async () => {
    const { rt, d, ada, parent, sub, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    parent.reply({ tools: [{ name: "delegate", args: { task: "say hi", role: "worker" } }] }, { text: "It waits on you." });
    sub.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting on the person." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("turn_end"));
    const held = stream.events.map((e) => e.event).filter((e): e is ThreadEvent & PermissionRequest => e.type === "permission").at(-1)!;
    expect(held).toMatchObject({ tool: "bash", held: true, subagent: { role: "worker" } });
    expect(stream.events.some((e) => e.event.type === "permission_end")).toBe(false);
    expect(JSON.stringify(sub.requests[1]!.messages)).toContain("stays on the person's card");

    // Woken by the yes, the parent continues the subagent, whose same call runs with no new card.
    parent.reply({ tools: [{ name: "delegate", args: { action: "message", id: held.subagent!.runId, message: "Go ahead." } }] }, { text: "Done." });
    sub.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Said hi." });
    const from = stream.events.length;
    expect((await ada.post(`${path}/permissions/${held.requestId}`, { allow: true })).status).toBe(200);
    await stream.until(is("turn_end"), from);
    expect(JSON.stringify(parent.requests[2]!.messages)).toContain("The person allowed the call your worker subagent");
    expect(stream.events.slice(from).some((e) => e.event.type === "permission")).toBe(false);
    const results = (sub.requests.at(-1)!.messages as { role: string; content: unknown }[]).filter((m) => m.role === "tool");
    expect(JSON.stringify(results.at(-1)!.content)).not.toContain("stays on the person's card");
    // The yes was used, and none is left in either thread.
    expect(d.services!.workspace.settings(rt.ada.id).held(held.subagent!.threadId)).toBeUndefined();
    expect(d.services!.workspace.settings(rt.ada.id).held(held.subagent!.parentThreadId)).toBeUndefined();
    stream.close();
  });

  it("keeps the person's yes for a background subagent past the parent's turn, until that subagent ends", async () => {
    const { rt, d, ada, parent, sub, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    parent.reply({ tools: [{ name: "delegate", args: { task: "say hi", role: "worker", background: true } }] }, { text: "Sent." });
    sub.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting on the person." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi" });
    await stream.until(is("notice"));
    const held = stream.events.map((e) => e.event).filter((e): e is ThreadEvent & PermissionRequest => e.type === "permission").at(-1)!;
    expect(held).toMatchObject({ tool: "bash", held: true });
    await vi.waitFor(() => expect(d.services!.host.busy(rt.ada.id, "general", held.subagent!.parentThreadId)).toBe(false));

    // The subagent repeats the call only after the parent's turn has ended.
    let release!: () => void;
    const parentDone = new Promise<void>((r) => { release = r; });
    parent.reply({ tools: [{ name: "delegate", args: { action: "message", id: held.subagent!.runId, message: "Go ahead." } }] }, { text: "It goes on." });
    let calls = 0;
    sub.respond(async () => {
      if (++calls > 1) return { text: "Said hi." };
      await parentDone;
      return { tools: [{ name: "bash", args: { command: "echo hi" } }] };
    });
    const from = stream.events.length;
    expect((await ada.post(`${path}/permissions/${held.requestId}`, { allow: true })).status).toBe(200);
    await stream.until(is("turn_end"), from);
    const settings = d.services!.workspace.settings(rt.ada.id);
    expect(settings.held(held.subagent!.threadId)).toMatchObject({ grant: expect.any(String) });
    release();
    await stream.until(delegation("finished"), from);
    expect(stream.events.slice(from).some((e) => e.event.type === "permission")).toBe(false);
    expect(settings.held(held.subagent!.threadId)).toBeUndefined();
    stream.close();
  });

  it("keeps the person's yes for a subagent its parent can't continue yet, since another of its run still works", async () => {
    const { rt, d, ada, parent, sub, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    parent.reply({ tools: [{ name: "delegate", args: { tasks: [{ task: "say hi", role: "worker" }, { task: "count slowly", role: "scout" }], background: true } }] }, { text: "Sent." });
    let release!: () => void;
    const counted = new Promise<void>((r) => { release = r; });
    let asked = 0;
    sub.respond(async (r) => {
      if (JSON.stringify(r.messages).includes("count slowly")) { await counted; return { text: "Counted." }; }
      // The call, then the end of its turn while the card waits; continued, the same call again.
      return ++asked % 2 ? { tools: [{ name: "bash", args: { command: "echo hi" } }] } : { text: "Said what I could." };
    });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "say hi and count" });
    await stream.until((e) => e.type === "permission" && !!e.held);
    const held = stream.events.map((e) => e.event).filter((e): e is ThreadEvent & PermissionRequest => e.type === "permission").at(-1)!;
    const idle = () => vi.waitFor(() => expect(d.services!.host.busy(rt.ada.id, "general", held.subagent!.parentThreadId)).toBe(false));
    await idle();
    await stream.until((e) => delegation("finished")(e));
    // Told of the yes, the parent can only wait: the other one still works.
    parent.reply({ text: "I'll continue it once the count is done." });
    let from = stream.events.length;
    await ada.post(`${path}/permissions/${held.requestId}`, { allow: true });
    await stream.until(is("turn_end"), from);
    const settings = d.services!.workspace.settings(rt.ada.id);
    expect(settings.held(held.subagent!.threadId)).toMatchObject({ grant: expect.any(String) });
    release();
    await stream.until(is("notice"), from);
    await idle();
    // The run has ended: continued, the same call runs with no new card.
    parent.reply({ tools: [{ name: "delegate", args: { action: "message", id: held.subagent!.runId, thread: held.subagent!.threadId, message: "Go ahead." } }] }, { text: "It goes on." });
    from = stream.events.length;
    await ada.post(`${path}/messages`, { text: "is it done?" });
    await stream.until(delegation("finished"), from);
    expect(stream.events.slice(from).some((e) => e.event.type === "permission")).toBe(false);
    await vi.waitFor(() => expect(settings.held(held.subagent!.threadId)).toBeUndefined());
    stream.close();
  });

  it("drops the person's yes for a background subagent that ends without using it, or that the parent never continued", async () => {
    const { rt, d, ada, parent, sub, path } = await setup({ permissionMs: 300 });
    await ada.patch(`${path}/settings`, { mode: "ask" });
    const settings = d.services!.workspace.settings(rt.ada.id);
    const stream = ada.events(`${path}/events`);
    for (const goesOn of [true, false]) {
      const begun = stream.events.length;
      parent.reply({ tools: [{ name: "delegate", args: { task: "say hi", role: "worker", background: true } }] }, { text: "Sent." });
      sub.reply({ tools: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "Waiting on the person." });
      await ada.post(`${path}/messages`, { text: "say hi" });
      await stream.until(is("notice"), begun);
      const held = stream.events.slice(begun).map((e) => e.event).filter((e): e is ThreadEvent & PermissionRequest => e.type === "permission").at(-1)!;
      await vi.waitFor(() => expect(d.services!.host.busy(rt.ada.id, "general", held.subagent!.parentThreadId)).toBe(false));
      if (goesOn) parent.reply({ tools: [{ name: "delegate", args: { action: "message", id: held.subagent!.runId, message: "Never mind." } }] }, { text: "It goes on." });
      else parent.reply({ text: "Not needed any more." });
      if (goesOn) sub.reply({ text: "Fine, nothing done." });
      const from = stream.events.length;
      await ada.post(`${path}/permissions/${held.requestId}`, { allow: true });
      if (goesOn) await stream.until(delegation("finished"), from);
      await stream.until(is("turn_end"), from);
      await vi.waitFor(() => expect(settings.held(held.subagent!.threadId)).toBeUndefined());
      await vi.waitFor(() => expect(d.services!.host.busy(rt.ada.id, "general", held.subagent!.parentThreadId)).toBe(false));
    }
    stream.close();
  });

  it("takes a user's message in a subagent's thread to the subagent, as theirs, and tells the parent", async () => {
    const { rt, base, ada, logs, parent, sub, path } = await setup();
    parent.reply(background("look around"), { text: "Sent." });
    sub.reply({ text: "Done looking." });
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: "look around" });
    await stream.until(delegation("finished"));
    const childId = started(stream).threadId;
    const childPath = `/api/u/${rt.ada.id}/threads/general/${enc(childId)}`;

    const marker = "MARKER-7731 check the attic too";
    sub.reply({ text: "The attic is empty." });
    expect((await ada.post(`${childPath}/messages`, { text: marker })).body).toEqual({ queued: false });
    await stream.until((e) => e.type === "notice" && e.status === "user_message");
    await stream.until((e) => e.type === "notice" && e.status === "finished" && e.text.includes("The attic is empty."));
    stream.close();
    const told = JSON.stringify(sub.requests.at(-1)!.messages);
    expect(told).toContain("Ada writes to you directly");
    expect(told).toContain(marker);
    expect(told).toContain("Done looking.");

    // Its thread shows who sent what; the parent has the note, linking to it.
    const messages = (await ada.get<MessagePage>(`${childPath}/messages`)).body.messages;
    expect(messages.filter((m) => m.role === "user").map((m) => [m.from, (m.parts[0] as { text: string }).text])).toEqual([
      [{ kind: "lyrica" }, "look around"], [{ kind: "user", userId: rt.ada.id, name: "Ada" }, marker],
    ]);
    const notes = (await ada.get<MessagePage>(`${path}/messages`)).body.messages.flatMap((m) => m.parts).filter((p) => p.type === "delegation" && p.status === "user_message");
    expect(notes).toEqual([expect.objectContaining({ threads: [{ pool: "general", id: childId, role: "scout", model: expect.any(String) }], text: expect.stringContaining(marker) })]);

    // Only someone who can open the parent may write there.
    const sam = await login(base, "sam", "pw2");
    expect((await sam.post(`/api/u/${rt.sam.id}/threads/general/${enc(childId)}/messages`, { text: "hi" })).status).toBe(404);
    expect((await sam.post(`${childPath}/messages`, { text: "hi" })).status).toBeGreaterThanOrEqual(401);
    expect(sub.requests.map((r) => JSON.stringify(r.messages)).join("")).not.toContain("\"hi\"");

    // No message text reaches the log.
    expect(logs.join("\n")).not.toContain("MARKER-7731");
  });
});
