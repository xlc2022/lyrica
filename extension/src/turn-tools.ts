import { createHash } from "node:crypto";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CHILD_WAKES } from "@lyrica/core";
import { setToolsOff } from "./gate.ts";
import { givenText, ownText } from "./repair.ts";

// Principles 1 and 2: stop real tool loops in the runtime, independently of the prompt.
export const MAX_TURN_TOOL_CALLS = 2500;
export const MAX_IDENTICAL_TOOL_CALLS = 3;
export const TURN_TOOL_NOTICE = "lyrica-tool-limit";
/** Told to the agent, unseen, once the limit stops its tools: the person gets a reply, never only the notice. */
export const TURN_TOOL_WRAP_UP = "lyrica-tool-limit-wrap-up";
/** Told to the agent, unseen, when its wrap-up came back as a tool call written as text: its tools are off, so it said nothing. */
export const PLAIN_WRAP_UP = "Your tools are off for the rest of this turn, so the tool call you wrote as text didn't run and the person can't read it. Reply in plain words: what you did, where things stand, and what's left.";
export const WRAP_UP = "You reached this turn's tool limit, so your tools are off for the rest of this turn. Reply now in a few lines: what you did, where things stand, and what's left.";
/** Shown when two replies in a row were cut off at the reply limit with a tool call in them: re-issued, it would only be cut again. */
export const CUT_OFF = "Turn stopped: two replies in a row were cut off at the reply limit, so their tool calls didn't run.";
export const CUT_WRAP_UP = "Your last two replies were cut off at the reply limit, so your tools are off for the rest of this turn. Reply now in a line or two: where things stand.";
/** Told to the agent, unseen, after a reply with only thinking in it: no text and no tool call. */
export const EMPTY_REPLY_RETRY = "lyrica-empty-reply-retry";
export const CARRY_ON = "Your last reply had only thinking in it: no text and no tool call. Carry on from there: make the tool call you meant to, or write your reply.";
/** Shown, and reported as the turn's error, when the retry came back empty too. */
export const EMPTY_REPLY_NOTICE = "lyrica-empty-reply";
export const EMPTY_REPLY = "The model replied with only its thinking, twice: no answer and no tool call.";
/** The same when the second reply ran into the reply limit while thinking: the context window is too full to answer in. */
export const NO_ROOM = "The model ran out of room while thinking, twice: the conversation fills its context window. Start a new thread, or load the model with a larger context.";
/** Told to the agent, unseen, after a reply whose tool call came through as text, so nothing ran. */
export const TEXT_TOOL_CALL_RETRY = "lyrica-text-tool-call-retry";
export const CALL_THE_TOOL = "Your last reply wrote a tool call as text, so it didn't run. Make that call as a tool call, or write your reply without it.";
/** Shown, as a `lyrica-empty-reply` notice, when the retry wrote its call as text too. */
export const TEXT_TOOL_CALL = "The model wrote its tool call as text, twice, so it didn't run.";
/** GLM's `<arg_key>…</arg_key><arg_value>` pairs, wrapped or not, or a call cut off unclosed at the reply's end (Hermes' JSON, Qwen's `<function=`). */
const OPEN_TEXT_CALL = new RegExp([
  /<arg_key>[^<]*<\/arg_key>\s*<arg_value>/,
  /<tool_call>\s*(?:\{|<function=)/,
  /<function=[\w.-]+>\s*<parameter=/,
].map((r) => r.source).join("|"));
/**
 * Whether a server left a tool call in the reply's text: one closed in any format, or an OPEN_TEXT_CALL. A close is looked for
 * once, after the first opening tag: a pattern would look again from every tag a stuck model repeats.
 */
export function hasTextCall(text: string): boolean {
  const closed = (open: number, close: string) => open >= 0 && text.indexOf(close, open) >= 0;
  return closed(text.indexOf("<tool_call>"), "</tool_call>") || closed(text.search(/<function=[\w.-]+>/), "</function>") || OPEN_TEXT_CALL.test(text);
}
/** Written into a thread whose turn a restart cut off, shown as that turn's error. */
export const INTERRUPTED_NOTICE = "lyrica-interrupted";
export const INTERRUPTED = "Interrupted when Lyrica restarted, before this turn finished. Send a message to go on.";

/** A `threads read`: reading a working child again only waits for what its end will bring anyway. */
const isThreadRead = (tool: string, args: unknown) => tool === "threads" && (args as { action?: unknown } | null)?.action === "read";

/** A bash call that only waits, as polling does (allowed: a wake is the main signal, polling its backup). */
const isSleep = (tool: string, args: unknown) => tool === "bash" && /^\s*sleep\s+\d+(\.\d+)?[smh]?\s*;?\s*$/.test(String((args as { command?: unknown } | null)?.command ?? ""));
/** A remember: each save names a new line ID, so the result is compared without the IDs, and saving the same lines again is a repeat. */
const isRemember = (tool: string) => tool === "remember";
const LINE_ID = /\bl:[0-9a-f]{8}\b/g;
/** A command started in the background: each call is its own job, so the same command again isn't the same result (the running-jobs cap bounds them). */
const isBackground = (tool: string, args: unknown) => tool === "bash" && !!(args as { background?: unknown } | null)?.background;

function normalized(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(normalized).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${normalized((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** Told to the agent when it saves the same notes a third time in one turn. */
export const SAVED_TWICE = "You already saved these notes twice this turn, so they weren't saved again. Answer or try something different.";

/** Told to the agent when a project chat that waits for its threads' reports tries to wait in its turn instead. */
export const WAIT_FOR_REPORTS = "This project waits for its threads' reports instead of checking in on them: end your turn now. A thread's report, question or error wakes you.";

/**
 * In a project chat whose Check on threads is off (`off`), a bare sleep is refused: each one would
 * be followed by another request rereading the agent's whole context, while a thread's report wakes it anyway.
 */
export function createWaitForReportsExtension(off: () => boolean): ExtensionFactory {
  return pi => {
    pi.on("tool_call", e => (isSleep(e.toolName, e.input) && off() ? { block: true, reason: WAIT_FOR_REPORTS } : undefined));
  };
}

/** One budget per prompt/agent run, including every model continuation and nested tool call. */
export function createTurnToolsExtension(max = MAX_TURN_TOOL_CALLS): ExtensionFactory {
  return pi => {
    let calls = 0, stopped = false, notified = false, why = "";
    let wrapped = false;
    let empty = 0, asText = 0, cut = 0, plain = 0;
    /** The thinking level to go back to after a retry without thinking. */
    let thinking: ThinkingLevel | null = null;
    /** By tool and arguments, a digest of each result those calls returned this run. */
    const repeats = new Map<string, string[]>();
    /** Calls running, by ID: their tool and arguments. */
    const running = new Map<string, string>();
    const refused = new Map<string, string>();
    // A call the agent quotes in code is meant as text. One it only repeats from what it was given is too: it is never asked to make that.
    let request: readonly unknown[] = [];
    pi.on("context", (e) => { request = e.messages; });
    const writesCall = (content: readonly { type: string; text?: string }[]) => {
      const texts = content.flatMap((c) => (c.type === "text" && hasTextCall(c.text!) ? [c.text!] : []));
      if (!texts.length) return false;
      const given = givenText(request);
      return texts.some((text) => hasTextCall(ownText(text, given)));
    };
    // Back on as the run ends: the next prompt's first request is built before agent_start.
    pi.on("agent_end", (_e, ctx) => {
      if (notified) setToolsOff(pi, ctx, "tool-limit", []);
      if (thinking) pi.setThinkingLevel(thinking);
      thinking = null;
    });
    pi.on("agent_start", () => {
      calls = empty = asText = cut = plain = 0; why = ""; stopped = notified = wrapped = false;
      repeats.clear(); running.clear(); refused.clear();
    });
    // This event precedes schema validation, so malformed and unknown calls count too.
    pi.on("tool_execution_start", e => {
      if (stopped) { refused.set(e.toolCallId, `Turn stopped after ${calls} tool calls.`); return; }
      calls++;
      const key = `${e.toolName}:${normalized(e.args)}`;
      // After a plain sleep, time has passed: a sleep, or a call made again after one (polling a file, say), may not return the same thing.
      // The caps on calls still bound a loop of them.
      if (isSleep(e.toolName, e.args)) repeats.clear();
      // A call made again whose last results were all the same would only return that again; one whose result changed
      // (a running job's output, a log that grows) can still tell the agent something.
      // Identical calls in one batch run at the same moment, so they count as the same result.
      const seen = repeats.get(key) ?? [];
      const last = seen.slice(-(MAX_IDENTICAL_TOOL_CALLS - 1));
      const together = [...running.values()].filter((k) => k === key).length;
      // A background call is a job each time, so identical ones in a batch each start; a repeated result (the jobs cap's refusal, say) is still a repeat.
      if ((!isBackground(e.toolName, e.args) && together >= MAX_IDENTICAL_TOOL_CALLS - 1) || (last.length === MAX_IDENTICAL_TOOL_CALLS - 1 && last.every((r) => r === last[0]))) refused.set(e.toolCallId, isThreadRead(e.toolName, e.args)
        ? `You already read this thread twice with these arguments. If it is still working: ${CHILD_WAKES}`
        : isRemember(e.toolName) ? SAVED_TWICE
        : "You already have this result: this tool was called with identical arguments twice and returned the same both times. Answer or try something different.");
      else running.set(e.toolCallId, key);
      if (calls >= max) { stopped = true; why = `Turn stopped after \`${calls}\` tool calls.`; }
    });
    pi.on("tool_call", e => {
      const reason = refused.get(e.toolCallId);
      if (reason) return { block: true, reason };
    });
    // Only a digest of the result is kept, never its text.
    pi.on("tool_execution_end", e => {
      const key = running.get(e.toolCallId);
      if (key === undefined) return;
      running.delete(e.toolCallId);
      const content = JSON.stringify((e.result as { content?: unknown } | undefined)?.content ?? null);
      const digest = createHash("sha256").update(`${e.isError}:${isRemember(e.toolName) ? content.replace(LINE_ID, "l:") : content}`).digest("base64");
      repeats.set(key, [...(repeats.get(key) ?? []), digest]);
    });
    pi.on("turn_end", (e, ctx) => {
      // A reply with only thinking ends the run with nothing said or done: once, the agent carries on; again, the turn fails visibly.
      const m = e.message;
      if (m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted"
        && !m.content.some((c) => c.type === "toolCall" || (c.type === "text" && c.text.trim()))) {
        if (++empty === 1) {
          // Thinking that ran until the reply limit would only do it again: the retry goes without it.
          if (m.stopReason === "length" && pi.getThinkingLevel() !== "off") {
            thinking = pi.getThinkingLevel();
            pi.setThinkingLevel("off");
          }
          pi.sendMessage({ customType: EMPTY_REPLY_RETRY, content: CARRY_ON, display: false }, { deliverAs: "followUp", triggerTurn: true });
          return;
        }
        if (empty === 2) return { entries: [{ type: "custom_message", customType: EMPTY_REPLY_NOTICE, content: m.stopReason === "length" ? NO_ROOM : EMPTY_REPLY, display: true }] };
      } else if (m.role === "assistant" && m.content.some((c) => c.type === "toolCall" || (c.type === "text" && c.text.trim()))) {
        // A reply that said or did something ends the streak: a later empty one, many calls on, gets its own carry-on.
        empty = 0;
      }
      // A tool call left in the text would end the run as the agent's reply: once, it makes it as a call; again, the turn fails visibly.
      if (m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" && !stopped
        && !m.content.some((c) => c.type === "toolCall") && writesCall(m.content)) {
        if (++asText === 1) {
          pi.sendMessage({ customType: TEXT_TOOL_CALL_RETRY, content: CALL_THE_TOOL, display: false }, { deliverAs: "followUp", triggerTurn: true });
          return;
        }
        if (asText === 2) return { entries: [{ type: "custom_message", customType: EMPTY_REPLY_NOTICE, content: TEXT_TOOL_CALL, display: true }] };
      }
      // A tool call cut off at the reply limit doesn't run, and Pi tells the agent to re-issue it: once is a retry; twice, the turn stops.
      if (m.role === "assistant") cut = m.stopReason === "length" && m.content.some((c) => c.type === "toolCall") ? cut + 1 : 0;
      if (cut >= 2 && !stopped) { stopped = true; why = CUT_OFF; }
      if (!stopped) return;
      // The agent's wrap-up came back with tool calls anyway: end there.
      if (notified) {
        if (!wrapped && e.message.role === "assistant" && e.message.content.some((c) => c.type === "toolCall")) { wrapped = true; ctx.abort(); }
        // The agent's wrap-up came back as a call written as text, which tells the person nothing: once, it says it in plain words.
        else if (m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted"
          && writesCall(m.content)) {
          if (++plain === 1) pi.sendMessage({ customType: TURN_TOOL_WRAP_UP, content: PLAIN_WRAP_UP, display: false }, { deliverAs: "followUp", triggerTurn: true });
          else if (plain === 2) return { entries: [{ type: "custom_message", customType: EMPTY_REPLY_NOTICE, content: TEXT_TOOL_CALL, display: true }] };
        }
        return;
      }
      notified = true;
      // After results are persisted, one more reply with no tools, so the person hears where things stand.
      setToolsOff(pi, ctx, "tool-limit", pi.getAllTools().map((t) => t.name));
      return { entries: [
        { type: "custom_message", customType: TURN_TOOL_NOTICE, content: why, display: true },
        { type: "custom_message", customType: TURN_TOOL_WRAP_UP, content: why === CUT_OFF ? CUT_WRAP_UP : WRAP_UP, display: false },
      ] };
    });
  };
}
