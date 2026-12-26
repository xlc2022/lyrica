import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { LIVE_STATUSES, type Role, type SubagentRecord } from "@lyrica/core";
import { Type, type Static } from "typebox";
import { StringEnum } from "../string-enum.ts";
import { memorySections } from "../memory.ts";
import { EXECUTION_GUIDELINES, needsExecutionGuidelines } from "../code.ts";
import { setToolsOff } from "../gate.ts";
import { OUTPUT_TO_FILE, startsRequest, startText, toolGuidance, WORK_GUIDELINES, type ThreadContext } from "../index.ts";
import { syncEntries } from "../record.ts";
import { registerMemoryTools } from "../tools.ts";
import { registerExitCodes } from "../exit-codes.ts";
import { registerVisionGuard } from "../vision.ts";
import { subagentPrompt } from "./roles.ts";
import { DELEGATE_MESSAGE, outcome, Stopped, type Delegation, type Deliver, type Request, type Run, type SubagentHooks } from "./runs.ts";

const text = (t: string, details?: unknown) => ({ content: [{ type: "text" as const, text: t }], details });

const Tier = StringEnum(["cheap", "strong"] as const);
const CHECK_IN = " Check on it with status: writers commit to their own branches, not the main checkout.";
const STEP_MODEL = "Only a model the person named, in their words.";
const WORKERS = "Subagents at once, only when the person asked; default 2.";
const MODELS_GUIDELINE = "Give a step a model only when the person named one, in their words (if it fits none, ask which they meant). A person asking for Claude (Claude, Opus, Sonnet, Haiku) means the Claude plan where this thread has it, for any job: give the step that name and it runs there in its role. A Claude on a paid endpoint runs only when the person singled it out by name; if a name is refused as one, ask them which they meant before naming it by its whole label. Set workers only when they ask for more or fewer than 2 at once.";
/** The text checking on runs, naming models and setting workers adds to every thread's tool definitions, for tests that size a window around them. */
export const MODEL_CHOICE_TEXT = [CHECK_IN, STEP_MODEL, WORKERS, MODELS_GUIDELINE, "models", "models lists the models a step may name; "];
// The agent picks a tier; a model only when the person named one (a saved workflow, which a user writes, may name one too).
const Step = Type.Object({
  task: Type.String({ description: "What to do, with everything the subagent needs: it sees none of this conversation." }),
  title: Type.Optional(Type.String({ maxLength: 60, description: "Three to six words naming the task, shown to the user after the role." })),
  role: Type.Optional(Type.String({ description: "A role; coder for writing in a repository, worker otherwise." })),
  tier: Type.Optional(Tier),
  model: Type.Optional(Type.String({ description: STEP_MODEL })),
  fork: Type.Optional(Type.Boolean({ description: "Start the subagent from a copy of this conversation, not just its task." })),
});

const Params = Type.Object({
  action: Type.Optional(StringEnum(["run", "status", "wait", "stop", "message", "models"] as const, { description: "run (the default) starts work; models lists the models a step may name; the others act on a run ID." })),
  ...Step.properties,
  task: Type.Optional(Step.properties.task),
  tasks: Type.Optional(Type.Array(Step, { minItems: 1, description: "Several tasks at once; the results come back together." })),
  chain: Type.Optional(Type.Array(Step, { minItems: 1, description: "Steps in order. Each gets the previous step's result, at {previous} if its task has it." })),
  loop: Type.Optional(Type.Object({
    task: Type.String(), worker: Type.Optional(Type.String()), reviewer: Type.Optional(Type.String()),
    rounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "Default 3." })),
  }, { description: "A worker does the task and a reviewer checks it, round after round, until the reviewer approves." })),
  council: Type.Optional(Type.Object({ question: Type.String() }, { description: "The same question to up to three of this thread's models, then one combined answer." })),
  workflow: Type.Optional(Type.String({ description: "A saved workflow's name." })),
  input: Type.Optional(Type.String({ description: "The workflow's input, for {input} in its steps." })),
  background: Type.Optional(Type.Boolean({ description: "Return a run ID at once; the result arrives as a message later." })),
  workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, description: WORKERS })),
  folders: Type.Optional(Type.Array(Type.String(), { description: "Only these granted host folders. Not repository checkout paths: omit folders to read the parent's checkouts; scouts see them read-only." })),
  readOnly: Type.Optional(Type.Boolean({ description: "The subagents may read the folders but not change them." })),
  internet: Type.Optional(Type.Literal(false, { description: "false cuts the subagents off from the internet." })),
  cwd: Type.Optional(Type.String({ description: "The sandbox folder their commands start in, such as a repository checkout (/workspace/repos/<name>). Default: their one checkout or folder, when they have just one." })),
  id: Type.Optional(Type.String({ description: "The run ID, for status, wait, stop and message." })),
  message: Type.Optional(Type.String({ description: "For message: joins a working subagent's work, answers its question, or continues one that has ended, in its own thread." })),
  thread: Type.Optional(Type.String({ description: "For message, which subagent of the run (its thread), where it has several and none or more than one is waiting." })),
});
type Params = Static<typeof Params>;

const WORK = ["task", "tasks", "chain", "loop", "council", "workflow"] as const;

function request(p: Params): Request {
  const given = WORK.filter((k) => p[k] !== undefined);
  if (given.length !== 1) throw new Error(`give exactly one of ${WORK.join(", ")}`);
  const narrowing = { folders: p.folders, readOnly: p.readOnly, internet: p.internet, cwd: p.cwd };
  if (p.task !== undefined) return { ...narrowing, task: p.task, title: p.title, role: p.role, tier: p.tier, ...(p.model ? { model: p.model } : {}), ...(p.fork ? { fork: true } : {}) };
  if (p.model && !p.tasks && !p.chain) throw new Error(`${given[0]} takes no model: leave it out, or give the work as task, tasks or chain`);
  if (p.workflow !== undefined) return { ...narrowing, workflow: p.workflow, input: p.input };
  // Given beside the steps, these are for each step that doesn't say its own.
  const shared = { ...(p.role ? { role: p.role } : {}), ...(p.tier ? { tier: p.tier } : {}), ...(p.model ? { model: p.model } : {}), ...(p.fork ? { fork: true } : {}) };
  if (p.tasks) return { ...narrowing, tasks: p.tasks.map((s) => ({ ...shared, ...s })) };
  if (p.chain) return { ...narrowing, chain: p.chain.map((s) => ({ ...shared, ...s })) };
  const k = given[0] as "loop" | "council";
  return { ...narrowing, [k]: p[k] } as Request;
}

/** One line per subagent: its run, role, status, thread and usage. */
function formatStatus(rows: SubagentRecord[], live: (id: string) => Run | undefined): string {
  if (!rows.length) return "No subagent runs in this thread.";
  return rows.map((r) => {
    const tokens = r.inputTokens + r.outputTokens;
    const asking = live(r.run)?.questions.find((q) => q.sub.ctx.threadId === r.thread);
    const more = LIVE_STATUSES.includes(r.status) ? "" : ", can be continued with message";
    return `${r.run} ${r.role} ${r.status}${r.background ? " (background)" : ""}, t:${r.thread}, ${r.model}, ${tokens} tokens${more}${asking ? `\n  asks: ${asking.question}` : ""}`;
  }).join("\n");
}

/** Delivers into a live parent: appended now if the parent is idle, as a follow-up if it is busy (a quiet or child delivery waits for the step instead). False once the session has gone. */
function deliverVia(pi: ExtensionAPI, ctx: ExtensionContext, thread: ThreadContext): Deliver {
  return ({ content, details }) => {
    try {
      const message = { customType: DELEGATE_MESSAGE, content, display: true, details };
      if (!ctx.isIdle() && (details as { joinRunning?: boolean } | undefined)?.joinRunning) {
        pi.sendMessage(message, { deliverAs: "steer", triggerTurn: true });
      } else if (ctx.isIdle() || (details as { childDelivery?: boolean } | undefined)?.childDelivery || (details as { quiet?: boolean } | undefined)?.quiet) {
        // A child's delivery, or a quiet one (a background command's or clip's notice), never starts a turn: mid-turn it lands
        // after the current step, and whoever delivered it wakes the thread afterwards if it still needs to.
        pi.sendMessage(message, { triggerTurn: false });
        syncEntries(ctx.sessionManager, thread.view.own, thread.threadId);
      } else {
        pi.sendMessage(message, { deliverAs: "followUp", triggerTurn: true });
      }
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * The `delegate` tool for one thread. Refuses a thread already at the depth
 * limit. A subagent's tool shares its run's `budget`, so nesting can't start
 * more subagents than one request may.
 */
/** For the parent: what its subagents and child threads can already do, so briefs don't send them after tools they have or can't get. */
export const SHARED_SANDBOX = "Subagents and child threads work in a sandbox like yours, with the same tools and your network or less, and see the same workspace notes. Brief them on the result you need, not on how to verify it; ask for a check the sandbox can't run and they'll waste the run building one.";

export function createDelegateExtension(thread: ThreadContext, delegation: Delegation, budget?: { left: number }): ExtensionFactory {
  delegation.recover(thread.user.id);
  if (delegation.depth(thread) >= delegation.limits.depth) throw new Error("this thread is at the depth limit and can't delegate");
  const userId = thread.user.id;
  return (pi) => {
    let requestBudget = budget ?? delegation.newBudget();
    let detach: (() => void) | undefined;
    pi.on("session_start", (_e, ctx) => { detach = delegation.attach(thread, deliverVia(pi, ctx, thread)); });
    pi.on("session_shutdown", () => detach?.());
    pi.on("before_agent_start", (event) => {
      if (!budget && startsRequest(event)) requestBudget = delegation.newBudget();
      const roles = delegation.roles(userId).map((r) => `- ${r.name} (${r.tier}${r.readOnly ? ", read-only" : ""}): ${r.description}`);
      const flows = delegation.workflows(userId).map((w) => `- ${w.name}: ${w.description}`);
      const o = event.systemPromptOptions;
      o.sections = { ...o.sections, delegation: [SHARED_SANDBOX, `Subagent roles:\n${roles.join("\n")}`, flows.length ? `Saved workflows:\n${flows.join("\n")}` : ""].filter(Boolean).join("\n\n") };
    });

    const report = (run: Run) => {
      if (run.done) run.delivered = true;
      // Its question ends this call: what comes next has no call waiting for it, unless the agent answers or waits.
      else run.notify = true;
      return text(outcome(run), { runId: run.id, status: run.status, threads: run.subagents.map((s) => s.ctx.threadId) });
    };

    pi.registerTool({
      name: "delegate",
      label: "Delegate",
      description: "Hand work to subagents: one task, several at once, a chain, a review loop, a council, or a saved workflow. "
        + "Each works in its own thread under this one, with this thread's folders or fewer. Also: status, wait, stop and message on a run ID.",
      promptSnippet: "hand work to subagents, in the foreground or background",
      promptGuidelines: [
        "Pick a delegate tier by the work: cheap for searching, reading, summarizing and checking; strong for writing, judgment, and changing code or files. A role brings its own tier.",
        "A subagent sees none of this conversation, so put everything it needs into its task. Only when it truly needs the whole conversation (trying approaches side by side, say) use fork: true; it costs the whole conversation again for each fork.",
        `Use background: true for long work, and carry on; its result arrives as a message on a later turn.${CHECK_IN}`,
        MODELS_GUIDELINE,
        "Talk to a subagent with delegate action message: it joins the work in progress, answers its question, or continues one that has ended with everything it knew. Ask the person you're talking with first if a question is theirs to decide.",
      ],
      parameters: Params,
      async execute(_id, p, signal, _onUpdate, ctx) {
        const action = p.action ?? "run";
        if (action === "models") {
          const list = delegation.models(thread).map((m) => `${m.label} (${m.local ? "local" : "cloud"}${m.vision ? ", vision" : ""}${m.paid ? ", paid" : ""}${m.claudePlan ? ", the person's Claude plan: name it Claude, Claude Opus, Sonnet or Haiku" : ""})`);
          return text(list.length ? list.join("\n") : "This thread has no chat models to name.");
        }
        if (action === "status") {
          const rows = delegation.status(thread).filter((r) => !p.id || r.run === p.id);
          const u = delegation.usage(thread);
          return text(`${formatStatus(rows.slice(0, 20), (id) => { try { return delegation.get(thread, id); } catch { return undefined; } })}\nAll subagents of this thread: ${u.inputTokens + u.outputTokens} tokens.`);
        }
        if (action === "run") {
          const req = request(p);
          // A fork copies the stored conversation, so this turn's messages are stored first.
          syncEntries(ctx.sessionManager, thread.view.own, thread.threadId);
          // A project chat never waits on a subagent: the person hears from it while the work runs.
          const projectChat = !!thread.view.own.getThread(thread.threadId)?.project;
          const run = delegation.start(thread, req, { background: !!p.background || projectChat, budget: requestBudget, workers: p.workers });
          if (run.background) {
            const why = p.background ? "" : ", as every run in a project chat is";
            return text(`Started run ${run.id} in the background${why}. Its result will arrive as a message.${p.background ? "" : " Tell the person what you started."}`, { runId: run.id, status: run.status });
          }
          const stop = () => run.stop();
          signal?.addEventListener("abort", stop, { once: true });
          const late = new AbortController();
          const timer = setTimeout(() => late.abort(), delegation.limits.foregroundMs);
          try {
            // A foreground run that goes on carries on in the background, so the person isn't left with nothing.
            const moved = await run.told(late.signal).then(() => false, () => true);
            if (moved && run.status === "running") {
              run.notify = true;
              return text(`Run ${run.id} is still working after ${Math.round(delegation.limits.foregroundMs / 60_000)} min, so it carries on in the background and its result will arrive as a message. Tell the person where things stand.`, { runId: run.id, status: run.status });
            }
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", stop);
          }
          return report(run);
        }
        let run: Run;
        let continued = false;
        if (action === "message") {
          if (!p.message) throw new Error("message needs a message");
          const sent = delegation.message(thread, p.id, { text: p.message }, { thread: p.thread, budget: requestBudget });
          await sent.opened;
          run = sent.run;
          continued = sent.how === "continued";
          const who = `${sent.role} (t:${sent.threadId})`;
          if (sent.how === "joined") return text(`Sent to ${who} in run ${run.id}; it joins the work in progress.`, { runId: run.id, threads: [sent.threadId] });
          if (run.background) {
            return text(sent.how === "answered" ? `Answered ${who}. Run ${run.id} carries on in the background.`
              : `${who} continues in its thread, in the background. Its reply will arrive as a message.`, { runId: run.id, status: run.status, threads: [sent.threadId] });
          }
        } else {
          // A wait on a run that has already ended gives what its subagents last said.
          const ended = action === "wait" && p.id ? delegation.ended(thread, p.id) : undefined;
          if (ended) return text(ended, { runId: p.id });
          run = delegation.get(thread, p.id);
        }
        if (action === "stop") {
          // This result says it stopped, so that isn't delivered too.
          run.delivered = true;
          run.stop();
          await run.ended;
          return run.status === "stopped" ? text(`Stopped run ${run.id}.`) : report(run);
        }
        try {
          // wait, or an answer to a foreground run: until the next question or the end.
          await run.told(signal);
        } catch (err) {
          if (!(err instanceof Stopped)) throw err;
          // A message still waiting for the folders goes with the turn that sent it.
          if (continued && !run.subagents.length) {
            run.delivered = true;
            run.stop();
            return text(`Stopped; the message never reached run ${run.id}, which waited for another subagent to leave the folders.`);
          }
          // No tool call waits for it any more, so what it brings is delivered.
          run.notify = true;
          return text(`Stopped waiting; run ${run.id} carries on, and its result will arrive as a message.`);
        }
        return report(run);
      },
    });
  };
}

/** For a subagent left without its parent's machines: which they are, and that the parent runs a command there if asked. */
export function parentMachinesText(machines: string[], name = "Lyrica"): string {
  return `${name}'s machines, which you can't reach: ${machines.join(", ")}. If you need a command run on one, call ask_parent with the machine and the exact command; ${name} decides whether to run it, and the answer brings its output.`;
}

/**
 * A subagent's own extension: the preamble and its role's prompt, read-only
 * memory, ask_parent, and only the tools its role allows.
 */
export function createSubagentExtension(thread: ThreadContext, role: Role, hooks: SubagentHooks, allowed: Set<string>, name = "Lyrica", repoRules?: () => Promise<string | undefined>,
  parentMachines?: () => string[], keepOut?: () => ((id: string) => boolean) | undefined): ExtensionFactory {
  const who = () => ({ threadId: thread.threadId, user: { id: thread.user.id, profile: thread.user.profile }, hide: keepOut?.() });
  return (pi) => {
    registerMemoryTools(pi, thread.view, who, { readOnly: true });
    registerVisionGuard(pi);
    registerExitCodes(pi);
    pi.registerTool({
      name: "ask_parent",
      label: `Ask ${name}`,
      description: `Stop and ask ${name} one question you can't go on without; the answer arrives as your next message. `
        + "With wait: false, send a short note instead and keep working.",
      promptSnippet: `ask ${name} a question you can't go on without, then stop; or send a note and keep working`,
      parameters: Type.Object({
        question: Type.String({ description: "The question, or the note." }),
        wait: Type.Optional(Type.Boolean({ description: "true (the default) stops until the answer comes; false sends a note and you keep working." })),
      }),
      async execute(_id, p) {
        if (p.wait === false) {
          if (!hooks.note(p.question)) throw new Error("You've sent all the notes you can for now. Keep working, and put the rest in your final reply.");
          return text("Your note was sent. Keep working.");
        }
        hooks.question(p.question);
        return { ...text("Your question was sent. Stop here; the answer will come as the next message."), terminate: true };
      },
    });
    pi.on("session_start", (_event, ctx) => {
      setToolsOff(pi, ctx, "role", pi.getAllTools().map((t) => t.name).filter((n) => !allowed.has(n)));
    });
    pi.on("before_agent_start", async (event, ctx) => {
      const o = event.systemPromptOptions;
      // A subagent has no jobs tool, so its long output goes to a file to be read past the cut.
      const tools = toolGuidance(o, [...WORK_GUIDELINES, OUTPUT_TO_FILE, ...(role.name === "coder" && needsExecutionGuidelines(ctx.model) ? [EXECUTION_GUIDELINES] : [])]);
      o.customPrompt = subagentPrompt(role, name);
      o.sections = { ...(tools ? { tools } : {}), ...o.sections };
      const machines = parentMachines?.() ?? [];
      if (machines.length) o.sections.parent_machines = parentMachinesText(machines, name);
      else delete o.sections.parent_machines;
      if (role.name === "coder") {
        const memory = await memorySections(thread.view, startText(event), { ...who(), recall: false });
        o.sections.project = memory.project ?? "";
        const rules = await repoRules?.();
        if (rules) o.sections.repo_rules = rules;
      }
    });
  };
}
