// One hosted thread's event stream: the numbered events its open views read, a
// short buffer to replay after a reconnect, and what is being written right now
// (the message so far, a call's arguments, the model request's counts). Text is
// kept in memory only.

import { randomBytes } from "node:crypto";
import type { ToneNote } from "@lyrica/extension";
import type * as Api from "../api.ts";
import type { ThreadEvent } from "../api.ts";

export type Client = (id: string, event: ThreadEvent) => void;

/** Events kept for reconnecting streams. Older ones reload from stored entries. */
const BUFFER = 500;
/** Besides text and reasoning, the events that draw a message being written (web/src/live.ts). */
const WRITING = new Set<ThreadEvent["type"]>(["tool_call", "tool_start", "tool_end", "recall", "remember"]);
/** How often a call's arguments are sent while the agent writes them. */
const DRAFT_MS = 250;
/** How often a running command's new output goes to the open views. */
const OUTPUT_MS = 200;
/** The most of a command's output one batch carries, its latest characters: a flood (`yes`) costs the views no more. */
const OUTPUT_BATCH_CHARS = 64 * 1024;

export class ThreadStream {
  private readonly buffer: { n: number; event: ThreadEvent }[] = [];
  private n = 0;
  /** Each stream has its own, so an event ID from before a restart, or from a record dropped since, is never mistaken for a current one. */
  private readonly epoch = randomBytes(4).toString("hex");
  private readonly clients = new Set<Client>();
  /** The model request a turn waits on now, if one is. */
  liveCall: { call: Api.LiveCall; at: number } | null = null;

  /** `onEvent` hears every buffered event as it goes out. */
  constructor(private readonly onEvent: (event: ThreadEvent) => void) {}

  /** How many views are open. */
  get size(): number { return this.clients.size; }

  /** Subscribes a view. Replays what came after `lastEventId`, or starts with `reset` if that's gone, then `hello`. */
  add(client: Client, hello: ThreadEvent, lastEventId?: string): void {
    let replayed = false;
    if (lastEventId) {
      const [epoch, num] = lastEventId.split("-");
      const after = Number(num);
      const oldest = this.buffer[0]?.n ?? this.n + 1;
      if (epoch !== this.epoch || !Number.isInteger(after) || after < oldest - 1 || after > this.n) client(this.id(this.n), { type: "reset" });
      else { for (const b of this.buffer) if (b.n > after) client(this.id(b.n), b.event); replayed = true; }
    }
    // A view that opens mid-message (the person came back to the thread, or the buffer ran out) gets the message so far,
    // its reasoning and text each as one delta, so it doesn't start in the middle of a sentence.
    if (!replayed) for (const event of this.writing) client(this.id(this.n), event);
    client(this.id(this.n), hello);
    this.clients.add(client);
  }

  remove(client: Client): void { this.clients.delete(client); }

  /** Every view goes (the thread closed). */
  clear(): void { this.clients.clear(); }

  private id(n: number): string { return `${this.epoch}-${n}`; }

  /** An event for every open view, kept for replay. */
  publish(event: ThreadEvent): void {
    this.track(event);
    this.onEvent(event);
    const n = ++this.n;
    this.buffer.push({ n, event });
    if (this.buffer.length > BUFFER) this.buffer.shift();
    for (const c of this.clients) c(this.id(n), event);
  }

  /** An event for the open views now, never kept for replay: a view that opens later reads the state instead. */
  unbuffered(event: ThreadEvent): void { for (const c of this.clients) c(this.id(this.n), event); }

  /** The arguments last sent for each call being written, and when: Pi parses them anew at every delta. */
  private drafts = new Map<string, { at: number; json: string }>();

  /**
   * A call's arguments as the agent writes them, parsed so far by Pi: sent at most every DRAFT_MS, and once whole at its end,
   * so a long write shows its path and content growing instead of `{}`. Like live_call, never buffered: a view
   * that reconnects gets the next one, and one that opens later gets the latest with the message so far.
   */
  drafted(toolCallId: string, args: unknown, whole: boolean): void {
    const now = Date.now();
    const last = this.drafts.get(toolCallId);
    if (!whole && last && now - last.at < DRAFT_MS) return;
    if (!args || typeof args !== "object" || !Object.keys(args).length) return;
    const json = JSON.stringify(args);
    if (json === last?.json) return;
    this.drafts.set(toolCallId, { at: now, json });
    const event: ThreadEvent = { type: "tool_args", toolCallId, args };
    if (this.writing.length) {
      const i = this.writing.findIndex((e) => e.type === "tool_args" && e.toolCallId === toolCallId);
      if (i >= 0) this.writing[i] = event; else this.writing.push(event);
    }
    for (const c of this.clients) c(this.id(this.n), event);
  }

  /**
   * The request's counts and times change several times a second: sent to the open views as they are, never
   * buffered, so they don't push real events out of the replay. A view that opens later gets the latest in `hello`.
   */
  liveCallChanged(call: Api.LiveCall | null): void {
    this.liveCall = call && { call, at: Date.now() };
    const event: ThreadEvent = { type: "live_call", call };
    for (const c of this.clients) c(this.id(this.n), event);
  }

  // --- The agent's message as it is written, for Read aloud ---

  /** The agent's message being written now: its text so far (in memory only), and who is following it; `paused` while a tool call follows the text. */
  private live: { text: string; done: boolean; paused: boolean; wake: Set<() => void> } | undefined;

  /**
   * The message being written now, as the events that drew it (in memory only), with runs of text and of reasoning
   * each joined into one: what a view that opens mid-message is sent before `hello`. Emptied when the message is
   * stored, with its tools' results (`stepStored`), and when the turn ends.
   */
  private writing: ThreadEvent[] = [];

  /** The message being written is stored, with its tools' results: a view that opens now loads it. */
  stepStored(): void { this.writing = []; }

  private track(event: ThreadEvent): void {
    if (event.type === "message_start") { this.writing = [event]; this.drafts.clear(); }
    else if (event.type === "turn_end" || event.type === "rewound" || event.type === "reset") this.writing = [];
    else if (this.writing.length && (event.type === "text" || event.type === "thinking")) {
      const last = this.writing.at(-1)!;
      if (last.type === event.type) this.writing[this.writing.length - 1] = { type: event.type, delta: last.delta + event.delta };
      else this.writing.push(event);
    } else if (this.writing.length && WRITING.has(event.type)) this.writing.push(event);
    const end = () => { if (this.live) { this.live.done = true; for (const w of this.live.wake) w(); } };
    if (event.type === "message_start") { end(); this.live = { text: "", done: false, paused: false, wake: new Set() }; }
    else if (event.type === "text" && this.live && !this.live.done) { this.live.text += event.delta; this.live.paused = false; for (const w of this.live.wake) w(); }
    else if (event.type === "tool_call" && this.live && !this.live.done) { this.live.paused = true; for (const w of this.live.wake) w(); }
    else if (event.type === "turn_end" || event.type === "rewound" || event.type === "reset") { end(); this.live = undefined; }
  }

  /**
   * Follows the agent's message still being written: its text so far, its tone
   * notes (`notes`, the reply's own list) and a wait for more. Undefined when nothing is being written.
   */
  following(notes: readonly ToneNote[], closed: () => boolean): { text: () => string; tones: () => readonly ToneNote[]; done: () => boolean; paused: () => boolean; more: (signal: AbortSignal) => Promise<void> } | undefined {
    const live = this.live;
    if (!live || live.done) return undefined;
    return {
      text: () => live.text,
      tones: () => notes,
      done: () => live.done || closed(),
      paused: () => live.paused,
      more: (signal) => new Promise<void>((resolve) => {
        if (live.done || signal.aborted) return resolve();
        const wake = () => { live.wake.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
        live.wake.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      }),
    };
  }

  // --- Command output ---

  /** Output of running commands not yet sent, by id: sent together every OUTPUT_MS, so a chatty command is a few events a second. */
  private pendingOutput = new Map<string, Api.OutputEvent>();
  private outputTimer: NodeJS.Timeout | undefined;

  /** A running command printed something (docs/workspace.md, "Command output"): to the open views, a few times a second. */
  output(e: Api.OutputEvent): void {
    if (!this.clients.size) return;
    const was = this.pendingOutput.get(e.id);
    // Pieces of one command come in order and join; past the batch's limit only its latest characters go, `at` moved on.
    let next = was ? { ...was, to: e.to, data: was.data + e.data } : e;
    if (next.data.length > OUTPUT_BATCH_CHARS) {
      let data = next.data.slice(next.data.length - OUTPUT_BATCH_CHARS);
      if (/^[\udc00-\udfff]/.test(data)) data = data.slice(1);
      next = { ...next, at: next.to - Buffer.byteLength(data), data };
    }
    this.pendingOutput.set(e.id, next);
    this.outputTimer ??= setTimeout(() => {
      this.outputTimer = undefined;
      const all = [...this.pendingOutput.values()];
      this.pendingOutput.clear();
      for (const o of all) this.unbuffered({ type: "output", ...o });
    }, OUTPUT_MS);
  }
}
