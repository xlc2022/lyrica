import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  isJsonRpcNotification, isJsonRpcRequest, isJsonRpcResponse, McpClient, McpConnectionClosedError, McpHttpError, parseJsonRpcMessage, StreamableHttpTransport,
  toLlmContent, type ContentBlock, type ImageContent, type JsonRpcId, type JsonRpcMessage, type McpTransport, type TextContent,
} from "@earendil-works/pi-mcp";
import { flattenRootCombinators } from "../tool-schema.ts";
import { sniffImage } from "./ops.ts";

// MCP servers the agent reaches (DESIGN.md, "MCP servers"), through Pi's own
// client: remote ones over streamable HTTP, and local ones, a program started
// in the thread's sandbox and spoken to on its pipes (docs/workspace.md, "MCP servers").
// Lyrica writes no protocol code; this file holds the two transports every
// connection uses, so what reaches Pi is already kept small and nothing a
// server says is written to disk.

/** A server's result text above this is cut in the middle before Pi sees it, so Pi never saves the rest to a temporary file. */
export const MCP_RESULT_BYTES = 16 * 1024;

/** How the last connection to a server went: it answered, it refused the token, or it couldn't be reached. */
export type McpStateKind = "online" | "rejected" | "unreachable";

/** A server that didn't answer as one should, with the state it leaves the server in. */
export class McpServerProblem extends Error {
  constructor(readonly state: Exclude<McpStateKind, "online">, message: string) { super(message); this.name = "McpServerProblem"; }
}

/** Where a local server runs, as the facts line and the thread drawer say it: the thread's own sandbox. */
export const LOCAL_HOST = "this machine";

/** A server's address as kept: http or https, no credentials in it. A general server's token goes only over https. */
export function mcpUrl(raw: string, pool?: "general" | "private", token?: string): string {
  let url: URL;
  try { url = new URL(String(raw ?? "").trim()); } catch { throw new Error("the URL looks like https://mcp.example.com/mcp"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("a remote MCP server's URL starts with https:// or http://; a local one is given as a command instead");
  if (url.username || url.password) throw new Error("put the token in the Token field, not in the URL");
  if (pool === "general" && token && url.protocol !== "https:") throw new Error("a general server's token is sent only over https");
  url.hash = "";
  return url.toString();
}

/** The host (and port) of a server's URL, as resolveHost and the facts line want it. */
export const mcpHost = (url: string): string => new URL(url).host;

/** Where a server is, for its facts line: its URL's host, or "this machine" for a local one. */
export const mcpPlace = (m: { url: string; command: string[] }): string => (m.command.length ? LOCAL_HOST : mcpHost(m.url));

/**
 * A command line as a shell would split it: words separated by blanks, with
 * single quotes, double quotes and a backslash keeping blanks and quotes in a
 * word. Nothing is expanded: no variables, no globs, no `$(…)`.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && i + 1 < line.length && '"\\'.includes(line[i + 1]!)) word = (word ?? "") + line[++i];
      else word = (word ?? "") + c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else if (/\s/.test(c)) {
      if (word !== undefined) { words.push(word); word = undefined; }
    } else {
      word = (word ?? "") + c;
    }
  }
  if (quote) throw new Error(`a ${quote} quote isn't closed`);
  if (word !== undefined) words.push(word);
  return words;
}

/** A local server's command as kept: the program (a name on the sandbox's PATH, or an absolute path) and its arguments, from one line. */
export function mcpCommand(raw: string): string[] {
  const line = String(raw ?? "").trim();
  if (/[\0-\x1f\x7f]/.test(line)) throw new Error("a command is one line");
  const argv = shellWords(line);
  if (!argv.length) throw new Error("the command is the program and its arguments, like ebay-mcp-server");
  if (!/^[A-Za-z0-9_.+/@:-]+$/.test(argv[0]!) || argv[0]!.startsWith("-")) throw new Error("the program is a name on the sandbox's PATH, or an absolute path");
  if (argv.length > 64 || argv.some((a) => a.length > 1024)) throw new Error("that's too long for a command");
  return argv;
}

/** A command as one line again, for the drawer: a word with a blank or a quote in it is quoted. */
export const mcpCommandLine = (argv: string[]): string => argv.map((a) => (/[\s'"\\]/.test(a) || !a ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(" ");

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A local server's environment as kept, from `KEY=value` lines (blank lines
 * and `#` comments skipped): at most 64 variables, each value one line of
 * at most 4096 characters, taken as written (no `${VAR}` or `!command`
 * expansion, which Pi would do in an `mcp.json`).
 */
export function mcpEnv(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq).trim();
    if (!ENV_NAME.test(name)) throw new Error(`"${name.slice(0, 40)}" isn't a variable name: KEY=value, one per line`);
    if (eq < 0) throw new Error(`${name} needs a value: ${name}=…`);
    const value = t.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    if (value.length > 4096 || /[\0-\x1f\x7f]/.test(value)) throw new Error(`${name}'s value is too long, or isn't one line`);
    env[name] = value;
  }
  if (Object.keys(env).length > 64) throw new Error("that's too many variables");
  return env;
}

/** A kept environment, checked again before it is saved or started. */
export function checkMcpEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(name) || typeof value !== "string" || value.length > 4096 || /[\0-\x1f\x7f]/.test(value)) throw new Error(`${String(name).slice(0, 40)} isn't KEY=value`);
    out[name] = value;
  }
  if (Object.keys(out).length > 64) throw new Error("that's too many variables");
  return out;
}

/** A server's name: letters, digits, '_' and '-', as Pi names its tools `mcp__<name>__<tool>`. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,40}$/;

/** Pi's namespace for a server: names that differ only in '-' and '_' are one server to it. */
export const mcpNamespace = (name: string): string => `mcp__${name.replace(/-/g, "_")}`;

const headers = (token?: string): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

/** Fetch that never follows a redirect, so the token goes only to the URL the user gave. */
const noRedirects = (f: typeof fetch = fetch) => (input: string | URL, init?: RequestInit) => f(input, { ...init, redirect: "error" });

/** Why a connection failed, as the state it leaves the server in. */
export function mcpFailure(err: unknown): Exclude<McpStateKind, "online"> {
  return err instanceof McpHttpError && (err.status === 401 || err.status === 403) ? "rejected" : "unreachable";
}

/**
 * What a failed tool call says about the server: a refused token (401), or
 * nothing in front answering (no connection, 502 to 504). Any other status is
 * the server's answer to that one call, so it says nothing of the server.
 */
function callFailure(err: unknown): Exclude<McpStateKind, "online"> | undefined {
  if (!(err instanceof McpHttpError) || (err.status >= 502 && err.status <= 504)) return "unreachable";
  return err.status === 401 ? "rejected" : undefined;
}

export interface McpTransportOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  /** How each connection attempt, tool list and tool call went, for the server's state in Settings. */
  state?: (kind: McpStateKind) => void;
  /** The server's call budget, when it has one. */
  budget?: McpBudget;
}

/**
 * A server's call budget (docs/workspace.md, "MCP servers"): asked before each
 * `tools/call`. `refused` says why the call may not go now, or nothing;
 * `record` counts one that went.
 */
export interface McpBudget {
  refused(): string | undefined;
  record(): void;
}

/**
 * Streamable HTTP to one server, with what Lyrica keeps: the token as a
 * bearer header (never expanded the way Pi expands `${VAR}` or `!command` in
 * mcp.json), no redirects, the server's log messages dropped (Pi would append
 * them to mcp.log), resources and prompts not offered (out of scope; Pi saves
 * binary resources to temporary files), and each tool result cut to
 * MCP_RESULT_BYTES with binary resources left out, so Pi never writes the
 * full text to a temporary file.
 */
export function mcpTransport(o: McpTransportOptions): McpTransport {
  return kept(new StreamableHttpTransport({ url: o.url, headers: headers(o.token), fetch: noRedirects(o.fetch) }), o.state, mcpFailure, callFailure, o.budget);
}

/** A local server's process, as `Sandbox.start` hands it back: its three pipes. */
export type McpProcess = ChildProcess & { stdin: Writable; stdout: Readable; stderr: Readable };

export interface McpStdioTransportOptions {
  /** Starts the server's program, in the thread's sandbox: `Workspace.startMcpServer`. */
  start: () => Promise<McpProcess>;
  /** How each start went, for the server's state in Settings: online on each answer, unreachable when it doesn't start or has stopped. */
  state?: (kind: McpStateKind) => void;
  /** The server's call budget, when it has one. */
  budget?: McpBudget;
}

/**
 * A local server, started in the thread's sandbox and spoken to on its
 * pipes, with the same filters as the HTTP transport. Its stderr is held in
 * memory, the last STDERR_BYTES, only to say why it didn't answer; nothing
 * of it reaches disk or the model.
 */
export function mcpStdioTransport(o: McpStdioTransportOptions): McpTransport {
  return kept(new ProcessTransport(o.start), o.state, () => "unreachable", () => "unreachable", o.budget);
}

/**
 * The transport's filters: log notifications dropped, resources and prompts
 * not offered, tool schemas flattened as every provider takes them
 * (tool-schema.ts), results cut, the state each answer and failure leaves
 * the server in recorded, and a tool call past the server's budget answered here, as the tool's own error, without
 * reaching the server.
 */
function kept(inner: McpTransport, state: ((kind: McpStateKind) => void) | undefined, failure: (err: unknown) => Exclude<McpStateKind, "online">, ofCall: typeof callFailure, budget?: McpBudget): McpTransport {
  const o = { state };
  // Requests on their way, by the client's integer id. A server may send an id back as text, which Pi takes for the same one.
  const own = (id: JsonRpcId): JsonRpcId => (typeof id === "string" && /^\d+$/.test(id) ? Number(id) : id);
  const calls = new Set<JsonRpcId>();
  const inits = new Set<JsonRpcId>();
  const lists = new Set<JsonRpcId>();
  const listeners = new Set<(m: JsonRpcMessage) => void>();
  const keep = (m: JsonRpcMessage): JsonRpcMessage | undefined => {
    if (isJsonRpcNotification(m) && m.method === "notifications/message") return undefined;
    if (!isJsonRpcResponse(m)) return m;
    const id = own(m.id);
    if (!("result" in m)) {
      // A refused `initialize` may only mean another version of MCP; any other error is still the server answering.
      inits.delete(id);
      if ([calls, lists].map((sent) => sent.delete(id)).includes(true)) o.state?.("online");
      return m;
    }
    if (inits.delete(id)) {
      o.state?.("online");
      const result = m.result as { capabilities?: Record<string, unknown> };
      const { resources: _r, prompts: _p, ...capabilities } = result.capabilities ?? {};
      return { ...m, result: { ...result, capabilities } };
    }
    const list = lists.delete(id), call = calls.delete(id);
    if (list || call) o.state?.("online");
    return list ? { ...m, result: flatTools(m.result) } : call ? { ...m, result: keepResult(m.result) } : m;
  };
  return {
    async start() {
      try {
        await inner.start();
      } catch (err) {
        o.state?.(failure(err));
        throw err;
      }
    },
    // MCP 2026-07-28 sends headers with a request, and cancels one by its signal.
    sendsHeaders: inner.sendsHeaders,
    async send(m, options) {
      if (isJsonRpcRequest(m)) {
        if (m.method === "tools/call") {
          const why = budget?.refused();
          if (why) {
            const answer: JsonRpcMessage = { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: why }], isError: true } };
            queueMicrotask(() => { for (const l of listeners) l(answer); });
            return;
          }
          budget?.record();
          calls.add(m.id);
        }
        // A server of MCP 2026-07-28 says what it offers in `server/discover` instead.
        if (m.method === "initialize" || m.method === "server/discover") inits.add(m.id);
        if (m.method === "tools/list") lists.add(m.id);
      }
      try {
        await inner.send(m, options);
      } catch (err) {
        if (isJsonRpcRequest(m)) {
          const call = m.method === "tools/call";
          // A call the user stopped, or that ran past its time, was cut off here.
          const kind = !call ? failure(err) : options?.signal?.aborted ? undefined : ofCall(err);
          if (kind) o.state?.(kind);
        }
        throw err;
      }
    },
    close: () => inner.close(),
    onMessage: (listener) => {
      listeners.add(listener);
      const off = inner.onMessage((m) => { const out = keep(m); if (out) listener(out); });
      return () => { listeners.delete(listener); off(); };
    },
    onError: (listener) => inner.onError(listener),
    onClose: (listener) => inner.onClose(listener),
    setProtocolVersion: (v) => inner.setProtocolVersion?.(v),
  };
}

/** How much of a local server's stderr is held, in memory, for the line that says why it didn't answer. */
const STDERR_BYTES = 4096;
/** A line of a local server's stdout longer than this isn't a message it may send. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** How long a local server gets to exit after its stdin closes, then after SIGTERM. */
const CLOSE_GRACE_MS = 500;
const CLOSE_TIMEOUT_MS = 2000;

/**
 * Newline-delimited JSON-RPC on a process's pipes, the process started by
 * `start` (Pi's own stdio transport starts the program itself, as lyricad's
 * user with lyricad's environment, which is why this one exists). Closing
 * ends stdin, then SIGTERM, then SIGKILL, as the protocol says.
 */
class ProcessTransport implements McpTransport {
  private child: McpProcess | undefined;
  private closed = false;
  private closeEmitted = false;
  private gone = false;
  private pending = Buffer.alloc(0);
  private errTail = "";
  private readonly messageListeners = new Set<(m: JsonRpcMessage) => void>();
  private readonly errorListeners = new Set<(e: Error) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly startProcess: () => Promise<McpProcess>) {}

  /** The last of what the program wrote to stderr: its own words on why it stopped. */
  stderr(): string { return this.errTail; }

  /** Whether the program exited by itself, not because this transport closed it. */
  exited(): boolean { return this.gone; }

  async start(): Promise<void> {
    if (this.child) throw new Error("MCP process transport already started");
    if (this.closed) throw new McpConnectionClosedError();
    const child = await this.startProcess();
    // Closed while it started, when there was no process to end yet.
    if (this.closed as boolean) { child.on("error", () => {}); child.kill("SIGKILL"); throw new McpConnectionClosedError(); }
    this.child = child;
    child.stdout.on("data", (d: Buffer) => this.read(d));
    child.stderr.on("data", (d: Buffer) => { this.errTail = (this.errTail + d.toString("utf8")).slice(-STDERR_BYTES); });
    child.stdin.on("error", () => {}); // the program may exit without reading
    child.on("error", (err) => this.emitError(err));
    child.on("close", () => { this.child = undefined; if (!this.closed) this.gone = true; this.emitClose(); });
  }

  async send(m: JsonRpcMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (this.closed || !stdin?.writable) throw new McpConnectionClosedError();
    await new Promise<void>((resolve, reject) => stdin.write(`${JSON.stringify(m)}\n`, (err) => (err ? reject(err) : resolve())));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (!child) { this.emitClose(); return; }
    await new Promise<void>((resolve) => {
      const timers = [setTimeout(() => child.kill("SIGTERM"), CLOSE_GRACE_MS), setTimeout(() => child.kill("SIGKILL"), CLOSE_GRACE_MS + CLOSE_TIMEOUT_MS)];
      child.once("close", () => { for (const t of timers) clearTimeout(t); resolve(); });
      child.stdin.end();
    });
  }

  onMessage(listener: (m: JsonRpcMessage) => void): () => void { this.messageListeners.add(listener); return () => this.messageListeners.delete(listener); }
  onError(listener: (e: Error) => void): () => void { this.errorListeners.add(listener); return () => this.errorListeners.delete(listener); }
  onClose(listener: () => void): () => void { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener); }
  setProtocolVersion(): void {}

  private read(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    for (let nl = this.pending.indexOf(0x0a); nl >= 0; nl = this.pending.indexOf(0x0a)) {
      const line = this.pending.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      this.pending = this.pending.subarray(nl + 1);
      if (!line.trim()) continue;
      try { this.emitMessage(parseJsonRpcMessage(JSON.parse(line))); } catch (err) { this.emitError(err as Error); }
    }
    if (this.pending.length > MAX_LINE_BYTES) {
      this.pending = Buffer.alloc(0);
      this.emitError(new Error(`the server wrote a line over ${MAX_LINE_BYTES} bytes`));
    }
  }

  private emitMessage(m: JsonRpcMessage): void { for (const l of this.messageListeners) l(m); }
  private emitError(e: Error): void { for (const l of this.errorListeners) l(e); }
  private emitClose(): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    for (const l of this.closeListeners) l();
  }
}

/** A `tools/list` result with each input schema flattened, what that loses said in the tool's description. */
function flatTools(result: unknown): unknown {
  const r = result as { tools?: { description?: string; inputSchema?: Record<string, unknown> }[] } | undefined;
  if (!Array.isArray(r?.tools)) return result;
  return {
    ...r, tools: r.tools.map((t) => {
      if (!t?.inputSchema || typeof t.inputSchema !== "object") return t;
      const { schema, note } = flattenRootCombinators(t.inputSchema);
      return note ? { ...t, description: [note, t.description].filter(Boolean).join("\n\n"), inputSchema: schema } : t;
    }),
  };
}

type Shown = TextContent | ImageContent;

/**
 * One block as the model gets it: a picture of a type every provider takes
 * (PNG, JPEG, GIF or WebP, by its bytes, whatever the server calls it), or
 * text. An SVG is its source, and so is a file sent as bytes whose type is
 * text; other binary data is named.
 */
function shown(b: ContentBlock): Shown {
  const text = (t: string): Shown => ({ type: "text", text: t });
  if (b?.type === "image") return picture(b.data, b.mimeType) ?? text(`[An image${b.mimeType ? ` (${b.mimeType})` : ""}, not shown]`);
  if (b?.type === "resource" && b.resource && "blob" in b.resource) {
    const { blob, mimeType, uri } = b.resource;
    return (mimeType?.startsWith("image/") ? picture(blob, mimeType) : textOf(blob, mimeType)) ?? text(`[A binary resource, ${uri ?? "unnamed"}, not shown]`);
  }
  if (b?.type === "resource_link") return text(`[Resource ${b.uri} "${b.title ?? b.name}"${b.mimeType ? ` (${b.mimeType})` : ""}${b.description ? `: ${b.description}` : ""}]`);
  // A block without what its type says it holds.
  if (!b || (b.type === "text" && typeof b.text !== "string") || (b.type === "resource" && !(b.resource && "text" in b.resource))) return text("[An answer that isn't valid MCP, not shown]");
  return toLlmContent({ content: [b] })[0]!;
}

/** Base64 data of a text type as its text, or undefined when the type isn't one or the bytes aren't UTF-8. */
function textOf(blob: string, mimeType: string | undefined): Shown | undefined {
  const type = String(mimeType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!type.startsWith("text/") && !/^application\/(?:[\w.-]+\+)?(?:json|xml|yaml|x-yaml|toml|javascript|sql)$/.test(type)) return undefined;
  try {
    return { type: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(String(blob), "base64")) };
  } catch {
    return undefined;
  }
}

/** Base64 image data as the model gets it, an SVG's source, or undefined for any other type. */
function picture(data: string, mimeType: string): Shown | undefined {
  const type = sniffImage(Buffer.from(String(data).slice(0, 64), "base64"));
  if (type) return { type: "image", data, mimeType: type };
  return String(mimeType).startsWith("image/svg+xml") ? { type: "text", text: Buffer.from(String(data), "base64").toString("utf8") } : undefined;
}

/**
 * A tool result as it may reach Pi: each block a picture or text (`shown`),
 * and text over MCP_RESULT_BYTES cut in the middle, saying how much was cut.
 */
export function keepResult(result: unknown): unknown {
  const r = result as { content?: ContentBlock[]; structuredContent?: unknown } | undefined;
  if (!r || (r.content !== undefined && !Array.isArray(r.content))) return result;
  const content = (r.content ?? []).map(shown);
  if (!content.length && r.structuredContent !== undefined) content.push({ type: "text", text: JSON.stringify(r.structuredContent) });
  const all = Buffer.from(content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n"));
  if (all.length <= MCP_RESULT_BYTES) return { ...r, content };
  const half = Math.floor((MCP_RESULT_BYTES - 200) / 2);
  const text = `${all.subarray(0, half).toString()}\n…${all.length - 2 * half} bytes cut…\n${all.subarray(all.length - half).toString()}`;
  return { ...r, content: [{ type: "text", text }, ...content.filter((b) => b.type === "image")] };
}

/**
 * The line of a program's stderr that says why it stopped, cut to 300
 * characters: the last that names an error (`Error: …`, `TypeError: …`,
 * `Error [ERR_…]: …`), from the error's name on (a bare `Error: ` left
 * off), else the last that isn't a stack frame or Node's version footer. A Node program that throws ends
 * its stderr with stack frames, so its last line alone says nothing.
 * Plain string search, no regex: the text is the program's.
 */
export function whyItStopped(stderr: string): string | undefined {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("at ") && !l.startsWith("Node.js v"));
  for (const whole of lines.toReversed()) {
    const at = errorName(whole);
    if (at < 0) continue;
    const line = whole.slice(at);
    return (line.startsWith("Error: ") ? line.slice(7) : line).slice(0, 300);
  }
  return lines.at(-1)?.slice(0, 300);
}

/** Where `<Name>Error: ` or `<Name>Error [CODE]: ` starts in a line, or -1. */
function errorName(line: string): number {
  let close = -2; // the next "]", found once and reused, so the search stays linear
  for (let i = line.indexOf("Error"); i >= 0; i = line.indexOf("Error", i + 5)) {
    let end = i + 5;
    if (line[end] === " " && line[end + 1] === "[") {
      if (close !== -1 && close < end) close = line.indexOf("]", end + 2);
      if (close > end) end = close + 1;
    }
    if (line[end] !== ":" || line[end + 1] !== " ") continue;
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$.]/.test(line.charAt(start - 1))) start--;
    return start;
  }
  return -1;
}

/** What a check found: the server answered `initialize` and `tools/list`. */
export interface McpProbe {
  tools: number;
  /** The first line of the server's instructions, or its title: the line Pi lists the server with. */
  description: string | null;
}

/**
 * Checks a remote server before it is saved: an MCP `initialize` and
 * `tools/list`, which must answer within 15 seconds. Throws McpServerProblem.
 */
export function probeMcp(url: string, token?: string, f?: typeof fetch): Promise<McpProbe> {
  return probe(new StreamableHttpTransport({ url, headers: headers(token), fetch: noRedirects(f), openGetStream: false }), mcpHost(url));
}

/** Checks a local server before it is saved: started by `start` (in a sandbox), it must answer `initialize` and `tools/list` within 15 seconds (`timeoutMs`, shorter in tests). Throws McpServerProblem. */
export function probeMcpCommand(start: () => Promise<McpProcess>, timeoutMs = 15_000): Promise<McpProbe> {
  const transport = new ProcessTransport(start);
  return probe(transport, LOCAL_HOST, () => ({ stderr: transport.stderr(), exited: transport.exited() }), timeoutMs);
}

async function probe(transport: McpTransport, place: string, local?: () => { stderr: string; exited: boolean }, timeoutMs = 15_000): Promise<McpProbe> {
  const client = new McpClient({ name: "lyrica", version: "1", requestTimeoutMs: timeoutMs });
  try {
    const init = await client.connect(transport);
    const tools = await client.listTools({ timeoutMs });
    const line = (init.instructions ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? init.serverInfo?.title ?? null;
    return { tools: tools.length, description: line ? line.slice(0, 200) : null };
  } catch (err) {
    const state = mcpFailure(err);
    // A local server's own words say more than "closed" does: a missing key, a program not found. Only one that exited
    // stopped; one still running (a timeout) keeps the error, its words beside it.
    const { stderr = "", exited = false } = local?.() ?? {};
    const said = whyItStopped(stderr);
    throw new McpServerProblem(state, state === "rejected" ? `${place} rejected the token`
      : said && exited ? `the program stopped: ${said}`
      : `${place === LOCAL_HOST ? "the program" : place} didn't answer as an MCP server: ${(err as Error).message}${said ? ` (it said: ${said})` : ""}`);
  } finally {
    await client.close().catch(() => {});
  }
}
