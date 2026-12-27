import { callArgs, FROM_PARENT, unmarked, LYRICA_REACTS, ROOT_TOOL, SECRET_TOOL, ROUTINE, WAKEUP, WATCHING, type Reaction as StoredReaction } from "@lyrica/core";
import { type ChecksResult, CHECKS_NOTICE, DELEGATE_MESSAGE, EMPTY_REPLY_NOTICE, INTERRUPTED_NOTICE, TURN_TOOL_NOTICE, OPENING, PAID_FALLBACK, type PaidFallback, USER_MESSAGE, saysWordsOnly } from "@lyrica/extension";
import type { Message, MessagePart, Pool, Reaction, RootStep, ThreadEvent, ThreadRef, Told } from "./api.ts";

// Stored Pi entries as the web UI shows them, and the memory markers that both
// stored messages and the live stream carry.

const RESULT_LINES = 6;
const RESULT_CHARS = 600;
/** At most this much of a failed call's last line, kept under its cut output. */
const REASON_CHARS = 300;
/** A `read` of a text file keeps more, so its card shows the file as the agent read it (docs/ux.md §6). */
const READ_LINES = 60;
const READ_CHARS = 6000;

type Content = string | { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }[];
interface PiMessage { role: string; content?: Content; toolCallId?: string; toolName?: string; isError?: boolean; provider?: string; model?: string; stopReason?: string; errorMessage?: string; customType?: string; details?: unknown }

/** Image result metadata only: the PNG bytes remain in Pi's encrypted tool result and home. */
export function imagePart(tool: string, details: unknown): Extract<MessagePart, { type: "image" }> | undefined {
  if (tool !== "image") return undefined;
  const p = (details as { image?: unknown } | undefined)?.image;
  if (!p || typeof p !== "object") return undefined;
  const i = p as { type?: unknown; paths?: unknown; model?: unknown; tier?: unknown; picked?: unknown };
  if (i.type !== "image" || !Array.isArray(i.paths) || !i.paths.length || !i.paths.every(p => typeof p === "string") || typeof i.model !== "string") return undefined;
  if (i.tier !== undefined && i.tier !== "fast" && i.tier !== "quality") return undefined;
  return { type: "image", paths: i.paths, model: i.model, ...(i.tier ? { tier: i.tier } : {}), ...(i.picked === true ? { picked: true as const } : {}) };
}

/** The artifact a `page publish` call made or added a version to: its id, title, kind and that version. No content. */
export function artifactPart(tool: string, details: unknown): Extract<MessagePart, { type: "artifact" }> | undefined {
  const a = tool === "page" ? (details as { artifact?: Record<string, unknown> } | undefined)?.artifact : undefined;
  if (!a || typeof a.id !== "string" || typeof a.title !== "string" || typeof a.version !== "number") return undefined;
  if (a.kind !== "html" && a.kind !== "svg" && a.kind !== "markdown" && a.kind !== "react") return undefined;
  return { type: "artifact", id: a.id, title: a.title, kind: a.kind, version: a.version };
}

/** A clip's metadata only: its bytes stay in the encrypted home, and its poster is its thumbnail. */
export function videoPart(tool: string, details: unknown): Extract<MessagePart, { type: "video" }> | undefined {
  const v = tool === "image" ? (details as { video?: Record<string, unknown> } | undefined)?.video : undefined;
  if (!v || v.type !== "video" || typeof v.path !== "string" || typeof v.model !== "string") return undefined;
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0);
  return { type: "video", path: v.path, model: v.model, width: num(v.width), height: num(v.height), duration: num(v.duration), audio: v.audio === true };
}

/**
 * The image call that started a clip made in the background, as its delivered clip carries it: a marker done, with the
 * call's arguments and what the agent was told. Its own ID, so it opens apart from the call's started marker.
 */
export function clipCall(details: unknown, content: unknown): Extract<MessagePart, { type: "tool" }> | undefined {
  const c = (details as { call?: { toolCallId?: unknown; args?: unknown } } | undefined)?.call;
  if (!c || typeof c.toolCallId !== "string") return undefined;
  return { type: "tool", name: "image", toolCallId: `${c.toolCallId}:made`, args: c.args ?? {}, result: shortResult(content), isError: false };
}

/** A root step's or a secret's card (docs/workspace.md, "Root steps"): what run_as_root or run_with_secret read on the machine, as it stored it. */
export function rootPart(tool: string, details: unknown): RootStep | undefined {
  const r = (details as { root?: Partial<RootStep> } | undefined)?.root;
  if ((tool !== ROOT_TOOL && tool !== SECRET_TOOL) || !r || typeof r !== "object") return undefined;
  const str = (v: unknown): v is string => typeof v === "string";
  if (![r.machine, r.path, r.sha256, r.command, r.script, r.why].every(str)) return undefined;
  const sudoers = Array.isArray(r.sudoers) ? r.sudoers.filter((l) => str(l?.line)).map((l) => ({ line: l.line, ...(str(l.warning) ? { warning: l.warning } : {}) })) : undefined;
  return { machine: r.machine!, path: r.path!, sha256: r.sha256!, command: r.command!, script: r.script!, why: r.why!,
    ...(sudoers?.length ? { sudoers, ...(str(r.sudoersCommand) ? { sudoersCommand: r.sudoersCommand } : {}), ...(str(r.sudoersNixos) ? { sudoersNixos: r.sudoersNixos } : {}) } : {}),
    ...(tool === SECRET_TOOL && str(r.secret) ? { secret: r.secret, ...(r.lines === true ? { lines: true } : {}) } : {}) };
}

/** Fixed refusal metadata only; no provider text passes into the API. */
export function imageRefusal(tool: string, details: unknown): import("./api.ts").ImageRefusal | undefined {
  const r = (details as { imageRefusal?: import("./api.ts").ImageRefusal } | undefined)?.imageRefusal;
  return tool === "image" && r?.code === "image_refusal" && typeof r.offeringId === "string" && typeof r.endpointId === "string"
    ? { code: r.code, offeringId: r.offeringId, endpointId: r.endpointId,
      ...(typeof r.remaining === "number" && Number.isInteger(r.remaining) && r.remaining > 0 ? { remaining: r.remaining } : {}) } : undefined;
}

/** A subagent the thread started, from its run's records: a background run's result names only the run. */
export interface Started { run: string; thread: string; role: string; model: string }

/**
 * The subagent threads a `delegate` result (or a delivered result) belongs to,
 * in the parent's pool: named in its details, or found by its run. Each one the
 * thread started carries its role and the model it ran on, for its card.
 */
export function delegateThreads(tool: string, details: unknown, pool: Pool, started?: Started[]): ThreadRef[] | undefined {
  if (tool !== "delegate" && tool !== "threads") return undefined;
  const d = (details ?? {}) as { threads?: unknown; runId?: unknown };
  const ids = Array.isArray(d.threads) ? d.threads.filter((id): id is string => typeof id === "string")
    : typeof d.runId === "string" && started ? started.filter((s) => s.run === d.runId).map((s) => s.thread) : [];
  return ids.length ? ids.map((id) => {
    const s = started?.find((x) => x.thread === id);
    return s ? { pool, id, role: s.role, model: s.model } : { pool, id };
  }) : undefined;
}
interface PiEntry { type: string; message?: PiMessage; customType?: string; content?: Content; data?: unknown }

/**
 * The first few lines of a tool's output. A failed call's cut output keeps
 * its last line too, which says why it failed ("Command exited with code 1").
 */
export function shortResult(content: unknown, tool?: string, failed = false): string {
  const text = unmarked(textOf(content as Content));
  const lines = text.split("\n");
  const [max, chars] = tool === "read" ? [READ_LINES, READ_CHARS] : [RESULT_LINES, RESULT_CHARS];
  let short = lines.slice(0, max).join("\n");
  if (short.length > chars) short = short.slice(0, chars);
  if (short.length >= text.length) return short;
  const last = failed ? lines.map((l) => l.trim()).filter(Boolean).at(-1) : undefined;
  return last && !short.endsWith(last) ? `${short}…\n${last.length > REASON_CHARS ? `${last.slice(0, REASON_CHARS)}…` : last}` : `${short}…`;
}

function textOf(content: Content | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");
}

/** Memory IDs recalled: the ids at the start of each line of a `<recall>` section or a recall result. */
export function recalledIds(text: string): string[] {
  const ids = text.split("\n").map((l) => /^\[((?:general\/)?(?:[ltpej]:[^\]\s]+|wake))\] \(/.exec(l.trim())?.[1]).filter((x): x is string => !!x);
  return [...new Set(ids)];
}

export type Marker = Extract<MessagePart, { type: "recall" | "remember" }>;

/** The pages a recall reached: each hit line's page (`line on [p:…]`, as formatHit writes it) and each page read whole. */
function pagesIn(ids: string[], text: string): number {
  const pages = new Set([...text.matchAll(/^\[(?:general\/)?l:[^\]\s]+\] \(line on \[((?:general\/)?p:[^\]\s]+)\]/gm)].map((m) => m[1]!));
  for (const id of ids) if (/^(?:general\/)?p:/.test(id)) pages.add(id);
  return pages.size;
}

/** A recall marker for `ids`, with how many pages they are on, saying when the search ran by words only. */
const recallMarker = (ids: string[], text: string): Marker[] => {
  if (!ids.length) return [];
  const pages = pagesIn(ids, text);
  return [{ type: "recall", ids, ...(pages ? { pages } : {}), ...(saysWordsOnly(text) ? { words: true as const } : {}) }];
};

/** The memory markers a finished tool call makes: lines saved, memories found or read. */
export function markersFor(tool: string, args: unknown, result: string): Marker[] {
  if (tool === "remember") {
    // One row per line asked for: "Saved [l:…] on [p:…]." or "Not saved (…): why.".
    const ids = [...result.matchAll(/^Saved \[(l:[\w-]+)\]/gm)].map((m) => m[1]!);
    return ids.length ? [{ type: "remember", ids }] : [];
  }
  if (tool === "recall") return recallMarker(recalledIds(result), result);
  if (tool === "read_memory") {
    const id = (args as { id?: unknown })?.id;
    if (typeof id !== "string" || result.startsWith("Nothing found")) return [];
    // A bare ID found in the general pool reads back as `[general/…]`: the marker links there, not to the thread's own pool.
    const pool = /^(?:general|private)\//.test(id) ? "" : /^\[((?:general|private)\/)/.exec(result)?.[1] ?? "";
    return recallMarker([pool + id.trim()], "");
  }
  return [];
}

/**
 * The recall marker of the per-turn context message (`lyrica-turn`), which holds automatic recall; none when it
 * recalled nothing. Its `details.recalled` says what recall showed by ID: the marker lists the lines found about the
 * message, not the lines shown around them.
 */
export function turnRecall(details: unknown): Marker | undefined {
  const shown = (details as { recalled?: { lines?: unknown; pages?: unknown; words?: unknown } } | undefined)?.recalled;
  if (!shown || !Array.isArray(shown.lines)) return undefined;
  const ids = shown.lines.filter((id): id is string => typeof id === "string");
  const pages = Array.isArray(shown.pages) ? shown.pages.length : 0;
  return ids.length ? { type: "recall", ids, ...(pages ? { pages } : {}), ...(shown.words === true ? { words: true as const } : {}) } : undefined;
}

/** In a subagent's thread, who sent its "user" messages: Lyrica, or a user by their current name. */
export interface SubagentThread { userName(userId: string): string }

/**
 * Folds a page of stored entries into messages: tool results join their
 * calls; recall joins the reply it fed. In a subagent's thread, each "user"
 * message says whether Lyrica or a user sent it.
 */
/** Stored reactions as the API shows them to the user whose thread it is. */
export function toReactions(raw: StoredReaction[] | undefined, userId: string): Reaction[] | undefined {
  const out = (raw ?? []).map((r) => ({ emoji: r.emoji, you: r.by.includes(userId), agent: r.by.includes(LYRICA_REACTS) })).filter((r) => r.you || r.agent);
  return out.length ? out : undefined;
}

/** `opts.userId`: whose view it is, so reactions show as `you` and `agent`; without it they are left out. */
export function toMessages(threadId: string, pool: Pool, entries: { n: number; data: unknown; createdAt: string; pinned?: boolean; reactions?: StoredReaction[] }[], started?: Started[], subagent?: SubagentThread, opts: { byModel?: Map<string, string>; parent?: string; userId?: string; userName?: string } = {}): Message[] {
  const out: Message[] = [];
  const calls = new Map<string, { part: Extract<MessagePart, { type: "tool" }>; owner: Message }>();
  let pendingRecall: Marker | undefined;
  // A paid fallback's line, recorded before the turn's user message (or before a retry's reply), goes under the
  // turn's last reply; `fresh` until a reply carries it, so the next turn's user message drops only a delivered one.
  let paid: string | undefined;
  let paidOn: Message | undefined;
  let fresh = false;
  for (const { n, data, createdAt, pinned, reactions: stored } of entries) {
    const reactions = opts.userId ? toReactions(stored, opts.userId) : undefined;
    const e = data as PiEntry;
    if (e.type === "custom_message" && e.customType === "lyrica-image-retry") {
      const d = (e as unknown as { details: { toolCallId: string; args: unknown; result: { details?: unknown; isError?: boolean } } }).details;
      const image = imagePart("image", d.result.details);
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "assistant", parts: [
        { type: "tool", name: "image", toolCallId: d.toolCallId, args: d.args, result: shortResult(e.content), isError: !!d.result.isError,
          imageRefusal: imageRefusal("image", d.result.details) }, ...(image ? [image] : [])] });
      continue;
    }
    if (e.type === "custom_message" && e.customType === CHECKS_NOTICE) {
      // Head "Checks" with a passed or failed state; the body lists the commands, failed ones first.
      const d = (e as { details?: Partial<ChecksResult> }).details;
      const ok = d?.ok ?? textOf(e.content).startsWith("Checks passed");
      const list = (cs: string[] = []) => cs.map((c) => `\`${c}\``).join(", ");
      const text = d ? (ok ? list(d.passed) : `${list(d.failed)}${d.passed?.length ? `. Passed: ${list(d.passed)}` : ""}`) : textOf(e.content);
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "notice", parts: [{ type: "delegation", text, status: ok ? "checks-passed" : "checks-failed" }] });
      continue;
    }
    if (e.type === "custom_message" && e.customType === EMPTY_REPLY_NOTICE) {
      // Shown as the error of the reply that had only thinking, as it was live.
      const reply = out.findLast((m) => m.role === "assistant");
      if (reply) reply.error = textOf(e.content);
      continue;
    }
    if (e.type === "custom_message" && e.customType === INTERRUPTED_NOTICE) {
      // The error of the reply a restart cut off, or of a turn cut off before it replied at all.
      const asked = out.findLastIndex((m) => m.role === "user");
      const reply = out.findLast((m, i) => m.role === "assistant" && i > asked);
      if (reply) reply.error = textOf(e.content);
      else out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "assistant", parts: [], error: textOf(e.content) });
      continue;
    }
    if (e.type === "custom_message" && e.customType === TURN_TOOL_NOTICE) {
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "notice", parts: [{ type: "delegation", text: textOf(e.content), status: "limit" }] });
      continue;
    }
    if (e.type === "custom" && e.customType === PAID_FALLBACK) {
      const d = e.data as PaidFallback;
      if ("cleared" in d) {
        if (paidOn) delete paidOn.paid;
        paid = paidOn = undefined;
        fresh = false;
      } else {
        paid = paidLine(d);
        fresh = true;
      }
      continue;
    }
    if (e.type === "custom_message" && e.customType === "lyrica-turn") {
      pendingRecall = turnRecall((e as { details?: unknown }).details);
      continue;
    }
    if (e.type === "custom_message" && e.customType === DELEGATE_MESSAGE) {
      const details = (e as { details?: unknown }).details;
      // A look at a project's threads, kept without a turn (watch.ts): shown as a look, never as a notice card.
      const look = (details as { status?: unknown } | undefined)?.status === "watching" ? WATCHING.exec(textOf(e.content)) : null;
      if (look) {
        const text = textOf(e.content).slice(look[0].length);
        out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "user", from: { kind: "watching", told: toldLines(text) }, parts: [{ type: "text", text }] });
        continue;
      }
      // A clip made in the background shows as the agent's, like one made within a turn.
      const clip = (details as { status?: unknown } | undefined)?.status === "clip" ? videoPart("image", details) : undefined;
      if (clip) {
        const call = clipCall(details, e.content);
        out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "assistant", parts: call ? [call, clip] : [clip] });
        continue;
      }
      const part = delegationPart(e.content, details);
      const threads = delegateThreads("delegate", details, pool, started);
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "notice", parts: [threads ? { ...part, threads } : part] });
      continue;
    }
    if (e.type === "custom_message" && e.customType === USER_MESSAGE) {
      // Only lyricad writes these: the text after the line naming the user is theirs.
      const userId = String(((e as { details?: { userId?: unknown } }).details ?? {}).userId ?? "");
      const text = textOf(e.content).replace(/^[^\n]*\n\n/, "");
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "user", from: { kind: "user", userId, name: subagent?.userName(userId) ?? "" }, parts: [{ type: "text", text }] });
      continue;
    }
    if (e.type === "compaction") {
      // The agent's or Pi's: a marker, Compacted · 41k → 6k, that expands to the summary.
      const c = e as unknown as { summary?: string; tokensBefore?: number; details?: { after?: unknown } };
      const after = typeof c.details?.after === "number" ? c.details.after : undefined;
      out.push({ id: `e:${threadId}#${n}`, n, createdAt, role: "notice", parts: [{ type: "compacted", before: c.tokensBefore ?? 0, ...(after !== undefined ? { after } : {}), summary: c.summary ?? "" }] });
      continue;
    }
    const m = e.type === "message" ? e.message : undefined;
    if (!m) continue;
    const base = { id: `e:${threadId}#${n}`, n, createdAt, ...(pinned ? { pinned: true } : {}), ...(reactions?.length ? { reactions } : {}) };
    if (m.role === "user") {
      paidOn = undefined;
      if (!fresh) paid = undefined;
    }
    if (m.role === "user") {
      if (textOf(m.content) === OPENING) continue; // a thread started from a sleep item: the agent speaks first
      const answer = /^\[Answer to q:\d+\]\n\n/.exec(textOf(m.content));
      if (answer) {
        out.push({ ...base, role: "user", from: { kind: "user", userId: opts.userId ?? "", name: opts.userName ?? "" }, parts: [{ type: "text", text: textOf(m.content).slice(answer[0].length) }] });
        continue;
      }
      // A parent's message, or in a project a sibling's; only lyricad writes the mark (a user's message can't start with it).
      // A thread detached from its parent, or kept when the parent was deleted, shows the old parent's as another thread's.
      const marked = FROM_PARENT.exec(textOf(m.content));
      if (marked) {
        const from = marked[1] === opts.parent ? { kind: "parent" as const, threadId: marked[1]! } : { kind: "thread" as const, threadId: marked[1]! };
        out.push({ ...base, role: "user", from, parts: [{ type: "text", text: textOf(m.content).slice(marked[0].length) }] });
        continue;
      }
      const routine = ROUTINE.exec(textOf(m.content));
      if (routine) {
        out.push({ ...base, role: "user", from: { kind: "routine", schedule: routine[1]! }, parts: [{ type: "text", text: textOf(m.content).slice(routine[0].length) }] });
        continue;
      }
      // A wake-up's note from the agent to itself; lyricad refuses the mark on anything a user sends.
      const wakeup = WAKEUP.exec(textOf(m.content));
      if (wakeup) {
        out.push({ ...base, role: "user", from: { kind: "wakeup", setAt: wakeup[1]!, ...(wakeup[2] ? { dueAt: wakeup[2] } : {}) }, parts: [{ type: "text", text: textOf(m.content).slice(wakeup[0].length) }] });
        continue;
      }
      // lyricad refuses the mark on anything a user sends.
      const watching = WATCHING.exec(textOf(m.content));
      if (watching) {
        const text = textOf(m.content).slice(watching[0].length);
        // A look that raised something carries its Told lines; an older look, which was always a turn, doesn't.
        const told = /^Told /m.test(text) ? { told: toldLines(text) } : {};
        out.push({ ...base, role: "user", from: { kind: "watching", ...told }, parts: [{ type: "text", text }] });
        continue;
      }
      out.push({ ...base, role: "user", ...(subagent ? { from: { kind: "lyrica" as const } } : {}), parts: [{ type: "text", text: textOf(m.content) }] });
    } else if (m.role === "assistant") {
      const msg: Message = { ...base, role: "assistant", parts: [], ...(m.model ? { model: m.model } : {}) };
      const name = m.provider && m.model && opts.byModel?.get(m.provider + "/" + m.model);
      if (name) msg.modelDisplayName = name;
      if (pendingRecall) msg.parts.push(pendingRecall);
      pendingRecall = undefined;
      for (const p of Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content ?? "" }]) {
        if (p.type === "text" && p.text) msg.parts.push({ type: "text", text: p.text });
        if (p.type === "thinking" && p.thinking) msg.parts.push({ type: "thinking", text: p.thinking });
        if (p.type === "toolCall" && p.id) {
          const part = { type: "tool" as const, toolCallId: p.id, name: p.name ?? "", args: callArgs(p.name ?? "", p.arguments) };
          msg.parts.push(part);
          calls.set(p.id, { part, owner: msg });
        }
      }
      if (m.stopReason === "error" && m.errorMessage) msg.error = replyError(m.errorMessage);
      if (paid) {
        if (paidOn) delete paidOn.paid;
        msg.paid = paid;
        paidOn = msg;
        fresh = false;
      }
      out.push(msg);
    } else if (m.role === "toolResult" && m.toolCallId) {
      const call = calls.get(m.toolCallId);
      if (!call) continue;
      call.part.result = shortResult(m.content, call.part.name, !!m.isError);
      call.part.isError = !!m.isError;
      call.part.imageRefusal = imageRefusal(call.part.name, m.details);
      const root = !m.isError ? rootPart(call.part.name, m.details) : undefined;
      if (root) call.part.root = root;
      const threads = delegateThreads(call.part.name, m.details, pool, started);
      if (threads) call.part.threads = threads;
      const image = !m.isError ? imagePart(call.part.name, m.details) : undefined;
      if (image) call.owner.parts.push(image);
      const video = !m.isError ? videoPart(call.part.name, m.details) : undefined;
      if (video) call.owner.parts.push(video);
      const artifact = !m.isError ? artifactPart(call.part.name, m.details) : undefined;
      if (artifact) call.owner.parts.push(artifact);
      call.owner.parts.push(...markersFor(call.part.name, call.part.args, textOf(m.content)));
    }
  }
  return out;
}

/**
 * A finished tool call as the live stream's tool_end: a short result, and image, clip and other parts as metadata only,
 * never their bytes. The thread adds a question's state, which it keeps.
 */
export function toolEndEvent(e: { toolCallId: string; toolName: string; isError: boolean; result: unknown }, pool: Pool, started?: Started[]): Extract<ThreadEvent, { type: "tool_end" }> {
  const { toolName: tool, isError } = e;
  const details = (e.result as { details?: unknown } | undefined)?.details;
  const result = shortResult((e.result as { content?: unknown } | undefined)?.content, tool, !!isError);
  const threads = delegateThreads(tool, details, pool, tool === "delegate" ? started : undefined);
  const image = !isError ? imagePart(tool, details) : undefined;
  const video = !isError ? videoPart(tool, details) : undefined;
  const refusedImage = imageRefusal(tool, details);
  const root = !isError ? rootPart(tool, details) : undefined;
  const artifact = !isError ? artifactPart(tool, details) : undefined;
  return { type: "tool_end", ...(artifact ? { artifact } : {}), ...(refusedImage ? { imageRefusal: refusedImage } : {}), toolCallId: e.toolCallId, name: tool, result, isError, ...(threads ? { threads } : {}), ...(image ? { image } : {}), ...(video ? { video } : {}), ...(root ? { root } : {}) };
}

/** A delivered delegate message (a run's result or question, or a clip made in the background) as the live stream's notice. */
export function noticeEvent(content: unknown, details: unknown, pool: Pool, started?: Started[]): Extract<ThreadEvent, { type: "notice" }> {
  const { type: _part, ...notice } = delegationPart(content, details);
  const threads = delegateThreads("delegate", details, pool, started);
  const video = notice.status === "clip" ? videoPart("image", details) : undefined;
  const call = video ? clipCall(details, content) : undefined;
  return { type: "notice", ...notice, ...(threads ? { threads } : {}), ...(video ? { video } : {}), ...(call ? { call } : {}) };
}

/** The turn's own notices as the live stream shows them: the tool-call limit as a notice, two thinking-only replies as the reply's error. */
export function turnNoticeEvent(customType: string | undefined, content: unknown): ThreadEvent | undefined {
  if (customType === TURN_TOOL_NOTICE) return { type: "notice", text: String(content), status: "limit" };
  if (customType === EMPTY_REPLY_NOTICE) return { type: "error", message: String(content), reply: true };
  return undefined;
}

/** What delegate delivers into a thread: a background run's result or question. A look (status `watching`) also says who it told. */
export function delegationPart(content: unknown, details: unknown): Extract<MessagePart, { type: "delegation" }> {
  const d = (details ?? {}) as { runId?: unknown; status?: unknown };
  const text = textOf(content as Content);
  return {
    type: "delegation", text,
    ...(typeof d.runId === "string" ? { runId: d.runId } : {}), ...(typeof d.status === "string" ? { status: d.status } : {}),
    ...(d.status === "watching" ? { told: toldLines(text) } : {}),
  };
}

/** The `Told [t:<id>]: "<line>"` lines of a look (watch.ts): the threads it told, and what. */
export function toldLines(text: string): Told[] {
  // One line per tell: `JSON.stringify` escapes any newline in the told text, so `.*` reaches the closing quote.
  return [...text.matchAll(/^Told \[t:([^\]\s]+)\]: (".*")$/gm)].flatMap((m) => {
    try { return [{ threadId: m[1]!, text: JSON.parse(m[2]!) as string }]; } catch { return []; }
  });
}

/** A model or endpoint failure, in plain words. */
/** A model server's refusal of a request for its size in bytes (a model host's, a proxy's, Anthropic's), not its tokens. */
const TOO_LARGE = /^413\b|\(413\)|request is too large|request is larger than|request entity too large|payload too large|request_too_large/i;
export const TOO_LARGE_ERROR = "The request was too large for the model's server: this thread holds too much, often large images. Start a new thread to go on.";

/** A model host's refusal to load a model that doesn't fit its GPUs or RAM: `too_big`, answered 507 (host/API.md). */
const DOESNT_FIT = /^507\b|^503: \{"code":"too_big"/;

/** A reply's error, plainly: a request too large for the server says what to do about it; a model that doesn't fit says why. */
export function replyError(message: string): string {
  if (DOESNT_FIT.test(message)) return `The model couldn't load: ${plainError(message).replace(/^\d{3}:?\s+/, "")}`;
  return TOO_LARGE.test(message) ? TOO_LARGE_ERROR : plainError(message);
}

export function plainError(message: string): string {
  // A server's own JSON error, as Pi passes it on ("503: {...}"): its message alone.
  const json = /^\d{3}:?\s*(\{[\s\S]*\})\s*$/.exec(message.trim());
  if (json) {
    try {
      const body = JSON.parse(json[1]!) as { message?: unknown; error?: { message?: unknown } | string };
      const said = typeof body.error === "object" ? body.error?.message : typeof body.error === "string" ? body.error : body.message;
      if (typeof said === "string" && said.trim()) return said.trim();
    } catch { /* not JSON after all */ }
  }
  if (/ECONNREFUSED|fetch failed|Connection error|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(message)) {
    return `The model's endpoint didn't answer (${message}).`;
  }
  return message;
}

/** The line under a reply a paid model wrote in place of a free one. */
export function paidLine(p: Exclude<PaidFallback, { cleared: true }>): string {
  return `${p.model} costs money. It answered because ${p.from} was skipped (${p.reason.replace(/^it /, "")}).`;
}
