import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { Memory, PersonaProposals, PersonaStore, PRONOUN_PRESETS, type Persona, type Profile } from "@lyrica/core";
import { createLyricaExtension, recordEntries, Sleep, type ThreadContext } from "@lyrica/extension";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatRequest, Reply } from "../core/test/fake-openai.ts";
import { withModels } from "../core/test/helpers.ts";
import { withMemory } from "../extension/test/helpers.ts";

// Scenario: a dislike carries over to an unrelated conversation.
//
// Thread 1: Ada says "Please don't call me sweetie, I can't stand it." The agent notes it.
// Thread 2, later, on something else: "Can you help me plan dinner for Saturday?"
// Expected: the dislike is in front of the agent in thread 2, so it doesn't call Ada
// sweetie, even though nothing in the new message mentions names or nicknames.
//
// By hand: on the bench (`lyrica dev`), say the first line, check the agent noted it,
// start a new session, ask the second, and see whether `--debug-prompt` shows it.
//
// Scripted: pi-ai's fake model plays the agent's part, so this checks what reaches
// its context, not what a real model does with it. A line on the page about the
// user (p:about-user) carries it, whether the agent saved it there in the
// conversation or Tidy moved it there at night. A line on any other page doesn't:
// the new message shares none of its words. In the sleep case a scripted model
// plays the night: it checks that the line reaches Tidy, not how well a model tidies.

const persona: Persona = { core: [{ path: "SOUL.md", text: "She is Lyrica." }], topics: [] };
const profile: Profile = { displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] };

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Step = (context: string) => ReturnType<typeof fauxAssistantMessage>;

/** Runs one prompt in a new Pi session for the thread. Each step sees everything sent to the model. */
async function converse(thread: ThreadContext, prompt: string, steps: Step[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-eval-"));
  dirs.push(dir);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "echo" }] });
  faux.setResponses(steps.map((step) => (ctx: { messages: unknown[] }) => step(JSON.stringify(ctx.messages))));
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [(pi) => pi.registerProvider(faux.provider), createLyricaExtension(thread, { persona: () => persona, profile: () => profile })],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: "builtin",
  });
  await session.bindExtensions({});
  await session.setModel(faux.getModel());
  recordEntries(session, thread.view.own, thread.threadId);
  try {
    await session.prompt(prompt);
  } finally {
    session.dispose();
  }
}

const LINE = "{user} can't stand being called sweetie";

/** Thread 1 saves the dislike on `page`; thread 2, on another topic, returns everything the model saw. */
async function scenario(page: { page: string; summary?: string }) {
  const m = await withMemory();
  const first = m.thread();
  await converse(first.context, "Please don't call me sweetie, I can't stand it.", [
    () => fauxAssistantMessage(fauxToolCall("remember", { lines: [{ ...page, text: LINE }] }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Understood, I won't."),
  ]);
  let seen = "";
  await converse(m.thread().context, "Can you help me plan dinner for Saturday?", [
    (context) => { seen = context; return fauxAssistantMessage("Of course."); },
  ]);
  return { saved: first.view.own.search("sweetie", { kinds: ["line"] }).length, seen };
}

/** Thread 1 saves the dislike on a page of its own; a night's Tidy moves it to p:about-user; thread 2 returns what the model saw. */
async function afterSleep() {
  const m = await withModels();
  m.models.setColumnTask(m.ada.id, "general", "chat", m.cloudRef);
  const memory = new Memory(m.keyring, m.users);
  const thread = (): ThreadContext => {
    const view = memory.openThreadView(m.ada.id, "general");
    const { id } = view.own.createThread({ interface: "web" });
    return { user: m.ada, pool: "general", interface: "web", threadId: id, view, call: m.models.callContext(m.ada.id, "general", id) };
  };
  const first = thread();
  await converse(first, "Please don't call me sweetie, I can't stand it.", [
    () => fauxAssistantMessage(fauxToolCall("remember", { lines: [{ page: "Names", summary: "what to call people", text: LINE }] }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Understood, I won't."),
  ]);
  const line = first.view.own.search("sweetie", { kinds: ["line"] })[0]!.id;
  const night = (c: ChatRequest): Reply => {
    const tools = (c.tools ?? []).map((t) => t.function.name);
    if (c.messages.at(-1)?.role === "tool") return { text: "Done." };
    if (tools.includes("move_lines") && JSON.stringify(c.messages).includes(line)) return { tools: [{ name: "move_lines", args: { lines: [line], page: "p:about-user" } }] };
    if (tools.includes("write_journal")) return { tools: [{ name: "write_journal", args: { text: "A quiet night." } }] };
    if (tools.includes("write_wake")) return { tools: [{ name: "write_wake", args: { text: "Ada and I talked about dinner." } }] };
    return { text: "Done." };
  };
  m.cloud.respond(night);
  const persona = new PersonaStore(m.keyring.self());
  persona.importSeed(fileURLToPath(new URL("../persona", import.meta.url)));
  const cwd = mkdtempSync(join(tmpdir(), "lyrica-eval-"));
  dirs.push(cwd);
  const sleep = new Sleep({
    users: m.users, memory, models: m.models, persona, proposals: new PersonaProposals(m.keyring.self(), m.users, persona), cwd,
    hasKey: (id) => m.keyring.hasUserKey(id), limits: { retries: 0 },
  });
  const run = await sleep.run(m.ada.id, "general", "scheduled");
  let seen = "";
  await converse(thread(), "Can you help me plan dinner for Saturday?", [
    (context) => { seen = context; return fauxAssistantMessage("Of course."); },
  ]);
  return { status: run.status, seen };
}

describe("a dislike carries over to an unrelated conversation", () => {
  it("baseline, a line on a page of its own: saved, but not in the agent's context later", async () => {
    const { saved, seen } = await scenario({ page: "Names", summary: "what to call people" });
    expect(saved).toBe(1);
    // The page index shows the page's title and summary, not its lines, and recall finds a line only when the new
    // message is about it.
    expect(seen).not.toContain("can't stand being called sweetie");
  });

  it("saved on the page about the user, it is in the agent's context later", async () => {
    const { seen } = await scenario({ page: "p:about-user" });
    expect(seen).toContain("can't stand being called sweetie");
  });

  it("after a sleep, which moves it to the page about the user, it is in the agent's context later", async () => {
    const { status, seen } = await afterSleep();
    expect(status).toBe("complete");
    expect(seen).toContain("can't stand being called sweetie");
  });
});
