import { randomBytes } from "node:crypto";
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { MEMORY_TOOLS, type NewEntry, type PoolStore } from "@lyrica/core";
import { tonesOf } from "./tone.ts";

// Threads live in the pool database, never in Pi session files. Pi saves a
// message only after its message_end listeners run, so user entries are copied
// in a microtask after that append, before the model runs. Other entries are
// copied at turn and agent boundaries. Pi entry IDs make copying idempotent.
// Memory tools (MEMORY_TOOLS): what they wrote is indexed where it was written.

/** What a thread started from a sleep item is prompted with, so the agent speaks first. Never shown or indexed. */
export const OPENING = "(The conversation is starting. Speak first.)";
/** The most of a reply's error kept as its searchable text. */
const ERROR_CHARS = 1000;

interface EntrySource { getEntries(): SessionEntry[] }

/**
 * Stores every Pi entry the thread doesn't have yet, and a reply's tone notes
 * apart from it (never in the entry). Returns how many were new.
 */
export function syncEntries(source: EntrySource, store: PoolStore, threadId: string): number {
  const have = store.storedPiIds(threadId);
  let added = 0;
  for (const entry of source.getEntries()) {
    if (have.has(entry.id)) continue;
    store.appendEntry(threadId, toStoredEntry(entry), entry.timestamp);
    const notes = entry.type === "message" ? tonesOf(entry.message) : undefined;
    if (notes) store.setTones(threadId, entry.id, notes);
    added++;
  }
  return added;
}

/** For lyricad: records a hosted session's entries as they finish. Returns the unsubscribe function. */
export function recordEntries(session: AgentSession, store: PoolStore, threadId: string, held?: () => boolean): () => void {
  return session.subscribe((event) => {
    if (held?.()) return;
    if (event.type === "message_end" && event.message.role === "user") {
      queueMicrotask(() => {
        // A failure here (a locked store, a database error) must not take lyricad down: the turn's own sync retries.
        try {
          syncEntries(session.sessionManager, store, threadId);
        } catch (err) {
          console.error(`recording a sent message failed (${(err as Error)?.name ?? "Error"}); it is recorded at the turn's end`);
        }
      });
    }
    if (event.type === "turn_end" || event.type === "agent_end" || event.type === "compaction_end") syncEntries(session.sessionManager, store, threadId);
  });
}

/**
 * Appends a user message to a stored thread, after its last entry, as Pi
 * stores one: the agent's next session on the thread loads it with the rest.
 */
export function appendUserMessage(store: PoolStore, threadId: string, text: string): void {
  appendPiMessage(store, threadId, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
}

/**
 * Appends a message as Pi stores it: a user's, an assistant's text and tool calls, or a tool's result.
 * Returns its id, for a caller appending many to pass as the next one's parent instead of the thread being reloaded each time.
 */
export function appendPiMessage(store: PoolStore, threadId: string, message: object, parentId?: string | null): string {
  if (parentId === undefined) parentId = store.lastPiId(threadId);
  const entry = { type: "message", id: randomBytes(4).toString("hex"), parentId, timestamp: new Date().toISOString(), message } as unknown as SessionEntry;
  store.appendEntry(threadId, toStoredEntry(entry), entry.timestamp);
  return entry.id;
}

/** A shown notice of Lyrica's own (`customType`) at the end of a stored thread with no live session. */
export function appendNotice(store: PoolStore, threadId: string, customType: string, text: string): void {
  const entry = {
    type: "custom_message", id: randomBytes(4).toString("hex"), parentId: store.lastPiId(threadId), timestamp: new Date().toISOString(),
    customType, content: text, display: true,
  } as unknown as SessionEntry;
  store.appendEntry(threadId, toStoredEntry(entry), entry.timestamp);
}

/**
 * Searchable text for an entry: what was said, tool calls by name and
 * arguments, tool output, and the error a reply ended in, so another
 * thread's `threads read` and `read_memory` show why a turn stopped. Lyrica's own per-turn context (recall, time)
 * and the agent's memory tool calls and results are stored but not searchable, so
 * recall never finds echoes of memory.
 */
export function toStoredEntry(entry: SessionEntry): NewEntry {
  if (entry.type !== "message") return { piId: entry.id, role: entry.type, data: entry, text: "" };
  const m = entry.message as { role: string; content?: unknown; toolName?: string; stopReason?: string; errorMessage?: string };
  const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
  const text = (parts as { type: string; text?: string; name?: string; arguments?: unknown }[])
    .map((p) => (p.type === "text" ? p.text : p.type === "toolCall" && !MEMORY_TOOLS.has(p.name!) ? `${p.name}(${JSON.stringify(p.arguments)})` : undefined))
    .filter(Boolean)
    .join("\n");
  if (m.role === "toolResult") return { piId: entry.id, role: m.role, data: entry, text: MEMORY_TOOLS.has(m.toolName ?? "") ? "" : `${m.toolName}: ${text}` };
  if (m.role === "assistant" && m.stopReason === "error" && m.errorMessage?.trim()) {
    const error = m.errorMessage.trim();
    const said = `The turn stopped with an error: ${error.length > ERROR_CHARS ? `${error.slice(0, ERROR_CHARS)}…` : error}`;
    return { piId: entry.id, role: m.role, data: entry, text: text ? `${text}\n${said}` : said };
  }
  return { piId: entry.id, role: m.role, data: entry, text: m.role === "user" && text === OPENING ? "" : text };
}
