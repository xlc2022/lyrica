import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

// Principle 2: a small model's tool call that is nearly right runs rather than
// failing on its shape (docs/workspace.md, "Tool-call repair"; from opencode's
// tool-input repair). Pi coerces numbers, booleans and strings by schema; this
// parses an object or array sent as a JSON string, and runs a call to a tool
// named as another harness names it under the agent's own tool name.

/** Names other harnesses give the agent's tools: each runs as the tool it maps to when no tool has the name. */
export const TOOL_ALIASES: Record<string, string> = {
  read_file: "read", write_file: "write", str_replace: "edit", apply_edit: "edit", shell: "bash", terminal: "bash", run_command: "bash",
};

/**
 * Code (a fenced block, an inline span), or a tool call a server left in the reply's text, in Qwen's XML (closing tags
 * optional) or Hermes' JSON: whichever opens first holds the other, so a quoted call stays text and a call keeps the code in it.
 */
const CODE_OR_CALL = /```[\s\S]*?(?:```|$)|`[^`\n]*`|<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;

/**
 * The calls written as text in `text`, outside code, with the text left around them; undefined when
 * there is none, or when one can't be read (the turn tool limits then ask the agent to make it as a call).
 */
export function textToolCalls(text: string, given = ""): { calls: { name: string; arguments: Record<string, unknown> }[]; rest: string } | undefined {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let unread = false;
  // Where a value that holds `</tool_call>` of its own goes on, its call was cut short there: the rest closes what the block opened.
  const cut = (from: number) => {
    const next = text.indexOf("<tool_call>", from);
    return /<\/(?:parameter|function)>/.test(text.slice(from, next < 0 ? undefined : next));
  };
  const rest = text.replace(CODE_OR_CALL, (whole, body: string | undefined, at: number) => {
    if (body === undefined) return whole;
    if (cut(at + whole.length)) { unread = true; return ""; }
    // A block the agent was given (a page, a file, a report, a pasted log) and only repeats is not its call.
    const call = readCall(body);
    if (call && !echoes(body, call, given)) calls.push(call); else unread = true;
    return "";
  });
  if (!calls.length || unread) return undefined;
  return { calls, rest: rest.trim() };
}

/** With no whitespace and no backslashes: the page reader puts one before punctuation (`tool\_call`), and the agent leaves it out. */
const packed = (text: string) => text.replace(/[\s\\]+/g, "");

const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** JSON's string escapes undone wherever they stand. */
const unescaped = (text: string) => text.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, hex: string | undefined, c: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ESCAPES[c] ?? c));

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&", "#39": "'", "#34": "\"", "#x27": "'", "#x22": "\"" };
/** A web page's source with its escaped characters undone. */
const decoded = (html: string) => html.replace(/&(lt|gt|quot|apos|amp|#39|#34|#x27|#x22);/gi, (_, name: string) => ENTITIES[name.toLowerCase()]!);

/**
 * The text of everything the agent was given in its context, a compaction's summary too: every message but its own
 * replies. As `packed`, so an echo matches however it was wrapped, and again with JSON's escapes undone, undone twice,
 * and with a page's, so it matches when the agent read it inside a JSON file or a page's source and writes it plainly.
 */
export function givenText(messages: readonly unknown[]): string {
  const out: string[] = [];
  for (const m of messages as { role?: string; content?: unknown; summary?: unknown }[]) {
    if (m.role === "assistant" || m.role === "system") continue;
    if (typeof m.summary === "string") out.push(m.summary);
    if (typeof m.content === "string") out.push(m.content);
    else if (Array.isArray(m.content)) for (const c of m.content as { type?: string; text?: unknown }[]) if (typeof c.text === "string") out.push(c.text);
  }
  const text = out.join("\n");
  const once = unescaped(text);
  return [text, once, unescaped(once), decoded(once)].map(packed).join("\n");
}

/** Every text and number in a call's arguments. */
function* leaves(value: unknown): Generator<string> {
  if (value && typeof value === "object") for (const v of Object.values(value)) yield* leaves(v);
  else yield packed(String(value));
}

/**
 * Whether a call written as text only repeats one in `given` (`givenText`): its block is there as it stands, or a call
 * to the same tool is written there and so are its arguments, whatever form the agent gave it.
 */
function echoes(body: string, call: ReturnType<typeof readCall>, given: string): boolean {
  if (given.includes(packed(body))) return true;
  if (!call) return false;
  // Under any name that runs the same tool.
  const tool = TOOL_ALIASES[call.name] ?? call.name;
  const names = [call.name, tool, ...Object.keys(TOOL_ALIASES).filter((from) => TOOL_ALIASES[from] === tool)];
  if (!names.some((name) => given.includes(`<function=${name}>`) || given.includes(`"name":"${name}"`))) return false;
  // The longest say enough: each look goes through the whole conversation.
  return [...leaves(call.arguments)].sort((a, b) => b.length - a.length).slice(0, 16).every((leaf) => given.includes(leaf));
}

/** `text` without its code and without the calls that only repeat what the agent was given: what may hold a call of its own. */
export function ownText(text: string, given: string): string {
  const own = (whole: string, body: string) => (echoes(body, readCall(body), given) ? "" : whole);
  return text.replace(CODE_OR_CALL, (whole, body: string | undefined) => (body === undefined ? "" : own(whole, body)))
    .replace(/<function=[\w.-]+>[\s\S]*?(?:<\/function>|$)/g, (whole) => own(whole, whole));
}

/** A parameter's value. Qwen writes it on lines of its own: only the newline each side isn't part of it. One written inline is trimmed. */
const parameterValue = (text: string) => (/^\r?\n/.test(text) ? text.replace(/^\r?\n/, "").replace(/\r?\n$/, "") : text.trim());

function readCall(body: string): { name: string; arguments: Record<string, unknown> } | undefined {
  const xml = /^\s*<function=([\w.-]+)>([\s\S]*?)(?:<\/function>\s*)?$/.exec(body);
  if (xml) {
    const args: Record<string, unknown> = {};
    const parts = xml[2]!.split(/<parameter=([\w.-]+)>/);
    if (parts[0]!.trim()) return undefined;
    for (let i = 1; i < parts.length; i += 2) args[parts[i]!] = parameterValue(parts[i + 1]!.replace(/<\/parameter>\s*$/, ""));
    return { name: xml[1]!, arguments: args };
  }
  try {
    const j = JSON.parse(body.trim()) as { name?: unknown; arguments?: unknown };
    if (typeof j.name === "string" && j.arguments && typeof j.arguments === "object" && !Array.isArray(j.arguments)) return { name: j.name, arguments: j.arguments as Record<string, unknown> };
  } catch { /* not JSON */ }
  return undefined;
}

/** Pi's error for a tool no extension registered. */
const NOT_FOUND = /^Tool (\S+) not found$/;

/** The schema's type, under an Optional wrapper or a nullable union. */
function schemaType(schema: unknown): string | undefined {
  const s = schema as { type?: unknown; anyOf?: unknown[] } | undefined;
  if (!s) return undefined;
  if (typeof s.type === "string") return s.type;
  if (Array.isArray(s.anyOf)) return s.anyOf.map(schemaType).find((t) => t === "object" || t === "array");
  return undefined;
}

/**
 * `args` with each string argument whose schema wants an object or array
 * parsed, when it parses to that type; anything else is left as it came.
 */
export function parsedArguments(args: unknown, parameters: unknown): unknown {
  const props = (parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props || !args || typeof args !== "object" || Array.isArray(args)) return args;
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const want = schemaType(props[key]);
    if (want !== "object" && want !== "array") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { continue; }
    if (want === "array" ? !Array.isArray(parsed) : !parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    (out ??= { ...(args as Record<string, unknown>) })[key] = parsed;
  }
  return out ?? args;
}

/**
 * Repairs the agent's tool calls as each reply ends, before Pi validates them: a JSON
 * string where an object or array is wanted is parsed, and a call to a tool
 * named as another harness names it runs as the agent's own tool, told so in its result. A
 * name nothing matches lists the agent's active tools in the error, as it is recorded.
 */
export function createRepairExtension(): ExtensionFactory {
  return (pi) => {
    /** Calls renamed this run, by ID: the name the agent used and the tool it ran as. */
    const renamed = new Map<string, { from: string; to: string }>();
    /**
     * The request the reply answers, whose text (givenText) a block the agent only echoes is found in. Read only for a
     * reply with a text call in it: built at every step, it went through the whole conversation each time.
     */
    let request: readonly unknown[] = [];
    let given: string | undefined;
    pi.on("agent_start", () => renamed.clear());
    pi.on("context", (e) => { request = e.messages; given = undefined; });
    pi.on("message_end", (e) => {
      const m = e.message;
      // Pi answers a call to a tool nothing registered before any hook runs: the answer is reworded as it is recorded.
      if (m.role === "toolResult") {
        if (!m.isError) return;
        const text = m.content.find((c) => c.type === "text")?.text ?? "";
        const missing = NOT_FOUND.exec(text.trim())?.[1];
        if (!missing) return;
        return { message: { ...m, content: [{ type: "text" as const, text: `There is no ${missing} tool. Your tools: ${pi.getActiveTools().join(", ")}.` }] } };
      }
      if (m.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") return;
      const tools = new Map(pi.getAllTools().map((t) => [t.name, t]));
      const active = new Set(pi.getActiveTools());
      let changed = false;
      let from = m.content;
      // Calls a small model wrote as text (its server didn't parse them) run, when every one names a tool the agent has on now;
      // stored as calls, the history holds no text call for the agent to copy.
      if (!m.content.some((c) => c.type === "toolCall")) {
        const found = m.content.map((c) => (c.type === "text" && c.text.includes("<tool_call>") ? textToolCalls(c.text, given ??= givenText(request)) : undefined));
        const named = found.flatMap((f) => f?.calls ?? []);
        if (!named.length || !named.every((c) => active.has(c.name) || (TOOL_ALIASES[c.name] !== undefined && !tools.has(c.name) && active.has(TOOL_ALIASES[c.name]!)))) return;
        let n = 0;
        from = m.content.flatMap((c, i) => {
          const f = found[i];
          if (!f) return [c];
          return [...(f.rest ? [{ ...c, text: f.rest }] : []), ...f.calls.map((call) => ({ type: "toolCall" as const, id: `text_call_${Date.now().toString(36)}_${n++}`, name: call.name, arguments: call.arguments as never }))];
        });
        changed = true;
      }
      if (!from.some((c) => c.type === "toolCall")) return;
      const content = from.map((c) => {
        if (c.type !== "toolCall") return c;
        let call = c;
        const alias = TOOL_ALIASES[c.name];
        // Only to a tool the agent has now: one that is off is named as it was, and the error lists what it has.
        if (alias && !tools.has(c.name) && active.has(alias)) {
          renamed.set(c.id, { from: c.name, to: alias });
          call = { ...call, name: alias };
        }
        const args = parsedArguments(call.arguments, tools.get(call.name)?.parameters);
        if (args !== call.arguments) call = { ...call, arguments: args as typeof call.arguments };
        if (call !== c) changed = true;
        return call;
      });
      // A reply cut off at its limit keeps saying so: its call may be cut too, and Pi then fails it instead of running half of it.
      return changed ? { message: { ...m, content, ...(from !== m.content && m.stopReason !== "length" ? { stopReason: "toolUse" as const } : {}) } } : undefined;
    });
    pi.on("tool_result", (e) => {
      const ran = renamed.get(e.toolCallId);
      if (!ran) return;
      renamed.delete(e.toolCallId);
      return { content: [...e.content, { type: "text" as const, text: `There is no ${ran.from} tool, so this ran as ${ran.to}. Call ${ran.to} next time.` }] };
    });
  };
}
