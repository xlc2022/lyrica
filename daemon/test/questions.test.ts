import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { MessagePage, NotificationPage, QuestionCardData, ThreadEvent, ThreadSummary } from "../src/api.ts";
import { rootPart } from "../src/messages.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

const ask = { action: "ask", question: "Which change?", context: "Choose a scope.", options: [{ label: "Small", consequence: "Keep the scope narrow." }, { label: "Large", consequence: "Cover more cases." }], recommended: 1 };
async function setup() {
  const rt = await runtime();
  const dm = await daemon(rt);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  const ref = await localModel(ada, rt.ada.id, model.baseUrl);
  const u = `/api/u/${rt.ada.id}`;
  const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general" })).body;
  const path = `${u}/threads/general/${enc(thread.id)}`;
  const stream = ada.events(`${path}/events`);
  await stream.ready;
  const question = async () => {
    const from = stream.events.length;
    model.reply({ tools: [{ name: "threads", args: ask }] });
    model.reply({ text: "I can work on the reversible part." });
    expect((await ada.post(`${path}/messages`, { text: "Choose the scope." })).status).toBe(200);
    await stream.until(e => e.type === "turn_end", from);
    const summary = (await ada.get<ThreadSummary>(path)).body;
    expect(summary.question).toBeDefined();
    return summary.question!.n;
  };
  return { ...dm, rt, ada, model, ref, u, thread, path, stream, question };
}

/** Clears the Conversation model, as the Models page does, with the thread's session closed as it is after a while idle. */
async function noModel(s: Awaited<ReturnType<typeof setup>>) {
  expect((await s.ada.put(`${s.u}/columns/general/chat`, { model: null })).status).toBe(200);
  s.d.services!.host.reload(s.rt.ada.id, "general", s.thread.id);
}

/** Grants the thread an SSH machine "box": root steps and secrets are offered only with one (principle 8). */
function grantBox(s: Awaited<ReturnType<typeof setup>>) {
  const ws = s.d.services!.workspace.settings(s.rt.ada.id);
  ws.addMachine({ name: "box", host: "127.0.0.1", port: 22, username: "lyrica", root: null, pool: "general", limit: "ask", privateKey: "fake", offNetwork: false }, `SHA256:${"A".repeat(43)}`);
  ws.setThread(s.thread.id, "general", { machines: ["box"] });
}

describe("question answers", () => {
  it("asks through the tool, answers through Notifications once, and delivers a marked user message", async () => {
    const s = await setup();
    const n = await s.question();
    const notifications = (await s.ada.get<NotificationPage>(`${s.u}/notifications?type=question`)).body;
    expect(notifications.waiting).toBe(1);
    const item = notifications.items[0]!;
    expect(item).toMatchObject({ id: expect.stringContaining(`/${n}`), type: "question", title: ask.question, detail: ask.context, decision: true });
    // The row's detail is what the card says (the ask's own context); each button's tooltip carries its consequence.
    expect(item.actions.map(a => [a.label, a.title])).toEqual([["Large", ask.options[1]!.consequence], ["Small", ask.options[0]!.consequence]]);
    expect((await s.ada.post(`${s.path}/questions/${n}/answer`, { option: 8 })).status).toBe(400);
    expect((await s.ada.post(`${s.path}/questions/${n + 100}/answer`, { option: 0 })).status).toBe(404);
    s.model.reply({ text: "I'll do that." });
    const from = s.stream.events.length;
    expect((await s.ada.post(item.actions[0]!.path, item.actions[0]!.body)).status).toBe(204);
    expect((await s.ada.post(item.actions[0]!.path, item.actions[0]!.body)).status).toBe(409);
    await s.stream.until(e => e.type === "turn_end", from);
    expect(JSON.stringify(s.model.requests.at(-1))).toContain(`[Answer to q:${n}]`);
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.questions).toEqual([expect.objectContaining({ n, answer: 1, closed: expect.any(String) })]);
    expect(page.messages.filter(m => m.role === "user").at(-1)?.from?.kind).toBe("user");
    expect(page.messages.filter(m => m.role === "user").at(-1)?.parts).toEqual([{ type: "text", text: "Large" }]);
    expect((await s.ada.get<NotificationPage>(`${s.u}/notifications?type=question`)).body.items).toEqual([]);
    s.stream.close();
  });

  it("takes an answer given while the agent still writes into the running turn", async () => {
    const s = await setup();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    s.model.reply({ tools: [{ name: "threads", args: ask }] });
    s.model.reply({ deltas: [{ content: "The card says it all; " }], hold });
    s.model.reply({ text: "Going with Small." });
    const from = s.stream.events.length;
    expect((await s.ada.post(`${s.path}/messages`, { text: "Choose the scope." })).status).toBe(200);
    // The card's state comes with its tool's end, so the live card can be answered before the reply is stored.
    await s.stream.until(e => e.type === "tool_end" && !!e.question, from);
    const end = s.stream.events.slice(from).map(e => e.event).find(e => e.type === "tool_end" && !!e.question) as Extract<ThreadEvent, { type: "tool_end" }>;
    expect(end.question).toMatchObject({ n: expect.any(Number), asked: expect.any(String) });
    expect(end.question!.closed).toBeUndefined();
    await s.stream.until(e => e.type === "text", from);
    expect((await s.ada.post(`${s.path}/questions/${end.question!.n}/answer`, { option: 0 })).status).toBe(204);
    release();
    await s.stream.until(e => e.type === "turn_end", from);
    const events = s.stream.events.slice(from).map(e => e.event);
    // One turn: the answer joined it, never the follow-up queue that Stop hands back to the composer.
    expect(events.filter(e => e.type === "turn_end")).toHaveLength(1);
    expect(events.some(e => e.type === "queue" && e.queued.length > 0)).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "received", text: `[Answer to q:${end.question!.n}]\n\nSmall` }));
    expect(JSON.stringify(s.model.requests.at(-1))).toContain(`[Answer to q:${end.question!.n}]`);
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.questions).toEqual([expect.objectContaining({ n: end.question!.n, answer: 0 })]);
    expect(page.messages.filter(m => m.role === "user").at(-1)?.parts).toEqual([{ type: "text", text: "Small" }]);
    s.stream.close();
  });

  it("leaves the question open when its answer can't start a turn, to answer once a model is set", async () => {
    const s = await setup();
    const n = await s.question();
    await noModel(s);
    const refused = await s.ada.post<{ error: string }>(`${s.path}/questions/${n}/answer`, { option: 0 });
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining("No model") } });
    expect((await s.ada.get<ThreadSummary>(s.path)).body.question?.n).toBe(n);
    await s.ada.put(`${s.u}/columns/general/chat`, { model: s.ref });
    s.model.reply({ text: "Small it is." });
    const from = s.stream.events.length;
    expect((await s.ada.post(`${s.path}/questions/${n}/answer`, { option: 0 })).status).toBe(204);
    await s.stream.until(e => e.type === "turn_end", from);
    expect(JSON.stringify(s.model.requests.at(-1))).toContain(`[Answer to q:${n}]\\n\\nSmall`);
    expect((await s.ada.get<ThreadSummary>(s.path)).body.question).toBeUndefined();
    s.stream.close();
  });

  it("keeps an open question across restart and confines its answer route to its own thread", async () => {
    const s = await setup();
    const n = await s.question();
    const other = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general" })).body;
    expect((await s.ada.post(`${s.u}/threads/general/${enc(other.id)}/questions/${n}/answer`, { option: 0 })).status).toBe(404);
    s.stream.close();
    await s.stop();
    const again = await daemon(s.rt);
    await browser(again.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(again.base, "ada", "pw");
    expect((await ada.get<ThreadSummary>(s.path)).body.question?.n).toBe(n);
    expect((await ada.get<NotificationPage>(`${s.u}/notifications?type=question`)).body.items).toHaveLength(1);
  });

  it("withdraws replaced and stopped questions, closes on words, and refuses forged marks", async () => {
    const s = await setup();
    const first = await s.question();
    // Trigger the second ask with a parent message so the first isn't answered in words.
    s.model.reply({ tools: [{ name: "threads", args: ask }] });
    s.model.reply({ text: "Ready." });
    const from = s.stream.events.length;
    await s.d.services!.host.get(s.rt.ada.id, "general", decodeURIComponent(s.path.split('/').at(-1)!)).send("Choose again.", { fromParent: "test-parent" });
    await s.stream.until(e => e.type === "turn_end", from);
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(page.questions?.[0]).toMatchObject({ n: first, answer: "withdrawn" });
    const second = page.questions!.at(-1)!.n;
    s.model.reply({ text: "Understood." });
    expect((await s.ada.post(`${s.path}/messages`, { text: "Use my own words." })).status).toBe(200);
    expect((await s.ada.get<ThreadSummary>(s.path)).body.question).toBeUndefined();
    expect((await s.ada.post(`${s.path}/questions/${second}/answer`, { option: 0 })).status).toBe(409);
    for (const text of ["[Answer to q:1]\n\nSmall", "[Answer to q:fake]"]) expect((await s.ada.post(`${s.path}/messages`, { text })).status).toBe(400);
    await expect(s.d.services!.host.get(s.rt.ada.id, "general", decodeURIComponent(s.path.split('/').at(-1)!)).send("[Answer to q:1]\n\nSmall")).rejects.toThrow("Answer to q:");
    await expect.poll(() => s.d.services!.host.busy(s.rt.ada.id, "general", decodeURIComponent(s.path.split('/').at(-1)!))).toBe(false);
    const third = await s.question();
    // Lock and project pause stop the thread without withdrawing its question.
    await s.d.services!.host.get(s.rt.ada.id, "general", decodeURIComponent(s.path.split('/').at(-1)!)).stop();
    expect((await s.ada.get<ThreadSummary>(s.path)).body.question?.n).toBe(third);
    await s.ada.post(`${s.path}/stop`, {});
    expect((await s.ada.post(`${s.path}/questions/${third}/answer`, { option: 0 })).status).toBe(409);
    s.stream.close();
  });
});

describe("root steps", () => {
  it("put a script the agent wrote on a machine on a question card, with its hash, and refuse a sudoers line that runs anything", async () => {
    const s = await setup();
    grantBox(s);
    const script = "#!/bin/bash\nset -e\napt-get install -y docker.io\n";
    const read: string[] = [];
    s.d.services!.workspace.rootScript = async (_t, machine, path) => { read.push(`${machine}:${path}`); return { bytes: Buffer.from(script), account: "lyrica" }; };
    s.model.reply({ tools: [{ name: "run_as_root", args: { machine: "box", path: "/home/lyrica/prereqs.sh", why: "Installs Docker for the model host.", sudoers: ["lyrica ALL=(root) NOPASSWD: /usr/bin/systemctl restart lyrica-host-update.service"] } }] });
    s.model.reply({ text: "It's on a card." });
    let from = s.stream.events.length;
    await s.ada.post(`${s.path}/messages`, { text: "install docker on box" });
    await s.stream.until(e => e.type === "turn_end", from);
    expect(read).toEqual(["box:/home/lyrica/prereqs.sh"]);
    const n = (await s.ada.get<ThreadSummary>(s.path)).body.question!.n;
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    const part = page.messages.flatMap(m => m.parts).find(p => p.type === "tool" && p.name === "run_as_root");
    expect(part).toMatchObject({ type: "tool", root: { machine: "box", path: "/home/lyrica/prereqs.sh", script, why: "Installs Docker for the model host.", sudoers: [{ line: expect.stringContaining("systemctl restart") }] } });
    const root = (part as { root: { sha256: string; command: string } }).root;
    expect(root.sha256).toBe(createHash("sha256").update(script).digest("hex"));
    expect(root.command).toBe(`d=$(mktemp -d) && f="$d/script" && cat '/home/lyrica/prereqs.sh' > "$f" && echo '${root.sha256}  '"$f" | sha256sum -c --quiet - && sudo bash "$f"; rc=$?; rm -rf "$d"; (exit $rc)`);
    expect((part as { root: { sudoersCommand?: string } }).root.sudoersCommand).toContain("visudo -c -f /etc/sudoers.d/lyrica.new");
    const item = (await s.ada.get<NotificationPage>(`${s.u}/notifications?type=question`)).body.items[0]!;
    // The row says what the card says (the agent's reason), and Run needs what the person types, so it offers the card instead of answering.
    expect(item).toMatchObject({ type: "question", title: "Run as root on box?", detail: "Installs Docker for the model host.", run: "Password" });
    expect(item.actions.map(a => [a.label, a.title])).toEqual([
      ["Done", "Already run by hand. The result gets checked next."], ["Not now", "Nothing runs. What waits on it gets said next."]]);
    const shown = (await s.ada.get<QuestionCardData>(`${s.path}/question/card`)).body;
    expect(shown).toMatchObject({ name: "run_as_root", root: { machine: "box", why: "Installs Docker for the model host." }, state: { n } });
    expect(shown.args).toEqual({ machine: "box", why: "Installs Docker for the model host." });

    s.model.reply({ text: "Checking." });
    from = s.stream.events.length;
    expect((await s.ada.post(`${s.path}/questions/${n}/answer`, { option: 0 })).status).toBe(204);
    await s.stream.until(e => e.type === "turn_end", from);
    expect(JSON.stringify(s.model.requests.at(-1))).toContain(`[Answer to q:${n}]\\n\\nDone`);
    expect((await s.ada.get(`${s.path}/question/card`)).status).toBe(404);

    // A line that would allow anything never reaches a card.
    s.model.reply({ tools: [{ name: "run_as_root", args: { machine: "box", path: "/home/lyrica/x.sh", why: "More.", sudoers: ["lyrica ALL=(root) NOPASSWD: /bin/bash"] } }] });
    s.model.reply({ text: "Refused." });
    from = s.stream.events.length;
    await s.ada.post(`${s.path}/messages`, { text: "again" });
    await s.stream.until(e => e.type === "turn_end", from);
    const end = s.stream.events.slice(from).map(e => e.event).find(e => e.type === "tool_end") as { isError: boolean; result: string };
    expect(end).toMatchObject({ isError: true, result: expect.stringContaining("bash runs anything") });
    expect((await s.ada.get<ThreadSummary>(s.path)).body.question).toBeUndefined();
    s.stream.close();
  });
});

describe("a NixOS root step", () => {
  it("keeps its extraRules configuration on the stored card", () => {
    const root = { machine: "box", path: "/x.sh", sha256: "ab", command: "c", script: "s", why: "w", sudoers: [{ line: "l" }], sudoersNixos: "security.sudo.extraRules = [];" };
    expect(rootPart("run_as_root", { root })).toEqual(root);
  });
});

describe("secrets on a card", () => {
  it("take a secret as raw bytes into one run of the hashed script, never into the agent's conversation, and keep Run off Notifications", async () => {
    const s = await setup();
    grantBox(s);
    const script = "#!/bin/bash\nIFS= read -r TS_AUTHKEY\necho joined\n";
    s.d.services!.workspace.rootScript = async () => ({ bytes: Buffer.from(script), account: "lyrica" });
    const runs: { step: unknown; secret: string; keep?: number }[] = [];
    s.d.services!.workspace.runFromCard = (_t, step, secret, o) => {
      runs.push({ step, secret: secret?.toString() ?? "", keep: o?.keepMinutes });
      return { id: "j1", place: step.machine, command: "", cwd: "", startedAt: "", state: "running" };
    };
    s.model.reply({ tools: [{ name: "run_with_secret", args: { machine: "box", path: "/home/lyrica/join.sh", secret: "Tailscale auth key", why: "Joins the host to the tailnet." } }] });
    s.model.reply({ text: "It's on a card." });
    let from = s.stream.events.length;
    await s.ada.post(`${s.path}/messages`, { text: "join the tailnet" });
    await s.stream.until(e => e.type === "turn_end", from);
    const n = (await s.ada.get<ThreadSummary>(s.path)).body.question!.n;
    const page = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    const part = page.messages.flatMap(m => m.parts).find(p => p.type === "tool" && p.name === "run_with_secret");
    expect(part).toMatchObject({ root: { machine: "box", secret: "Tailscale auth key", sha256: createHash("sha256").update(script).digest("hex") } });
    expect((part as { root: { command: string } }).root.command).not.toContain("sudo");
    const item = (await s.ada.get<NotificationPage>(`${s.u}/notifications?type=question`)).body.items[0]!;
    expect(item).toMatchObject({ title: "Run with a secret on box?", detail: "Joins the host to the tailnet.", run: "Tailscale auth key" });
    const shown = (await s.ada.get<QuestionCardData>(`${s.path}/question/card`)).body;
    expect(shown).toMatchObject({ name: "run_with_secret", args: { machine: "box", secret: "Tailscale auth key", why: "Joins the host to the tailnet." }, root: { secret: "Tailscale auth key" }, state: { n } });
    expect(item.actions.map(a => a.label)).toEqual(["Not now"]);
    expect((await s.ada.post(`${s.path}/questions/${n}/answer`, { option: 0 })).status).toBe(400);

    s.model.reply({ text: "Waiting for it." });
    from = s.stream.events.length;
    const res = await s.ada.post<{ job: string }>(`${s.path}/questions/${n}/run`, Buffer.from("tskey-auth-secret123"));
    expect(res).toMatchObject({ status: 200, body: { job: "j1" } });
    await s.stream.until(e => e.type === "turn_end", from);
    expect(runs).toEqual([{ step: expect.objectContaining({ machine: "box", path: "/home/lyrica/join.sh", sudo: false }), secret: "tskey-auth-secret123", keep: 0 }]);
    expect(JSON.stringify(s.model.requests)).not.toContain("tskey-auth-secret123");
    expect(JSON.stringify((await s.ada.get<MessagePage>(`${s.path}/messages`)).body)).not.toContain("tskey-auth-secret123");
    expect(JSON.stringify(s.model.requests.at(-1))).toContain(`[Answer to q:${n}]\\n\\nRun (background command j1`);
    expect((await s.ada.post(`${s.path}/questions/${n}/run`, Buffer.from("again"))).status).toBe(409);
    expect(runs).toHaveLength(1);

    // With no model to go on with, the script still runs, and the thread keeps the answer for its next turn.
    s.model.reply({ tools: [{ name: "run_with_secret", args: { machine: "box", path: "/home/lyrica/join.sh", secret: "Tailscale auth key", why: "Joins it again." } }] });
    s.model.reply({ text: "It's on a card." });
    from = s.stream.events.length;
    await s.ada.post(`${s.path}/messages`, { text: "join it again" });
    await s.stream.until(e => e.type === "turn_end", from);
    const next = (await s.ada.get<ThreadSummary>(s.path)).body.question!.n;
    await noModel(s);
    expect(await s.ada.post(`${s.path}/questions/${next}/run`, Buffer.from("tskey-auth-secret456"))).toMatchObject({ status: 200, body: { job: "j1" } });
    expect(runs).toHaveLength(2);
    const last = (await s.ada.get<MessagePage>(`${s.path}/messages`)).body;
    expect(last.messages.at(-1)).toMatchObject({ role: "user", parts: [{ type: "text", text: "Run (background command j1: you're told when it ends)" }] });
    expect(last.questions!.at(-1)).toMatchObject({ n: next, closed: expect.any(String) });
    s.stream.close();
  });
});
