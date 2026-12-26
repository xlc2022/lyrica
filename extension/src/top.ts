// Principle 8: a local model re-reads the whole conversation whenever the top of
// the agent's prompt changes, so the top stays as the model has it until a compaction
// rebuilds it; what changed since goes in the turn's messages.
import { createHash } from "node:crypto";
import { getCurrentSystemMessage, getCurrentTools, type Tool } from "@earendil-works/pi-ai";
import { buildSessionContext, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { isToolOff } from "./gate.ts";

/** Each turn's message: opening, recall, time and the topics routed for the first time. */
export const TURN_MESSAGE = "lyrica-turn";
/** A turn's message with the sections of the top that changed since the agent was last told. */
export const TOP_MESSAGE = "lyrica-top";
/** Marks a turn where no turn's message does (a subagent's): an entry the model never sees. */
const TURN_MARK = "lyrica-turn-mark";

/** The id a project chat's thread list is told under, as a topic is: in the turn's message, again only when it changes. */
export const PROJECT_THREADS = "project-threads";
/** The id a thread's repositories' status is told under, the same way. */
export const REPOSITORIES = "repositories";

/** Pi's own sections, which follow its options rather than ours (cwd too, but the top holds it: see createTopExtension). */
const PI_SECTIONS = new Set(["preamble", "cwd", "model", "project_context", "addendum", "rules", "docs"]);

/** Said when the top was built again while notes of what changed in the last one are still in the conversation: they are older than it. */
export const TOP_REBUILT = "<prompt-update>\nYour system prompt and tools were just renewed and are current. Earlier prompt updates, and earlier notes that a tool is off or on, no longer apply.\n</prompt-update>";

/** What each section or topic held when the agent was last told it, by a short hash: kept on the turn's messages, so a reopened session knows. */
export type Told = Record<string, string | null>;

const hash = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 16);

/** What the agent was told of its top. `stale`: older notes are in the conversation, and it hasn't been told so yet. */
interface TopDetails { told?: Told; off?: string[]; stale?: true }

/** Told as these sections hold. */
export const toldOf = (sections: Record<string, string>): Told => Object.fromEntries(Object.entries(sections).map(([n, t]) => [n, hash(t)]));

/**
 * The latest message of this type since the top was built ("none" if there is
 * none), or undefined when the top is to be rebuilt: a new thread, or the
 * first turn since a compaction.
 */
export function sinceTop(ctx: ExtensionContext, customType: string): { details?: TopDetails } | "none" | undefined {
  const sm = ctx.sessionManager;
  if (!sm) return undefined;
  const branch = sm.getBranch();
  const compaction = branch.findLastIndex((e) => e.type === "compaction");
  const turn = branch.findLastIndex((e) => (e.type === "custom_message" && e.customType === TURN_MESSAGE) || (e.type === "custom" && e.customType === TURN_MARK));
  if (turn < 0 || compaction > turn) return undefined;
  const at = branch.findLastIndex((e) => (e.type === "custom_message" || e.type === "custom") && e.customType === customType);
  if (at <= compaction) return "none";
  const entry = branch[at] as { details?: TopDetails; data?: TopDetails };
  return { details: entry.details ?? entry.data };
}

/** The topics to send this turn: each routed for the first time since the top was built. */
export function freshTopics(ctx: ExtensionContext, topics: { id: string; text: string }[]): { topics: { id: string; text: string }[]; told: Told } {
  const last = sinceTop(ctx, TURN_MESSAGE);
  const told = typeof last === "object" ? last.details?.told ?? {} : {};
  const fresh = topics.filter((t) => told[t.id] !== hash(t.text));
  return { topics: fresh, told: { ...told, ...Object.fromEntries(fresh.map((t) => [t.id, hash(t.text)])) } };
}

const untag = (name: string, text: string) => {
  const open = `<${name}>\n`, close = `\n</${name}>`;
  return text.startsWith(open) && text.endsWith(close) ? text.slice(open.length, -close.length) : text;
};

/** The top the model has now: its persona core, its tools, its folder (Pi's cwd) and its sections as the extensions set them, untagged. */
function heldTop(ctx: ExtensionContext): { preamble?: string; cwd?: string; tools: Tool[]; sections: Record<string, string> } | undefined {
  const sm = ctx.sessionManager;
  const { messages } = buildSessionContext(sm.getEntries(), sm.getLeafId());
  const system = getCurrentSystemMessage(messages);
  if (!system?.sections) return undefined;
  const sections: Record<string, string> = {};
  for (const [name, text] of Object.entries(system.sections)) {
    if (PI_SECTIONS.has(name) || text == null) continue;
    sections[name] = untag(name, text);
  }
  const cwd = system.sections.cwd;
  return { ...(system.sections.preamble ? { preamble: system.sections.preamble } : {}), ...(cwd ? { cwd: untag("cwd", cwd) } : {}), tools: getCurrentTools(messages), sections };
}

/** Whether the messages the agent still has hold a note of a change that no later TOP_REBUILT covers. */
function hasOldNotes(ctx: ExtensionContext): boolean {
  const sm = ctx.sessionManager;
  const last = buildSessionContext(sm.getEntries(), sm.getLeafId()).messages.findLast((m) => m.role === "custom" && m.customType === TOP_MESSAGE);
  return last?.role === "custom" && last.content !== TOP_REBUILT;
}

/** What changed since the agent was last told: each section that differs, in full, and a line for each that went. */
export function topUpdates(told: Told, sections: Record<string, string>): { text: string; told: Told } {
  const next: Told = { ...told };
  const parts: string[] = [];
  for (const [name, text] of Object.entries(sections)) {
    const h = hash(text);
    if (told[name] === h) continue;
    next[name] = h;
    parts.push(`<${name}>\n${text}\n</${name}>`);
  }
  for (const name of Object.keys(told)) {
    if (name in sections || told[name] === null) continue;
    next[name] = null;
    parts.push(`<${name}> no longer applies.`);
  }
  // In a tag like the rest of the turn's context, so it doesn't read as what the user said.
  const text = parts.length ? `<prompt-update>\nThese sections of your system prompt changed; each replaces the one above and any earlier update:\n\n${parts.join("\n\n")}\n</prompt-update>` : "";
  return { text, told: next };
}

/** The tools the model has that are switched off now, and those that came back, as a line each for the turn. */
export function toolUpdates(told: string[], off: string[]): string {
  const now = off.filter((t) => !told.includes(t)), back = told.filter((t) => !off.includes(t));
  return [
    ...(now.length ? [`These tools are off for now, and a call to one is refused: ${now.join(", ")}.`] : []),
    ...(back.length ? [`These tools are back on: ${back.join(", ")}.`] : []),
  ].join("\n");
}

/** What a call to a tool that is switched off is told. */
export const toolOff = (name: string) => `${name} is off in this conversation for now. Don't call it again until you're told it is back on.`;

/**
 * Holds the top: registered after every extension that sets sections, it puts
 * back the sections the model has, so Pi sends no change, and tells the agent what
 * changed. A tool switched off since stays declared, so the top stays too: a
 * call to it is refused, and the turn says it is off and later back on. With
 * nothing held (a new thread, or after a compaction), or when the persona core
 * changed or a tool is new or changed (which the model re-reads anyway), Pi
 * sends the sections and tools as they are now, and the agent is told that the
 * notes of older changes still in the conversation no longer apply. Pi's cwd (where the agent's
 * commands start, which the workspace extension sets) is held the same way: a
 * new folder is told as a `<cwd>` update, so the top keeps the old one.
 * With `markTurns` (a subagent, which has no turn's message) it marks each turn itself.
 */
export function createTopExtension(plainPrompt?: (provider: string | undefined) => boolean, o: { markTurns?: boolean } = {}): ExtensionFactory {
  return (pi) => {
    /** Tools the model still has declared that are switched off this run: a call to one is refused. */
    let off = new Set<string>();
    /** Those of them a gate had off then: one it has let go of since works again, as Look does once the turn falls back to a model without vision. */
    let gated = new Set<string>();
    pi.on("tool_call", (event, ctx) => off.has(event.toolName) && (!gated.has(event.toolName) || isToolOff(pi, ctx, event.toolName)) ? { block: true, reason: toolOff(event.toolName) } : undefined);
    pi.on("before_agent_start", (event, ctx) => {
      off = new Set();
      // A Claude plan's plain prompt sends no top, so there is nothing to hold or tell now (docs/models.md): it is set as it
      // stands, for a model the turn may fall back to, and recorded for the next turn to compare with.
      const plain = !!plainPrompt?.(ctx.model?.provider);
      const last = sinceTop(ctx, TOP_MESSAGE);
      const top = last && heldTop(ctx);
      const options = event.systemPromptOptions;
      // The tools as the model sees them: name, description and parameters (Pi adds fields of its own to the transcript's).
      const seen = (t: Pick<Tool, "name" | "description" | "parameters">) => JSON.stringify([t.name, t.description, t.parameters]);
      const active = new Set(pi.getActiveTools());
      const registered = new Map(pi.getAllTools().map((t) => [t.name, seen(t)]));
      const held = new Map((top ? top.tools : []).map((t) => [t.name, seen(t)]));
      // Every tool on now is one the model has, unchanged, and every tool it has is still here to declare again.
      const same = !!top && [...active].every((n) => held.has(n) && held.get(n) === registered.get(n))
        && [...held].every(([n, s]) => registered.get(n) === s);
      if (plain || !last || !top || !same || top.preamble !== options.customPrompt) {
        if (!ctx.sessionManager) return undefined;
        // Pi sends the sections as they are now: note that the agent has them, so they aren't sent again as updates.
        const details: TopDetails = { told: toldOf({ ...options.sections, cwd: options.cwd }), off: [] };
        const stale = hasOldNotes(ctx);
        if (stale && !plain) return { message: { customType: TOP_MESSAGE, content: TOP_REBUILT, display: false, details } };
        pi.appendEntry(TOP_MESSAGE, { ...details, ...(stale ? { stale } : {}) });
        return undefined;
      }
      const was = toldOf({ ...top.sections, ...(top.cwd !== undefined ? { cwd: top.cwd } : {}) });
      // A session whose updates were recorded before cwd was held has the folder only in the top.
      const told = typeof last === "object" && last.details?.told ? { ...(was.cwd ? { cwd: was.cwd } : {}), ...last.details.told } : was;
      const toldOff = typeof last === "object" ? last.details?.off ?? [] : [];
      const updates = topUpdates(told, { ...options.sections, cwd: options.cwd });
      options.sections = top.sections;
      if (top.cwd !== undefined) options.cwd = top.cwd;
      // The tools the model has stay declared, in its order; those switched off are refused instead.
      off = new Set([...held.keys()].filter((n) => !active.has(n)));
      gated = new Set([...off].filter((n) => isToolOff(pi, ctx, n)));
      // Set live: Pi takes an edit of selectedTools only when it differs from its own last list.
      if (off.size) pi.setActiveTools([...held.keys()]);
      options.selectedTools = [...held.keys()];
      const offNow = [...off];
      const tools = toolUpdates(toldOff, offNow);
      const stale = typeof last === "object" && last.details?.stale;
      const text = [stale && TOP_REBUILT, updates.text, tools].filter(Boolean).join("\n\n");
      return text ? { message: { customType: TOP_MESSAGE, content: text, display: false, details: { told: updates.told, off: offNow } } } : undefined;
    });
    // Registered after the hold, so it runs after it, as Pi appends a turn's message after this event: the turn just starting isn't counted yet.
    if (o.markTurns) pi.on("before_agent_start", (_event, ctx) => { if (ctx.sessionManager) pi.appendEntry(TURN_MARK, {}); });
  };
}
