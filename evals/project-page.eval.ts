import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { Memory, PersonaProposals, PersonaStore, PRONOUN_PRESETS, projectSlug, type Persona, type Profile } from "@lyrica/core";
import { createLyricaExtension, recordEntries, Sleep, type ThreadContext } from "@lyrica/extension";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatRequest, Reply } from "../core/test/fake-openai.ts";
import { withModels } from "../core/test/helpers.ts";

// Scenario: a decision made in one thread of a project is on the project's
// main page the next morning.
//
// Thread 1 of the "Garden app" project: Ada says "Let's use SQLite, not
// Postgres." The agent saves it on a page of the project. That night, Tidy
// moves it to the project's main page. Expected: the main page states the
// decision, and a later thread of the project has it in context.
//
// By hand: in a project, say the first line in a thread, check it was saved,
// run /sleep, and open the project's page in the memory browser.
//
// Scripted: pi-ai's fake model plays the conversation and a scripted model
// plays the night, moving the line only if it and the main page's ID reached
// Tidy. It checks what reaches the agent, not how well a model tidies.

const persona: Persona = { core: [{ path: "SOUL.md", text: "She is Lyrica." }], topics: [] };
const profile: Profile = { displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] };

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "lyrica-eval-")); dirs.push(d); return d; };

async function converse(thread: ThreadContext, prompt: string, steps: ((context: string) => ReturnType<typeof fauxAssistantMessage>)[]): Promise<void> {
  const dir = tmp();
  const faux = fauxProvider({ provider: "faux", models: [{ id: "echo" }] });
  faux.setResponses(steps.map((step) => (ctx: { messages: unknown[] }) => step(JSON.stringify(ctx.messages))));
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [(pi) => pi.registerProvider(faux.provider), createLyricaExtension(thread, { persona: () => persona, profile: () => profile })],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: "builtin" });
  await session.bindExtensions({});
  await session.setModel(faux.getModel());
  recordEntries(session, thread.view.own, thread.threadId);
  try {
    await session.prompt(prompt);
  } finally {
    session.dispose();
  }
}

describe("a project's decision carries over to its main page", () => {
  it("after a night's sleep, the project's main page states a decision saved in one of its threads", async () => {
    const m = await withModels();
    m.models.setColumnTask(m.ada.id, "general", "chat", m.cloudRef);
    const memory = new Memory(m.keyring, m.users);
    const view = memory.openThreadView(m.ada.id, "general");
    const chat = view.own.createThread({ interface: "web", project: true, title: "Garden app", goal: "Ship the garden app" });
    const { id } = view.own.createThread({ interface: "web", parent: chat.id, child: true });
    const first: ThreadContext = { user: m.ada, pool: "general", interface: "web", threadId: id, view, call: m.models.callContext(m.ada.id, "general", id) };
    // Saved under a title, so it lands on a page of the project that only recall would bring up.
    await converse(first, "Let's use SQLite, not Postgres.", [
      () => fauxAssistantMessage(fauxToolCall("remember", { lines: [{ page: "Storage", summary: "where the garden app keeps data", text: "{user} decided the garden app uses SQLite, not Postgres" }] }), { stopReason: "toolUse" }),
      () => fauxAssistantMessage("SQLite it is."),
    ]);
    const line = view.own.search("SQLite", { kinds: ["line"] })[0]!.id;
    const main = `p:${projectSlug(chat.id)}`;

    // Tidy, in the project's own session, moves the decision to the project's main page, which every thread starts with.
    const night = (c: ChatRequest): Reply => {
      const tools = (c.tools ?? []).map((t) => t.function.name);
      const seen = JSON.stringify(c.messages);
      if (c.messages.at(-1)?.role === "tool") return { text: "Done." };
      if (tools.includes("move_lines") && seen.includes(line) && seen.includes(main)) return { tools: [{ name: "move_lines", args: { lines: [line], page: main } }] };
      if (tools.includes("write_journal")) return { tools: [{ name: "write_journal", args: { text: "A quiet night." } }] };
      if (tools.includes("write_wake")) return { tools: [{ name: "write_wake", args: { text: "The garden app is moving." } }] };
      return { text: "Done." };
    };
    m.cloud.respond(night);
    const store = new PersonaStore(m.keyring.self());
    store.importSeed(fileURLToPath(new URL("../persona", import.meta.url)));
    const sleep = new Sleep({
      users: m.users, memory, models: m.models, persona: store, proposals: new PersonaProposals(m.keyring.self(), m.users, store), cwd: tmp(),
      hasKey: (u) => m.keyring.hasUserKey(u), limits: { retries: 0 },
    });
    expect((await sleep.run(m.ada.id, "general", "scheduled")).status).toBe("complete");

    const next = view.own.createThread({ interface: "web", parent: chat.id, child: true });
    expect(view.own.get(main)?.text).toContain("SQLite, not Postgres");
    let seen = "";
    await converse({ ...first, threadId: next.id, call: m.models.callContext(m.ada.id, "general", next.id) }, "Which database are we on?", [
      (context) => { seen = context; return fauxAssistantMessage("SQLite."); },
    ]);
    expect(seen).toContain("decided the garden app uses SQLite, not Postgres");
    view.close();
  });
});
