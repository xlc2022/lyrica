// Background commands (docs/workspace.md, "Background commands"): a `bash`
// call that returns at once and runs on while the agent's turn goes on or ends. A
// running job lives in lyricad's memory, so it outlives the thread's session;
// a restart stops it. Its output is kept as it comes (KeptOutput) and, once it
// ends, with its thread (`JobHooks.save`), encrypted like the rest of it.

import { KeptOutput, type CommandOutput } from "../store/outputs.ts";
import type { ExecutionTarget } from "./ops.ts";
import { SHELLS, shellLines, simpleCommands, unwrapped } from "./machines.ts";
import { foldOutput } from "./terminal.ts";
import type { Network } from "../types/index.ts";
import { channelsFull } from "./transport.ts";

/** A thread's jobs: running at once, kept in memory after ending, the default and longest time limit (seconds), and the longest name. */
export const JOB_LIMITS = { running: 4, kept: 10, timeoutS: 4 * 3600, maxTimeoutS: 24 * 3600, nameChars: 60 };

export type JobState = "running" | "exited" | "failed" | "timed out" | "stopped";

/** The reason on a job the agent stopped with `jobs stop`: its result already said so, so the end leaves no notice. */
export const STOPPED_BY_AGENT = "stopped by the agent";

export interface JobInfo {
  /** `j<n>`, counted per thread. */
  id: string;
  /** What it does, in the agent's words ("Pull the host images"); the command's first words when it gave none. */
  name?: string;
  /** The tool call that started it. */
  call?: string;
  /** A process that isn't one of the agent's commands but holds a running slot: a local MCP server (docs/workspace.md, "MCP servers"), or the `browse` tool's browser. */
  kind?: "mcp" | "browser";
  /** "sandbox" or the machine's name. */
  place: string;
  command: string;
  /** Where it runs, on its place. */
  cwd: string;
  startedAt: string;
  endedAt?: string;
  state: JobState;
  exitCode?: number | null;
  /** Why it failed or stopped, in plain words. */
  reason?: string;
  /** A machine job whose machine doesn't answer yet (rebooting): it starts once it does. */
  waiting?: boolean;
}

/** The thread a job belongs to. */
export interface JobThread { userId: string; pool: string; threadId: string }

interface Job extends JobInfo {
  thread: JobThread;
  controller: AbortController;
  kept: KeptOutput;
  /** A run from a card's secret: what is masked in its output as it comes, and what is told when it ends. */
  masker?: Masker;
  done?: () => void;
  /** What a sandbox command reaches: the thread's network when it started. */
  network?: Network;
  /** How a machine's job ends once its command there has been stopped. */
  stopping?: { state: JobState; reason?: string };
  /** The command, from when it is sent to the machine until it has ended or been stopped there. */
  sent?: Promise<void>;
  /** What of it still runs on the machine after a stop, in plain words. */
  left?: string;
}

/** What stands for a secret in a run's output. */
export const SECRET_MASK = "[secret]";

/**
 * Replaces each secret in output that comes in pieces: the last bytes of a
 * piece wait for the next, so a secret split across two still matches.
 */
export class Masker {
  private carry: Buffer = Buffer.alloc(0);
  private readonly keep: number;
  /** `drop`: lines left out of the output altogether (the markers of a sudo run, ops.ts handOff). */
  constructor(private readonly secrets: Buffer[], private readonly drop: Buffer[] = []) {
    this.keep = Math.max(0, ...secrets.map((x) => x.length), ...drop.map((x) => x.length)) - 1;
  }
  push(data: Buffer): Buffer {
    const all = this.mask(Buffer.concat([this.carry, data]));
    const cut = Math.max(0, all.length - this.keep);
    this.carry = all.subarray(cut);
    return all.subarray(0, cut);
  }
  end(): Buffer {
    const rest = this.carry;
    this.carry = Buffer.alloc(0);
    return rest;
  }
  /** Overwrites the secrets it holds with zeros, once the run has ended. */
  wipe(): void {
    for (const x of this.secrets) x.fill(0);
  }
  private mask(b: Buffer): Buffer {
    for (const [x, by] of [...this.secrets.map((x) => [x, SECRET_MASK] as const), ...this.drop.map((x) => [x, ""] as const)]) {
      if (!x.length) continue;
      const parts: Buffer[] = [];
      let from = 0;
      for (let i = b.indexOf(x); i >= 0; i = b.indexOf(x, from)) {
        parts.push(b.subarray(from, i), Buffer.from(by));
        from = i + x.length;
      }
      if (from) b = Buffer.concat([...parts, b.subarray(from)]);
    }
    return b;
  }
}

/**
 * What a run from a card masks: the secret, without the newline the run adds, and, for one of several lines (a
 * private key), each line of it at least 8 bytes long.
 */
export function secretMasks(secret: Buffer): Buffer[] {
  // Bytes throughout, never a string, so each copy can be wiped (Masker.wipe).
  const trim = (b: Buffer): Buffer => {
    let a = 0, z = b.length;
    while (a < z && (b[a] === 0x20 || b[a] === 0x09 || b[a] === 0x0d || b[a] === 0x0a)) a++;
    while (z > a && (b[z - 1] === 0x20 || b[z - 1] === 0x09 || b[z - 1] === 0x0d || b[z - 1] === 0x0a)) z--;
    return b.subarray(a, z);
  };
  const whole = trim(secret);
  const out = whole.length ? [Buffer.from(whole)] : [];
  for (let from = 0; from <= whole.length;) {
    let i = whole.indexOf(0x0a, from);
    if (i < 0) i = whole.length;
    const line = trim(whole.subarray(from, i));
    if (line.length >= 8 && line.length < whole.length && !out.some((o) => o.equals(line))) out.push(Buffer.from(line));
    from = i + 1;
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * Where a job's output goes besides memory: `seed` is the highest job number the thread has kept, so numbers go on
 * after a restart; `data` is each piece as it comes, `at` the bytes before it; `changed` a job started or ended;
 * `save` keeps an ended job with its thread. A local MCP server's or the browser's slot has no output and isn't kept.
 */
export interface JobHooks {
  seed?(thread: JobThread): number;
  data?(thread: JobThread, job: JobInfo, at: number, data: Buffer): void;
  changed?(thread: JobThread): void;
  save?(thread: JobThread, job: CommandOutput, output: Buffer): void;
}

/** A job's name: the agent's, on one line without parentheses and cut to JOB_LIMITS.nameChars, or else the command's first words. */
export function jobName(name: string | undefined, command: string): string {
  // No parentheses: the agent's notice names it in them (jobLine), and the web reads it back from there.
  const own = name?.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
  const words = own || command.replace(/\s+/g, " ").trim();
  return words.length > JOB_LIMITS.nameChars ? `${words.slice(0, JOB_LIMITS.nameChars - 1).trimEnd()}…` : words;
}

const key = (t: JobThread) => `${t.userId}/${t.pool}/${t.threadId}`;

/** How long a job ran, in words: "42 s", "12 min", "3 h 5 min". */
export function jobDuration(from: string, to: string): string {
  const s = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** One line about a job, for `jobs list` and the agent's notices. */
export function jobLine(j: JobInfo, now = new Date().toISOString()): string {
  const how = j.state === "running" ? `${j.waiting ? `waiting for ${j.place} to answer` : "running"} for ${jobDuration(j.startedAt, now)}`
    : `${j.state}${j.exitCode !== undefined && j.exitCode !== null ? ` with code ${j.exitCode}` : ""} after ${jobDuration(j.startedAt, j.endedAt ?? now)}${j.reason ? ` (${j.reason})` : ""}`;
  if (j.kind === "mcp") return `${j.id} in the sandbox, ${how}: the MCP server ${j.command}`;
  if (j.kind === "browser") return `${j.id} in the sandbox, ${how}: the browse tool's browser`;
  return `${j.id}${j.name && j.name !== jobName(undefined, j.command) ? ` (${j.name})` : ""} in ${j.place === "sandbox" ? "the sandbox" : j.place}, ${how}: ${j.command}`;
}

/** A job's end notice holds at most its last `lines` lines, each cut to its last `lineChars` characters, and `chars` in all. */
export const NOTICE_LIMITS = { lines: 40, lineChars: 1000, chars: 4096 };

/**
 * The end of a job's output for its notice, within NOTICE_LIMITS: a progress bar redrawn with \r or minified JSON is
 * one huge line, so lines are cut too, keeping their end. When anything was left out, a first line says how much and
 * names the job's id for `jobs output`. Scans back from the end, so a 16 MiB output costs no more than a small one.
 */
export function noticeTail(id: string, output: string): string {
  const text = output.trimEnd();
  if (!text) return "";
  const kept: string[] = [];
  let size = 0, end = text.length, left = 0;
  while (end > 0 && kept.length < NOTICE_LIMITS.lines) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    let line = text.slice(Math.max(start, end - NOTICE_LIMITS.lineChars), end);
    const cut = end - start - line.length;
    if (cut > 0) { line = `[… ${cut.toLocaleString("en-US")} characters] ${line}`; left += cut; }
    if (kept.length && size + line.length + 1 > NOTICE_LIMITS.chars) break;
    kept.unshift(line);
    size += line.length + 1;
    end = start > 0 ? start - 1 : 0;
  }
  left += end;
  return left > 0 ? `[… ${left.toLocaleString("en-US")} characters before these lines left out; jobs output with id ${id} reads the whole output]\n${kept.join("\n")}` : kept.join("\n");
}

/** What lyricad tells the thread when a job ends: the job, and the end of its output (noticeTail). A local MCP server's output is never kept. */
export function jobNotice(j: JobInfo, output: string): string {
  if (j.kind === "mcp") return `${jobLine(j)}. Its tools are off until the next turn starts it again.`;
  if (j.kind === "browser") return `${jobLine(j)}. The next browse call opens it again, with its logins kept.`;
  const tail = noticeTail(j.id, foldOutput(output));
  return `Background command ${jobLine(j)}\n${tail ? `Last output:\n${tail}` : "No output."}`;
}

/** How long a machine has to answer `true` before a waiting job takes it for not answering yet. */
export const MACHINE_PROBE_MS = 20_000;

/**
 * Whether a machine answers, for a job that waits for it: a round trip on its connection, since one kept from
 * before a reboot can look open and a set folder needs no connection to name. Its folder when it answers;
 * otherwise the error is thrown. A connection that failed is dropped, so the next try connects afresh; one that
 * only didn't answer in time, or has no free channel for another command, is kept, since other jobs run on it
 * (a dead one fails once the machine is back and refuses it).
 */
export async function machineReady(target: ExecutionTarget, probeMs = MACHINE_PROBE_MS): Promise<string> {
  const signal = AbortSignal.timeout(probeMs);
  try {
    const dir = await target.cwd();
    await target.ops().bash.exec("true", dir, { onData: () => {}, signal });
    return dir;
  } catch (err) {
    if (!signal.aborted && !channelsFull(err)) target.reconnect?.();
    throw err;
  }
}

/**
 * The background commands of every thread. `onEnd` hears of each job once,
 * when it exits, fails, times out or is stopped, with its kept output.
 */
export class Jobs {
  private readonly byThread = new Map<string, Job[]>();
  private readonly next = new Map<string, number>();

  constructor(private readonly onEnd: (thread: JobThread, job: JobInfo, output: string) => void = () => {}, private readonly retryMs = 10_000, private readonly hooks: JobHooks = {}) {}

  /** The next `j<n>` in the thread: after any it ran since lyricad started, and any it kept from before. */
  private nextId(thread: JobThread): string {
    const k = key(thread);
    let seed = 0;
    try { seed = this.hooks.seed?.(thread) ?? 0; } catch { /* locked: memory alone */ }
    const n = Math.max(this.next.get(k) ?? 0, seed) + 1;
    this.next.set(k, n);
    return `j${n}`;
  }

  /**
   * Starts `command` on `target` in `cwd`. Refuses a fifth running job in the thread. A machine's `cwd` is a
   * function that connects (machineReady): while the machine doesn't answer (it is rebooting), the job waits, trying again every
   * `retryMs`, and runs once it does, within its time limit. Its `target` is read afresh at each try, so a changed
   * address applies, and one that throws (the machine was removed) ends the job, as a changed or unconfirmed host key does.
   */
  start(thread: JobThread, place: string, target: ExecutionTarget | (() => ExecutionTarget), command: string, cwd: string | ((target: ExecutionTarget) => Promise<string>), timeoutS = JOB_LIMITS.timeoutS,
    o: { name?: string; call?: string; stdin?: Buffer; mask?: Buffer[]; drop?: Buffer[]; handOff?: { ready: string; prompt: string }; done?: () => void; network?: Network } = {}): JobInfo {
    const k = key(thread);
    const list = this.byThread.get(k) ?? [];
    const running = list.filter((j) => j.state === "running");
    if (running.length >= JOB_LIMITS.running) {
      throw new Error(`this thread already has ${running.length} background commands running (${running.map((j) => j.id).join(", ")}); wait for one, or stop one with jobs`);
    }
    if (!(timeoutS > 0)) throw new Error("timeout must be a positive number of seconds");
    const job: Job = {
      id: this.nextId(thread), name: jobName(o.name, command), ...(o.call ? { call: o.call } : {}), place, command, cwd: typeof cwd === "string" ? cwd : "",
      startedAt: new Date().toISOString(), state: "running", thread, controller: new AbortController(), kept: new KeptOutput(),
      ...(o.mask?.length ? { masker: new Masker(o.mask, o.drop) } : {}), ...(o.done ? { done: o.done } : {}), ...(o.network ? { network: o.network } : {}),
    };
    list.push(job);
    this.byThread.set(k, list);
    this.changed(thread);
    const timeout = Math.min(timeoutS, JOB_LIMITS.maxTimeoutS);
    const timer = setTimeout(() => void this.halt(job, "timed out"), timeout * 1000);
    timer.unref();
    const signal = job.controller.signal;
    // The whole output is kept from onRaw, as a foreground call's is: onData gets only the cut the agent's result would (capOutput).
    const current = () => (typeof target === "function" ? target() : target);
    const run = (on: ExecutionTarget, dir: string) => on.ops().bash.exec(command, dir, { onData: () => {}, onRaw: (d) => this.keep(job, d), signal, ...(o.stdin ? { stdin: o.stdin, ...(o.handOff ? { handOff: o.handOff } : {}) } : {}) });
    const waited = async () => {
      for (;;) {
        const on = current();
        try {
          return { on, dir: await (cwd as (t: ExecutionTarget) => Promise<string>)(on) };
        } catch (err) {
          if (/host key/.test((err as Error).message) || signal.aborted) throw err;
          job.waiting = true;
          await new Promise<void>((r) => { const t = setTimeout(r, this.retryMs); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
          if (signal.aborted) throw err;
        }
      }
    };
    const sent = (typeof cwd === "string" ? run(current(), cwd) : waited().then(({ on, dir }) => {
      // Stopped or out of time while it was connecting: nothing is sent.
      if (signal.aborted) throw new Error("aborted");
      job.waiting = false;
      job.cwd = dir;
      job.sent = sent;
      return run(on, dir);
    }))
      .then(({ exitCode }) => this.end(job, exitCode === 0 ? "exited" : "failed", exitCode))
      .catch((err: Error & { left?: string }) => {
        job.left = err.left;
        this.end(job, job.stopping?.state ?? "failed", null, job.stopping ? job.stopping.reason : err.message);
      })
      .finally(() => clearTimeout(timer));
    return info(job);
  }

  /**
   * Holds one of the thread's running slots for a local MCP server (named
   * by `server`) or the thread's browser, so it counts in the process budget as a background command
   * does: `jobs` lists it, `stop` ends it through `onStop`. Refuses a fifth.
   * `release` lets the slot go without a notice (the session closed the
   * server); `died` ends it as failed, with a notice, when it stopped on its own.
   */
  hold(thread: JobThread, server: string, onStop: () => void, kind: "mcp" | "browser" = "mcp"): { id: string; release: () => void; died: (reason?: string) => void } {
    const k = key(thread);
    const list = this.byThread.get(k) ?? [];
    const running = list.filter((j) => j.state === "running");
    if (running.length >= JOB_LIMITS.running) {
      throw new Error(`this thread already has ${running.length} background commands running (${running.map((j) => j.id).join(", ")}), so ${kind === "mcp" ? `the MCP server ${server}` : "the browser"} can't start; stop one with jobs`);
    }
    const job: Job = {
      id: this.nextId(thread), kind, place: "sandbox", command: server, cwd: "/workspace", startedAt: new Date().toISOString(), state: "running",
      thread, controller: new AbortController(), kept: new KeptOutput(0, 0),
    };
    job.controller.signal.addEventListener("abort", () => { try { onStop(); } catch { /* already gone */ } }, { once: true });
    list.push(job);
    this.byThread.set(k, list);
    return {
      id: job.id,
      release: () => {
        if (job.state !== "running") return;
        job.state = "exited";
        const l = this.byThread.get(k);
        if (l) l.splice(l.indexOf(job), 1);
      },
      died: (reason) => this.end(job, "failed", null, reason),
    };
  }

  /** The thread's jobs, oldest first. */
  list(thread: JobThread): JobInfo[] {
    return (this.byThread.get(key(thread)) ?? []).map(info);
  }

  /** A job's kept output so far, or undefined if it isn't one lyricad holds now (ended before a restart, or long ago). */
  output(thread: JobThread, id: string): { job: JobInfo; output: string } | undefined {
    const job = this.byThread.get(key(thread))?.find((j) => j.id === id);
    return job && { job: info(job), output: text(job) };
  }

  /** The thread's running commands with their output so far, for the Jobs dropdown: local MCP servers and the browser aren't commands. */
  runningOutputs(thread: JobThread): { job: CommandOutput; output: string }[] {
    return (this.byThread.get(key(thread)) ?? []).filter((j) => j.state === "running" && !j.kind).map((j) => ({ job: kept(j), output: text(j) }));
  }

  /** Stops a running job, on a machine too before it resolves. `stopped` is false if it had already ended; `left` says what of it still runs on its machine. */
  async stop(thread: JobThread, id: string, reason: string = STOPPED_BY_AGENT): Promise<{ stopped: boolean; left?: string }> {
    const job = this.find(thread, id);
    if (job.state !== "running") return { stopped: false };
    await this.halt(job, "stopped", reason);
    return { stopped: (job as Job).state === "stopped", ...(job.left ? { left: job.left } : {}) };
  }

  /** Ends a job at once, except a command already sent to a machine: that one ends when it has been stopped there, with what was said about it. */
  private async halt(job: Job, state: JobState, reason?: string): Promise<void> {
    if (!job.sent) return this.end(job, state, null, reason);
    job.stopping ??= { state, reason };
    job.controller.abort();
    await job.sent;
  }

  /** Stops every running job of the user (Lock, a wipe), or of some of their threads (forgotten), and forgets them. */
  stopUser(userId: string, reason: string, threads?: { pool: string; ids: string[] }): void {
    for (const [k, list] of this.byThread) {
      const t = list[0]?.thread;
      if (!t || t.userId !== userId || (threads && (t.pool !== threads.pool || !threads.ids.includes(t.threadId)))) continue;
      for (const j of list) if (j.state === "running") this.end(j, "stopped", null, reason);
      this.byThread.delete(k);
      this.next.delete(k);
    }
  }

  /** The user's sandbox commands running now in `pool`, with the network each started with. */
  networked(userId: string, pool: string): { thread: JobThread; job: JobInfo; network: Network }[] {
    return [...this.byThread.values()].flat().filter((j) => j.state === "running" && j.network && j.thread.userId === userId && j.thread.pool === pool)
      .map((j) => ({ thread: j.thread, job: info(j), network: j.network! }));
  }

  /** Every running job's thread, for shutdown: ids only. */
  running(): (JobThread & { id: string })[] {
    return [...this.byThread.values()].flat().filter((j) => j.state === "running").map((j) => ({ ...j.thread, id: j.id }));
  }

  private find(thread: JobThread, id: string): Job {
    const job = this.byThread.get(key(thread))?.find((j) => j.id === id);
    if (!job) throw new Error(`no background command ${id} in this thread`);
    return job;
  }

  private keep(job: Job, raw: Buffer): void {
    // Its masker is wiped once it ends, and its output is saved: what still comes in belongs to neither.
    if (job.state !== "running") return;
    const data = job.masker ? job.masker.push(raw) : raw;
    if (!data.length) return;
    const at = job.kept.bytes;
    job.kept.push(data);
    try { this.hooks.data?.(job.thread, info(job), at, data); } catch { /* no view */ }
  }

  private changed(thread: JobThread): void {
    try { this.hooks.changed?.(thread); } catch { /* no view */ }
  }

  private end(job: Job, state: JobState, exitCode: number | null, reason?: string): void {
    if (job.state !== "running") return;
    if (job.masker) {
      this.keep({ ...job, masker: undefined } as Job, job.masker.end());
      job.masker.wipe();
    }
    try { job.done?.(); } catch { /* the secret is wiped already */ }
    Object.assign(job, { state, endedAt: new Date().toISOString(), ...(state === "stopped" || state === "timed out" ? {} : { exitCode }), ...(reason ? { reason } : {}) });
    job.controller.abort();
    const list = this.byThread.get(key(job.thread));
    if (list) {
      const ended = list.filter((j) => j.state !== "running");
      for (const old of ended.slice(0, Math.max(0, ended.length - JOB_LIMITS.kept))) list.splice(list.indexOf(old), 1);
    }
    // Kept before the agent's notice goes, so the notice's id is one the agent can read.
    if (!job.kind) try { this.hooks.save?.(job.thread, kept(job), job.kept.buffer()); } catch { /* the thread is gone or locked: memory alone */ }
    this.changed(job.thread);
    try { this.onEnd(job.thread, info(job), text(job)); } catch { /* the thread is gone or locked */ }
  }
}

const info = (j: Job): JobInfo => ({
  id: j.id, ...(j.kind ? { kind: j.kind } : {}), ...(j.name ? { name: j.name } : {}), ...(j.call ? { call: j.call } : {}), place: j.place, command: j.command, cwd: j.cwd, startedAt: j.startedAt, state: j.state,
  ...(j.endedAt ? { endedAt: j.endedAt } : {}), ...(j.exitCode !== undefined ? { exitCode: j.exitCode } : {}), ...(j.reason ? { reason: j.reason } : {}),
  ...(j.waiting && j.state === "running" ? { waiting: true } : {}),
});

const text = (j: Job): string => j.kept.buffer().toString("utf8");

/** A job as its thread keeps it. */
const kept = (j: Job): CommandOutput => ({
  id: j.id, ...(j.call ? { call: j.call } : {}), kind: "job", ...(j.name ? { name: j.name } : {}), place: j.place, command: j.command, cwd: j.cwd,
  startedAt: j.startedAt, ...(j.endedAt ? { endedAt: j.endedAt } : {}), state: j.state,
  ...(j.exitCode !== undefined ? { exitCode: j.exitCode } : {}), ...(j.reason ? { reason: j.reason } : {}), bytes: j.kept.bytes, dropped: j.kept.dropped,
});

/** Waiting with `sleep`: a fixed wait this long or longer, or a loop that sleeps this long or longer between checks in the agent's turn, is refused (`sleepWait`). */
export const SLEEP_LIMITS = { fixedS: 60, loopS: 10 };

/** One `sleep` argument in seconds (`90`, `2.5`, `5m`, `1h`, `infinity`), or undefined when it can't be told (`$N`). */
function sleepSeconds(arg: string): number | undefined {
  if (arg === "infinity") return Infinity;
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(arg);
  return m ? Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "" | "s" | "m" | "h" | "d"] : undefined;
}

/** A command line's sleeps in seconds, nested `bash -c` lines included, and whether it loops (`while`, `until`, `for`, `select`). */
function sleeps(command: string, depth = 0): { seconds: number[]; loop: boolean } {
  const seconds: number[] = [];
  let loop = false;
  for (const parsed of simpleCommands(command)) {
    if (["while", "until", "for", "select"].includes(parsed[0] ?? "")) loop = true;
    const words = unwrapped(parsed);
    if (words[0] === "sleep") {
      const each = words.slice(1).filter((w) => !w.startsWith("-")).map(sleepSeconds);
      if (each.length && each.every((s) => s !== undefined)) seconds.push(each.reduce((a, b) => a! + b!, 0)!);
    } else if (SHELLS.has(words[0] ?? "") && depth < 3) {
      for (const line of shellLines(words).lines) { const inner = sleeps(line, depth + 1); seconds.push(...inner.seconds); loop ||= inner.loop; }
    }
  }
  return { seconds, loop };
}

const inWords = (s: number) => (s === Infinity ? "forever" : s < 120 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);

/** How to wait instead: on the thing itself, so the agent hears the moment it's done and the turn isn't held. */
export const WAIT_WAYS = [
  "Wait on the thing itself, and end your turn:",
  "- A long command: run it with bash background: true. You're told the moment it ends.",
  "- A file or log reaching some state: run the check as a loop with background: true, such as until grep -q 'finished' /workspace/scratch/run.log; do sleep 15; done. It ends, and you're told, once the state is reached.",
  "- CI on a pull request: threads watch wakes this thread when its checks finish. For a run with no pull request, gh run watch <run id> --exit-status with background: true.",
  "- A set time with nothing to wait on: threads later.",
].join("\n");

/**
 * Why a `bash` command that waits by sleeping isn't run, or undefined. In the agent's
 * turn, a fixed sleep of `SLEEP_LIMITS.fixedS` or more (all its sleeps
 * together) or a loop that sleeps `SLEEP_LIMITS.loopS` or more between
 * checks holds the thread on a guess at how long something takes. In the
 * background, a loop is the right way to wait for a state, but a fixed sleep
 * that long is only a timer on a guess.
 */
export function sleepWait(command: string, background: boolean): string | undefined {
  const { seconds, loop } = sleeps(command);
  if (!seconds.length) return undefined;
  const total = seconds.reduce((a, b) => a + b, 0);
  if (loop && !background && Math.max(...seconds) >= SLEEP_LIMITS.loopS) {
    return `Not run: this polls in a loop that sleeps ${inWords(Math.max(...seconds))} between checks, holding your turn while it guesses.\n${WAIT_WAYS}`;
  }
  if (!loop && total >= SLEEP_LIMITS.fixedS) {
    return `Not run: this ${background ? "background command is a timer: it " : ""}sleeps ${inWords(total)} on a guess at how long something takes${background ? "" : ", holding your turn"}.\n${WAIT_WAYS}`;
  }
  return undefined;
}

/** The words after a line's last top-level pipe (`|` or `|&`, not `||`), read outside quotes; undefined with no pipe. */
function lastPipeStage(command: string): string[] | undefined {
  let quote = "", at = -1;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "|" && command[i + 1] !== "|" && command[i - 1] !== "|") at = command[i + 1] === "&" ? i + 1 : i;
  }
  return at < 0 ? undefined : command.slice(at + 1).trim().split(/\s+/).filter(Boolean);
}

/**
 * Why a background `bash` command isn't run because its last pipe ends in
 * `tail` or `head`, or undefined. A model once started a host build as
 * `… 2>&1 | tail -40`: the job showed "No output yet." for minutes, since
 * `tail` prints only once the command ends, and then only 40 lines were kept.
 * Without the cut, the whole output is kept and streamed as it comes.
 * Only a cut that ends the line counts: a pipe into `tail` inside a loop, a
 * subshell, `$(…)` or one written to a file is a filter, and `tail -f` follows
 * a file.
 */
export function cutOutput(command: string, background: boolean): string | undefined {
  if (!background) return undefined;
  const stage = lastPipeStage(command);
  const program = stage?.[0];
  if (!stage || (program !== "tail" && program !== "head")) return undefined;
  // Only a cut that ends the line: a stage that goes on (`; sleep 30; done`, `> sample.csv`, `) && deploy`) is a filter inside it.
  // `tail -f` follows a file, and `tail -n +2` streams from a line rather than keeping the end.
  const args = stage.slice(1);
  if (!args.every((w) => /^(?:-[A-Za-z]*\d*|--[a-z]+(?:=\d+)?|\d+)$/.test(w)) || args.some((w) => /^-[A-Za-z]*[fF]|^--follow/.test(w))) return undefined;
  // head after a followed stream (`journalctl -f | grep -i ready | head -1`) is a wait for a line: it ends the command on purpose.
  if (program === "head" && /(?:^|\s)(?:-[A-Za-z]*[fF]|--follow\S*)(?:\s|$)/.test(command)) return undefined;
  const cut = stage.join(" ");
  const why = program === "tail"
    ? "tail prints nothing until the command ends, so the job shows no output while it runs, and only its last lines are kept: the rest is lost."
    : "head keeps only the first lines and then exits, so the rest is lost, and the command can be killed the next time it writes. "
      + "To stop at the first match on purpose, use the command's own limit (grep -m 1, find -print -quit).";
  return `Not run: this background command ends in \`| ${cut}\`. ${why} `
    + `Run it without \`| ${cut}\`: its whole output is kept and shown live as it comes. jobs output with its id reads its latest lines while it runs or after it ends (leave out from), or finds lines with pattern.`;
}
