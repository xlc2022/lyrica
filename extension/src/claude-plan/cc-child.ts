// What every Claude Code subprocess the bridge spawns shares: its environment,
// the context-file excludes, the effort mapping and how its failures read.

import type { EffortLevel, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createRequire } from "node:module";
import type { ClaudePlanDirs } from "@lyrica/core";

export type { ClaudePlanDirs };

// Applied to every Claude Code subprocess the bridge spawns — provider and compact
// summary. One place, so a guard is added once rather than twice, and so a missing
// one is visible.
//
// - ENABLE_CLAUDEAI_MCP_SERVERS=0: keep the user's claude.ai-connected MCP servers
//   out of a pi session, which serves its own tools.
// - DISABLE_AUTO_COMPACT=1: pi owns compaction; CC compacting its own copy would
//   diverge from pi's history, which is the source of truth for every rebuild.
// - CLAUDE_CODE_ELEGANT_MEADOW=0: stop CC (2.1.308+) logging every API request
//   into its session file (`api-request`, `api-request-shape`, `api-request-blob`
//   records). CC never reads them back to build a request; they only make the
//   file about a third larger.
// - CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1: no update checks, MCP registry or
//   telemetry. Set here, not on pi's process.env, so it doesn't leak into every
//   command pi runs.
// - CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS=1: a resumed session that ends at
//   a tool result (after a terminating tool, or a discarded parked query) reads to CC
//   as an interrupted turn, and behind a server flag CC inserts a "Continue from where
//   you left off." user message ahead of pi's prompt. pi supplies every prompt, so
//   every turn counts as too old to resume.
// - CLAUDE_CODE_SILENT_TURN_REMINDER=0: on Opus 5.5, Fable 5.1, Mythos 5.1 and
//   Sonnet 5.5, CC adds "The user hasn't heard from you in a while..." after 5
//   assistant messages with no visible text. pi decides what the model is told; the
//   message is not in pi's history and the user never sees it.
// - CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH=16384: CC cuts MCP tool descriptions
//   mid-sentence at 4096 chars (16384 for tools loaded through tool search), so long
//   pi tools lost their tail; pi's own providers send them whole. 16384 is CC's own
//   larger limit and still stops a runaway description.
// - CLAUDE_CODE_DISABLE_ATTACHMENTS=1: CC adds nothing of its own to a message. pi
//   sends each message as it should arrive, images included; messages sent mid-turn
//   still get through.
export const CC_CHILD_ENV = {
	ENABLE_CLAUDEAI_MCP_SERVERS: "0",
	DISABLE_AUTO_COMPACT: "1",
	CLAUDE_CODE_ELEGANT_MEADOW: "0",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
	CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
	CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
	CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
} as const;

// What a Claude Code child may inherit from lyricad: the program search path, the locale,
// and how to reach the internet. Nothing else: no ANTHROPIC_* key, base URL or token,
// no Bedrock or Vertex switch, and none of lyricad's own settings.
const INHERITED = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];

/**
 * Environment for every Claude Code subprocess of one user: the inherited allowlist above,
 * that user's folders (CLAUDE_CONFIG_DIR, and HOME and TMPDIR inside it), then `extra`,
 * then CC_CHILD_ENV last so its guards always hold. Claude Code signs in only with what
 * `claude auth login` left in CLAUDE_CONFIG_DIR.
 */
export function ccChildEnv(dirs: Pick<ClaudePlanDirs, "config" | "tmp">, extra: Record<string, string> = {}, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of INHERITED) if (parent[name] !== undefined) env[name] = parent[name];
	return { ...env, CLAUDE_CONFIG_DIR: dirs.config, HOME: dirs.config, TMPDIR: dirs.tmp, ...extra, ...CC_CHILD_ENV };
}

// Pi owns context files on the provider path, so Claude Code must not load its
// own on top: otherwise project CLAUDE.md/AGENTS.md files arrive twice, and
// ~/.claude/CLAUDE.md — a user persona written for a harness that is not the
// one running — arrives at all, stamped "These instructions OVERRIDE any default
// behavior" and outranking Pi's own AGENTS.md.
//
// Excludes rather than settingSources: the source gate that suppresses CLAUDE.md
// is the same one that reads settings.json, where Bedrock/Vertex users keep
// `env` and `apiKeyHelper`. Patterns are matched with picomatch against absolute
// paths; the filename globs cover user, ancestor, project and .claude/ copies,
// while rules need their own. Managed/policy memory is not excludable by design.
export const CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
let bundledExecutable: string | null | undefined;

// The SDK's bundled Claude Code binary, found once. Without
// pathToClaudeCodeExecutable the SDK looks it up on every query(), and on Linux
// that lookup calls process.report.getReport() to tell musl from glibc, which
// blocks pi's event loop for seconds (#287). Mirrors the SDK's lookup (vJ() in
// sdk.mjs 0.3.321), resolved from the SDK's own location so nested installs
// (pnpm) work. Platform packages declare their libc, so normally only one Linux
// variant is installed and the libc check runs only when both are. Undefined
// when none is found: the SDK then reports its own error.
export function bundledClaudeExecutable(): string | undefined {
	if (bundledExecutable === undefined) {
		const sdkRequire = createRequire(createRequire(import.meta.url).resolve(SDK_PACKAGE));
		const { platform, arch } = process;
		const packages = platform === "android" ? [`${SDK_PACKAGE}-linux-${arch}-android`]
			: platform === "linux" ? [`${SDK_PACKAGE}-linux-${arch}`, `${SDK_PACKAGE}-linux-${arch}-musl`]
			: [`${SDK_PACKAGE}-${platform}-${arch}`];
		const found = packages.flatMap((name) => {
			try { return [sdkRequire.resolve(`${name}/claude${platform === "win32" ? ".exe" : ""}`)]; } catch { return []; }
		});
		const musl = found.length > 1 && (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime === undefined;
		bundledExecutable = found[musl ? 1 : 0] ?? null;
	}
	return bundledExecutable ?? undefined;
}

/**
 * The one Claude Code program: the operator's (LYRICA_CLAUDE_CODE) when set,
 * else the Agent SDK's own copy. Neither: an error that says so, never
 * whatever `claude` is on the PATH.
 */
export function claudeCodeProgram(executable?: string): string {
	const program = executable || bundledClaudeExecutable();
	if (!program) throw new Error(`Claude Code isn't installed on this server: the Agent SDK's copy for ${process.platform}-${process.arch} is missing and LYRICA_CLAUDE_CODE isn't set.`);
	return program;
}

// Pi reasoning levels → CC SDK effort levels
export const REASONING_TO_EFFORT: Record<string, EffortLevel> = {
	minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max", max: "max",
};

/** Failure text for an SDK result, or undefined when it succeeded. CC reports API failures
 *  (429 capacity, overload, prompt-too-long) with `is_error` on an otherwise success-shaped
 *  result; the dedicated error subtypes carry `errors` instead. */
export function resultErrorText(message: SDKMessage): string | undefined {
	const result = message as SDKMessage & { subtype?: string; is_error?: boolean; result?: string; errors?: unknown; error?: unknown };
	if (result.subtype === "success") return result.is_error ? result.result || "Claude Code reported an error" : undefined;
	if (Array.isArray(result.errors) && result.errors.length) return result.errors.map(String).join("\n");
	if (typeof result.error === "string") return result.error;
	return `Claude Code failed: ${result.subtype ?? "unknown result"}`;
}

export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (err && typeof err === "object") {
		const obj = err as Record<string, unknown>;
		if (typeof obj.message === "string") return obj.message;
		if (typeof obj.error === "string") return obj.error;
		try { return JSON.stringify(err); } catch {}
	}
	return String(err);
}
