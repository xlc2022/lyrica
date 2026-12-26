import { describe, expect, it } from "vitest";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { NotificationPage, SkillInfo, Skills, SkillsImportCheck, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

const draft = { name: "render-check", description: "Before saying a scene renders.", body: "1. Take a screenshot.\n2. Look at it." };

async function setup(pool: "general" | "private" = "general") {
  const rt = await runtime();
  const dm = await daemon(rt);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  await localModel(ada, rt.ada.id, model.baseUrl);
  const u = `/api/u/${rt.ada.id}`;
  const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool })).body;
  const path = `${u}/threads/${pool}/${enc(thread.id)}`;
  const stream = ada.events(`${path}/events`);
  await stream.ready;
  /** The agent saves the draft with save_skill, then says so. */
  const save = async (args = draft, call = "call_skill") => {
    const from = stream.events.length;
    model.reply({ tools: [{ id: call, name: "save_skill", args }] });
    model.reply({ text: "Saved it." });
    expect((await ada.post(`${path}/messages`, { text: "Remember how you checked that." })).status).toBe(200);
    await stream.until((e) => e.type === "turn_end", from);
  };
  /** One more turn: what the agent's prompt carried. */
  const prompt = async () => {
    const from = stream.events.length;
    model.reply({ text: "Hello." });
    await ada.post(`${path}/messages`, { text: "hi" });
    await stream.until((e) => e.type === "turn_end", from);
    return JSON.stringify(model.requests.at(-1)!.messages);
  };
  return { ...dm, rt, ada, model, u, path, stream, save, prompt, thread };
}

/** Opens a thread's event stream, saves a skill there, and reads what its next turn's prompt carried. */
async function openThread(s: Awaited<ReturnType<typeof setup>>, pool: "general" | "private", id: string) {
  const path = `${s.u}/threads/${pool}/${enc(id)}`;
  const stream = s.ada.events(`${path}/events`);
  await stream.ready;
  return {
    path, stream,
    save: async (args: Record<string, string>, call: string) => {
      const from = stream.events.length;
      s.model.reply({ tools: [{ id: call, name: "save_skill", args }] });
      s.model.reply({ text: "Saved it." });
      expect((await s.ada.post(`${path}/messages`, { text: "Remember how you checked that." })).status).toBe(200);
      await stream.until((e) => e.type === "turn_end", from);
    },
    prompt: async () => {
      const from = stream.events.length;
      s.model.reply({ text: "Hello." });
      await s.ada.post(`${path}/messages`, { text: "hi" });
      await stream.until((e) => e.type === "turn_end", from);
      return JSON.stringify(s.model.requests.at(-1)!.messages);
    },
  };
}

describe("skills", () => {
  it("say before the approval, once per local-only thread, that the skill will reach cloud models", async () => {
    const s = await setup();
    await s.ada.patch(`${s.path}/settings`, { localOnly: true });
    await s.save();
    const caution = "Written in a local-only thread. Approving will let cloud models read this skill.";
    const first = async () => (await s.ada.get<Skills>(`${s.u}/skills`)).body.skills[0]!;
    expect((await first()).caution).toBe(caution);
    const note = (await s.ada.get<NotificationPage>(`${s.u}/notifications`)).body.items.find((n) => n.id.startsWith("skill:"));
    expect(note?.detail).toBe(`${caution} ${draft.description}`);
    await s.ada.post(`${s.u}/skills/general/${draft.name}/approve`);
    expect(await first()).toMatchObject({ state: "active" });
    expect((await first()).caution).toBeUndefined();
    await s.save({ ...draft, name: "second-check" }, "call_second");
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills.filter((k) => k.state === "waiting")).toEqual([expect.not.objectContaining({ caution: expect.anything() })]);
    s.stream.close();
  });

  it("wait for the person's approval when the agent saves one, then show in every thread's prompt", async () => {
    const s = await setup();
    await s.save();
    const page = (await s.ada.get<Skills>(`${s.u}/skills`)).body;
    expect(page).toMatchObject({ skills: [{ ...draft, pool: "general", state: "waiting", author: "lyrica", thread: s.thread.id, call: "call_skill" }] });
    expect(page).not.toHaveProperty("autoApprove");
    expect(await s.prompt()).not.toContain('<skill name=\\"render-check\\"');

    const notifications = (await s.ada.get<NotificationPage>(`${s.u}/notifications`)).body.items.filter((n) => n.id.startsWith("skill:"));
    expect(notifications).toEqual([expect.objectContaining({ type: "suggestion", title: "A new skill: render-check", decision: true, section: "settings/skills" })]);
    expect(notifications[0]!.actions.map((a) => a.label)).toEqual(["Approve", "Decline"]);
    const { path, body } = notifications[0]!.actions[0]!;
    expect((await s.ada.post(path, { call: "call_before" })).status).toBe(409);
    expect((await s.ada.post(path, body)).status).toBe(200);
    expect((await s.ada.post(notifications[0]!.actions[0]!.path)).status).toBe(404);

    expect(await s.prompt()).toContain('<skill name=\\"render-check\\" read_memory=\\"s:render-check\\">Before saying a scene renders.</skill>');
    expect((await s.ada.get<NotificationPage>(`${s.u}/notifications`)).body.items.filter((n) => n.id.startsWith("skill:"))).toEqual([]);
    s.stream.close();
  });

  it("leave Settings once declined, while the agent's card still reads Declined", async () => {
    const s = await setup();
    await s.save();
    const after = (await s.ada.post<Skills>(`${s.u}/skills/general/render-check/decline`)).body;
    expect(after).toMatchObject({ skills: [], declined: ["call_skill"] });
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills).toEqual([]);
    s.stream.close();
  });

  it("are the person's at once, refuse what doesn't fit, and keep the agent's draft waiting", async () => {
    const s = await setup();
    const mine = await s.ada.post<SkillInfo>(`${s.u}/skills`, { name: "release", description: "When cutting a release.", body: "Tag it." });
    expect(mine.body).toMatchObject({ name: "release", state: "active", author: "user", pool: "general" });
    expect((await s.ada.post(`${s.u}/skills`, { name: "Release Notes", description: "x", body: "y" })).status).toBe(400);
    await s.save();
    const page = (await s.ada.get<Skills>(`${s.u}/skills`)).body;
    expect(page.skills.map((k) => [k.name, k.state])).toEqual([["render-check", "waiting"], ["release", "active"]]);
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`)).status).toBe(200);
    expect((await s.ada.del<Skills>(`${s.u}/skills/general/release`)).body.skills.map((k) => k.name)).toEqual(["render-check"]);
    expect((await s.ada.post(`${s.u}/skills/elsewhere/render-check/approve`)).status).toBe(404);
    s.stream.close();
  });

  it("keep a Private thread's skill in the Private pool: out of General threads, and out of Settings while the display hides Private", async () => {
    const s = await setup("private");
    await s.save();
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills).toEqual([expect.objectContaining({ name: "render-check", pool: "private", state: "waiting" })]);
    expect((await s.ada.post(`${s.u}/skills/private/render-check/approve`)).status).toBe(200);
    expect(await s.prompt()).toContain("render-check");
    const general = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general" })).body;
    const gpath = `${s.u}/threads/general/${enc(general.id)}`;
    const stream = s.ada.events(`${gpath}/events`);
    await stream.ready;
    s.model.reply({ text: "Hello." });
    await s.ada.post(`${gpath}/messages`, { text: "hi" });
    await stream.until((e) => e.type === "turn_end", 0);
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).not.toContain("render-check");
    stream.close();

    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills).toEqual([]);
    expect((await s.ada.del(`${s.u}/skills/private/render-check`)).status).toBe(404);
    s.stream.close();
  });

  it("offer a project thread's draft as a project skill or a universal one, and apply each only where it belongs", async () => {
    const s = await setup();
    const project = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general", project: true, title: "Garden" })).body;
    const projectChat = await openThread(s, "general", project.id);
    await projectChat.save(draft, "call_project");

    const page = (await s.ada.get<Skills>(`${s.u}/skills`)).body;
    expect(page.skills).toMatchObject([{ ...draft, pool: "general", state: "waiting", author: "lyrica", thread: project.id, call: "call_project", project: project.id, projectTitle: "Garden" }]);
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`)).status).toBe(400);

    const notifications = (await s.ada.get<NotificationPage>(`${s.u}/notifications`)).body.items.filter((n) => n.id.startsWith("skill:"));
    expect(notifications).toEqual([expect.objectContaining({ title: "A new skill for Garden: render-check", decision: true, section: "settings/skills" })]);
    expect(notifications[0]!.actions.map((a) => a.label)).toEqual(["Save project skill", "Save universal skill", "Decline"]);
    expect(notifications[0]!.actions.slice(0, 2).map((a) => a.body)).toEqual([{ scope: "project", call: "call_project" }, { scope: "universal", call: "call_project" }]);
    const saveProject = notifications[0]!.actions[0]!;
    expect((await s.ada.post(saveProject.path, saveProject.body)).status).toBe(200);

    // The project skill appears in the project chat and its threads, not in a thread outside the project.
    expect(await projectChat.prompt()).toContain('render-check\\" read_memory=\\"s:render-check\\">Before saying a scene renders.');
    const view = s.d.services!.memory.openThreadView(s.rt.ada.id, "general");
    const child = view.own.createThread({ interface: "web", parent: project.id, child: true, title: "Beds" });
    view.close();
    const childThread = await openThread(s, "general", child.id);
    expect(await childThread.prompt()).toContain("Before saying a scene renders.");
    childThread.stream.close();
    expect(await s.prompt()).not.toContain("render-check");
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills).toMatchObject([{ name: "render-check", state: "active", project: project.id }]);

    // A second draft from the project saved universal applies to every thread, inside the project too.
    const universal = { name: "ci-fix", description: "When CI is red.", body: "Read the log." };
    await projectChat.save(universal, "call_universal");
    const second = (await s.ada.get<NotificationPage>(`${s.u}/notifications`)).body.items.filter((n) => n.id === "skill:general/ci-fix")[0]!;
    expect((await s.ada.post(second.actions[1]!.path, second.actions[1]!.body)).status).toBe(200);
    expect(await projectChat.prompt()).toContain('name=\\"ci-fix\\"');
    const outside = await s.prompt();
    expect(outside).toContain('name=\\"ci-fix\\"');
    expect(outside).not.toContain("render-check");
    projectChat.stream.close();
    s.stream.close();
  });

  it("let a project skill win a same-named universal skill in that project's prompt, while outside threads keep the universal one", async () => {
    const s = await setup();
    await s.ada.post(`${s.u}/skills`, { name: "render-check", description: "The universal way.", body: "Check everywhere." });
    const project = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general", project: true, title: "Garden" })).body;
    const projectChat = await openThread(s, "general", project.id);
    await projectChat.save({ name: "render-check", description: "The garden's way.", body: "Check the beds." }, "call_project");
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`, { scope: "project" })).status).toBe(200);

    const inside = await projectChat.prompt();
    const latestInside = inside.slice(inside.lastIndexOf("<skills>"));
    expect(latestInside).toContain("The garden's way.");
    expect(latestInside).not.toContain("The universal way.");
    const outside = await s.prompt();
    const latestOutside = outside.slice(outside.lastIndexOf("<skills>"));
    expect(latestOutside).toContain("The universal way.");
    expect(latestOutside).not.toContain("The garden's way.");
    const all = (await s.ada.get<Skills>(`${s.u}/skills`)).body.skills;
    expect(all.map((k) => [k.name, k.project, k.projectTitle])).toEqual([["render-check", undefined, undefined], ["render-check", project.id, "Garden"]]);
    projectChat.stream.close();
    s.stream.close();
  });

  it("delete a project's skills even when its memories are kept, and keep a universal skill a project thread saved", async () => {
    const s = await setup();
    await s.ada.post(`${s.u}/skills`, { name: "release", description: "When cutting a release.", body: "Tag it." });
    const project = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general", project: true, title: "Garden" })).body;
    const projectChat = await openThread(s, "general", project.id);
    await projectChat.save(draft, "call_project");
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`, { scope: "project" })).status).toBe(200);
    await projectChat.save({ name: "ci-fix", description: "When CI is red.", body: "Read the log." }, "call_universal");
    expect((await s.ada.post(`${s.u}/skills/general/ci-fix/approve`, { scope: "universal" })).status).toBe(200);
    const path = `${s.u}/threads/general/${enc(project.id)}`;
    expect((await s.ada.call("DELETE", path, { children: true, keepMemories: true })).status).toBe(200);
    const left = (await s.ada.get<Skills>(`${s.u}/skills`)).body.skills;
    expect(left.map((k) => [k.name, k.project, k.thread])).toEqual([["ci-fix", undefined, undefined], ["release", undefined, undefined]]);
    projectChat.stream.close();
    s.stream.close();
  });

  it("delete a non-project thread's universal skills unless memories are kept", async () => {
    const s = await setup();
    await s.save(draft, "call_skill");
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`)).status).toBe(200);
    expect((await s.ada.call("DELETE", s.path, { keepMemories: false })).status).toBe(200);
    expect((await s.ada.get<Skills>(`${s.u}/skills`)).body.skills).toEqual([]);

    const kept = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general" })).body;
    const keptThread = await openThread(s, "general", kept.id);
    await keptThread.save({ name: "ci-fix", description: "When CI is red.", body: "Read the log." }, "call_kept");
    expect((await s.ada.post(`${s.u}/skills/general/ci-fix/approve`)).status).toBe(200);
    expect((await s.ada.call("DELETE", keptThread.path, { keepMemories: true })).status).toBe(200);
    const left = (await s.ada.get<Skills>(`${s.u}/skills`)).body.skills;
    expect(left).toMatchObject([{ name: "ci-fix", state: "active", pool: "general" }]);
    expect(left[0]).not.toHaveProperty("project");
    expect(left[0]).not.toHaveProperty("thread");
    keptThread.stream.close();
    s.stream.close();
  });

  it("checks imported project skills against the chosen pool and drops the ones whose project isn't there", async () => {
    const s = await setup();
    const project = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general", project: true, title: "Garden" })).body;
    const projectChat = await openThread(s, "general", project.id);
    await projectChat.save(draft, "call_project");
    expect((await s.ada.post(`${s.u}/skills/general/render-check/approve`, { scope: "project" })).status).toBe(200);
    const out = (await s.ada.post<{ markdown: string }>(`${s.u}/skills/export`)).body;
    expect(out.markdown).toContain('project: "');
    const body = { files: [{ text: out.markdown }] };
    expect((await s.ada.post<SkillsImportCheck>(`${s.u}/skills/import/check`, { ...body, pool: "general" })).body).toEqual({ dropped: [] });
    expect((await s.ada.post<SkillsImportCheck>(`${s.u}/skills/import/check`, { ...body, pool: "private" })).body).toEqual({ dropped: [{ name: "render-check" }] });
    projectChat.stream.close();
    s.stream.close();
  });
});

describe("the add-machine skill", () => {
  it("is listed with pdf in a thread with no machine, reads like a library skill, and gives way to a library skill of its name", async () => {
    const s = await setup();
    s.model.reply({ tools: [{ name: "read_memory", args: { id: "s:add-machine" } }] }, { text: "Read it." });
    await s.ada.post(`${s.path}/messages`, { text: "how do I let you manage my Proxmox?" });
    await s.stream.until((e) => e.type === "turn_end", 0);
    const turn = JSON.stringify(s.model.requests.map((r) => r.messages));
    expect(turn).toContain('<skill name=\\"add-machine\\" read_memory=\\"s:add-machine\\">Walk the person through giving you another computer over SSH, or a Proxmox node');
    // The pdf skill is listed in every thread too.
    expect(turn).toContain('<skill name=\\"pdf\\" read_memory=\\"s:pdf\\">Read, search, pull tables from, OCR');
    // Translating a picture's text is the image tool's own guidance, not a skill.
    expect(turn).not.toContain("translate-image");
    // The agent takes the person through the page, and never takes the key or token itself.
    expect(turn).toContain("the person adds it in **Settings**, **Machines**, **Add machine**");
    expect(turn).toContain("you never ask for one, or for a password, in chat");

    await s.ada.post(`${s.u}/skills`, { name: "add-machine", description: "Our own way.", body: "Ask the administrator." });
    const prompt = await s.prompt();
    const latest = prompt.slice(prompt.lastIndexOf("<skills>"));
    expect(latest).toContain('<skill name=\\"add-machine\\" read_memory=\\"s:add-machine\\">Our own way.</skill>');
    expect(latest).not.toContain('read_memory=\\"s:add-machine\\">Walk');
    s.stream.close();
  });
});

describe("the model-host skill", () => {
  it("is listed only while the thread has an SSH machine, reads like a library skill, and gives way to a library skill of its name", async () => {
    const s = await setup();
    expect(await s.prompt()).not.toContain("model-host");
    expect(await s.prompt()).not.toContain('read_memory=\\"s:gentoo\\"');
    expect(await s.prompt()).not.toContain('read_memory=\\"s:nixos\\"');
    const ws = s.d.services!.workspace.settings(s.rt.ada.id);
    ws.addMachine({ name: "box", host: "127.0.0.1", port: 22, username: "lyrica", root: null, pool: "general", limit: "ask", privateKey: "fake", offNetwork: false }, `SHA256:${"A".repeat(43)}`);
    ws.setThread(s.thread.id, "general", { machines: ["box"] });
    expect(await s.prompt()).toContain('<skill name=\\"model-host\\" read_memory=\\"s:model-host\\">Install a Lyrica model host');
    expect(await s.prompt()).toContain('<skill name=\\"gentoo\\" read_memory=\\"s:gentoo\\">Install Gentoo onto a disk');
    expect(await s.prompt()).toContain('<skill name=\\"nixos\\" read_memory=\\"s:nixos\\">Install NixOS');

    const from = s.stream.events.length;
    s.model.reply({ tools: [{ name: "read_memory", args: { id: "s:model-host" } }] }, { text: "Read it." });
    await s.ada.post(`${s.path}/messages`, { text: "install a model host on box" });
    await s.stream.until((e) => e.type === "turn_end", from);
    expect(JSON.stringify(s.model.requests.at(-1)!.messages)).toContain("Installing a model host on a machine");

    await s.ada.post(`${s.u}/skills`, { name: "model-host", description: "Our own way.", body: "Ask first." });
    // The top of the prompt stays fixed, so the latest skills section is the last one.
    const prompt = await s.prompt();
    const latest = prompt.slice(prompt.lastIndexOf("<skills>"));
    expect(latest).toContain('<skill name=\\"model-host\\" read_memory=\\"s:model-host\\">Our own way.</skill>');
    expect(latest).not.toContain('read_memory=\\"s:model-host\\">Install');
    s.stream.close();
  });
});
