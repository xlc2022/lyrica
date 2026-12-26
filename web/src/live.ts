// What a thread's event stream says is happening now, before it is stored.
// Pure, so it can be tested without a browser.
import type { ContextAsk, ContextInfo, GpuWait, LiveCall, Making, Message, MessagePart, PermissionRequest, Queued, ThreadEvent, ThreadRef, ThreadStep, Told, WakeupInfo } from "./api.ts";

export type LiveItem =
  | { role: "user"; text: string; afterN?: number }
  /** `error`: why this reply failed, shown under it as its stored copy shows it. */
  | { role: "assistant"; model?: string; modelDisplayName?: string; parts: MessagePart[]; error?: string }
  /** Delivered into the thread, such as a background subagent run's result. */
  | { role: "notice"; text: string; status?: string; threads?: ThreadRef[]; told?: Told[] }
  /** The context window question, answered: `model`'s window set to `tokens`. Shown under the message it held until the turn is stored. */
  | { role: "context"; model: string; tokens: number };

export interface Live {
  busy: boolean;
  /** Follow-ups waiting for the running turn, each named by its id. */
  queued: Queued[];
  permissions: PermissionRequest[];
  /** Images and clips being made, by image call: their placeholders, until each is made or fails. */
  making: Record<string, Making>;
  /** This turn's messages so far. Cleared once the stored messages are reloaded. */
  items: LiveItem[];
  /** Plain-words errors from the latest turn that belong to no reply of it. */
  errors: string[];
  /** No model could be reached: what was tried. Any waiting message is in `queued`, and goes when one answers. */
  offline?: { task: string; tried: { label: string; reason: string }[] };
  title?: string;
  /** Bumped when stored messages must be reloaded (turn end, reset). */
  reload: number;
  /** The stream has said hello since the stored messages were first loaded or a reset. */
  greeted?: true;
  /** Bumped at each finished tool call: the Files panel beside the thread reloads its folders, since a call may have written one. */
  tools: number;
  /** How many of `items` are stored and go once the reload arrives. */
  ended: number;
  /** Bumped, per subagent thread, when its stored work changes, so an open transcript reloads. */
  subagents: Record<string, number>;
  /** Bumped when the thread's settings change elsewhere, such as an approved plan switching its mode. */
  settings: number;
  /** Bumped when the forge watcher's view of the thread's open pull request changes, so its changes badge reloads. */
  pull: number;
  /** In a project chat: bumped when one of its threads changes state, so its card and the Threads count reload. */
  children: number;
  /** The wake-ups waiting, as the stream last said; the settings' list until then. */
  wakeups?: WakeupInfo[];
  /** The agent's checklist for the thread, as the stream last said; the thread summary's until then. */
  steps?: ThreadStep[];
  /**
   * The context as the last turn left it, for the header's Context meter. Null once turns are rewound: nothing
   * has measured what is left until the next turn, and the settings' reading is from before. A reset (the stream
   * reconnected past its replay buffer, as on a long turn) keeps it: the conversation is the same, and hiding it
   * left the meter gone until the next request ended.
   */
  context?: ContextInfo | null;
  /** A reply waiting for a model host's GPU: what it waits for, shown in place of "is thinking". */
  gpuWait?: GpuWait;
  /** The model request the turn waits on, with when it went out by this browser's clock: shown in place of the dots. */
  liveCall?: { call: LiveCall; since: number };
  /** The turn's model has no known context window: the question card, until it is answered or the wait ends. */
  contextAsk?: ContextAsk;
  /** The question was just answered: shown under the waiting message as it goes. */
  contextAnswered?: { model: string; tokens: number };
  /** A compaction is running: a Compacting marker at the conversation's end until it ends. */
  compacting?: boolean;
}

export const initialLive: Live = { busy: false, queued: [], permissions: [], making: {}, items: [], errors: [], reload: 0, tools: 0, ended: 0, subagents: {}, settings: 0, pull: 0, children: 0 };

/** One part's identity and content, so a tail that grew is told from one that didn't. */
function partKey(p: MessagePart): string {
  if (p.type === "text") return `t:${p.text}`;
  if (p.type === "thinking") return `h:${p.text}`;
  if (p.type === "tool") return `o:${p.toolCallId}:${p.name}:${JSON.stringify(p.args)}:${p.result ?? ""}:${p.isError ?? false}`;
  if (p.type === "recall" || p.type === "remember") return `${p.type}:${p.ids.join(",")}`;
  if (p.type === "image") return `i:${p.paths.join(",")}`;
  if (p.type === "video") return `v:${p.path}`;
  if (p.type === "artifact") return `a:${p.id}:${p.version}:${p.title}`;
  if (p.type === "delegation") return `d:${p.text}:${p.status ?? ""}:${p.runId ?? ""}`;
  if (p.type === "compacted") return `c:${p.summary}`;
  return `u:${JSON.stringify(p)}`;
}

/**
 * The conversation's tail as one key: the last message in order, with what it holds. An arrival is a
 * different key from the last one seen, so a reply streaming into an existing tail counts, a message
 * another tab appended while the reader was scrolled up counts, and opening older history above the reader
 * does not.
 */
export function tailKey(messages: Message[], live: Live): string {
  const items = live.items.length > 0 ? live.items : messages;
  const last = items[items.length - 1];
  if (!last) return "∅";
  const parts = "parts" in last ? last.parts : [{ type: "text" as const, text: "text" in last && last.text ? last.text : "" }];
  const body = parts.map((p) => partKey(p)).join("|");
  // Stored tails carry their entry identity, so a second identical message is a new arrival; live tails
  // carry the count they were appended at, which only grows.
  const who = "id" in last ? `${last.id}#${last.n}` : `#${items.length}`;
  return `${who}:${last.role}:${body}`;
}

/** A subagent's events that mean its thread has new stored messages. */
const STORED: string[] = ["started", "usage", "question", "note", "finished", "stopped", "interrupted"];

export type LiveAction =
  /**
   * `afterN` on a `queue` or `received`: the last stored message the view had when it came (stream.ts), so the
   * user message it shows is replaced by its stored copy, as a send's is, if the stored messages reload mid-turn.
   */
  | (ThreadEvent & { afterN?: number })
  /** The stored messages were reloaded, so the live copy can go. */
  | { type: "stored"; /** What was loaded. */ messages?: Message[] }
  /** The person's Stop went through: lyricad dropped these waiting messages, and their text goes back to the composer. */
  | { type: "stopped"; dropped: Queued[] }
  /** The stored messages changed outside a turn, such as a subagent's work in its own thread. */
  | { type: "refresh" };

export function liveReducer(s: Live, e: LiveAction): Live {
  switch (e.type) {
    case "hello": {
      // Idle: any turn that ended before the stream opened, or while we were
      // away, is stored now, but the messages may have been fetched before it
      // ended. Reload to pick it up.
      // Mid-turn, a view that just opened may have fetched them before the
      // turn's last step was stored, which the stream no longer sends: reload
      // for that step, keeping the live copy of what is being written.
      return { ...s, greeted: true, offline: e.offline ?? s.offline, busy: e.busy, queued: e.queued, permissions: e.permissions, making: Object.fromEntries((e.making ?? []).map((m) => [m.toolCallId, m])),
        gpuWait: e.gpuWait, contextAsk: e.contextAsk, compacting: e.compacting, liveCall: e.liveCall && e.busy ? { call: e.liveCall, since: Date.now() - e.liveCall.ms } : undefined, ...(!e.busy ? { reload: s.reload + 1, ended: s.items.length } : !s.greeted && { reload: s.reload + 1 }) };
    }
    case "reset":
      // What the missed events said may be old: the reload brings the title and the checklist, `hello` why a message waits.
      return { ...s, items: [], making: {}, ended: 0, errors: [], offline: undefined, title: undefined, steps: undefined, greeted: undefined, reload: s.reload + 1 };
    case "rewound":
      // The message sent again is stored at or after the rewind point, so its stored copy replaces this one as a send's does.
      return { ...s, items: e.resend === undefined ? [] : [{ role: "user", text: e.resend, afterN: e.from - 1 }], ended: 0, errors: [], reload: s.reload + 1, context: null };
    case "turn_start":
      return { ...s, busy: true, errors: [], offline: undefined };
    case "message_start":
      // A model answering (a retry that got through, say) means one can be reached.
      return { ...s, offline: undefined, items: [...s.items, { role: "assistant", model: e.model, modelDisplayName: e.modelDisplayName, parts: [] }] };
    case "text":
    case "thinking":
      return withParts(s, (parts) => {
        const last = parts.at(-1);
        if (last && last.type === e.type) return [...parts.slice(0, -1), { type: e.type, text: last.text + e.delta }];
        return [...parts, { type: e.type, text: e.delta }];
      });
    case "tool_call":
      return withParts(s, (parts) => parts.some((p) => p.type === "tool" && p.toolCallId === e.toolCallId) ? parts
        : [...parts, { type: "tool", toolCallId: e.toolCallId, name: e.name, args: {} }]);
    case "tool_args":
      // Its arguments as the agent writes them, kept apart from `args` so the cards that read those wait for the whole call.
      return withParts(s, (parts) => parts.map((p) => p.type === "tool" && p.toolCallId === e.toolCallId && p.result === undefined ? { ...p, draft: e.args } : p));
    case "tool_start":
      // A call already shown as written gets its arguments in place.
      return withParts(s, (parts) => parts.some((p) => p.type === "tool" && p.toolCallId === e.toolCallId)
        ? parts.map((p) => p.type === "tool" && p.toolCallId === e.toolCallId ? (({ draft: _, ...q }) => ({ ...q, name: e.name, args: e.args }))(p) : p)
        : [...parts, { type: "tool", toolCallId: e.toolCallId, name: e.name, args: e.args }]);
    case "making": {
      const { type: _, ...m } = e;
      return { ...s, making: { ...s.making, [m.toolCallId]: m } };
    }
    case "made": {
      const { [e.toolCallId]: _, ...making } = s.making;
      return { ...s, making };
    }
    case "tool_end":
      return withParts({ ...s, tools: s.tools + 1 }, (parts) => parts.flatMap((p) =>
        p.type === "tool" && p.toolCallId === e.toolCallId
          ? [{ ...p, result: e.result, isError: e.isError, ...(e.imageRefusal && { imageRefusal: e.imageRefusal }), ...(e.threads && { threads: e.threads }), ...(e.root && { root: e.root }), ...(e.question && { question: e.question }) }, ...(e.image ? [e.image] : []), ...(e.video ? [e.video] : []), ...(e.artifact ? [e.artifact] : [])]
          : [p]));
    case "recall":
      return withParts(s, (parts) => [...parts, { type: "recall", ids: e.ids, ...(e.pages !== undefined && { pages: e.pages }), ...(e.words && { words: e.words }) }]);
    case "remember":
      return withParts(s, (parts) => [...parts, { type: "remember", ids: e.ids }]);
    case "permission":
      return { ...s, permissions: [...s.permissions.filter((p) => p.requestId !== e.requestId), stripType(e)] };
    case "permission_end":
      return { ...s, permissions: s.permissions.filter((p) => p.requestId !== e.requestId) };
    case "queue": {
      // A steer shows where Pi takes it (received). A delete never shows as sent.
      if (e.steered || e.deleted) return { ...s, queued: e.queued };
      // A follow-up that leaves the queue is now being answered.
      // One held with others waits on as a piece of their joined text, under a new ID.
      const waits = (q: Queued) => e.queued.some((n) => n.id === q.id || `\n\n${n.text}\n\n`.includes(`\n\n${q.text}\n\n`));
      const taken = s.queued.filter((q) => !waits(q));
      // A message the context window question held goes with its answer under it.
      const answered: LiveItem[] = taken.length && s.contextAnswered ? [{ role: "context", ...s.contextAnswered }] : [];
      return { ...s, queued: e.queued, ...(answered.length && { contextAnswered: undefined }),
        items: [...s.items, ...taken.map((q) => ({ role: "user" as const, text: q.text, ...(e.afterN !== undefined && { afterN: e.afterN }) })), ...answered] };
    }
    case "received": {
      // The person's, starting a turn, or one from another thread or a look, where it reached the turn; drawn by its mark.
      const items: LiveItem[] = [...s.items, { role: "user", text: e.text, ...(e.afterN !== undefined && { afterN: e.afterN }) }];
      // Stored between turns: its live copy goes with the reload, as a notice's does.
      return { ...s, items, ...(e.stored && !s.busy && { reload: s.reload + 1, ended: items.length }) };
    }
    case "error": {
      // A reply's own error goes under that reply, so a retry that goes on writes below it instead of above it.
      const last = s.items.length > s.ended ? s.items.at(-1) : undefined;
      if (e.reply && last?.role === "assistant") return { ...s, items: [...s.items.slice(0, -1), { ...last, error: e.message }] };
      return { ...s, errors: [...s.errors, e.message] };
    }
    case "offline":
      // A message the person sent that no model took now waits in the queue, so it isn't shown twice.
      // Held messages may have been joined into one, so a message matches the whole text or a blank-line-bounded piece of it.
      return { ...s, offline: { task: e.task, tried: e.tried }, items: heldShownOnce(s) };
    case "context_unknown":
      if (e.ask) return { ...s, contextAsk: e.ask, items: heldShownOnce(s) };
      return { ...s, contextAsk: undefined, contextAnswered: e.answered && s.contextAsk ? { model: s.contextAsk.model, tokens: e.answered } : undefined };
    case "title":
      return { ...s, title: e.title };
    case "settings":
      return { ...s, settings: s.settings + 1 };
    case "pull":
      return { ...s, pull: s.pull + 1 };
    case "child":
      return { ...s, children: s.children + 1 };
    case "wakeups":
      return { ...s, wakeups: e.wakeups };
    case "steps":
      return { ...s, steps: e.steps };
    case "turn_end":
      // A subagent's request outlives the parent's turn, and a held one outlives its own: each ends with its own permission_end.
      return { ...s, busy: false, gpuWait: undefined, liveCall: undefined, permissions: s.permissions.filter((p) => p.subagent || p.held), reload: s.reload + 1, ended: s.items.length };
    case "stored": {
      // A stored message stands for one live copy: what goes now has used up those to `n`, so the same words sent again wait for their own.
      const n = Math.max(0, ...matchStored(s.items.slice(0, s.ended), e.messages ?? []).values());
      return { ...s, items: s.items.slice(s.ended).map((i) => i.role === "user" && i.afterN !== undefined && i.afterN < n ? { ...i, afterN: n } : i), ended: 0 };
    }
    case "stopped":
      return { ...s, queued: s.queued.filter((q) => !e.dropped.some((d) => d.id === q.id)), offline: undefined, contextAsk: undefined };
    case "notice": {
      // A clip made in the background shows as the agent's, as it does once the thread reloads.
      const items: LiveItem[] = [...s.items, e.video ? { role: "assistant", parts: e.call ? [e.call, e.video] : [e.video] }
        : { role: "notice", text: e.text, status: e.status, threads: e.threads, told: e.told }];
      // Between turns a delivery is stored before its event, so it reloads, and its live copy goes with that reload:
      // a reload already on its way (the stream's hello, say) may hold it too, and would otherwise show it twice.
      const stored = s.busy ? {} : { reload: s.reload + 1, ended: items.length };
      // A child thread's update or wait is sent after its state is stored, so it counts as a change too: a project
      // chat's cards reload even if the change's own event came while the stream was away.
      return { ...s, items, ...stored, ...(!e.video && e.threads?.length && (e.status === "update" || e.status === "waiting") ? { children: s.children + 1 } : {}) };
    }
    case "refresh":
      return { ...s, reload: s.reload + 1, ended: s.items.length };
    case "delegation": {
      const { threadId, type } = e.event;
      return STORED.includes(type) ? { ...s, subagents: { ...s.subagents, [threadId]: (s.subagents[threadId] ?? 0) + 1 } } : s;
    }
    case "context":
      return { ...s, context: e.context };
    case "compacting":
      return { ...s, compacting: e.running || undefined };
    case "gpu_wait":
      return { ...s, gpuWait: e.wait ?? undefined };
    // Its clock runs from when the request went out, by this browser's clock.
    case "live_call":
      return { ...s, liveCall: e.call ? { call: e.call, since: Date.now() - e.call.ms } : undefined };
    // The compaction marker appears when the messages reload: at the turn's end, or now for a /compact between turns.
    case "compacted":
      return s.busy ? s : { ...s, reload: s.reload + 1, ended: s.items.length };
    case "usage":
    case "reactions":
    // The open output boxes and the Jobs dropdown take these (CommandOutput.tsx).
    case "output":
    case "jobs":
    // The stored messages reload (stream.ts).
    case "renamed":
      return s;
  }
}

/** A message the user sent that no model took waits in the queue, so its live copy goes: it isn't shown twice. */
function heldShownOnce(s: Live): LiveItem[] {
  // Held messages may have been joined into one, so a message matches the whole text or a blank-line-bounded piece of it.
  return s.items.filter((i, n) => n < s.ended || i.role !== "user" || !s.queued.some((q) => `\n\n${q.text}\n\n`.includes(`\n\n${i.text}\n\n`)));
}

/** Applies `fn` to the parts of the message being written, starting one if needed. */
function withParts(s: Live, fn: (parts: MessagePart[]) => MessagePart[]): Live {
  const items = [...s.items];
  const last = items.at(-1);
  if (last?.role === "assistant") items[items.length - 1] = { ...last, parts: fn(last.parts) };
  else items.push({ role: "assistant", parts: fn([]) });
  return { ...s, items };
}

function stripType({ type: _, ...rest }: { type: "permission" } & PermissionRequest): PermissionRequest {
  return rest;
}

/** The mark of an answer given on a question's card; only lyricad writes it. */
export const ANSWER = /^\[Answer to q:\d+\]\n\n/;

/** Live user copies already present in the stored page, matched once each in send order. */
export function storedUserItems(items: LiveItem[], messages: Message[]): Set<number> {
  return new Set(matchStored(items, messages).keys());
}

/** Each of those copies' index, with its stored message's number. */
function matchStored(items: LiveItem[], messages: Message[]): Map<number, number> {
  const hidden = new Map<number, number>();
  let matchedN = 0;
  items.forEach((item, i) => {
    if (item.role !== "user" || item.afterN === undefined) return;
    // A card's answer is stored with its mark told apart from its words (`from`).
    const answer = ANSWER.exec(item.text)?.[0];
    const text = item.text.slice(answer?.length ?? 0);
    const stored = messages.find((m) => m.n > Math.max(item.afterN!, matchedN) && m.role === "user" && (answer ? m.from?.kind === "user" : !m.from)
      && m.parts.filter((p) => p.type === "text").map((p) => p.text).join("") === text);
    if (stored) { hidden.set(i, stored.n); matchedN = stored.n; }
  });
  return hidden;
}

/**
 * Stored messages the live stream is showing too. A view that opens while a turn runs (the first send from
 * New thread opens its thread mid-turn) can load the agent's stored message and then stream it as well. A stored
 * message that shares a tool call with a live one is left to the live copy until the turn's end replaces it.
 */
export function storedLiveCopies(items: LiveItem[], messages: Message[]): Set<number> {
  const calls = new Set(items.flatMap((i) => i.role === "assistant" ? i.parts.flatMap((p) => p.type === "tool" ? [p.toolCallId] : []) : []));
  return new Set(calls.size ? messages.filter((m) => m.role === "assistant" && m.parts.some((p) => p.type === "tool" && calls.has(p.toolCallId))).map((m) => m.n) : []);
}

/**
 * Replies that failed with nothing in them, each followed by another empty reply that failed the same way: Pi's
 * retries of one turn, shown as the last one's error alone rather than one red line per attempt.
 */
export function repeatedFailures(replies: ({ role: string; parts?: unknown[]; error?: string } | undefined)[]): Set<number> {
  const failed = (r: (typeof replies)[number]) => r?.role === "assistant" && !!r.error && !r.parts?.length ? r.error : undefined;
  const out = new Set<number>();
  for (let i = 0; i + 1 < replies.length; i++) {
    const e = failed(replies[i]);
    if (e && failed(replies[i + 1]) === e) out.add(i);
  }
  return out;
}
