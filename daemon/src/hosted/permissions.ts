// One hosted thread's permission requests: the cards its open views show, live
// in a turn or held past it (ThreadHost.hold), and how each one is answered.

import { randomBytes } from "node:crypto";
import { MACHINE_USE, SANDBOX_ALLOW, suspectKey, type Pool, type Workspace } from "@lyrica/core";
import { GO_AHEAD, type GoAhead } from "@lyrica/extension";
import type { PermissionRequest, ThreadEvent } from "../api.ts";
import { approvalSummary } from "../approvals.ts";

/** How a request ended: "held" kept it on the card past the turn, and "withdrawn" is a later held request replacing it. */
export type Outcome = "answered" | "timeout" | "stopped" | "held" | "withdrawn";
/** How a request on a card ended. */
export type Ended = Exclude<Outcome, "held">;
export type Done = (allowed: boolean, reason: Ended, mode?: GoAhead) => void;

/** Requests that time out rather than wait: a form or a file for a page is for the moment it was asked in. */
export const NOT_HELD = new Set(["browse"]);

/** The threads a request shows in: the one its call runs in, and a subagent's parent. */
export const shownIn = (where: string, r: PermissionRequest): string[] =>
  r.subagent && r.subagent.parentThreadId !== where ? [where, r.subagent.parentThreadId] : [where];

/** What the agent is told when the person answers a held request: a subagent's goes to its parent, which continues it. */
export function heldNote(r: PermissionRequest, allowed: boolean): string {
  const args = (r.args ?? {}) as Record<string, unknown>;
  const what = `${r.tool}${r.machine ? ` on ${r.machine}` : ""}${typeof args.command === "string" ? `: ${args.command}` : typeof args.path === "string" ? ` ${args.path}` : ""}`;
  if (r.subagent) {
    return allowed
      ? `The person allowed the call your ${r.subagent.role} subagent (t:${r.subagent.threadId}) was waiting on (${what}). Continue it with delegate's message: that same call runs there once without asking.`
      : `The person declined the call your ${r.subagent.role} subagent (t:${r.subagent.threadId}) was waiting on (${what}). Tell it so with delegate's message if it should carry on without it; don't do it another way.`;
  }
  return allowed
    ? `The person allowed the call that was waiting for them (${what}). Make that same call again now: it runs once without asking.`
    : `The person declined the call that was waiting for them (${what}). Don't do it another way or guess why; carry on without it, or ask what to do instead.`;
}

/** What the queue needs from its thread. */
export interface PermissionThread {
  readonly pool: Pool;
  readonly threadId: string;
  /** A permission request nobody answers is denied (or held) after this long. */
  readonly permissionMs: number;
  /** An event for the thread's stream. */
  emit(event: ThreadEvent): void;
  /** A request ended here: the thread may go idle. */
  ended(): void;
  /** Holds a request past its turn (`ThreadHost.hold`); false when it can't be held. */
  hold(request: PermissionRequest): boolean;
  /** The user's workspace settings, for the rules an answer adds. */
  settings(): ReturnType<Workspace["settings"]>;
  /** The project a thread belongs to, following subagent parents (`view.own.projectFor`). */
  projectFor(threadId: string): string | undefined;
}

export class PermissionQueue {
  /** Requests on this thread's cards: `held` ones outlived their turn and wait for the person (`ThreadHost.hold`). */
  private readonly pending = new Map<string, { request: PermissionRequest; done: Done; held?: true }>();

  constructor(private readonly t: PermissionThread) {}

  /** The requests its cards show. */
  get requests(): PermissionRequest[] { return [...this.pending.values()].map((p) => p.request); }

  /** Waiting for an answer to a permission request, a held one included. */
  get waiting(): boolean { return this.pending.size > 0; }

  /** A request waits inside a turn: the record and its session stay. A held one keeps neither. */
  get asking(): boolean { return [...this.pending.values()].some((p) => !p.held); }

  /** Whether the request is held past its turn. */
  isHeld(requestId: string): boolean { return !!this.pending.get(requestId)?.held; }

  /** Shows a held request here (`ThreadHost.hold`), or takes over one already shown, with what settles it now. */
  markHeld(request: PermissionRequest, done: Done): void {
    request = { ...request, summary: approvalSummary(request) };
    this.pending.set(request.requestId, { request, done, held: true });
    // Open views replace their card with this one, so it stays when the turn ends.
    this.t.emit({ type: "permission", ...request });
  }

  /**
   * Asks every open view. Nobody answering within `permissionMs` denies it,
   * or, if `holdable`, holds it: the card stays and the agent's turn goes on to end
   * (`ThreadHost.hold`). A holdable request has no `expiresAt`.
   */
  ask(toolCallId: string, tool: string, args: unknown, where: Partial<PermissionRequest> = {}, holdable = false): Promise<{ allowed: boolean; reason: Outcome; mode?: GoAhead }> {
    const requestId = where.requestId ?? randomBytes(8).toString("hex");
    const request: PermissionRequest = { requestId, toolCallId, tool, args, ...where, askedAt: new Date().toISOString(), ...(holdable ? {} : { expiresAt: new Date(Date.now() + this.t.permissionMs).toISOString() }) };
    return new Promise((resolve) => {
      const hold = () => {
        if (!this.pending.has(requestId)) return;
        if (!this.t.hold(request)) return done(false, "timeout");
        resolve({ allowed: false, reason: "held" });
      };
      const timer = setTimeout(() => (holdable ? hold() : done(false, "timeout")), this.t.permissionMs);
      const done: Done = (allowed, reason, mode) => {
        if (!this.pending.has(requestId)) return;
        clearTimeout(timer);
        this.end(requestId, allowed, reason);
        resolve({ allowed, reason, mode });
      };
      this.add(request, done);
    });
  }

  /** Shows a request in this thread's views; `done` settles it, here and wherever else it shows. */
  add(request: PermissionRequest, done: Done): void {
    request = { ...request, summary: approvalSummary(request) };
    this.pending.set(request.requestId, { request, done });
    this.t.emit({ type: "permission", ...request });
  }

  /** The request was settled: its prompt goes from this thread's views. */
  end(requestId: string, allowed: boolean, reason: Ended): void {
    if (!this.pending.delete(requestId)) return;
    this.t.emit({ type: "permission_end", requestId, allowed, reason });
    this.t.ended();
  }

  /**
   * Answers a permission request; approving a plan needs the mode to go ahead
   * in. Allowing a suspect command in this thread stores that exact command
   * for the thread it runs in, and only that one. Returns false if it's no
   * longer waiting.
   */
  answer(requestId: string, allow: boolean, mode?: GoAhead, allowInThread?: boolean, alwaysAllow?: boolean): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    if (p.request.tool === "propose_plan" && allow && !GO_AHEAD.includes(mode!)) throw new Error("say which mode to go ahead in: ask, acceptEdits or auto");
    if (allow && alwaysAllow && allowInThread) throw new Error("Choose Always allow or Allow in this thread, not both.");
    if (allow && alwaysAllow) {
      if (!p.request.alwaysAllow || p.request.machine || p.request.tool !== "bash") throw new Error("This request cannot always allow a command.");
      // Into the project's list in a project, the user's own list outside one.
      const project = this.t.projectFor(p.request.subagent?.threadId ?? this.t.threadId);
      this.t.settings().addCommandRule(this.t.pool, project, { prefix: p.request.alwaysAllow, decision: "allow" });
    }
    if (allow && allowInThread) {
      // Stored for the thread the call runs in: a subagent's own, never its parent's.
      const where = p.request.subagent?.threadId ?? this.t.threadId;
      const settings = this.t.settings();
      if (p.request.server && p.request.serverTool) settings.allowToolInThread(where, p.request.server, p.request.serverTool);
      else if (!p.request.suspect && !p.request.firstUse) throw new Error("only a suspect command, a machine's first call or an MCP tool can be allowed in this thread");
      else {
        // A machine's first call: that machine stops asking for it here; a suspect command: that exact command. A call can be both.
        if (p.request.firstUse && p.request.machine) settings.allowInThread(where, p.request.machine, MACHINE_USE);
        if (p.request.suspect) settings.allowInThread(where, p.request.machine ?? SANDBOX_ALLOW, suspectKey(p.request.tool, p.request.args));
      }
    }
    p.done(allow, "answered", allow ? mode : undefined);
    return true;
  }

  /** Stop: every request of the turn is denied, and a held one too with `withdrawQuestion`. */
  stop(withdrawQuestion: boolean): void {
    for (const p of [...this.pending.values()]) if (!p.held || withdrawQuestion) p.done(false, "stopped");
  }
}
