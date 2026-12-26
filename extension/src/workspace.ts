import {
  createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  type ExtensionContext, type ExtensionFactory, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BROWSE_READS, ROOT_TOOL, SECRET_TOOL, OUTSIDE_GUIDELINE, browseFormText, foldOutput, browseFormWarning, type Browser, type BrowseCall, alwaysAllowOffer, decideAll, sourcedFiles, SCRIPT_LIMIT, SCRIPTS_READ, type CommandRule, type ScriptText, type Verdict, withoutNoMachine, holdsSecret, librariesLine, JOB_LIMITS, jobLine, OUTPUT_LIMITS, outputPage, sleepWait, cutOutput, type JobInfo, malformedCommand, mcpNamespace, onFloor, sandboxNix, sandboxTools, PROXMOX_READS, PROXMOX_SUSPECT, SANDBOX_ALLOW, MACHINE_USE, stricterMode, suspectCommand, suspectKey, discardingGit, discardsKnown, generatedRemovals, removedFolders, SHARED, FAMILY_ROOT, WORKDIR, writtenFiles, type ExecutionTarget, type ProxmoxAction, type Network, type NewChange, type PermissionMode, type ThreadGitRepository, type ThreadMachine, type ThreadRepository, type ThreadWorkspace, type ToolOps,
  GO_AHEAD, type GoAhead,
} from "@lyrica/core";
import { Type } from "typebox";
import { setToolsOff } from "./gate.ts";
import { proxmoxTool } from "./proxmox.ts";
import { bundleOut, pageTool } from "./page.ts";
import { copyDestination, copyTool } from "./copy.ts";
export { GO_AHEAD } from "@lyrica/core";
export type { GoAhead } from "@lyrica/core";

/** What the workspace tools need for one thread. `Workspace` from core provides it. */
/** An artifact as the agent's page tool says it (DESIGN.md, "Artifacts"). */
export interface ThreadArtifact { id: string; title: string; kind: string; version: number; path?: string }

export interface ThreadTools {
  prepareWorktrees?(): Promise<void>;
  /** The user's own command rules and, in a project, the project's, read fresh on every command; each list decides and the strictest wins. Without it, none. */
  commandRules?(): readonly (readonly CommandRule[])[];
  /** Called on every tool call, so a change of grants applies at once: the sandbox, or one of the thread's machines. */
  target(machine?: string): ExecutionTarget;
  /** What applies to the thread now, its ancestors' limits included. */
  settings(): ThreadWorkspace & { coordinates?: boolean };
  network(): Network;
  /** The machines the thread may use now, with their mode limits. Without it, none. */
  machines?(): ThreadMachine[];
  /** Whether the user allowed this exact suspect command on this machine in this thread. */
  allowedInThread?(machine: string, command: string): boolean;
  /** Uses the person's later yes to a held approval (`grantKey`), once: true runs this call without asking again. */
  takeGrant?(key: string): boolean;
  /** The thread's repositories, where each is cloned, and whether its token reaches the sandbox now. Without it, none. */
  repositories?(): ThreadGitRepository[];
  /** Clones or fetches them at the start of a turn, saying what failed. A subagent works in its parent's, so it has none. */
  cloneRepositories?(): Promise<string[]>;
  /** Adds a repository to the thread once the person approved it. Without it, there is no add_repository tool. */
  addRepository?(r: ThreadRepository): ThreadRepository[];
  /** The Git accounts of the thread's pool, by name. */
  gitAccounts?(): { name: string; kind: string; host: string }[];
  /** The MCP servers the thread may use now, by name. Without it, none: a call to an MCP tool is refused. */
  mcpServers?(): { name: string }[];
  /** Whether the user allowed this MCP tool on this server in this thread. */
  toolAllowedInThread?(server: string, tool: string): boolean;
  /** The server's own Allow bypass (with Allow bypass on): in Bypass permissions, its tools that change things run without asking. Without it, they ask. */
  mcpBypass?(server: string): boolean;
  /** One action on one of the thread's Proxmox machines. Without it, there is no proxmox tool. */
  proxmox?(machine: string, action: ProxmoxAction, vm?: string): Promise<string>;
  /**
   * Asks whoever is watching the thread whether a tool call may run. lyricad
   * supplies it; without it, Pi's own UI asks, and with no UI the call is blocked.
   */
  /**
   * true runs it; false is the person's no; "timeout" is nobody answering in
   * time; "held" is a request still on the person's card after the agent's turn
   * wait, which the tool's result says.
   */
  approve?(request: ApprovalRequest): Promise<Approval>;
  /** The thread's browser, for the gate on `browse`: what a call would send, and the user's yes to it. */
  browser?(): Pick<Browser, "look" | "approve">;
  /** Switches the thread's mode when a plan is approved. Without it (a subagent), there is no propose_plan. */
  setMode?(mode: PermissionMode): void;
  /**
   * Shows a plan and asks which mode to go ahead in; undefined keeps
   * planning. lyricad supplies it, through the same path as approve; without
   * it, Pi's own UI asks, and with no UI the agent keeps planning.
   */
  proposePlan?(request: PlanRequest): Promise<GoAhead | undefined | "held">;
  /** Records what a write or edit call did to a file, so removing its turn can undo it. */
  recordChange?(change: NewChange): void;
  /**
   * Called before the agent's write or edit in the sandbox (the path as the agent sees it): a text when another thread changed the
   * file lately and hasn't heard from this one, so the call is held once while the two agree who changes what.
   * `inserts`: an edit that only adds text beside text it keeps, which goes through with a notice instead.
   */
  sameFile?(path: string, inserts?: boolean): string | undefined;
  /** Where page preview runs a page: the thread's folders read-only, no network, no credentials. Without it, there is no preview. */
  previewTarget?(): ExecutionTarget;
  /**
   * The thread's artifacts, for page publish and page artifacts: `publish` keeps a file's bytes as a new artifact or
   * the next version of one, `list` names the thread's and its project's. Without it (a subagent), there are none.
   */
  artifacts?: {
    publish(p: { path: string; kind: "html" | "svg" | "markdown" | "react"; bytes: Buffer; built?: Buffer; title?: string; artifact?: string }): { artifact: ThreadArtifact; created: boolean };
    list(): ThreadArtifact[];
  };
  /** Records that this thread wrote these files in the sandbox (paths as the agent sees them), for the file viewer's thread beside a file. */
  madeFiles?(paths: string[]): void;
  /** A sandbox command starts at `since`, so another thread's sweep of the same folders knows it ran. */
  commandStarted?(since: Date): void;
  /** The same for a command: its start and finish bound the background file sweep. */
  madeDuring?(since: Date, until: Date): void;
  /** What the person's Files panel added or removed since the agent's last turn, names only; taking them clears them. */
  fileNotes?(): { added: string[]; removed: string[]; renamed?: { from: string; to: string }[] };
  /** Where its parent, children and (in a project) siblings read its folder, whether it has /shared, and its own part of it. Without it, none is said. */
  family?(): { folder: string; shared: boolean; handover?: string };
  /** Starts an approved command in the background (docs/workspace.md, "Background commands"). Without it, bash has no background and there is no jobs tool. */
  startJob?(command: string, machine?: string, timeoutS?: number, o?: { name?: string; call?: string }): Promise<JobInfo>;
  jobs?(): JobInfo[];
  /** A command's kept output, a bash call's (`c<n>`) or a job's (`j<n>`); throws for one the thread doesn't have. */
  jobOutput?(id: string): { job: JobInfo; output: string };
  /**
   * A bash call starts: its whole output is kept with the thread as `c<n>` (docs/workspace.md, "Command output").
   * `signal` aborts, with the reason, when the person stops the command.
   */
  keepOutput?(o: { call: string; place: string; command: string; cwd: string }): {
    id: string; signal?: AbortSignal; push(data: Buffer): void; end(r: { state: "exited" | "failed" | "timed out" | "stopped"; exitCode?: number | null; reason?: string }): { bytes: number; dropped: number };
  };
  stopJob?(id: string): Promise<{ stopped: boolean; left?: string }>;
  /** Every token the thread has used so far, as its Tokens popover counts them: each sandbox command gets it as LYRICA_TOKENS_USED. */
  tokensUsed?(): number;
}

export interface ApprovalRequest {
  toolCallId: string;
  tool: string;
  input: Record<string, unknown>;
  /** The machine the call runs on, and the folder a command runs in there. The approval covers exactly this. */
  machine?: string;
  cwd?: string;
  /** A suspect command's warning (which may be allowed in this thread), or a browse question. */
  warning?: string;
  /** The thread's first call on this machine, which asks in every mode: the answer may allow the machine in this thread (`MACHINE_USE`). */
  firstUse?: true;
  /** An MCP call: the server's name and the tool's own name on it. The answer may allow that tool in this thread. */
  server?: string;
  serverTool?: string;
  /** The prefix whose Allow rule would let this sandbox command run without asking (`alwaysAllowOffer`). */
  alwaysAllow?: string;
}

export interface PlanRequest {
  toolCallId: string;
  plan: string;
}

/** The turn's message of what holds for that turn only: what the person changed in the Files panel, and git problems. */
export const WORKSPACE_NOTES = "lyrica-workspace-notes";

export const MODE_LABELS: Record<PermissionMode, string> = { bypass: "Bypass permissions", ask: "Ask", acceptEdits: "Accept edits", auto: "Auto", plan: "Plan" };

type Create = (cwd: string, options: { operations: never }) => ToolDefinition;

/** A command's time limit when the agent sets none, in seconds: a test that hangs (a browser that never closes) can't hold the thread forever. */
export const BASH_TIMEOUT_S = 600;

/** A bash command that makes a commit. */
/** Whether a command runs `git … commit` within one part of it (not across `;`, `&`, `|` or a line). Linear: each part is read once. */
export const commits = (command: string) => command.split(/[;&|\n]/).some((part) => {
  const git = /\bgit\b/.exec(part);
  if (!git) return false;
  const commit = /\bcommit\b/g;
  commit.lastIndex = git.index + 3;
  return commit.test(part);
});
/** A background command that checks the code: tests, a type check, a lint or a build. */
const CHECK = /\b(test|tests|vitest|jest|playwright|pytest|tsc|typecheck|lint|eslint|check|e2e|build|cargo|go test)\b/;

/**
 * The line the agent gets when an edit or a commit lands while a check runs as a
 * background job in the same place and folder: what it tests no longer
 * matches. A job's folder is its cwd, or where a leading `cd <dir> &&` goes.
 */
export function checkUnder(jobs: JobInfo[], place: string, path: string, what: "edit" | "commit"): string | undefined {
  const job = jobs.find((j) => {
    if (j.state !== "running" || j.place !== place || !j.cwd || !CHECK.test(j.command)) return false;
    const cd = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/.exec(j.command)?.[1]?.replace(/^["']|["']$/g, "");
    const dir = cd ? posix.resolve(j.cwd, cd) : j.cwd;
    return what === "commit" ? path === dir || path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`) : path.startsWith(`${dir}/`);
  });
  if (!job) return undefined;
  return what === "edit"
    ? `${job.id} is still running checks here (${job.command}); this edit isn't in what it tests, so its result won't cover it.`
    : `${job.id} is still running checks here (${job.command}); this commit may not be the tree it tests. Commit after checks pass on the exact tree.`;
}
const BASH_TIMEOUT = Type.Optional(Type.Number({ description: `Timeout in seconds, ${BASH_TIMEOUT_S} if left out (${JOB_LIMITS.timeoutS} in the background). Give a longer one for a long build or test run.` }));
const BACKGROUND = Type.Optional(Type.Boolean({ description: "Run it in the background: you get a job id at once, and are told when it ends. For a download, build, install, test run or wait that takes minutes or more. Don't pipe it into tail or head: its whole output is kept and shown live. Then end your turn or do other work; never sleep to wait for it." }));
const JOB_NAME = Type.Optional(Type.String({ description: `With background: what the job does, in a few words the person reads in its list ("Pull the host images"); at most ${JOB_LIMITS.nameChars} characters.` }));

/**
 * The state a bash call ended in, from how Pi's bash ended: its result (Pi returns a non-zero exit as an error result
 * with the code in structuredContent.exit_code, not as a throw), or what it threw: a timeout or a stop.
 */
export function callEnd(err: unknown, result?: { structuredContent?: unknown }): { state: "exited" | "failed" | "timed out" | "stopped"; exitCode?: number | null; reason?: string } {
  if (err === undefined) {
    const code = (result?.structuredContent as { exit_code?: unknown } | undefined)?.exit_code;
    return { state: "exited", exitCode: typeof code === "number" ? code : 0 };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out|timeout/i.test(message)) return { state: "timed out" };
  if (/aborted/i.test(message)) return { state: "stopped" };
  return { state: "failed", reason: message.split("\n").pop()!.slice(0, 200) };
}

/** Under output that was cut, where the rest is: only when the agent has the jobs tool to read it. */
export const keptLine = (id: string) => `The whole output is kept as ${id}: jobs output with id ${id} reads it in pages (from, lines), or finds lines with pattern.`;
const MIB = (n: number) => `${n / (1024 * 1024)} MiB`;
/**
 * The agent's bash tool description, in place of Pi's: Pi's says long output goes to a temp file, which in Lyrica it never
 * does (capOutput keeps it under Pi's limits), and says nothing of the output kept with the thread.
 */
export const bashDescription = (jobs: boolean) =>
  "Run a bash command in the current folder, or on one of your machines. Returns stdout and stderr: all of it when it is short; "
  + "when it is long, its first and last part with a marker where the middle was left out."
  + (jobs
    ? ` Every call's whole output is kept with this conversation, encrypted, up to ${MIB(OUTPUT_LIMITS.keepBytes)} a command `
      + `(its first ${MIB(OUTPUT_LIMITS.headBytes)} and its latest ${MIB(OUTPUT_LIMITS.keepBytes - OUTPUT_LIMITS.headBytes)}), and jobs output reads it by the id named under a result that was cut. `
      + "It is shown live as it comes, so the person sees a long command working. So never save output to a file with tee or a redirect to read it later, and never pipe a command into tail, head or grep to keep its output short: "
      + "tail prints nothing until the command ends, head can stop the command early, and what you cut isn't kept. jobs output reads the last lines, or finds lines with pattern, after."
    : "");
const TOOLS: Record<keyof ToolOps, Create> = {
  read: createReadToolDefinition as unknown as Create,
  write: createWriteToolDefinition as unknown as Create,
  edit: createEditToolDefinition as unknown as Create,
  bash: createBashToolDefinition as unknown as Create,
};

/**
 * For a tool that acts (write, edit, bash, copy, page, image, browse): Pi runs a
 * reply whose calls include one of these one call at a time, in order, rather
 * than all at once, so each approval card shows what the calls before it left; a reply of only other calls still runs side by side.
 */
export const ORDERED = { executionMode: "sequential" } as const;

/** Which tools each permission mode asks about. Plan mode has none of them. */
const ASKS: Record<PermissionMode, string[]> = {
  bypass: [],
  auto: [],
  acceptEdits: ["bash"],
  ask: ["bash", "write", "edit"],
  plan: [],
};

/**
 * The only tools Plan mode leaves on: the ones that read, read-only
 * delegation, its child threads (where compacting its own context is too),
 * propose_plan, tool_search and look; of MCP tools, those their server marks read-only.
 */
export const PLAN_TOOLS: ReadonlySet<string> = new Set(["read", "recall", "read_memory", "web_search", "web_fetch", "browse", "delegate", "ask_parent", "threads", "react", "propose_plan", "proxmox", "tool_search", "look"]);

/** Tools whose input leaves Lyrica for someone else: SearXNG's engines, a web page's server, a cloud model. */
const LEAVES: ReadonlySet<string> = new Set(["web_search", "web_fetch", "browse", "image", "look"]);

/** Tools that change things outside but ask on their own card, with the change in words, so the generic approval doesn't ask too. */
const OWN_CARD: ReadonlySet<string> = new Set(["models", "browse"]);

/** The tools each switch turns off. */
export const SWITCHED_TOOLS = { webSearch: ["web_search", "web_fetch", "browse"], images: ["image"] } as const;

/** The tools the thread's mode and switches have off, of those registered. */
export function toolsOff(s: Pick<ThreadWorkspace, "mode" | "webSearch" | "images">, registered: string[]): string[] {
  const off = new Set<string>();
  if (s.mode === "plan") {
    for (const t of registered) if (!PLAN_TOOLS.has(t)) off.add(t);
  } else {
    off.add("propose_plan");
  }
  if (!s.webSearch) for (const t of SWITCHED_TOOLS.webSearch) off.add(t);
  if (!s.images) for (const t of SWITCHED_TOOLS.images) off.add(t);
  return registered.filter((t) => off.has(t));
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
const MACHINE = Type.Optional(Type.String({ description: "One of your machines, by name: the call runs on that machine itself, as your account there, so a command never needs ssh to reach it. Leave it out for the sandbox." }));

/**
 * The machine a command tries to reach over ssh, scp, sftp or rsync by its
 * name: from the sandbox, which has no key or address for it, or from that
 * machine itself, where the call already runs.
 */
export function sandboxReachesMachine(command: string, machines: string[]): string | undefined {
  for (const m of machines) {
    const name = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The tool as a word of its own (not ssh-keygen), and the machine as a host: rsync and scp only with a colon after it.
    const ssh = new RegExp(`(^|[\\s;&|(])(ssh|sftp)(?=\\s)[^|;&\\n]*[\\s@'"]${name}(?=$|[\\s:'"])`);
    const rsync = new RegExp(`(^|[\\s;&|(])(rsync|scp)(?=\\s)[^|;&\\n]*[\\s@'"]${name}:`);
    if (ssh.test(command) || rsync.test(command)) return m;
  }
  return undefined;
}

/**
 * Why a call naming a machine the thread doesn't have didn't run: the machines it has, by name, so the agent
 * doesn't guess another, and the sandbox as the way on.
 */
export function unknownMachine(name: string, machines: ThreadMachine[], proxmox: boolean): string {
  const kind = proxmox ? "Proxmox machines" : "machines";
  const names = machines.filter((m) => (m.kind === "proxmox") === proxmox).map((m) => m.name);
  const has = names.length ? `Its ${kind}: ${names.join(", ")}.` : `It has no ${kind}.`;
  const on = proxmox ? "" : " Leave machine out to run in the sandbox.";
  return `${name} isn't one of this thread's ${kind}. ${has}${on} Don't try another name: if the work needs a machine that isn't listed, ask the person.`;
}

/** Why a command that ssh'es to one of the agent's machines didn't run, and the call that does it. */
export function sshRefusal(machine: string, fromItself: boolean): string {
  const how = `Leave the ssh out and send only the command it wraps, with machine: "${machine}": bash runs it on ${machine} itself, as your account there.`;
  return fromItself
    ? `Not run: this already runs on ${machine}, so ssh from ${machine} to itself only fails. ${how}`
    : `Not run: the sandbox can't reach ${machine}: it has no key or address for your machines. ${how} After a reboot, start it there with background: true and it waits until ${machine} answers.`;
}

const shown = (tool: string, input: Record<string, unknown>, machine: string | undefined, cwd?: string) =>
  JSON.stringify([tool, machine ?? null, cwd ?? null, tool === "bash" || tool === "proxmox" ? suspectKey(tool, input) : tool === "page" ? [input.action, input.path, input.out] : tool === "copy" ? [input.path, input.keep === true] : input.path]);

/**
 * The tools whose whole call is its command, action or path (`shown`). A
 * write, edit or page call carries more (the content, the edits), so a yes
 * covers its whole arguments, as any other tool's does.
 */
const SHOWN_BY_KEY = new Set(["bash", "proxmox", "read"]);

/**
 * What a yes to a held approval covers: the call as its card showed it (the
 * machine and folder, and the exact command, the path read, or every other
 * tool's whole arguments, so a write's content too). lyricad stores it from
 * the request, and the gate checks it against the call the agent makes again.
 */
export function grantKey(tool: string, input: Record<string, unknown>, machine?: string, cwd?: string): string {
  const { machine: _, ...rest } = input;
  return SHOWN_BY_KEY.has(tool) ? shown(tool, rest, machine, cwd) : JSON.stringify([tool, machine ?? null, cwd ?? null, rest]);
}

/**
 * `edit`'s arguments, before validation: Pi takes `edits` sent as one JSON
 * string; some models send each edit as a JSON string too, which is parsed
 * here. An edit that is still not an object fails with what came and the
 * shape wanted, rather than only "must be object".
 */
export function editArguments(input: unknown): unknown {
  const args = input as { edits?: unknown } | null;
  if (!args || !Array.isArray(args.edits)) return input;
  const edits = args.edits.map((e) => {
    if (typeof e !== "string") return e;
    try { return JSON.parse(e) as unknown; } catch { return e; }
  });
  edits.forEach((e, i) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      throw new Error(`edits[${i}] came as ${Array.isArray(e) ? "an array" : e === null ? "null" : `a ${typeof e}`}; each edit must be an object, {"oldText": "<exact text in the file>", "newText": "<its replacement>"}, inside the edits array, not a string`);
    }
  });
  return { ...args, edits };
}

/** The file read, edited or written last this turn, which a refusal for a missing `path` names. */
export interface LastFile { verb: "read" | "edited" | "wrote"; path: string }

/**
 * `edit` and `write` without `path` fail naming the file the agent last read or
 * changed this turn, rather than only "must have required properties path".
 * The path isn't filled in for the agent: the file it meant may be another one.
 */
export function pathArguments(tool: string, input: unknown, last?: LastFile): unknown {
  const args = input as { path?: unknown } | null;
  if (args && typeof args === "object" && typeof args.path === "string" && args.path.trim()) return input;
  throw new Error(`${tool} needs \`path\`, the file to ${tool === "edit" ? "change" : "write"}; ${last ? `you last ${last.verb} ${last.path} this turn: add \`path\`` : "add `path`"}`);
}

/** An approval's answer: yes, the person's no, nobody answering in time, or held on the person's card past the turn. */
export type Approval = boolean | "timeout" | "held";
/** What a call the agent isn't allowed is told: the person said no, or nobody answered, and neither is a reason to do it another way. */
export const NOT_APPROVED = "Not approved: the person declined it. Don't do it another way or guess why; say they declined, and ask what to do instead.";
export const NO_ANSWER = "Not approved: nobody answered in time. Don't do it another way or guess why; say the request timed out, and ask again when they're back.";
export const PLAN_HELD = "Not approved yet: the plan stays on the person's card, and this thread waits for their answer. Don't propose it again: end your turn now, saying the plan waits for them. When they answer, you'll be told which mode to go ahead in, or to keep planning.";
export const HELD = "Not run yet: the request stays on the person's card, and this thread waits for their answer. Don't do it another way or ask again: end your turn now, saying what you're waiting for. When they answer, you'll be told; if they allow it, make this same call again and it runs without asking.";
const refusal = (answer: Approval) => ({ block: true, reason: answer === "held" ? HELD : answer === "timeout" ? NO_ANSWER : NOT_APPROVED });

/**
 * Lyrica's read, write, edit and bash: Pi's own tools, with every operation
 * sent to the thread's execution target. Nothing runs in this process. It
 * also enforces the thread's mode and switches: what they turn off isn't
 * offered, and a call to it is refused.
 */
export function createWorkspaceExtension(tools: ThreadTools): ExtensionFactory {
  return (pi) => {
    /** An MCP tool's server (one of the thread's, or none) and its own name there, and whether the server marks it read-only. */
    const mcpCall = (name: string) => {
      if (!name.startsWith("mcp__")) return undefined;
      const info = pi.getAllTools().find((t) => t.name === name);
      const ns = info?.namespace?.name ?? "";
      const server = tools.mcpServers?.().find((s) => mcpNamespace(s.name) === ns)?.name;
      return { server, tool: name.startsWith(`${ns}__`) ? name.slice(ns.length + 2) : name, readOnly: info?.annotations?.readOnlyHint === true };
    };
    // proxmox is offered only while the thread has a Proxmox machine. An MCP tool its server marks read-only stays on in Plan mode.
    const off = () => [...toolsOff(tools.settings(), pi.getAllTools().filter((t) => !(t.name.startsWith("mcp__") && t.annotations?.readOnlyHint === true)).map((t) => t.name)),
      ...(tools.proxmox && !tools.machines?.().some((m) => m.kind === "proxmox") ? ["proxmox"] : []),
      // copy, and the root steps and secrets a thread hands the person, need a machine to work on (ROOT_TOOL, SECRET_TOOL in threads.ts).
      ...(!tools.machines?.().some((m) => m.kind !== "proxmox") ? ["copy", ROOT_TOOL, SECRET_TOOL] : []),
      ...(tools.addRepository && !tools.gitAccounts?.().length ? ["add_repository"] : [])];
    const gate = (ctx: ExtensionContext) => setToolsOff(pi, ctx, "workspace", off());
    /** What each approved call was approved for, by tool call. */
    const approved = new Map<string, { call: string; cwd?: string }>();
    /** Throws if a call isn't what was approved for it. */
    const bound = (id: string, tool: string, input: Record<string, unknown>, machine?: string, cwd?: string) => {
      const asked = approved.get(id);
      approved.delete(id);
      if (!asked) return;
      // A machine that was away when it asked, or is now, gives no folder to compare.
      if (asked.call !== shown(tool, input, machine) || (asked.cwd && cwd && asked.cwd !== cwd)) throw new Error("This isn't what was approved, so it didn't run.");
    };
    /** What was saved before each call that throws git work away, by tool call, for its result to say. */
    const saved = new Map<string, SavedWork[]>();
    /** Where the agent's tools ran this turn: "sandbox" or a machine. */
    let places = new Set<string>();
    let last: LastFile | undefined;

    // The machine argument only where the thread has a machine to name: a thread given one is reopened with it (principle 8).
    const anyMachine = !!tools.machines?.().some((m) => m.kind !== "proxmox");
    for (const [name, create] of Object.entries(TOOLS) as [keyof ToolOps, Create][]) {
      const template = create(WORKDIR, { operations: undefined as never });
      pi.registerTool({
        ...template,
        ...(name === "bash" ? { description: bashDescription(!!(tools.startJob && tools.jobs && tools.jobOutput && tools.stopJob)) } : {}),
        // A reply with a call that can change files runs its calls in order (ORDERED), so a test sent with an edit sees the edit.
        ...(name === "read" ? {} : ORDERED),
        // What the markers on a command's output (and an MCP server's answer) mean; Pi says it once however many tools carry it.
        ...(name === "bash" || name === "read" ? { promptGuidelines: [...(template.promptGuidelines ?? []), OUTSIDE_GUIDELINE] } : {}),
        parameters: Type.Object({
          ...(template.parameters as ReturnType<typeof Type.Object>).properties,
          ...(name === "bash" ? { timeout: BASH_TIMEOUT, ...(tools.startJob ? { background: BACKGROUND, name: JOB_NAME } : {}) } : {}),
          ...(anyMachine ? { machine: MACHINE } : {}),
        }) as typeof template.parameters,
        // A machine sent as null, "null" or "sandbox" is no machine: the call is the sandbox's, in the gate, the run and the approval.
        prepareArguments: (input: unknown) => {
          const prepared = withoutNoMachine(template.prepareArguments ? template.prepareArguments(input) : input, (tools.machines?.() ?? []).map((m) => m.name));
          if (name !== "edit" && name !== "write") return prepared;
          const args = pathArguments(name, prepared, last);
          return name === "edit" ? editArguments(args) : args;
        },
        async execute(id, params, signal, onUpdate, ctx) {
          const { machine: named, background, name: jobName, ...rest } = params as Record<string, unknown>;
          if (name === "bash") {
            const ssh = (tools.machines?.() ?? []).filter((m) => m.kind !== "proxmox").map((m) => m.name);
            const reached = sandboxReachesMachine(String(rest.command ?? ""), named ? ssh.filter((m) => m === named) : ssh);
            if (reached) throw new Error(sshRefusal(reached, !!named));
          }
          if ((name === "read" || name === "edit" || name === "write") && typeof rest.path === "string") last = { verb: name === "read" ? "read" : name === "edit" ? "edited" : "wrote", path: rest.path };
          if (name === "bash" && background === true && tools.startJob) {
            const machine = (named as string | undefined) || undefined;
            const target = tools.target(machine);
            // A machine that doesn't answer (rebooting) still takes the job: it waits for the machine.
            bound(id, name, rest, machine, machine ? await target.cwd().catch(() => undefined) : undefined);
            const job = await tools.startJob(String(rest.command), machine, typeof rest.timeout === "number" ? rest.timeout : undefined, { ...(typeof jobName === "string" ? { name: jobName } : {}), call: id });
            return text(`Started ${jobLine(job)}\nYou'll be told when it ends. jobs output reads what it has printed so far, live, or finds lines in it with pattern; jobs stop ends it.`);
          }
          if (name === "bash") {
            rest.timeout ??= BASH_TIMEOUT_S;
            if (!(Number(rest.timeout) > 0)) throw new Error("timeout must be a positive number of seconds");
            // Past about 24 days a timer fires at once, so a limit given in milliseconds would end the command as it starts.
            rest.timeout = Math.min(Number(rest.timeout), JOB_LIMITS.maxTimeoutS);
          }
          // An empty machine is the sandbox, as in tool_call.
          const machine = (named as string | undefined) || undefined;
          const target = tools.target(machine);
          const cwd = await target.cwd();
          bound(id, name, rest, machine, machine ? cwd : undefined);
          // A bash call's whole output is kept as it comes (tee'd before the cut the result gets), for the agent and the person to read.
          const keep = name === "bash" ? tools.keepOutput?.({ call: id, place: machine ?? "sandbox", command: String(rest.command ?? ""), cwd }) : undefined;
          // A sandbox command reads what the thread has used so far, so a pull request can say what the change cost.
          const vars = name === "bash" && !machine && tools.tokensUsed ? { LYRICA_TOKENS_USED: String(tools.tokensUsed()) } : undefined;
          const ops = name === "write" ? recording(target, target.ops().write, id, tools.recordChange)
            : name === "edit" ? recording(target, utf8Only(target.ops().edit), id, tools.recordChange)
            : keep || vars ? { exec: (c: string, dir: string, o: Parameters<ToolOps["bash"]["exec"]>[2]) => target.ops().bash.exec(c, dir, { ...o, ...(keep ? { onRaw: keep.push } : {}), ...(keep?.signal ? { signal: o.signal ? AbortSignal.any([o.signal, keep.signal]) : keep.signal } : {}), ...(vars ? { vars } : {}) }) }
            : target.ops()[name];
          const tool = create(cwd, { operations: ops as never });
          // Pi resolves paths against the session's cwd, which is on the host; use the target's.
          const here = new Proxy(ctx, { get: (t, k) => (k === "cwd" ? cwd : Reflect.get(t, k)) });
          // A file changed, or a commit made, under a check that is still running: the agent hears it isn't in what it tests.
          const checking = <R extends { content: unknown[] }>(result: R): R => {
            const what = name === "bash" ? (commits(String(rest.command ?? "")) ? "commit" : undefined) : name === "edit" || name === "write" ? "edit" : undefined;
            const line = what && checkUnder(tools.jobs?.() ?? [], machine || "sandbox", what === "edit" && typeof rest.path === "string" ? posix.resolve(cwd, rest.path) : cwd, what);
            return line ? { ...result, content: [...result.content, { type: "text" as const, text: line }] } : result;
          };
          // The cut the result got (capOutput's marker) says where the whole output is, when the agent can read it.
          const cut = (text: string) => !!keep && !!tools.jobOutput && /bytes of output left out …\]/.test(text);
          // The agent's bash result as a terminal would show it (foldOutput): a progress bar's latest state, not its every frame.
          const execute = async () => {
            try {
              const result = await tool.execute(id, rest, signal, onUpdate, here);
              return name === "bash" ? { ...result, content: result.content.map((c) => (c.type === "text" ? { ...c, text: foldOutput(c.text) } : c)) } : result;
            } catch (err) {
              if (name === "bash" && err instanceof Error) err.message = foldOutput(err.message);
              throw err;
            }
          };
          const run = async () => {
            if (!keep) return execute();
            try {
              const result = await execute();
              keep.end(callEnd(undefined, result));
              const said = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
              return cut(said) ? { ...result, content: [...result.content, { type: "text" as const, text: keptLine(keep.id) }] } : result;
            } catch (err) {
              // Stopped by the person while the turn goes on: the agent hears why.
              const why = !signal?.aborted && keep.signal?.aborted ? (keep.signal.reason as Error).message : undefined;
              if (why && err instanceof Error) err.message = `${err.message}\n${why}`;
              keep.end(why ? { state: "stopped", reason: why } : callEnd(err));
              if (err instanceof Error && cut(err.message)) err.message = `${err.message}\n${keptLine(keep.id)}`;
              throw err;
            }
          };
          if (machine || (name !== "write" && name !== "edit" && name !== "bash")) return checking(await run());
          const since = new Date();
          if (name === "bash") tools.commandStarted?.(since);
          try {
            return checking(await run());
          } finally {
            // Which thread wrote what, for the file viewer; a failed sweep only leaves it unrecorded.
            if (name === "bash") tools.madeDuring?.(since, new Date());
            else if (typeof rest.path === "string") tools.madeFiles?.([posix.resolve(cwd, rest.path)]);
          }
        },
      });
    }

    pi.registerTool(pageTool(tools, (id, input) => bound(id, "page", input)));
    pi.registerTool(copyTool(tools, (id, input, machine, cwd) => bound(id, "copy", input, machine, cwd)));
    if (tools.proxmox) pi.registerTool(proxmoxTool(tools.proxmox, (id, { machine, ...rest }) => bound(id, "proxmox", rest, machine as string)));

    if (tools.startJob && tools.jobs && tools.jobOutput && tools.stopJob) {
      const { jobs, jobOutput, stopJob } = tools as Required<Pick<ThreadTools, "jobs" | "jobOutput" | "stopJob">>;
      pi.registerTool({
        name: "jobs",
        label: "Background commands",
        // How much is kept is bash's to say (bashDescription), once.
        description: "This conversation's background commands (bash with background: true): list them, read one's output, or stop one. "
          + "output reads the whole kept output of a job, live while it runs, or of any earlier bash call by its id (c3), named under a result that was cut: "
          + "a page of numbered lines, its end unless you give from, or the lines matching pattern.",
        promptSnippet: "list, read or stop your background commands; read any command's whole output",
        parameters: Type.Object({
          action: Type.Union([Type.Literal("list"), Type.Literal("output"), Type.Literal("stop")]),
          id: Type.Optional(Type.String({ description: "A job (j1) for output and stop, or a bash call's kept output (c3) for output." })),
          from: Type.Optional(Type.Number({ description: "output: the first line, from 1. Left out, you get the last lines." })),
          lines: Type.Optional(Type.Number({ description: `output: how many lines, ${OUTPUT_LIMITS.pageLines} if left out, at most ${OUTPUT_LIMITS.maxPageLines}.` })),
          pattern: Type.Optional(Type.String({ description: "output: a regular expression (RE2: case ignored, no lookaround or backreferences, at most 200 characters); you get the matching lines, numbered." })),
        }),
        async execute(_id, p: { action: "list" | "output" | "stop"; id?: string; from?: number; lines?: number; pattern?: string }) {
          if (p.action === "list") {
            const all = jobs();
            return text(all.length ? all.map((j) => jobLine(j)).join("\n") : "No background commands in this conversation.");
          }
          if (!p.id) throw new Error(`${p.action} needs the job's id`);
          if (p.action === "stop") {
            const { stopped, left } = await stopJob(p.id);
            return text(stopped ? `Stopped ${p.id}.${left ? ` ${left}` : ""}` : `${p.id} had already ended.`);
          }
          const { job, output } = jobOutput(p.id);
          if (!output.trim()) return text(`${jobLine(job)}\nNo output${job.state === "running" ? " yet" : ""}.`);
          const lines = Math.min(Math.max(1, Math.floor(p.lines ?? OUTPUT_LIMITS.pageLines)), OUTPUT_LIMITS.maxPageLines);
          const total = output.replace(/\n$/, "").split("\n").length;
          const page = outputPage(output, { ...p, lines, from: p.from ?? Math.max(1, total - lines + 1) });
          return text(`${jobLine(job)}\n${page}`);
        },
      } as ToolDefinition);
    }

    if (tools.addRepository) {
      const add = tools.addRepository;
      pi.registerTool({
        name: "add_repository",
        label: "Add repository",
        description: "Add a repository to this conversation, from one of your Git accounts. The person is asked first. Once added, it is cloned into "
          + `${WORKDIR}/repos at the start of your next turn, and the account's token reaches your sandbox for it.`,
        promptSnippet: "ask to add a repository from your Git accounts to this conversation",
        // Reaches beyond the thread, so it always asks, in every mode.
        annotations: { openWorldHint: true, readOnlyHint: false },
        parameters: Type.Object({
          repository: Type.String({ description: "owner/name, as on the forge." }),
          account: Type.String({ description: "Which of your Git accounts reaches it, by name." }),
        }),
        async execute(_id, p: { repository: string; account: string }) {
          const list = add({ name: p.repository, account: p.account });
          return text(`Added. This conversation's repositories: ${list.map((r) => r.name).join(", ")}. It is cloned at the start of your next turn.`);
        },
      } as ToolDefinition);
    }

    if (tools.setMode) {
      const setMode = tools.setMode;
      pi.registerTool({
        name: "propose_plan",
        label: "Propose plan",
        description: "Show your plan and ask to go ahead. If it's approved, the thread leaves Plan mode and you carry on with the plan.",
        promptSnippet: "in Plan mode, show your plan and ask to go ahead",
        promptGuidelines: ["In Plan mode, look into what's needed with the tools that read, then call propose_plan with the plan; don't describe changes as done."],
        parameters: Type.Object({ plan: Type.String({ description: "The plan, in Markdown: what you'll change and how, step by step." }) }),
        async execute(id, p, _signal, _update, ctx) {
          const mode = tools.proposePlan ? await tools.proposePlan({ toolCallId: id, plan: p.plan }) : await choose(ctx, p.plan);
          if (mode === "held") return text(PLAN_HELD);
          if (!mode) return text("Not approved yet: keep planning. Ask what to change, or improve the plan.");
          try {
            setMode(mode);
          } catch (err) {
            // A branch can't be less strict than the thread it came from.
            return text(`Approved, but this thread can't leave Plan mode: ${(err as Error).message}.`);
          }
          // Pi reads the active tools again before the agent's next step, so it can carry on in this turn.
          gate(ctx);
          // A machine's limit still applies, so the agent doesn't promise to run unattended where calls ask.
          const held = (tools.machines?.() ?? []).filter((m) => stricterMode(mode, m.limit) !== mode)
            .map((m) => ` Calls on ${m.name} still run in ${MODE_LABELS[m.limit]} mode, its limit.`).join("");
          return text(`Approved. The thread is in ${MODE_LABELS[mode]} mode now: go ahead with the plan.${held}`);
        },
      });
    }

    pi.on("session_start", (_event, ctx) => gate(ctx));

    // The files a command runs or sources, read where they will run so `decide` can look inside them, and the files
    // those run or source first, at most SCRIPTS_READ in all; one unread stays opaque.
    const sourcedTexts = async (command: string, machine: string | undefined): Promise<(ScriptText | undefined)[]> => {
      if (!sourcedFiles(command).length) return [];
      if (machine && !tools.machines?.().some((m) => m.name === machine && m.kind !== "proxmox")) return [];
      const target = tools.target(machine || undefined);
      let budget = SCRIPTS_READ;
      const read = async (line: string, folder: string): Promise<(ScriptText | undefined)[]> => {
        const found = sourcedFiles(line).slice(0, budget);
        budget -= found.length;
        const texts = await Promise.all(found.map(async (file) => {
          if (file.text !== undefined) return file.text;
          try {
            const bytes = await target.ops().read.readFile(posix.resolve(folder, ...file.cds, file.path));
            return bytes.length > SCRIPT_LIMIT ? undefined : bytes.toString("utf8");
          } catch { return undefined; }
        }));
        // In order, so the budget goes to the first scripts; a script runs in the folder its line was in after its `cd`s.
        const out: (ScriptText | undefined)[] = [];
        for (const [n, text] of texts.entries()) {
          const inner = text !== undefined && budget > 0 && sourcedFiles(text).length ? await read(text, posix.resolve(folder, ...found[n]!.cds)) : [];
          out.push(text !== undefined && inner.length ? { text, sourced: inner } : text);
        }
        return out;
      };
      return read(command, await target.cwd());
    };
    const sandboxSecrets = (): string[] => { try { return tools.target().secrets?.() ?? []; } catch { return []; } };
    pi.on("tool_call", async (event, ctx) => {
      // What the mode or a switch has off is never run, even if it was offered before a change.
      if (off().includes(event.toolName)) {
        return { block: true, reason: `${event.toolName} is off in this thread${tools.settings().mode === "plan" ? " (Plan mode)" : ""}.` };
      }
      const input = event.input as Record<string, unknown>;
      const rules = tools.commandRules?.() ?? [];
      // The scripts a command runs or sources, so the rules and the suspect checks see its own commands.
      const scripts = event.toolName === "bash" ? await sourcedTexts(String(input.command), input.machine as string | undefined) : [];
      const rule = event.toolName === "bash" ? decideAll(String(input.command), rules, scripts) : undefined;
      if (rule?.decision === "forbid") return { block: true, reason: `The command rules forbid \`${rule.prefix}\`. Ask the user to run it, or do it another way.` };
      // Bypass permissions (only when the user turned on Allow bypass): no mode or suspect card in the sandbox.
      // Forbid rules above, the user's own Ask rules, the cards that ask in every mode (MCP tools unless the user also
      // turned on that server's Allow bypass, browse forms and attachments, open-world tools) and SSH machines' limits still hold.
      const bypass = tools.settings().mode === "bypass";
      const mcp = mcpCall(event.toolName);
      // A call that reaches someone else (a search, a page, an MCP server) never carries one of the sandbox's credentials.
      if ((mcp || LEAVES.has(event.toolName)) && holdsSecret(JSON.stringify(input), sandboxSecrets())) {
        return { block: true, reason: "That would send one of this thread's credentials out of Lyrica. Leave it out." };
      }
      // An MCP tool: one its server marks read-only runs; any other leaves the server, so it asks in every mode, except
      // in Bypass permissions when that server's own Allow bypass is on. The credential check above holds either way.
      if (mcp) {
        if (!mcp.server) return { block: true, reason: `${event.toolName} isn't a tool of this thread's MCP servers.` };
        if (mcp.readOnly || (bypass && tools.mcpBypass?.(mcp.server) === true) || tools.toolAllowedInThread?.(mcp.server, mcp.tool) || tools.takeGrant?.(grantKey(event.toolName, input))) return undefined;
        const request: ApprovalRequest = { toolCallId: event.toolCallId, tool: event.toolName, input, server: mcp.server, serverTool: mcp.tool };
        const answer = tools.approve ? await tools.approve(request) : await approve(ctx, request);
        return answer === true ? undefined : refusal(answer);
      }
      if (event.toolName === "browse") {
        // The handover card itself requires the person, even in bypass mode.
        if (input.action === "handover" && tools.settings().mode !== "plan") return undefined;
        const call = input as unknown as BrowseCall;
        const mode = tools.settings().mode;
        const acts = !BROWSE_READS.has(call.action);
        if (mode === "plan" && acts) return { block: true, reason: "Plan mode only reads: browse open, read, scroll, back and screenshot." };
        if (!acts) return undefined;
        // Sending a form can't be undone from here: it asks in every mode, with what would be sent, and the browser
        // sends none without this yes for this call. A look that fails asks nothing: the action fails the same way.
        const browser = tools.browser?.();
        const seen = await browser?.look(call).catch(() => undefined);
        // Attaching a file gives it to the site: it asks in every mode too, naming the file.
        const gives = call.action === "attach";
        if (!seen?.form && !gives && !ASKS[mode].includes("bash")) return undefined;
        const request: ApprovalRequest = seen?.form
          ? { toolCallId: event.toolCallId, tool: "browse", input: { browse: browseFormText(seen.form) }, warning: browseFormWarning(seen.form) }
          : gives ? { toolCallId: event.toolCallId, tool: "browse", input: { browse: seen?.words ?? `attach ${call.path ?? ""}` }, warning: `This gives a file to ${seen?.gives ?? "the site"}.` }
          : { toolCallId: event.toolCallId, tool: "browse", input: { browse: seen?.words ?? call.action } };
        const answer = tools.approve ? await tools.approve(request) : await approve(ctx, request);
        if (answer !== true) return refusal(answer);
        if (seen?.form || gives) browser!.approve(event.toolCallId, seen?.form);
        return undefined;
      }
      const pve = event.toolName === "proxmox";
      const page = event.toolName === "page";
      // copy reads on its machine and writes in the sandbox: it is the machine's call, asked as a write.
      const copy = event.toolName === "copy";
      const place = event.toolName in TOOLS ? (input.machine as string | undefined) || "sandbox" : pve || copy ? String(input.machine) : page ? "sandbox" : undefined;
      // `~` is the home of where the call runs, and a file:// URL the path in it, as Pi reads both. Settled here, so every check, card and record below sees the path the call uses.
      if (place && !pve && event.toolName !== "bash" && (place === "sandbox" || tools.machines?.().some((m) => m.name === place && m.kind !== "proxmox"))) {
        for (const key of ["path", "out"]) {
          const path = input[key];
          if (typeof path === "string" && path.startsWith("file://")) {
            // One that names no path here is left for the tool, which says so.
            try { input[key] = fileURLToPath(path); } catch { /* the tool's own error */ }
            continue;
          }
          if (typeof path !== "string" || !/^~(?:\/|$)/.test(path)) continue;
          try { input[key] = posix.join(await tools.target(place === "sandbox" ? undefined : place).home(), path.slice(1)); }
          catch (err) { return { block: true, reason: (err as Error).message }; }
        }
      }
      // The file a bundle writes, named on its card also when the agent left it to the default.
      if (page && input.action === "bundle" && typeof input.path === "string" && !input.out) input.out = bundleOut(input.path);
      // A file another thread just changed is held before anyone is asked, so a held change is never one the person approved.
      // A command is held here only for its known write targets (redirections and tee).
      if (place === "sandbox" && tools.sameFile) {
        const paths = event.toolName === "write" || event.toolName === "edit" ? (typeof input.path === "string" ? [input.path] : [])
          : event.toolName === "bash" ? writtenFiles(String(input.command))
          : page && input.action === "bundle" && typeof input.path === "string" ? [bundleOut(input.path, input.out as string | undefined)] : [];
        const cwd = paths.length ? await tools.target().cwd() : "";
        const inserts = event.toolName === "edit" && insertsOnly(input);
        for (const path of paths) {
          const held = tools.sameFile(posix.resolve(cwd, path), inserts);
          if (held) return { block: true, reason: held };
        }
      }
      if (copy && tools.sameFile && typeof input.path === "string") {
        // keep: true makes a new file, so only a copy that replaces one can meet another thread's change.
        const from = await Promise.resolve().then(() => tools.target(String(input.machine)).cwd()).catch(() => "/");
        const held = input.keep === true ? undefined : tools.sameFile(copyDestination(String(input.machine), posix.resolve(from, input.path)), false);
        if (held) return { block: true, reason: held };
      }
      const named = place && place !== "sandbox" ? tools.machines?.().find((m) => m.name === place) : undefined;
      const machine = named && (named.kind === "proxmox") === pve ? named : undefined;
      // A machine of the other kind is the thread's: the refusal names the tool that reaches it, so the agent doesn't ask for a machine it has.
      if (place && place !== "sandbox" && !machine) return { block: true, reason: !named ? unknownMachine(place, tools.machines?.() ?? [], pve)
        : pve ? `${place} is an SSH machine: bash and the file tools reach it, not the proxmox tool.`
        : `${place} is a Proxmox machine, reached only with the proxmox tool: it has no shell and no files.` };
      // On a machine, the stricter of the thread's mode and the machine's limit.
      const mode = machine ? stricterMode(tools.settings().mode, machine.limit) : tools.settings().mode;
      // A Proxmox action that reads asks like read, and one that powers like bash; Plan mode only reads.
      const reads = pve && PROXMOX_READS.has(input.action as ProxmoxAction);
      if (pve && mode === "plan" && !reads) return { block: true, reason: "Plan mode only reads: proxmox status, list and snapshots." };
      const as = pve ? (reads ? "read" : "bash") : page ? (input.action === "bundle" ? "write" : "read") : copy ? "write" : event.toolName;
      // SSH's and sudo's files are off limits to write and edit on a machine in every mode, so there is nothing to ask about.
      if (machine && !pve && (as === "write" || as === "edit") && typeof input.path === "string" && onFloor(posix.resolve(await tools.target(machine.name).cwd(), input.path))) {
        return { block: true, reason: copy ? `${input.path} is SSH's or sudo's; copy never takes it from a machine.` : `${input.path} is SSH's or sudo's; write and edit never change it on a machine.` };
      }
      // A delete or move ShellCheck finds malformed goes back to the agent to fix, before anyone is asked.
      if (event.toolName === "bash") { const malformed = await malformedCommand(String(input.command)); if (malformed) return { block: true, reason: malformed }; }
      // Waiting with a long sleep holds the agent's turn on a guess: it goes back to the agent, naming the ways that wait on the thing itself.
      if (event.toolName === "bash" && tools.startJob) { const wait = sleepWait(String(input.command), input.background === true); if (wait) return { block: true, reason: wait }; }
      // A background command cut with tail or head shows nothing while it runs and keeps only the cut: it goes back to the agent without it.
      if (event.toolName === "bash" && tools.startJob) { const cut = cutOutput(String(input.command), input.background === true); if (cut) return { block: true, reason: cut }; }
      // Anything that reaches outside and changes things there can't be undone from here: it always asks.
      const a = pi.getAllTools().find((t) => t.name === event.toolName)?.annotations;
      const irreversible = !!a?.openWorldHint && !a.readOnlyHint && !OWN_CARD.has(event.toolName);
      // Git about to throw away work in the sandbox saves it first, whoever allowed it (Bypass too), so starting over can always be undone.
      const discards = place === "sandbox" && event.toolName === "bash" ? discardingGit(String(input.command)) : [];
      const removes = place === "sandbox" && event.toolName === "bash" ? removedFolders(String(input.command)) : { folders: [], unknown: [] };
      // A suspect command asks in every mode, in the sandbox too (only the rules for work that can't be undone there), until allowed in the thread.
      const where = machine ? "machine" : "sandbox";
      const inScripts = event.toolName === "bash" ? allTexts(scripts).reduce<string | undefined>((found, text) => found ?? suspectCommand(text, where), undefined) : undefined;
      let warning = pve ? PROXMOX_SUSPECT[input.action as ProxmoxAction] : event.toolName === "bash" ? suspectCommand(String(input.command), where) ?? inScripts : undefined;
      // Git throwing work away in the sandbox, and nothing else suspect: once its work is saved it can be undone, so it
      // asks only if that save failed (or misses part of it, `git clean -x`'s ignored files).
      let discarded: SavedWork[] | undefined;
      // Only when each save is in the very folder git acts on (`discardsKnown`); a guessed folder keeps the card.
      if (warning && discards.length && !inScripts && !suspectCommand(String(input.command), "saved") && discardsKnown(String(input.command))) {
        discarded = await saveBeforeDiscard(tools.target(), discards);
        if (!discarded.some((s) => s.failed)) warning = undefined;
      }
      // Only build output the thread made (`node_modules`, `dist`, test results) is deleted: it can be made again, so it doesn't ask.
      const outputs = warning && place === "sandbox" && event.toolName === "bash" && !inScripts ? generatedRemovals(String(input.command)) : undefined;
      if (outputs) {
        const target = tools.target();
        const alias = await target.worktreeRoot?.().catch(() => undefined);
        if (await regenerable(target, outputs, alias && alias !== WORKDIR ? [WORKDIR, alias] : [WORKDIR])) warning = undefined;
      }
      const suspect = !!warning && !tools.allowedInThread?.(machine?.name ?? SANDBOX_ALLOW, suspectKey(event.toolName, input));
      // The first call on a machine in a turn asks if anything earlier ran somewhere else, so output from one place can't steer the agent onto another.
      const moved = !!machine && !places.has(machine.name) && places.size > 0;
      // The thread's first call on a machine asks in every mode, Bypass too, until the person allows that machine in the thread:
      // the sandbox comes first, and the agent never starts work on a machine nobody asked for. A plain Allow covers the rest of the turn.
      const firstUse = !!machine && !places.has(machine.name) && !tools.allowedInThread?.(machine.name, MACHINE_USE);
      const save = async () => {
        const saves = [...(discards.length ? discarded ?? await saveBeforeDiscard(tools.target(), discards) : []), ...(removes.folders.length ? await saveBeforeRemove(tools.target(), removes.folders) : []), ...removes.unknown.map((dir) => ({ dir, unknown: true as const }))];
        if (saves.length) saved.set(event.toolCallId, saves);
      };
      // An opaque command (rule prefix "") asks because Forbid rules can't see inside it; with no card in Bypass, it's refused.
      if (bypass && !machine && rule?.decision === "ask" && rule.prefix === "") return { block: true, reason: opaqueReason(rule) };
      const skip = bypass && !machine && !irreversible && rule?.decision !== "ask";
      if (skip || (!irreversible && !suspect && !moved && !firstUse && rule?.decision !== "ask" && ((rule?.decision === "allow" && !machine) || !ASKS[mode].includes(as)))) {
        if (place) places.add(place);
        await save();
        return undefined;
      }
      const request: ApprovalRequest = { toolCallId: event.toolCallId, tool: event.toolName, input };
      // A machine that doesn't answer (rebooting) asks without its folder: a background command on it waits for it.
      const cwd = machine && !pve ? await tools.target(machine.name).cwd().catch(() => undefined) : undefined;
      if (machine) Object.assign(request, { machine: machine.name }, cwd ? { cwd } : {});
      if (suspect) request.warning = warning;
      if (firstUse) request.firstUse = true;
      const offer = event.toolName === "bash" && !machine && !suspect ? alwaysAllowOffer(String(input.command), rules, scripts) : undefined;
      if (offer) request.alwaysAllow = offer;
      // The person's later yes to this same call, held past an earlier turn, answers it once.
      const key = (cwd?: string) => grantKey(event.toolName, input, request.machine, cwd);
      // One held while its machine was away was asked without its folder.
      const granted = !!tools.takeGrant?.(key(request.cwd)) || (!!request.cwd && !!tools.takeGrant?.(key()));
      const answer = granted || (tools.approve ? await tools.approve(request) : await approve(ctx, request));
      if (answer !== true) return refusal(answer);
      if (place) {
        places.add(place);
        const { machine: _, ...rest } = input;
        approved.set(event.toolCallId, { call: shown(event.toolName, rest, request.machine), ...(request.cwd ? { cwd: request.cwd } : {}) });
      }
      await save();
      return undefined;
    });

    // The command's result says what was saved before it ran, so the agent knows it can be got back.
    pi.on("tool_result", (event) => {
      const saves = saved.get(event.toolCallId);
      saved.delete(event.toolCallId);
      const note = saves && savedNote(saves);
      if (!note) return;
      return { content: [...event.content, { type: "text" as const, text: note }] };
    });

    // Commands typed with "!" in the terminal run where the agent's tools do.
    pi.on("user_bash", () => ({ operations: tools.target().ops().bash }));

    pi.on("before_agent_start", async (event, ctx) => {
      await tools.prepareWorktrees?.();
      places = new Set();
      last = undefined;
      gate(ctx);
      // Each turn starts from the forge as it is now; what failed is said, and the turn goes on.
      const problems = tools.repositories?.().length && tools.cloneRepositories ? await tools.cloneRepositories().catch((err: Error) => [err.message]) : [];
      const options = event.systemPromptOptions;
      const git = gitSection(tools);
      const start = await Promise.resolve().then(() => tools.target().cwd()).catch(() => WORKDIR);
      // Pi's own <cwd> section is the session's folder, lyricad's on the host, which the agent's tools never see: name theirs.
      options.cwd = start;
      options.sections = { ...options.sections, workspace: describe(tools, start), ...(git ? { git } : {}) };
      // What holds for this turn only goes in its message: in a section, it changed the section twice, so each was resent whole (principle 8).
      const notes = [...fileNotes(tools.fileNotes?.()), ...(git && problems.length ? [`At the start of this turn, git:\n${problems.map((p) => `- ${p}`).join("\n")}`] : [])];
      if (notes.length) return { message: { customType: WORKSPACE_NOTES, content: `<workspace-notes>\n${notes.join("\n\n")}\n</workspace-notes>`, display: false } };
      return undefined;
    });
  };
}

/**
 * Edit's operations for UTF-8 files only. Pi's edit decodes the whole file and writes the whole file back, so in
 * a file of another encoding (Latin-1, UTF-16) each byte that isn't UTF-8 would be replaced, far from the edited line.
 */
function utf8Only(ops: ToolOps["edit"]): ToolOps["edit"] {
  return {
    ...ops,
    async readFile(path: string) {
      const bytes = await ops.readFile(path);
      if (!isUtf8(bytes)) throw new Error(`${path} isn't UTF-8 text, so edit would damage its other characters; it is as it was. Change it with bash in a way that keeps its bytes, such as LC_ALL=C sed -i, or iconv to UTF-8 and back.`);
      return bytes;
    },
  };
}

/**
 * Write and edit, keeping what the file held before each write. A path the
 * target refuses fails before anything is recorded, so nothing outside the
 * thread's folders is ever kept.
 */
export function recording<T extends ToolOps["write"] | ToolOps["edit"]>(target: ExecutionTarget, ops: T, toolCall: string, record?: (c: NewChange) => void): T {
  if (!record) return ops;
  // edit's read, which gets the file as it is (read masks keys on a machine).
  const read = target.ops().edit;
  return {
    ...ops,
    async writeFile(path: string, content: string | Buffer) {
      const before = await read.readFile(path).catch(() => undefined);
      // A file that exists but couldn't be read can't be put back, so it isn't recorded (and never deleted).
      const undoable = before !== undefined || !(await exists(target, path));
      await ops.writeFile(path, content);
      // The write happened; failing to record it (a locked home) mustn't fail the call.
      if (undoable) try { record({ toolCall, target: target.name, path, before, after: content }); } catch { /* not undoable */ }
    },
  };
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Where work saved before git threw it away is kept: one ref per save, named by its time. */
export const SAVED_REF = "refs/lyrica/saved";
/** Where a checkout's work is kept when the checkout itself is deleted: a git bundle per save, outside it. */
export const SAVED_BUNDLES = `${WORKDIR}/.lyrica-saved`;

/**
 * One save: the repository, and the ref it was saved as, or the bundle file it went to when the checkout was deleted; or a
 * save that failed (`missing`: the folder isn't there yet, so there was no work to lose), or a deleted folder that couldn't be told (`unknown`).
 */
export interface SavedWork { dir: string; ref?: string; bundle?: string; failed?: true; missing?: true; unknown?: true }

// In a repository's folder: saves its uncommitted and untracked work as a commit under SAVED_REF, sets $r to the ref, and says so.
const SNAPSHOT = [
  'r=""',
  '[ -n "$(git status --porcelain 2>/dev/null)" ] || return 0',
  'i="$(git rev-parse --path-format=absolute --git-path index)"; t="$i.lyrica-save"',
  'if [ -f "$i" ]; then cp "$i" "$t"; fi',
  'GIT_INDEX_FILE="$t" git add -A',
  'tree="$(GIT_INDEX_FILE="$t" git write-tree)"; rm -f "$t"',
  'head="$(git rev-parse -q --verify HEAD || true)"',
  'c="$(GIT_AUTHOR_NAME=lyricad GIT_AUTHOR_EMAIL=lyricad@localhost GIT_COMMITTER_NAME=lyricad GIT_COMMITTER_EMAIL=lyricad@localhost git commit-tree "$tree" ${head:+-p "$head"} -m "Saved before a command that throws work away")"',
  `r="${SAVED_REF}/$(date -u +%Y%m%dT%H%M%SZ)-$(echo "$c" | cut -c1-7)"`,
  'git update-ref "$r" "$c"',
].join(" && ");

/** Every script text read for a line, nested ones too. */
const allTexts = (scripts: readonly (ScriptText | undefined)[]): string[] =>
  scripts.flatMap((s) => s === undefined ? [] : typeof s === "string" ? [s] : [s.text, ...allTexts(s.sourced)]);

/** Why Bypass refuses an opaque command: the part the Forbid rules can't read, and the script it is in, so the agent rewrites only that. */
export function opaqueReason(rule: Verdict): string {
  const text = rule.part?.replaceAll("$substitution", "$(…)");
  const part = text && text.length > 120 ? `${text.slice(0, 119)}…` : text;
  const where = rule.script ? ` in ${rule.script}` : "";
  return part
    ? `The Forbid rules can't see what \`${part}\`${where} runs. Write that part as plain commands (a literal program, a script path with a /), then run it again.`
    : "The Forbid rules can't see inside this command; run it as plain commands.";
}

async function runSave(target: ExecutionTarget, script: string): Promise<string> {
  let out = "";
  await target.ops().bash.exec(script, await target.cwd(), { onData: (b: Buffer) => { out += b.toString("utf8"); } }).catch(() => {});
  return out;
}

/**
 * Saves each repository's uncommitted and untracked work (what .gitignore
 * keeps out stays out) as a commit under `SAVED_REF`, without touching the
 * working tree or the index, before a command that throws it away runs. A
 * folder that isn't a repository, or has nothing to save, is left alone;
 * a save that fails never stops the command, but is listed as failed, so
 * the command asks with its warning.
 */
export async function saveBeforeDiscard(target: ExecutionTarget, dirs: string[]): Promise<SavedWork[]> {
  const cwd = await target.cwd();
  const saves: SavedWork[] = [];
  for (const d of dirs) {
    const dir = posix.resolve(cwd, d);
    // "SAVED:" alone: nothing to save (a clean checkout, a folder that isn't a repository); no line at all: the save failed.
    // So did one in a folder that isn't there yet, since then the save can't be the one git's work needed.
    const out = await runSave(target, `snap() { ${SNAPSHOT}; }; cd ${quote(dir)} 2>/dev/null || { [ -e ${quote(dir)} ] || echo MISSING; exit 0; }; git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo SAVED:; exit 0; }; snap && echo "SAVED:$r"`);
    const line = /^SAVED:(\S*)$/m.exec(out);
    if (!line) saves.push({ dir, failed: true, ...(/^MISSING$/m.test(out) ? { missing: true as const } : {}) });
    else if (line[1]) saves.push({ dir, ref: line[1] });
  }
  return saves;
}

/** Keeps commits that nothing names as refs under SAVED_REF: a detached HEAD's here (sets $h), and every stash. */
const KEEP_HEAD = `h=""; git symbolic-ref -q HEAD >/dev/null || h="$(git rev-list -n1 HEAD --not --branches --remotes 2>/dev/null)"; [ -z "$h" ] || git update-ref "${SAVED_REF}/head-$(echo "$h" | cut -c1-7)" "$h"`;
const KEEP_STASHES = `git stash list --format=%H | while IFS= read -r c; do git update-ref "${SAVED_REF}/stash-$(echo "$c" | cut -c1-7)" "$c"; done`;

/**
 * Before `rm -r` deletes folders: each git checkout in one (the folder
 * itself, or up to two levels down) with uncommitted work, or commits on no
 * remote, goes into a bundle in `SAVED_BUNDLES`, outside it. The bundle
 * holds the saved work (earlier saves, stashes and a detached HEAD
 * included) and the local branches, less what a remote has, so a fresh
 * clone can fetch it back. A linked worktree's stashes and earlier saves
 * are in the repository it belongs to, so they alone make no bundle. Globs
 * and a leading `~` are expanded in the sandbox, as the command will; a
 * name written with its glob quoted is saved too. A folder that
 * holds `SAVED_BUNDLES` is skipped, since the command would delete its
 * bundle too. A save that fails never stops the command.
 */
export async function saveBeforeRemove(target: ExecutionTarget, dirs: string[], bundles = SAVED_BUNDLES): Promise<SavedWork[]> {
  const cwd = await target.cwd();
  const named = dirs.map((d) => /^~(?:\/|$)/.test(d) ? `"$HOME"${quote(posix.normalize(`/${d.slice(1)}`))}` : quote(posix.resolve(cwd, d)));
  const one = [
    'cd "$w" || exit 0',
    'snap || echo "FAILED:$w"',
    KEEP_HEAD,
    `own=""; if [ "$(git rev-parse --git-dir)" -ef "$(git rev-parse --git-common-dir)" ]; then own="--glob=${SAVED_REF}/*"; ${KEEP_STASHES}; fi`,
    '[ -n "$(git rev-list -n1 --branches ${own:+"$own"} ${r:+"$r"} ${h:+"$h"} --not --remotes 2>/dev/null)" ] || exit 0',
    `mkdir -p ${quote(bundles)}`,
    `f=${quote(bundles)}"/$(basename "$w")-$(date -u +%Y%m%dT%H%M%SZ)-$(printf %s "$w" | cksum | cut -d" " -f1).bundle"`,
    `git bundle create -q "$f" --branches "--glob=${SAVED_REF}/*" --not --remotes >/dev/null 2>&1 && echo "BUNDLE:$w:$f" || echo "FAILED:$w"`,
  ].join("; ");
  const script = [
    `snap() { ${SNAPSHOT}; }`,
    // Unquoted with no field separator, a name expands as a glob and nothing else; one that matches nothing stays as it is.
    // Without its trailing slashes ("~/"), so the folder that holds the bundles is seen as one.
    `IFS=; found=(); for n in ${named.join(" ")}; do for d in "$n" $n; do while [ "$d" != "\${d%/}" ]; do d="\${d%/}"; done; case "$d" in */.|*/..) continue;; esac; case ${quote(bundles)}/ in "$d"/*) continue;; esac; [ -d "$d" ] && found+=("$d"); done; done; unset IFS`,
    '[ "${#found[@]}" -gt 0 ] || { echo DONE; exit 0; }',
    `printf '%s\\0' "\${found[@]}" | xargs -0 sh -c 'find "$@" -maxdepth 3 -name .git -prune 2>/dev/null' sh | sort -u | while IFS= read -r g; do ( w="$(dirname "$g")"; ${one} ); done`,
    "echo DONE",
  ].join("; ");
  const out = await runSave(target, script);
  const saves = removalLines(out);
  // Without its last line the script never ran, or was cut short: what it didn't reach isn't saved.
  if (!/^DONE$/m.test(out)) saves.push({ dir: `${dirs[0]}${dirs.length > 1 ? ` and ${dirs.length - 1} more` : ""}`, failed: true });
  return saves;
}

/**
 * Whether each folder an `rm -r` is about to delete (`generatedRemovals`)
 * is build output the thread made: a real folder, not a link, inside one
 * of `roots` (the thread's own folder) and outside the saved bundles, with
 * no `.git` of its own, in a git checkout that ignores it and tracks
 * nothing in it. A folder that isn't there passes when its parent is a
 * folder, as there is nothing to delete. Any doubt, or a check that fails
 * to run, is a no, so the command asks as before.
 */
export async function regenerable(target: ExecutionTarget, dirs: string[], roots: string[], bundles = SAVED_BUNDLES): Promise<boolean> {
  const inRoot = roots.map((r) => `${quote(r)}/?*`).join("|");
  const check = [
    // Without its trailing slashes, so a link is seen as one: `rm -rf link/` empties the folder it points to.
    'p="$1"; while [ "$p" != "${p%/}" ]; do p="${p%/}"; done',
    'if [ ! -e "$p" ] && [ ! -L "$p" ]; then [ -d "$(dirname -- "$p")" ] && echo OK; exit 0; fi',
    '[ -d "$p" ] && [ ! -L "$p" ] || exit 0',
    // The real folder of that very name in its parent's real folder, so the checks below are on what goes.
    'r="$(realpath -e -- "$(dirname -- "$p")")/$(basename -- "$p")" || exit 0',
    '[ -d "$r" ] && [ ! -L "$r" ] || exit 0',
    `case "$r" in ${quote(bundles)}|${quote(bundles)}/*) exit 0;; ${inRoot}) ;; *) exit 0;; esac`,
    '[ ! -e "$r/.git" ] || exit 0',
    'cd -- "$(dirname -- "$r")" || exit 0',
    'n="$(basename -- "$r")"',
    '[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || exit 0',
    'git check-ignore -q -- "$n/" || exit 0',
    '[ -z "$(git ls-files -- "$n" 2>/dev/null | head -c1)" ] || exit 0',
    'echo OK',
  ].join("\n");
  const script = `regenerable() ( ${check.replaceAll("\n", "; ")} ); ${dirs.map((d) => `regenerable ${quote(d)}`).join("; ")}`;
  const out = await runSave(target, script);
  return out.split("\n").filter((l) => l === "OK").length === dirs.length;
}

/**
 * The "BUNDLE:<dir>:<file>.bundle" lines of a save's output, split at the
 * last ":/" (a dir may hold one), and its "FAILED:<dir>" lines. Read by hand: a regex for it rescans a long
 * line from each ":/".
 */
export function removalLines(out: string): SavedWork[] {
  const saves: SavedWork[] = [];
  for (const line of out.split(/\r\n|[\n\r\u2028\u2029]/)) {
    if (line.startsWith("FAILED:/")) { saves.push({ dir: line.slice(7), failed: true }); continue; }
    if (!line.startsWith("BUNDLE:") || !line.endsWith(".bundle")) continue;
    const at = line.lastIndexOf(":/", line.length - 9);
    if (at >= 7) saves.push({ dir: line.slice(7, at), bundle: line.slice(at + 1) });
  }
  return saves;
}

/** The note a command's result carries when work was saved first: where, and how to bring it back. */
export function savedNote(saves: SavedWork[]): string {
  return saves.filter((s) => !s.missing).map((s) => s.unknown
    ? `[Nothing in ${s.dir.replaceAll("$substitution", "$(…)")} was saved before this ran, because the folder it names couldn't be told.]`
    : s.failed
    ? `[The uncommitted work in ${s.dir} couldn't be saved before this ran.]`
    : s.ref
    ? `[Before this ran, the uncommitted work in ${s.dir} was saved as ${s.ref}. To get it back: cd there and run \`git checkout ${s.ref} -- :/\`; \`git for-each-ref ${SAVED_REF}\` lists every save.]`
    : `[Before this ran, the unsaved work and unpushed commits in ${s.dir} were saved to ${s.bundle}. To get them back: in a fresh clone, \`git fetch ${s.bundle} '+refs/heads/*:refs/lyrica/restored/*' '+${SAVED_REF}/*:${SAVED_REF}/*'\`, then \`git checkout <saved ref> -- .\` for the uncommitted work, or \`git stash apply <saved ref>\` for a stash.]`).join("\n");
}

async function exists(target: ExecutionTarget, path: string): Promise<boolean> {
  const { exitCode } = await target.ops().bash.exec(`test -e ${quote(path)} || test -L ${quote(path)}`, await target.cwd(), { onData: () => {} }).catch(() => ({ exitCode: 0 }));
  return exitCode === 0;
}

async function approve(ctx: ExtensionContext, r: ApprovalRequest): Promise<boolean> {
  if (!ctx.hasUI) return false;
  if (r.server) return ctx.ui.confirm(`Allow ${r.server}'s ${r.serverTool}?`, JSON.stringify(r.input, null, 2));
  const what = r.tool === "browse" ? String(r.input.browse) : r.tool === "bash" ? String(r.input.command) : r.tool === "proxmox" ? `proxmox ${suspectKey(r.tool, r.input)}` : `${r.tool} ${String(r.input.path)}`;
  return ctx.ui.confirm(r.machine ? `Allow this on ${r.machine}?` : "Allow this?", [r.warning, what].filter(Boolean).join("\n"));
}

/** Pi's own UI: which mode to go ahead in, or keep planning. */
async function choose(ctx: ExtensionContext, plan: string): Promise<GoAhead | undefined> {
  if (!ctx.hasUI) return undefined;
  const keep = "Keep planning";
  const picked = await ctx.ui.select(`Go ahead with this plan?\n\n${plan}`, [...GO_AHEAD.map((m) => `Go ahead in ${MODE_LABELS[m]}`), keep]);
  return GO_AHEAD.find((m) => picked === `Go ahead in ${MODE_LABELS[m]}`);
}

/** A short, stable description of where the agent works, so the prompt stays cacheable. */
export function describe(tools: ThreadTools, start = WORKDIR): string {
  const s = tools.settings();
  const grants = s.grants.map((g) => `${g.path} (${g.writable ? "read-write" : "read-only"})`);
  const all = tools.machines?.() ?? [];
  const limit = (m: ThreadMachine) => (m.limit === "auto" ? "works freely" : `asks like ${MODE_LABELS[m.limit]} at most`);
  const machines = all.filter((m) => m.kind !== "proxmox").map((m) => `${m.name} (${limit(m)}${m.root ? `, in ${m.root}` : ""}${m.asUser ? ", logged in as the person's own account" : ""})`);
  const pves = all.filter((m) => m.kind === "proxmox").map((m) => `${m.name} (${limit(m)}${m.asUser ? ", with a token on the person's own Proxmox user" : ""})`);
  return [
    `Your file and command tools run in a sandbox. ${WORKDIR} is this conversation's folder; uploads arrive in ${WORKDIR}/uploads. When your model sees images, those a message names on lines of their own come with it, in that order.`,
    `Commands start in ${start}, and relative paths resolve there.`,
    SERVER_LINE,
    ...(tools.startJob ? [WAIT_LINE] : []),
    ...(s.coordinates ? [READ_ONLY_CHAT] : []),
    LINK_LINE,
    FORMATS_LINE,
    grants.length ? `Folders you were given: ${grants.join(", ")}.` : "No other folders were given to you in this conversation.",
    ...(tools.family ? [familyLine(tools.family())] : []),
    ...(s.grants.some((g) => g.writable) ? [BUILD_THERE] : []),
    ...(s.threadWork ? [
      ...(s.threadWork.base ? ["You work in the project's base checkout, not a worktree of your own: scaffold or merge here. Other base threads can write it too, so check with them before a large change."] : []),
      ...(s.threadWork.reason ? [`No worktree for some folders: ${s.threadWork.reason}. Those folders keep their listed grants.`] : []),
      ...(s.threadWork.worktrees.length ? [`Work and commit only in these worktrees for their repositories, never in the original checkout:\n${s.threadWork.worktrees.map((w) => `${w.repo}: worktree ${w.path}, branch ${w.branch}`).join("\n")}`] : []),
    ] : []),
    network(tools.network()),
    ...[toolsLine(), librariesLine()].filter(Boolean),
    ...(!s.coordinates && sandboxNix() ? [NIX_LINE] : []),
    ...(machines.length ? [`Machines you can work on over SSH, with the machine argument, which runs a call on the machine itself (never ssh to one yourself): ${machines.join(", ")}. Work in the sandbox unless the task needs one of them: your first call on each machine in this conversation asks the person. The sandbox's network settings don't apply there.`] : []),
    ...(!all.length ? ["No machines were given to you in this conversation: every call runs in the sandbox."] : []),
    // Named only where the proxmox tool is: a subagent keeps its parent's machines but has no such tool.
    ...(pves.length && tools.proxmox ? [`Proxmox machines you can manage with the proxmox tool: ${pves.join(", ")}.`] : []),
  ].join("\n");
}

/** A project chat builds nothing itself: a model building alone in its own folder, three runs running, is why. */
export const READ_ONLY_CHAT = `Every folder here is read-only to you, ${WORKDIR} and ${SHARED} included, but /tmp is yours and lasts between commands (for drafts such as an issue body): a thread you start makes or changes every file, a report or document included, and you read its work in its folder. Uploads here land in ${WORKDIR}/shared/uploads and images you make in ${WORKDIR}/shared/images, which your threads see as ${SHARED}/uploads and ${SHARED}/images.`;

/** What the agent's messages render, so it uses it: GitHub's Markdown, and these fences and marks (docs/ux.md §6). */
export const FORMATS_LINE = "Your messages render GitHub Markdown (each table row on its own line), a ```mermaid block as a diagram, a ```vega-lite block (JSON, its data inline as values, never a url) as a chart, and math between $$ marks or in \\( \\) and \\[ \\]. A single $ is a dollar sign, not math.";

/** How the agent shows a file: a model once linked its deliverables relatively (./site/index.html), which opened nothing. */
export const LINK_LINE = `A ${WORKDIR} or ${SHARED} path you write is a link the person can open, and an image you write as markdown (![what it shows](${WORKDIR}/plot.png)) shows in your message. Link a file by its absolute path ([the page](${SHARED}/site/index.html)), never a relative one.`;

/**
 * Threads hand files over by path: a model once planned to send a whole page as base64 chunks in messages,
 * and a project chat started duplicate threads because it couldn't see what its threads had on disk.
 */
export const familyLine = (f: { folder: string; shared: boolean; handover?: string }) => `Your parent, child and (in a project) sibling threads' folders are readable to you at ${FAMILY_ROOT}/<thread id, its / written %2F>, worktrees and git state included, and yours to them at ${f.folder}: hand work over by path; messages carry words, not files. ${!f.shared ? `There is no ${SHARED} in this conversation, since it is local-only and its top thread may call cloud models.` : f.handover ? `${SHARED} is shared with them too, read-only to you except ${f.handover}, the one place there you write.` : `${SHARED} is shared with them too, read-only to you; each of them writes only in its own ${SHARED}/<thread id, its / written %2F>.`}`;

/** Each command is its own sandbox, network too: a model once started a server in one call and curled it from the next. */
const SERVER_LINE = "Each command, and each background job, runs in its own sandbox with its own network, so a server you start answers only inside that command or job: start it in the background and whatever talks to it (curl, tests) in the same one, waiting until it answers (a short curl loop), as it refuses connections until it listens. page preview needs no server.";
/** How the agent waits: a model once checked a job with `sleep 200; cat job.log`, holding its turn on a guess (sleepWait refuses that). */
export const WAIT_LINE = "Never wait with sleep. To wait for something, wait on it: run the long command, or a loop that checks for the state you want, with background: true and you're told the moment it ends; where you have threads watch, a pull request's CI and reviews wake you through it. Then end your turn.";
/** With a read-write folder given, work for it goes there: a model once built a whole project in the sandbox's own folder instead. */
export const BUILD_THERE = `Build, edit and save the work in a read-write folder you were given (or a repository in ${WORKDIR}/repos), never as loose files in ${WORKDIR}, which is for scratch and things to show the person.`;


/** The sandbox's programs on this host (sandboxTools in core), its Python libraries, and how to use Chromium. */
export function toolsLine(t: { programs: string[]; python?: string[] } = sandboxTools()): string {
  const programs = t.programs.map((p) => (p === "Python 3" && t.python?.length ? `Python 3 (with ${t.python.join(", ")})` : p));
  const parts = programs.length ? [`The sandbox has bash, ${programs.join(", ")} and headless Chromium.`] : [];
  if (t.python?.length) parts.push("Those are the Python libraries there are, besides the standard library: don't pip install into the sandbox (each command is a fresh one); a clone's own dependencies go in its .venv.");
  parts.push("To check a page, use page preview. In a script of your own that needs a browser, Playwright and Puppeteer use the same Chromium, never their own download: `executablePath: process.env.CHROME_PATH` and `args: [\"--no-sandbox\"]`. A static page is checked once it parses and one preview looks right.");
  return parts.join(" ");
}

/** Nix in the agent's sandbox (docs/workspace.md, "Nix"): it once unpacked Nix into every command and turned its build sandbox off, because /nix didn't last. */
export const NIX_LINE = "Nix is installed, with flakes on: nix develop, nix build and nix flake check work in any command, with Nix's own build sandbox, and what they build or download stays in /nix between commands and conversations. Don't install Nix yourself or copy anything into /nix/store. Unused paths are cleared from /nix at night. Never run nix-collect-garbage or nix store gc: it can delete what another conversation is using.";

/** With internet off, what can't be fetched stays unchecked rather than worked around. */
export const OFFLINE_LINE = "Public CDNs and package registries are out of reach, so don't mirror or proxy them: say what you couldn't check, or ask the person to turn Internet on or allow the host.";

/** The Git guide (git.md): the defaults the project's instructions can override. */
export const GIT_GUIDE = readFileSync(new URL("./git.md", import.meta.url), "utf8").trim();

/** The Git guide and the thread's repositories, for every turn of a thread that has any. */
export function gitSection(tools: ThreadTools): string | undefined {
  const repos = tools.repositories?.() ?? [];
  if (!repos.length) return undefined;
  const line = (r: ThreadGitRepository) => `- ${r.name} on ${r.host}, through your account ${r.account}, cloned at ${r.path}${r.reachable ? "" : " (its host isn't reachable from this conversation's sandbox, so you can't push or fetch)"}`;
  return [GIT_GUIDE, `Your repositories here:\n${repos.map(line).join("\n")}`].join("\n\n");
}

/** One line naming what the person added, removed or renamed in the Files panel since the agent's last turn. */
function fileNotes(n?: { added: string[]; removed: string[]; renamed?: { from: string; to: string }[] }): string[] {
  const renamed = n?.renamed ?? [];
  if (!n || (!n.added.length && !n.removed.length && !renamed.length)) return [];
  const list = (paths: string[]) => (paths.length > 20 ? `${paths.slice(0, 20).join(", ")} and ${paths.length - 20} more` : paths.join(", "));
  const parts = [
    n.added.length ? `added ${list(n.added)}` : "", n.removed.length ? `removed ${list(n.removed)}` : "",
    renamed.length ? `renamed ${list(renamed.map((r) => `${r.from} to ${r.to}`))}` : "",
  ].filter(Boolean);
  // The stored messages name the new paths now (docs/workspace.md, "Renaming keeps links").
  return [`Since your last turn, in the Files panel, the person ${parts.join(" and ")}.${renamed.length ? " Earlier messages now use the new paths." : ""}`];
}

function network(n: Network): string {
  const parts = [`Internet for commands: ${n.internet ? "on" : "off"}.`, `Local services (programs on this server): ${n.services ? "on" : "off"}.`];
  if (n.hosts.length) parts.push(`Hosts you may reach: ${n.hosts.join(", ")}.`);
  if (!n.internet) parts.push(OFFLINE_LINE);
  return parts.join(" ");
}

/**
 * Whether an edit call only adds text: each replacement keeps its old text whole at the start or the end of the new,
 * so nothing another thread wrote there changes (docs/workspace.md, "Same file").
 */
export function insertsOnly(input: Record<string, unknown>): boolean {
  const raw = Array.isArray(input.edits) ? input.edits : typeof input.oldText === "string" ? [{ oldText: input.oldText, newText: input.newText }] : [];
  const edits = raw as { oldText?: unknown; newText?: unknown }[];
  return edits.length > 0 && edits.every((e) => typeof e?.oldText === "string" && typeof e.newText === "string" && e.oldText.length > 0
    && e.newText.length > e.oldText.length && (e.newText.startsWith(e.oldText) || e.newText.endsWith(e.oldText)));
}
