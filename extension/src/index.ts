import type { BeforeAgentStartEvent, BuildSystemPromptOptions, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isThreadView, type CallContext, type Interface, type Persona, type Pool, type PoolView, type Profile, type User } from "@lyrica/core";
import { assemble, DEFAULT_BUDGETS, turnTime, type Budgets, type Section } from "./assemble.ts";
import { frameMidTurn, contextLines, registerContext, type ContextMeter } from "./context.ts";
import { setToolsOff } from "./gate.ts";
import { earlierText, hiddenBy, keptFrom, memorySections, type MemoryContext } from "./memory.ts";
import { CODE_GUIDELINES, CODING_GUIDELINE, EXECUTION_GUIDELINES, needsExecutionGuidelines } from "./code.ts";
import { RULES_IN_ALL } from "./code-repositories.ts";
import { registerSkillTool, SKILLS_IN_ALL, type SkillToolOptions } from "./skills.ts";
import { SELF_PRIMER } from "./primer.ts";
export { isHarnessRepository, SELF_PRIMER } from "./primer.ts";
import { TopicRouter, type RoutedTopic } from "./routing.ts";
import { freshTopics, PROJECT_THREADS, REPOSITORIES, TURN_MESSAGE } from "./top.ts";
import { reactionLines, type UserReaction } from "./react.ts";
import { registerMemoryTools } from "./tools.ts";
export { RECALL_GUIDELINES } from "./tools.ts";
import { registerExitCodes } from "./exit-codes.ts";
import { registerTestOutput } from "./test-output.ts";
import { registerVisionGuard } from "./vision.ts";
import { TONE_GUIDE } from "./tone.ts";

export * from "./assemble.ts";
export * from "./code.ts";
export * from "./checks.ts";
export * from "./repair.ts";
export * from "./syntax.ts";
export * from "./code-repositories.ts";
export * from "./context.ts";
export * from "./gate.ts";
export * from "./images.ts";
export * from "./look.ts";
export * from "./attach.ts";
export * from "./mcp.ts";
export * from "./memory.ts";
export { createTopExtension, TOP_MESSAGE } from "./top.ts";
export * from "./models-tool.ts";
export * from "./downloads-tool.ts";
export * from "./page.ts";
export * from "./react.ts";
export * from "./record.ts";
export * from "./tone.ts";
export * from "./routing.ts";
export * from "./skills.ts";
export * from "./sleep.ts";
export * from "./threads.ts";
export * from "./vision.ts";
export * from "./exit-codes.ts";
export * from "./test-output.ts";
export * from "./web.ts";
export * from "./reader.ts";
export * from "./workspace.ts";

export interface ThreadContext {
  user: User;
  pool: Pool;
  interface: Interface;
  threadId: string;
  view: PoolView;
  call: CallContext;
}

export interface LyricaOptions {
  /** lyricad's version and build commit, for the `daemon_version` tool; without them the tool isn't offered. */
  build?: { version: string; build: string };
  /** Current persona; called every turn so approved changes apply at once. */
  persona: () => Persona;
  /** Whether the thread has a repository now (hasRepository): its turns get the coding context. Read every turn. */
  repository?: () => Promise<boolean>;
  /** Its repositories' branches, commits and open pull requests, once a turn (codeRepositories). */
  codeRepositories?: () => Promise<string | undefined>;
  /** Whether one of the thread's repositories is the harness's own (isHarnessRepository): the self-primer comes with its turns. */
  harnessRepository?: () => boolean;
  /** Each checkout's own AGENTS.md or CLAUDE.md, for a thread with a repository (repoRules). */
  repoRules?: () => Promise<string | undefined>;
  /** The user's current profile; called every turn so a rename applies at once. */
  profile: () => Profile;
  /** Show routed topics and the assembled prompt each turn. */
  debugPrompt?: boolean;
  budgets?: Budgets;
  now?: () => Date;
  /** "read" (sleep): recall and read_memory, without remember. Default "full". */
  memoryTools?: "full" | "read";
  /** Memories this thread must not see, in recall and read_memory alike. */
  hide?: (id: string) => boolean;
  /** Read at each recall and read_memory: what the thread must not see as it is now (lyricad: local-only threads' words while it may call a cloud model). */
  keepOut?: () => ((id: string) => boolean) | undefined;
  /** Sleep's sessions only: the scope a Tidy works in, in place of the thread's own. */
  scope?: MemoryContext["scope"];
  /** False (sleep's sessions): nothing is recalled for a message; the session's instruction says what to read. */
  autoRecall?: boolean;
  /** Memory sections left out of the system prompt (Tidy's sessions: their instruction holds what they need of them). */
  omit?: readonly ("wake" | "about" | "pageIndex")[];
  /** Told what the thread is shown of memory, by ID (sleep's dream keeps it with its journal entry). */
  reached?: (ids: string[]) => void;
  /** The /sleep command, where the host offers it (the bench). */
  sleep?: (ctx: ExtensionCommandContext) => Promise<void>;
  /** lyricad's meter for this thread: measures each turn, adds the agent's status line; the `threads` tool compacts with it. */
  meter?: ContextMeter;
  /** In a project chat: its threads with their state, one line each, read every turn and told in the turn's message when they change. */
  projectThreads?: () => string | undefined;
  /** Selected recent work for this turn only, supplied by lyricad. */
  recentWork?: () => string | undefined;
  /** Whether the agent's replies may carry tone notes for Read aloud this turn (tone.ts): its model takes a tone. */
  tones?: () => boolean;
  /** The user's reactions since the agent's last turn, taken each turn: told to it in the turn message. */
  reactions?: () => UserReaction[];
  /** The message or a recall query as a vector from the Embeddings model, for recall by meaning; absent or failing means keywords alone. */
  embed?: MemoryContext["embed"];
  /** How much each recall hit is about the message, from the Reranking model; absent or failing means recall shows its hits as found. */
  rerank?: MemoryContext["rerank"];
  /** Whether a Reranking model is set now; without one, automatic recall doesn't ask `rerank`. Always, when not given. */
  hasReranker?: () => boolean;
  /**
   * Skills (DESIGN.md, "Skills"): the index for this turn, a library skill's body for read_memory s:<name>, and,
   * where the agent may save one, save_skill.
   */
  skills?: { index(): Promise<string | undefined>; read(name: string): string | undefined } & Partial<SkillToolOptions>;
  /**
   * Whether the turn's model, by its provider (an endpoint ID), is a Claude plan with Plain prompt on
   * (docs/models.md, "Claude on the user's plan"): the agent's prompt goes unsent, and the turn's message is the time alone. The prompt is still set, for a model the turn falls back to.
   */
  plainPrompt?: (provider: string | undefined) => boolean;
}

/** The sections the Lyrica extension sets and reports itself; the meter counts every other section as tools. */
const OWN_SECTIONS = new Set(["tools", "notice", "wake", "about", "pages", "project", "pinned", "user", "repo_rules", "earlier", "skills"]);

/**
 * The Lyrica Pi extension for one thread. Its `finish` is the step that reads the
 * turn's whole prompt: the tool guidance for the tools on now, the meter's
 * count, the debug view. Register `finish` after every other extension that sets
 * sections or turns tools on or off, and before the top extension
 * (docs/contracts.md, `before_agent_start`). Where nothing does, it may be left
 * out, and the extension finishes its own turn.
 */
export function createLyricaExtension(thread: ThreadContext, opts: LyricaOptions): ExtensionFactory & { finish: ExtensionFactory } {
  // Only a view from openThreadView may reach a session: never the owner view, never a lookalike.
  if (!isThreadView(thread.view) || thread.view.pool !== thread.pool) throw new Error("the extension needs this thread's own view from openThreadView");
  const { view } = thread;
  // Sleep's own reading isn't the agent reaching for a memory: Memory use counts only conversation threads.
  const who = () => ({ threadId: thread.threadId, user: { id: thread.user.id, profile: opts.profile() }, hide: hiddenBy(opts.hide, opts.keepOut?.()), embed: opts.embed, scope: opts.scope, countRecalls: thread.interface !== "sleep", reached: opts.reached });
  /** Whether `finish` was registered as an extension of its own; otherwise the extension finishes its own turn. */
  let late = false;
  /** What this turn's start left for `finish`. */
  let pending: { code: boolean; plain: boolean; report: Section[]; topics: RoutedTopic[]; said: string } | undefined;
  const finishTurn = (pi: ExtensionAPI, event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
    const p = pending;
    pending = undefined;
    if (!p) return;
    const options = event.systemPromptOptions;
    // The guidance of the tools on now, after every extension's gate: Pi declares the live loadout.
    const active = pi.getActiveTools();
    // Long output to a file only without the jobs tool, which keeps every command's output (bash's own description says
    // never to save it to a file); the coding guideline is about work outside a project chat, so not in one.
    const kept = pi.getAllTools().some((t) => t.name === "jobs");
    const tools = toolGuidance({ ...options, selectedTools: active }, [...CONTINUATION_GUIDELINES, ...WORK_GUIDELINES, ...(kept ? [] : [OUTPUT_TO_FILE]), ...(opts.projectThreads ? [] : [CODING_GUIDELINE]),
      ...(p.code ? [CODE_GUIDELINES, ...(needsExecutionGuidelines(ctx.model) ? [EXECUTION_GUIDELINES] : [])] : [])]);
    const { tools: _old, ...rest } = options.sections ?? {};
    options.sections = { ...(tools ? { tools } : {}), ...rest };
    // A plain prompt isn't sent, so there is nothing of it to count or show.
    if (p.plain) return;
    if (opts.meter) {
      const defs = pi.getAllTools().filter((t) => active.includes(t.name)).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
      // Sections other extensions set (workspace, git, MCP servers, the thread) are guidance for the tools too.
      const others = Object.entries(rest).filter(([name]) => !OWN_SECTIONS.has(name)).reduce((a, [, text]) => a + text.length, 0);
      opts.meter.setPrompt(p.report, tools.length + others + JSON.stringify(defs).length);
    }
    if (opts.debugPrompt) showDebug(ctx, p.topics, p.report, `${event.systemPrompt}\n\n--- this turn ---\n${p.said}`);
  };
  const factory = (pi: ExtensionAPI) => {
    const router = new TopicRouter();
    registerMemoryTools(pi, view, who, { readOnly: opts.memoryTools === "read", skill: opts.skills?.read });
    const saving = opts.memoryTools !== "read" && !!opts.skills?.propose;
    if (saving) registerSkillTool(pi, { propose: opts.skills!.propose! });
    registerVisionGuard(pi);
    registerExitCodes(pi);
    registerTestOutput(pi);
    if (opts.meter) registerContext(pi, opts.meter);
    // The running lyricad's version and build, read where lyricad passes them (not over HTTP), and only asked for:
    // nothing about the version sits in the agent's prompt to go stale.
    if (opts.build) {
      const { version, build } = opts.build;
      pi.registerTool({
        name: "daemon_version", label: "Daemon version", description: "The running lyricad's version and build commit.",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text" as const, text: `version: ${version}, build: ${build}` }], details: undefined }),
      });
    }
    if (opts.sleep) pi.registerCommand("sleep", { description: "Sleep now: tidy, dream and wake, for this pool", handler: (_args, ctx) => opts.sleep!(ctx) });
    pi.on("context_with_system", (event, ctx) => {
      // A nudge stays where it was (principle 8): taking it out of an earlier turn changed the request from there on, so a
      // local model read that whole turn again.
      const messages = frameMidTurn(event.messages);
      const recentWork = opts.plainPrompt?.(ctx.model?.provider) ? undefined : opts.recentWork?.();
      // A model that takes no later system message has Pi fold this one into the top of the prompt, where a local model
      // would read the whole conversation again for it, twice: it goes after the conversation as a message instead.
      const role = (ctx?.model?.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)?.supportsMidConvoSystemMessages ? "system" as const : "user" as const;
      if (recentWork) return { messages: [...messages, { role, content: `Selected recent work for this turn:\n\n${recentWork}`, timestamp: Date.now() } as (typeof messages)[number]] };
      // Leave Pi's request alone unless a message was framed.
      return messages !== event.messages ? { messages } : undefined;
    });
    pi.on("before_agent_start", async (event, ctx) => {
      const persona = opts.persona();
      const topics = router.route([...persona.topics, SELF_PRIMER], startText(event), opts.harnessRepository?.() ? [SELF_PRIMER.id] : []);
      // Plain prompt: Claude Code's own system prompt and none of the agent's. The provider drops the persona and sections set
      // below; they are for the model the turn falls back to when Claude is away, since a retry keeps the turn's prompt.
      const plain = !!opts.plainPrompt?.(ctx.model?.provider);
      // A thread with a repository gets the coding context from its first turn; lyricad decides, never the model.
      const code = await opts.repository?.() ?? false;
      const memory = await memorySections(view, startText(event), { ...who(), rerank: opts.hasReranker?.() === false ? undefined : opts.rerank, recallBudget: (opts.budgets ?? DEFAULT_BUDGETS).recall, recall: !plain && opts.autoRecall !== false && firstMessage(event, ctx.sessionManager?.getBranch() ?? []) });
      for (const name of opts.omit ?? []) memory[name] = undefined;
      // An unlogged thread isn't offered remember at all.
      if (opts.memoryTools !== "read") setToolsOff(pi, ctx, "unlogged", memory.notice ? ["remember", ...(saving ? ["save_skill"] : [])] : []);
      const { customPrompt, sections, topics: topicTexts, turn, report } = assemble(
        { persona, topics, memory, profile: opts.profile(), now: opts.now?.() ?? new Date() },
        opts.budgets,
      );

      // Edit Pi's prompt options rather than replacing the prompt: Pi keeps the
      // prefix stable and appends only what changed, so it stays cacheable.
      // The tool guidance waits for finish, once every extension has turned its tools on or off.
      const options = event.systemPromptOptions;
      options.customPrompt = customPrompt;
      options.sections = { ...options.sections, ...sections };
      if (code) {
        const rules = await opts.repoRules?.();
        if (rules) {
          options.sections.repo_rules = rules;
          report.push({ name: "project", text: rules, budget: RULES_IN_ALL, truncated: false, place: "system" });
        } else delete options.sections.repo_rules;
      } else delete options.sections.repo_rules;
      // After a compaction, where the messages it took out of the agent's context are.
      const kept = ctx.sessionManager ? keptFrom(view, ctx.sessionManager.getBranch(), thread.threadId) : undefined;
      if (kept && kept > 1) {
        options.sections.earlier = earlierText(thread.threadId, kept);
        report.push({ name: "recall", text: options.sections.earlier, budget: options.sections.earlier.length, truncated: false, place: "system" });
      } else delete options.sections.earlier;
      // Only when Read aloud would follow them: otherwise no note is asked for and no token spent.
      if (opts.tones?.()) options.sections.voice = TONE_GUIDE;
      else delete options.sections.voice;
      const skills = await opts.skills?.index();
      if (skills) {
        options.sections.skills = skills;
        report.push({ name: "project", text: skills, budget: SKILLS_IN_ALL, truncated: false, place: "system" });
      } else delete options.sections.skills;

      if (plain) {
        pending = { code, plain, report, topics: [], said: "" };
        if (!late) finishTurn(pi, event, ctx);
        return { message: { customType: TURN_MESSAGE, content: turnTime(opts.now?.() ?? new Date(), opts.profile()), display: false, details: { told: {} } } };
      }

      // A topic comes once, with the message that first routes it since the top was built; the top extension holds the rest.
      // A project chat's threads come the same way, again whenever they change: in the top, each change resent the whole project section.
      const lines = opts.projectThreads?.();
      const threads = lines ? [{ id: PROJECT_THREADS, text: `<project-threads>\n${lines}\n</project-threads>` }] : [];
      // So do the repositories' branches, commits and pull requests: each turn's copy stayed in the conversation, mostly the same.
      const status = code ? await opts.codeRepositories?.() : undefined;
      const repos = status ? [{ id: REPOSITORIES, text: `<repositories>\n${status}\n</repositories>` }] : [];
      const routed = freshTopics(ctx, [...topicTexts, ...threads, ...repos]);
      for (const t of routed.topics) report.push({ name: t.id === PROJECT_THREADS ? "project" : t.id === REPOSITORIES ? "recall" : "topics", text: t.text, budget: t.text.length, truncated: false, place: "turn" });

      // The user's reactions since the agent's last turn, then its status line, from the last turn's measurement, and the line telling it to prepare or compact.
      const repositories = routed.topics.find((t) => t.id === REPOSITORIES)?.text;
      const said = [...routed.topics.filter((t) => t.id !== REPOSITORIES).map((t) => t.text), turn, repositories, reactionLines(opts.reactions?.() ?? [], thread.threadId, opts.profile().displayName)].filter(Boolean).join("\n\n");
      let full = said;
      const context = opts.meter && contextLines(opts.meter, ctx.model?.contextWindow);
      if (context) full = [said, `<context>\n${context}\n</context>`].filter(Boolean).join("\n\n");

      pending = { code, plain, report, topics, said: full };
      if (!late) finishTurn(pi, event, ctx);
      // What automatic recall showed, by ID, for the "Recalled" marker (lyricad's turnRecall) and the eval.
      return { message: { customType: TURN_MESSAGE, content: full, display: false, details: { told: routed.told, ...(memory.recalled ? { recalled: memory.recalled } : {}) } } };
    });
  };
  return Object.assign(factory, {
    finish: (pi: ExtensionAPI) => {
      late = true;
      pi.on("before_agent_start", (event, ctx) => { finishTurn(pi, event, ctx); });
    },
  });
}

/** Operational conduct for the agent's own turns only, not persona policy or a runtime continuation loop. Subagents never get it. */
export const CONTINUATION_GUIDELINES = [
  "Do actionable work with the available tools before your final reply; a final reply ends your turn, it does not keep you working. If delegation fails but you can do the work directly, do it in this turn. After a missed promise, act in the current turn rather than making another final promise.",
  "Claim background work only after a tool successfully starts or queues it, and name the mechanism (such as the child thread or delegate run ID). Report queued as queued, not running; use the returned status, not your intention.",
  "If nothing has successfully started or been queued to continue, state the stopping point or blocker and that you are idle; do not imply you will keep working after the final reply.",
  "Create recurring routines only when the user asks for recurring work; never add an unsolicited routine to make a continuation promise true.",
];

/** How to spend tokens on tool work, the agent's and its subagents': each reply resends the whole context. */
export const WORK_GUIDELINES = [
  "Make independent tool calls together in one reply (several reads, searches or checks at once), not one per reply: every reply resends your whole context.",
  "A file you've read stays in your context; read it again only after it changes. In a large file read the part you need.",
];

/** Where no jobs tool keeps a command's whole output (a subagent's turns): the one way to read past the cut. */
export const OUTPUT_TO_FILE = "Send long command output to a file, then read what matters.";

/**
 * Whether automatic recall runs for this start (docs/memory.md, "Recall"): only for a message (never a hidden run),
 * and only the thread's first or the first after a compaction. A routine's or a wake-up's prompt is a message as the
 * user's is, so in a thread that one started it is the first. Pi appends the message after this event, so the branch
 * holds only what came before it.
 */
export function firstMessage(event: BeforeAgentStartEvent, branch: readonly { type: string; message?: { role?: string } }[]): boolean {
  if (event.messageType !== "user") return false;
  const from = branch.findLastIndex((e) => e.type === "compaction") + 1;
  return !branch.slice(from).some((e) => e.type === "message" && e.message?.role === "user");
}

/**
 * What a run starts from, for routing topics and recalling memory: the user's
 * prompt, or the text of the hidden message (a child's report, a nudge) that
 * started it.
 */
export function startText(event: BeforeAgentStartEvent): string {
  if (event.messageType === "user") return event.prompt;
  const c = event.message.content;
  return typeof c === "string" ? c : c.filter((p) => p.type === "text").map((p) => p.text).join("\n");
}

/**
 * Whether a run is a new request: one a prompt starts (the person's message, a
 * routine, a wake-up). A run a hidden message starts (a child's report, a
 * delegate result, a nudge) carries on the request before it, so per-request
 * limits don't reset for it.
 */
export function startsRequest(event: BeforeAgentStartEvent): boolean {
  return event.messageType === "user";
}

/**
 * A custom prompt replaces Pi's default tool list and rules, so they are
 * rebuilt here from the tools' own snippets and guidelines, after any `rules` given.
 */
export function toolGuidance(o: BuildSystemPromptOptions, rules: readonly string[] = []): string {
  const tools = (o.selectedTools ?? []).filter((t) => !(o.hiddenTools ?? []).includes(t));
  const snippets = tools.filter((t) => o.toolSnippets?.[t]).map((t) => `- ${t}: ${o.toolSnippets![t]}`);
  const lines = [...new Set([...rules, ...tools.flatMap((t) => o.toolGuidelines?.[t] ?? []), ...(o.promptGuidelines ?? [])])]
    .map((r) => r.trim()).filter(Boolean).map((r) => `- ${r}`);
  return [snippets.join("\n"), lines.length ? `Guidelines:\n${lines.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

function showDebug(ctx: ExtensionContext, topics: RoutedTopic[], sections: Section[], prompt: string): void {
  const routed = topics.map((t) => `${t.topic.id} (${t.fresh ? "new" : `${t.turnsLeft} left`}, ${t.score.toFixed(2)})`);
  const sizes = sections.map((s) => `${s.name} ${s.text.length}/${s.budget}${s.truncated ? " cut" : ""}`);
  const text = `[lyrica] topics: ${routed.join(", ") || "none"}\n[lyrica] sections: ${sizes.join(", ")}\n${prompt}`;
  if (ctx.hasUI) ctx.ui.notify(text, "info");
  else process.stderr.write(`${text}\n`);
}
export * from "./models.ts";
export * from "./live-call.ts";
export * from "./plans.ts";
export * from "./openrouter.ts";
export * from "./session.ts";
export * from "./delegate/index.ts";

export * from "./turn-tools.ts";
