import { createAssistantMessageEventStream, ToolCallArgumentsStream, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context, type ImageContent, type Model, type SimpleStreamOptions, type TextContent, type Tool, type UserMessage } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { query, type EffortLevel, type SDKMessage, type SettingSource, type ThinkingConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam } from "@anthropic-ai/sdk/resources";
import { createSession, deleteSession, getProjectDir, getSessionPath } from "cc-session-io";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { messageContentToText } from "./convert.ts";
import { QueryProcess } from "./query-process.ts";
import { readTranscript, recordedToolResults, resolveRecordingCut, savePrefixSession } from "./session-transcript.ts";
import { applyLongContext, buildModels, claudeCodeModelId, extraUsageByChoice, type LongContextSettings } from "./models.ts";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./skills.ts";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.ts";
import { digestMessage, digestMessages } from "./message-digests.ts";
import { compareHistory, copyRecording, importHistory, LiveRecording, type Recording, type SessionState } from "./session-sync.ts";
import { deleteSessionState, loadSessionState, loadSessionStateAt, saveSessionState, sessionStateFiles, statePath } from "./session-store.ts";
import { newAssistantOutput, QueryContext, type AssistantStep } from "./query-state.ts";
import { makePromptStream, userMessage, type PromptStream } from "./prompt-stream.ts";
import { collectCarriedAttachments } from "./attachments.ts";
import { createToolServer } from "./mcp-server.ts";
import { nonSystemMessages, toBridgeContext } from "./transcript.ts";
import { updateUsage, type SdkUsage } from "./usage.ts";
import { rateLimitResponse } from "./rate-limit.ts";
import { ccChildEnv, claudeCodeProgram, CLAUDE_MD_EXCLUDES, errorMessage, REASONING_TO_EFFORT, resultErrorText, type ClaudePlanDirs } from "./cc-child.ts";

// --- Constants ---

// MODELS is buildModels(getModels("anthropic")) — projection kept in models.js.
const MODELS = buildModels(getModels("anthropic"));
// Lyrica's fixed settings, in place of the bridge's claude-bridge.json: Claude Code's
// own preset with the agent's prompt appended, only the MCP servers given here, no auto-memory,
// and never long context billed to Extra Usage.
const SYSTEM_PROMPT_PRESET = "claude_code" as const;
const longContextSettings: LongContextSettings = { plan: "pro", longContextExtraUsage: false };

/** Each pi session's user folders, bound by the provider at its first call. A session
 *  is one user's thread, so its binding never changes; a second user's folders under
 *  the same id are refused rather than mixed. */
const sessionDirs = new Map<string, ClaudePlanDirs>();
function bindSessionDirs(piSessionId: string, dirs: ClaudePlanDirs): void {
	const bound = sessionDirs.get(piSessionId);
	if (bound && bound.config !== dirs.config) throw new Error("this session belongs to another user's Claude plan");
	sessionDirs.set(piSessionId, dirs);
}
function dirsOf(piSessionId: string): ClaudePlanDirs {
	const dirs = sessionDirs.get(piSessionId);
	if (!dirs) throw new Error("a Claude plan session was used before its folders were known");
	return dirs;
}

// --- Session persistence ---

/** Mirror of the CC conversation one pi session's turns are running on. One
 *  entry per pi session: a bridge process serves several sessions at once
 *  (pi-subagents children run their own AgentSessions), and a single shared
 *  slot forced them to fight over it — a length-matching foreign sync could
 *  REUSE or rebuild another session's CC file, and the completion capture was
 *  last-writer-wins (a foreground child in the parent's first turn permanently
 *  reassigned the parent's conversation). Keyed lookup removes the fight: each
 *  session's reads, writes and teardown marks touch only its own mirror.
 *
 *  One registry per process: lyricad loads this module once and serves every
 *  user's sessions from it, each through its own folders (sessionDirs). */
interface SessionRegistry {
	states: Map<string, SessionState>;
	/** Keys whose persisted state has been read once; memory is authoritative after. */
	loaded: Set<string>;
	/** Real pi session ids this process has read or written state for. */
	known: Set<string>;
	writers: Map<string, Promise<void>>;
}
const sessionRegistry: SessionRegistry = { states: new Map(), loaded: new Set(), known: new Set(), writers: new Map() };
const sharedSessions = sessionRegistry.states;
const loadedSessionStates = sessionRegistry.loaded;
const knownSessionIds = sessionRegistry.known;

/** The mirror for `piSessionId`, or null when this session has none yet. A pi
 *  session reads its persisted pointer on first use (restart, /reload).
 *  Unattributed calls (a host that omits options.sessionId) cannot safely share a
 *  mirror, so they have none and always import independently. */
function sessionStateFor(piSessionId: string | null | undefined): SessionState | null {
	if (piSessionId == null) return null;
	if (!loadedSessionStates.has(piSessionId)) {
		knownSessionIds.add(piSessionId);
		const stored = loadSessionState(dirsOf(piSessionId).sessions, piSessionId, () => {});
		loadedSessionStates.add(piSessionId);
		if (stored) sharedSessions.set(piSessionId, stored);
	}
	return sharedSessions.get(piSessionId) ?? null;
}

/** Replace (or plant) the mirror for `piSessionId`. */
function setSessionStateFor(piSessionId: string, state: SessionState | null): void {
	knownSessionIds.add(piSessionId);
	loadedSessionStates.add(piSessionId);
	if (state === null) sharedSessions.delete(piSessionId);
	else sharedSessions.set(piSessionId, state);
}

// pi replaced one of its sessions' history (compact, tree) rather than appending
// to it. Copied onto that session's parked queries (armStaleContexts), whose
// historyStale the tool-result path checks — the one provider call that never
// reaches syncSharedSession — so a query parked at a tool boundary is discarded
// rather than resumed (issue #101). Keyed by pi session id, not process-global: a bridge
// process serves several pi sessions at once (subagents run their own
// AgentSessions and can compact mid-run while the parent is parked), and
// marking across that boundary kills healthy queries (or, worse, rebuilds the
// parent around a compaction that never touched it).
const historyRewrittenBySession = new Set<string>();

/** pi mutated its messages array out from under us: force the next
 *  syncSharedSession down REBUILD, and arm the discard above. `piSession`
 *  is never null from an event handler (each pi session has its own runner);
 *  a null one marks nothing, since an unattributed caller has no mirror. */
function markRebuildForSession(piSession: string | null, event: string): void {
	// The rewriting session's own mirror: the rewrite changed the history it was
	// built from, so its next sync must REBUILD rather than REUSE. Every other
	// session's mirror stays untouched — its conversation was never rewritten.
	const state = piSession != null ? sharedSessions.get(piSession) : undefined;
	if (state) state.dirtyTail = true;
	// Arming parked contexts cannot wait for delivery: the entry checks
	// `resultCtx.historyStale`, and a rewrite usually lands *while* the query is
	// parked (compaction runs inside pi's turn loop, not between provider calls).
	if (piSession) historyRewrittenBySession.add(piSession);
	armStaleContexts();
}

/** Copy each armed session's mark onto the parked queries built from it. */
function armStaleContexts(): void {
	for (const c of activeQueryContexts) {
		if (c.piSessionId && historyRewrittenBySession.has(c.piSessionId)) c.historyStale = true;
	}
}


// Pi doesn't pass tool results directly — it appends them to the context and calls
// the provider again. Thin wrapper over extract-tool-results.js that adds per-turn
// debug logging at the extraction boundary.
function extractAllToolResults(context: Context): McpResult[] {
	const results = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	return results;
}

/** Index of the first message of the current user turn — the trailing run of
 *  user messages that has not been written into the Claude Code session yet.
 *  Equals messages.length when the last message is not a user message.
 *
 *  Single source of truth for the history/prompt split: everything before this
 *  index is replayed as session history, everything from it onward becomes the
 *  prompt. Deriving both halves from one index is what keeps a message from
 *  landing in both — an extension appending a display-only user message after
 *  the real one (see issue #34) makes the turn longer than one message. */
function turnStart(messages: Context["messages"]): number {
	let i = messages.length;
	while (i > 0 && messages[i - 1]!.role === "user") i--;
	return i;
}

/** The user messages each pi session's last request ended with, to notice when pi
 *  never keeps them: an extension's `context` hook appending a message to every
 *  request (issue #246). Claude Code records each copy and puts its cache marker
 *  on it, so cutting the copy out on the next request leaves nothing cached past
 *  the system prompt. pi hands the provider a plain user message, so the warning
 *  can only quote it, not name the extension. */
const sentTurns = new Map<string, { index: number; digests: string[]; dropped: number }>();
const DROPPED_TURNS_BEFORE_WARNING = 3;

function noticeDroppedTurn(piSessionId: string, messages: Context["messages"]): void {
	const start = turnStart(messages);
	const previous = sentTurns.get(piSessionId);
	const rewritten = historyRewrittenBySession.has(piSessionId);
	// A retry neither adds to nor breaks the streak; a rewrite (compaction, /tree) resets it.
	let dropped = previous && start === previous.index && !rewritten ? previous.dropped : 0;
	if (previous && start > previous.index && !rewritten) {
		const missing = previous.digests.findIndex((digest, i) => {
			const now = messages[previous.index + i];
			return now?.role !== "user" || digestMessage(now) !== digest;
		});
		if (missing !== -1) {
			dropped = previous.dropped + 1;
			// Says which kind of message, never its words (no plaintext memory in lyricad's log).
			if (dropped === DROPPED_TURNS_BEFORE_WARNING) notice("Claude plan: a message added to every request isn't kept in the thread, so every request rewrites the prompt cache");
		}
	}
	const turn = messages.slice(start) as UserMessage[];
	sentTurns.set(piSessionId, {
		index: start,
		digests: turn.map(digestMessage),
		dropped,
	});
}

/** Claude Code runs a prompt that starts with "/" as one of its own commands (/cost, /clear, /review), and the
 *  model never sees it. A space in front makes it plain text; --disable-slash-commands still answers some itself. */
const asPlainText = (text: string): string => (text.startsWith("/") ? ` ${text}` : text);

/** Extract the current user turn as a prompt string. Returns null if the last message is not a user message. */
function extractUserPrompt(messages: Context["messages"]): string | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;
	// Drop empties before joining so an all-empty turn still yields "" and trips
	// the caller's empty-prompt guard rather than sending bare newlines.
	return asPlainText(turn
		.map((m) => (typeof m.content === "string" ? m.content : messageContentToText(m.content)))
		.filter((text) => text)
		.join("\n"));
}

type PromptBlock = Extract<ContentBlockParam, { type: "text" }> | { type: "image"; source: Base64ImageSource };

/** Claude Code can read these as transcript records rather than an unanswered prompt. */
function canResumeInline(prompt: string | PromptBlock[]): boolean {
	const text = typeof prompt === "string" ? prompt : [...prompt].reverse().find((block) => block.type === "text")?.text ?? "";
	return !text.trimStart().startsWith("/")
		&& !/^\[Request interrupted by user(?: for tool use)?\]$/.test(text)
		&& !/^<(?:bash-(?:input|stdout|stderr)|command-(?:name|message)|local-command-(?:stdout|stderr|caveat))>/.test(text);
}

/** Extract the current user turn, preserving images. Returns null if no images. */
function extractUserPromptBlocks(messages: Context["messages"]): PromptBlock[] | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;

	let hasImage = false;
	const blocks: PromptBlock[] = [];
	for (const message of turn) {
		const content: (TextContent | ImageContent)[] = typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content;
		// Off-type content violates UserMessage's contract, so fail rather than
		// degrade — but name the shape, since the cause is almost always another
		// extension appending a malformed message, not this file.
		if (!Array.isArray(content)) {
			throw new Error(
				`extractUserPromptBlocks: user message content must be a string or block array, got ${typeof content} — likely a malformed message from another extension`,
			);
		}
		for (const block of content) {
			if (block.type === "text" && block.text) {
				blocks.push({ type: "text", text: asPlainText(block.text) });
			} else if (block.type === "image") {
				// Guard before logging: data-less image blocks do occur, and reading
				// .length off the missing field in the debug template would throw
				// before this check ever runs (template args evaluate unconditionally).
				if (!block.data || !block.mimeType) {
					continue;
				}
				hasImage = true;
				blocks.push({
					type: "image",
					source: {
						type: "base64",
						media_type: block.mimeType as Base64ImageSource["media_type"],
						data: block.data,
					},
				});
			}
		}
	}
	return hasImage ? blocks : null;
}

/** Name a failure as the plan's usage limit when a rejection preceded it, in the words
 *  Lyrica's plan wait reads (isPlanLimit, planLimitReset in core/src/models): "Usage limit
 *  reached" and, when Claude Code said when, `resets_at=<Unix seconds>`. The router then
 *  waits for the reset and never falls back on its own (docs/models.md, "Subscription plans"). */
function describeRateLimitFailure(rejection: { rateLimitType?: string; resetsAt?: number }, failure: string): string {
	const kind = rejection.rateLimitType ? ` (${rejection.rateLimitType})` : "";
	const resets = rejection.resetsAt ? ` resets_at=${Math.round(rejection.resetsAt)}` : "";
	return `Usage limit reached on the Claude plan${kind}.${resets} ${failure.split("\n")[0]!.slice(0, 200)}`;
}

/** Why Anthropic would bill or refuse Extra Usage with the plan limit not reached: it
 *  classifies some system prompts as a third-party app's (diag/EXTRA-USAGE-400.md). */
const THIRD_PARTY_SUSPECT = "no plan limit was reported as reached, so Anthropic may have read the system prompt as a third-party app";

/** Reports to the call that owns the open stream, before its next event, as pi's own
 *  providers do. A failing consumer must not end the turn it is observing. */
async function reportHeldRateLimit(c: QueryContext, model: Model<any>): Promise<void> {
	const info = c.heldRateLimit;
	if (!info || !c.currentPiStream || !c.currentOnResponse) return;
	c.heldRateLimit = undefined;
	try {
		await c.currentOnResponse(rateLimitResponse(info), model);
	} catch {
		// A failing consumer must not end the turn it observes.
	}
}

/** `context` must already be in bridge shape (toBridgeContext). */
function isolatedStreamFn(user: ClaudePlanUser, model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void runIsolatedSummary(user, model, context, options, stream);
	return stream;
}

async function runIsolatedSummary(
	user: ClaudePlanUser,
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	let sdkQuery: ReturnType<typeof query> | undefined;
	let wasAborted = false;
	let errorText: string | undefined;
	const onAbort = () => {
		wasAborted = true;
		void sdkQuery?.interrupt().catch(() => {});
		try { sdkQuery?.close(); } catch {}
	};
	const endAborted = () => {
		endStream(stream, { type: "error", reason: "aborted", error: newAssistantOutput(model, "", "aborted", "Operation aborted") });
	};

	try {
		if (options?.signal?.aborted) return endAborted();
		const promptText = extractUserPrompt(context.messages);
		if (!promptText) throw new Error("runIsolatedSummary: one-off summary without a user prompt (last message is not user?)");
		const cwd = user.dirs.work;
		const claudeExecutable = claudeCodeProgram(user.executable);
		const cliModel = claudeCodeModelId(model, longContextSettings);
		// Honour the caller's reasoning level, same mapping as the provider path.
		const effort = effortForReasoning(model, options?.reasoning);
		const thinking = thinkingForReasoning(model, options?.reasoning);

		sdkQuery = queryImpl({
			prompt: promptText,
			options: {
				cwd,
				env: ccChildEnv(user.dirs),
				// No setting sources, as on the provider path, and no customizations: this
				// is a one-off call with the caller's own prompt. --safe-mode drops CLAUDE.md, skills, plugins, hooks and custom output
				// styles (managed policy still applies); outputStyle covers built-in ones such
				// as "Concise"; --disable-slash-commands keeps a prompt that starts with "/" literal.
				settings: { outputStyle: "default" },
				settingsDelivery: "initialize",
				extraArgs: { "safe-mode": null, "disable-slash-commands": null },
				tools: [],
				strictMcpConfig: true,
				settingSources: [] as SettingSource[],
				skills: [],
				persistSession: false,
				systemPrompt: context.systemPrompt,
				model: cliModel,
				maxTurns: 1,
				...(effort ? { effort } : {}),
				...(thinking ? { thinking } : {}),
				pathToClaudeCodeExecutable: claudeExecutable,
			},
		});

		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		let assistantText = "";
		let finalText = "";
		let rejection: { rateLimitType?: string; resetsAt?: number } | undefined;
		let usage: SdkUsage | undefined;
		let firstEventLogged = false;

		for await (const message of sdkQuery) {
			if (!firstEventLogged) {
				firstEventLogged = true;
			}
			if (wasAborted) break;

			if (message.type === "assistant") {
				for (const block of (message as any).message?.content ?? []) {
					if (block.type === "text" && typeof block.text === "string") assistantText += block.text;
				}
			} else if (message.type === "rate_limit_event") {
				if (message.rate_limit_info?.status === "rejected") rejection = message.rate_limit_info;
			} else if (message.type === "result") {
				usage = message.usage;
				errorText = resultErrorText(message);
				// The plan's limit starts the plan's wait, as on the provider path.
				if (errorText && rejection) errorText = describeRateLimitFailure(rejection, errorText);
				if (!errorText && message.subtype === "success") finalText = message.result || assistantText;
			}
		}

		if (wasAborted) return endAborted();

		const text = finalText || assistantText;
		if (errorText || !text.trim()) {
			const msg = errorText ?? "Claude Code summary returned empty text";
			endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
			return;
		}
		const output = newAssistantOutput(model, text, "stop");
		if (usage) recordUsage(output, usage, model, null);
		endStream(stream, { type: "done", reason: "stop", message: output });
	} catch (err) {
		// Closing the query on abort can reject the iteration.
		if (wasAborted) return endAborted();
		// The SDK throws after a result that failed: what the result said is the reason.
		const msg = errorText ?? errorMessage(err);
		endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
	} finally {
		options?.signal?.removeEventListener("abort", onAbort);
		try { sdkQuery?.close(); } catch {}
	}
}

interface SyncResult {
	sessionId: string | null;
	targetSessionId: string;
	created: boolean;
	forkAt?: string;
	/** UUID of the trailing user prompt written into the session file for Claude
	 *  Code's interrupted-prompt resume, when priors ended at a user/tool_result record. */
	inlinePromptUuid?: string;
	recorded: Recording;
	/** Identity token, retained until progress/completion commits this query. */
	state: SessionState | null;
}

// Children that are stopping or finishing, registered before their state is
// committed. Readers of their file wait for actual child exit, never just SDK
// iterator settlement. A healthy parked query is absent: it only appends past
// every committed cut, so a reader never waits on it. Process-wide (see
// SESSION_REGISTRY_KEY).
const sessionWriters = sessionRegistry.writers;
/** Transcripts running queries started: no pointer names one until its query is saved, so the sweep leaves them. */
const startedTranscripts = new Set<string>();
async function waitForSessionWriter(sessionId: string | undefined, signal?: AbortSignal): Promise<void> {
	const exited = sessionId ? sessionWriters.get(sessionId) : undefined;
	if (!exited) return;
	signal?.throwIfAborted();
	if (!signal) return exited;
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		void exited.then(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		});
	});
}
function prefixRecording(recorded: Recording, count: number): Recording {
	return { digests: recorded.digests.slice(0, count), uuids: recorded.uuids.slice(0, count), cuttable: recorded.cuttable.slice(0, count) };
}

/**
 * Ensure the shared session has all messages up to (but not including) the last user message.
 * Returns session ID to resume from, or null if no resume needed.
 */
function safeRealpath(p: string): string {
	try { return realpathSync(p); } catch (e) { return `<failed: ${(e as Error).message}>`; }
}

// Compare pi's values, then retain CC's own records up to the last valid cut.
// `promptDigest` hashes the provider's whole system prompt plus the preset setting; a
// change takes a full import, the only path on which CC records a new one.
function syncSharedSession(
	messages: Context["messages"],
	cwd: string,
	customToolNameToSdk: Map<string, string>,
	modelId: string,
	piSessionId: string | null,
	claudeDir: string,
	promptDigest: string,
	inlinePrompt?: string | PromptBlock[],
): SyncResult {
	let state = sessionStateFor(piSessionId);
	const history = nonSystemMessages(messages);
	const priors = history.slice(0, turnStart(history));
	const compared = state ? compareHistory(digestMessages(priors), state) : { commonPrefix: 0, cutCount: 0, equal: false };
	if (state) {
		try { statSync(getSessionPath(state.ccSessionId, state.cwd, claudeDir)); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			setSessionStateFor(piSessionId!, null);
			deleteSessionState(dirsOf(piSessionId!).sessions, piSessionId!);
			state = null;
		}
	}
	const cwdChanged = Boolean(state && safeRealpath(state.cwd) !== safeRealpath(cwd));
	const promptChanged = Boolean(state && state.promptDigest !== promptDigest);
	let row = piSessionId == null ? 0 : !state ? (priors.length ? 2 : 1) : state.model !== modelId || promptChanged ? 3
		: cwdChanged ? 5
		: compared.equal && !state.dirtyTail ? 4 : !compared.cutCount ? 5 : compared.cutCount === priors.length ? 6 : 7;
	const lastPrior = inlinePrompt === undefined ? undefined : [...priors].reverse().find((m) => m.role !== "assistant" || m.content.length > 0);
	const mayInline = lastPrior !== undefined && lastPrior.role !== "assistant";
	// An inline prompt needs a fresh file: reuse may include a later CC reply,
	// and a fork's resumeSessionAt suppresses interrupted-prompt resume (#274).
	const writeInlinePrefix = mayInline && (row === 4 || row === 6);
	if (writeInlinePrefix) row = compared.cutCount ? 7 : 5;
	if (row === 4) {
		return { sessionId: state!.ccSessionId, targetSessionId: state!.ccSessionId, created: false, recorded: copyRecording(state!), state };
	}
	const session = createSession({ projectPath: cwd, claudeDir, model: modelId });
	const targetSessionId = session.sessionId;
	let recorded: Recording;
	let prefix: ReturnType<typeof readTranscript> = [];
	let parentUuid: string | undefined;
	if (row === 6 || row === 7) {
		const transcript = readTranscript(state!, claudeDir);
		const cut = resolveRecordingCut(transcript, state!, compared.cutCount);
		recorded = prefixRecording(state!, compared.cutCount);
		if (row === 6) {
			return { sessionId: state!.ccSessionId, targetSessionId, created: true, forkAt: cut.uuid, recorded, state };
		}
		const rest = priors.slice(compared.cutCount);
		const replaced = transcript.slice(cut.index + 1);
		const suffix = importHistory(session, rest, customToolNameToSdk, collectCarriedAttachments(replaced), recordedToolResults(replaced, state!.digests, rest));
		recorded = { digests: [...recorded.digests, ...suffix.digests], uuids: [...recorded.uuids, ...suffix.uuids], cuttable: [...recorded.cuttable, ...suffix.cuttable] };
		prefix = transcript.slice(0, cut.index + 1);
		parentUuid = cut.uuid;
	} else {
		// Nothing is kept, but the old transcript's @file expansions and tool results
		// still belong to messages pi kept unchanged.
		const transcript = state ? readTranscript(state, claudeDir) : [];
		recorded = importHistory(session, priors, customToolNameToSdk, collectCarriedAttachments(transcript), recordedToolResults(transcript, state?.digests ?? [], priors));
	}
	// History repair can move results ahead of a steer or drop an unmatched
	// result. Decide from the records CC will read, not the last pi message.
	let inlinePromptUuid: string | undefined;
	if (mayInline) {
		const tail = [...prefix, ...session.records].reverse().find((r) => r.type === "user" || r.type === "assistant");
		if (tail?.type === "user") inlinePromptUuid = session.addUserMessage(inlinePrompt!);
	}
	if (!parentUuid) session.save();
	const records = parentUuid ? savePrefixSession(session, prefix, parentUuid) : session.records.length;
	return { sessionId: records ? targetSessionId : null, targetSessionId, created: true, ...(inlinePromptUuid ? { inlinePromptUuid } : {}), recorded, state };
}

// The SDK's query().
const queryImpl: typeof query = query;

// --- Provider helpers: tool name mapping ---

// Provider path: the query runs with `tools: []`, so the only tools CC can
// legitimately call are the pi tools we serve over MCP. Any other name is the
// model hallucinating a builtin (`bash`, `Bash`, `Edit`, an MCP server we don't
// serve). CC answers those itself with "No such tool available" and retries
// inside the same query, never dispatching them to our MCP server — so a tool
// call under such a name must not reach pi. Forwarding one ran a tool CC never
// dispatched (real side effects) and, because the retry carries a fresh
// tool_use id, left the handler for the retry with no result to release it:
// pi's result arrived keyed to the dead id, and both sides deadlocked.
// Names match exactly: CC dispatches only the name we serve, so a served name
// in the wrong case is one of these too.
function piToolNameFor(name: string, customToolNameToPi: Map<string, string>): string | undefined {
	return customToolNameToPi.get(name);
}

// Renames for Claude Code SDK param names that differ from pi's native names.
// Keys not listed here pass through unchanged, so new pi params work automatically.
const SDK_KEY_RENAMES: Record<string, Record<string, string>> = {
	read:  { file_path: "path" },
	write: { file_path: "path" },
	edit:  { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" },
};

// Maps SDK tool args to pi tool args via key renaming + pass-through.
// Pi's own prepareArguments hooks handle any structural transforms (e.g. edit oldText/newText → edits[]).
function mapToolArgs(
	toolName: string, args: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const input = args ?? {};
	const renames = SDK_KEY_RENAMES[toolName.toLowerCase()];
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		const piKey = renames?.[key] ?? key;
		if (!(piKey in result)) result[piKey] = value; // first alias wins
	}
	if (toolName.toLowerCase() === "edit") {
		const single = (value: unknown): boolean => Boolean(value && typeof value === "object"
			&& typeof (value as Record<string, unknown>).oldText === "string" && typeof (value as Record<string, unknown>).newText === "string");
		if (typeof result.edits === "string") {
			try {
				const parsed: unknown = JSON.parse(result.edits);
				if (Array.isArray(parsed)) result.edits = parsed;
				else if (single(parsed)) result.edits = [parsed];
			} catch { /* Invalid JSON is left for pi's argument validation. */ }
		} else if (single(result.edits)) result.edits = [result.edits];
	}
	return result;
}

// --- Query state ---
// QueryContext lives in query-state.js so tests can import it without
// activating the extension.

// Global (not query state):
const activeQueryContexts = new Set<QueryContext>();

/** Where the bridge's warnings go (lyricad's log). They name no message's words. */
let notice: (message: string) => void = () => {};

/** Close every query a shutting-down pi session still holds, keeping its progress
 *  for a later resume. Scoped to that session: subagents run in the parent's
 *  process and shut down while the parent's query is still live.
 *
 *  A live query here is expected: a tool that returns `terminate: true` ends pi's
 *  run with Claude Code still parked on its result, and that child would keep the
 *  process alive after pi is done (issue #210). A context with no query is a leak
 *  that costs something real: it routes a later orphaned tool result into the
 *  delivery path and returns a stream nobody ends. That leak was present on every
 *  single happy-path run and no test noticed, because nothing asserted that
 *  anything ends clean — so assert it where the real sessions are, and let
 *  diag/audit-warnings.mjs scan for it. */
function closeSessionQueries(piSessionId: string): void {
	for (const c of [...activeQueryContexts]) {
		if (c.piSessionId !== piSessionId) continue;
		discardRewrittenQuery(c);
	}
}

/** The parked query of this pi session that these results answer. Tool-call ids
 *  repeat across sessions whenever one copies another's history (a fork, a worker
 *  seeded from its host), so an id alone could deliver one session's turn into
 *  another's Claude Code query. */
function contextForToolResults(results: McpResult[], piSessionId: string | null): QueryContext | undefined {
	for (const result of results) {
		const id = result.toolCallId;
		if (!id) continue;
		for (const queryCtx of activeQueryContexts) {
			if (queryCtx.piSessionId !== piSessionId) continue;
			if (queryCtx.pendingToolCalls.has(id) || queryCtx.pendingResults.has(id) || queryCtx.turnToolCallIds.includes(id)) {
				return queryCtx;
			}
		}
	}
	return undefined;
}

function resolveMcpTools(context: Context): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools = context.tools ?? [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();
	for (const tool of mcpTools) {
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
		customToolNameToPi.set(sdkName, tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers receive their toolCallId from Claude's tools/call _meta, so results
// are matched by ID end to end.
//
// The handler and pi's result can arrive in either order, hence the two maps:
// a result that lands first waits in `pendingResults` for the handler to claim
// it, and a handler that runs first parks its resolver in `pendingToolCalls`.
// Handlers close over the captured `queryCtx`, ensuring they operate on the
// correct query's state while multiple queries run concurrently.
function buildMcpServers(tools: Tool[], queryCtx: QueryContext): Record<string, ReturnType<typeof createToolServer>> | undefined {
	if (!tools.length) return undefined;
	const mcpTools = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters,
		handler: async (toolCallId: string) => {
			queryCtx.dispatchedToolCalls.add(toolCallId);
			if (queryCtx.pendingResults.has(toolCallId)) {
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				return result;
			}
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, { toolName: tool.name, resolve });
			});
		},
	}));
	return { [MCP_SERVER_NAME]: createToolServer(MCP_SERVER_NAME, mcpTools) };
}

// --- Usage helpers ---

// The counter mapping lives in usage.ts, so every call site maps the same way.
function recordUsage(output: AssistantMessage, usage: SdkUsage, model: Model<any>, _piSessionId: string | null): void {
	updateUsage(output, usage, model);
}

// --- Effort level mapping ---

const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

// Prefer the model's own thinkingLevelMap (per-model overrides — e.g. a map can
// route xhigh→xhigh where the generic table maps xhigh→max). pi-ai's catalog
// ships a map for most Claude models; the table above covers models without
// one, and the levels a map leaves unnamed. A null entry means the level is
// unsupported on that model: no effort argument is sent, so Claude Code's own
// default applies rather than the generic table's value. Map values are
// provider-generic strings, so a map value is trusted only when it names a
// level CC accepts.
function effortForReasoning(model: Model<any>, reasoning: string | undefined): EffortLevel | undefined {
	if (!reasoning) return undefined;
	const mapped = thinkingLevelMap(model)?.[reasoning];
	if (mapped === undefined) return REASONING_TO_EFFORT[reasoning];
	return VALID_EFFORTS.has(mapped as EffortLevel) ? mapped as EffortLevel : undefined;
}

// Pi sends no reasoning level when thinking is off, and Claude Code then applies
// its own default (thinking on). Disable thinking the way pi-ai's Anthropic
// provider does: for reasoning models, unless the model's thinkingLevelMap marks
// "off" unsupported (null), as on models that always think.
function thinkingForReasoning(model: Model<any>, reasoning: string | undefined): ThinkingConfig | undefined {
	if (reasoning || !model.reasoning || thinkingLevelMap(model)?.off === null) return undefined;
	return { type: "disabled" };
}

// pi-ai derives ThinkingLevelMap from a pi-schema schema, which types as `unknown`
// without strictNullChecks (off in this repo).
function thinkingLevelMap(model: Model<any>): Partial<Record<string, string | null>> | undefined {
	return model.thinkingLevelMap as Partial<Record<string, string | null>> | undefined;
}

// --- Provider helpers: misc ---

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use": return "toolUse";
		case "max_tokens": return "length";
		case "end_turn": default: return "stop";
	}
}


// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Completed SDK echoes are recorded even while no UI stream is attached.
// Each fresh query owns a separate context, including during discard/exit.

const completedStreams = new WeakSet<object>();

/** Push a stream's terminal event and end it. Marked complete before end():
 *  claimCurrentPiStream's stale-stream warning and bindRunSignal read the mark. */
function endStream(stream: AssistantMessageEventStream, event: AssistantMessageEvent): void {
	stream.push(event);
	completedStreams.add(stream);
	stream.end();
}

/** End the context's current pi stream with `event` and detach it. The caller
 *  must have checked that there is one. */
function endCurrentPiStream(c: QueryContext, event: AssistantMessageEvent): void {
	endStream(c.currentPiStream!, event);
	c.currentPiStream = null;
}

/** The turn stopped on a tool call: end pi's stream so pi runs the tool. */
function endToolUseTurn(c: QueryContext): void {
	c.turnOutput!.stopReason = "toolUse";
	recordAssistantEmission(c);
	endCurrentPiStream(c, { type: "done", reason: "toolUse", message: c.turnOutput! });
}

/** Append a complete text block to the turn and stream it to pi. */
function pushTextBlock(c: QueryContext, text: string): void {
	ensureTurnStarted(c);
	c.turnBlocks.push({ type: "text", text });
	const idx = c.turnBlocks.length - 1;
	c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput! });
	c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: c.turnOutput! });
	c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: c.turnOutput! });
}

function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext, options: SimpleStreamOptions | undefined): void {
	c.currentPiStream = stream;
	c.currentOnResponse = options?.onResponse;
}

function ensureTurnStarted(c: QueryContext): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream!.push({ type: "start", partial: c.turnOutput! });
		c.turnStarted = true;
	}
}

/** Snapshot only messages actually emitted with done. SDK completed blocks
 * can arrive before or after done; equality proves the whole step is covered. */
function recordAssistantEmission(c: QueryContext): void {
	const output = c.turnOutput;
	if (!output || output.stopReason === "error" || output.stopReason === "aborted" || c.turnEmissionRecorded) return;
	c.turnEmissionRecorded = true;
	const id = c.turnStreamMessageId ?? c.lastAssistantMessageId;
	if (!id) {
		c.recording.gap();
		return;
	}
	let step = c.assistantSteps.get(id);
	if (!step) c.assistantSteps.set(id, step = { content: [], seen: new Set() });
	if (!step.emitted) {
		const digest = digestMessage(output);
		const toolCalls = output.content.filter((b) => b.type === "toolCall").map((b) => b.id);
		const ids = c.turnAssistantIds.length ? [...c.turnAssistantIds] : [id];
		step.emitted = { digest, index: c.recording.assistant(digest, toolCalls, undefined, output.content.length > 0), template: { ...output, content: [] }, ids };
		for (const apiId of ids) {
			const part = c.assistantSteps.get(apiId);
			if (part) part.emitted = step.emitted;
		}
	}
	completeAssistantRecording(c, step);
}

function completeAssistantRecording(c: QueryContext, step: AssistantStep): void {
	if (!step.emitted) return;
	const parts = step.emitted.ids.map((id) => c.assistantSteps.get(id));
	const last = parts.at(-1);
	if (parts.every((part) => part?.uuid) && last?.uuid
		&& digestMessage({ ...step.emitted.template, content: parts.flatMap((part) => part!.content) }) === step.emitted.digest) {
		c.recording.completeAssistant(step.emitted.index, last.uuid);
	}
}

/** CC took this input into a turn: record it, and drop it from the steers that
 * keep stdin open. Stdin still stays open until that turn's result, since its
 * MCP calls need it. Returns whether it was still pending. */
function incorporate(c: QueryContext, uuid: string): boolean {
	const recorded = c.recording.acknowledge(uuid);
	return c.pendingSteerUuids.delete(uuid) || recorded;
}

/** Recording precedes the UI guard: echoes after a tool boundary still belong
 * to the emitted step, not to whatever stream is currently attached. */
function tapRecording(message: SDKMessage, names: Map<string, string>, c: QueryContext): void {
	if ((message.type === "assistant" && message.parent_tool_use_id === null && message.message.model !== "<synthetic>")
		|| (message.type === "stream_event" && message.parent_tool_use_id === null && ["content_block_start", "content_block_delta"].includes(message.event.type))) {
		c.recording.assistantObserved();
		// CC persists a turn's opening input before calling the API. CC 2.1.308 never
		// replayed one holding its own tags (e.g. <task-notification>), so the turn's
		// first output incorporates it.
		// TODO: remove with QueryContext.turnOpener once an older CC set through
		// provider.pathToClaudeCodeExecutable needn't be supported; the bundled
		// CC 2.1.321 replays these inputs.
		if (c.turnOpener) incorporate(c, c.turnOpener);
		c.turnOpener = undefined;
	}
	if (message.type === "result") c.turnOpener = c.pendingSteerUuids.values().next().value;
	if (message.type === "user" && message.parent_tool_use_id === null && message.uuid) {
		if ("isReplay" in message && message.isReplay === true) incorporate(c, message.uuid);
		// A result CC wrote for a call it never dispatched (it rejected it) is not
		// pi's result: pi's slot stays open and the next sync writes the one pi holds.
		if (Array.isArray(message.message.content)) for (const block of message.message.content) {
			if (block.type === "tool_result" && c.dispatchedToolCalls.has(block.tool_use_id)) c.recording.result(block.tool_use_id, message.uuid);
		}
	}
	if (message.type !== "assistant" || message.parent_tool_use_id !== null || message.message.model === "<synthetic>" || message.aborted) return;
	const id = message.message.id;
	let step = c.assistantSteps.get(id);
	if (!step) c.assistantSteps.set(id, step = { content: [], seen: new Set() });
	if (step.seen.has(message.uuid)) return;
	step.seen.add(message.uuid);
	if (!step.emitted) c.lastAssistantMessageId = id;
	for (const block of message.message.content) {
		if (block.type === "text" && block.text) step.content.push({ type: "text", text: block.text });
		else if (block.type === "thinking") step.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
		else if (block.type === "tool_use") {
			const name = piToolNameFor(block.name, names);
			if (name) step.content.push({ type: "toolCall", id: block.id, name, arguments: mapToolArgs(name, block.input as Record<string, unknown>) } as AssistantMessage["content"][number]);
		}
	}
	step.uuid = message.uuid;
	completeAssistantRecording(c, step);
}

function finalizeCurrentStream(c: QueryContext): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	if (!c.turnStarted) ensureTurnStarted(c);
	if (c.turnOutput.stopReason === "error") {
		endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
	} else {
		const reason = c.turnOutput.stopReason === "length" ? "length" : "stop";
		recordAssistantEmission(c);
		endCurrentPiStream(c, { type: "done", reason, message: c.turnOutput });
	}
}

/** Maps Anthropic stream events to pi stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	c: QueryContext,
): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	c.turnSawStreamEvent = true;
	const event = (message as SDKMessage & { event: any }).event;

	if (event?.type === "message_start") {
		// Still open from an earlier message_start: Claude Code gave up on that
		// stream and is retrying it. Its blocks were never completed.
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `restreamed as ${event.message?.id}`);
		c.turnToolCallIds = [];
		c.turnStreamMessageId = event.message?.id;
		if (c.turnStreamMessageId && !c.turnAssistantIds.includes(c.turnStreamMessageId)) c.turnAssistantIds.push(c.turnStreamMessageId);
		c.turnStreamOpen = true;
		c.turnStreamBlockStart = c.turnBlocks.length;
		if (event.message?.usage) recordUsage(c.turnOutput, event.message.usage, model, c.piSessionId);
		return;
	}

	if (event?.type === "content_block_start") {
		ensureTurnStarted(c);
		if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput! });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput! });
		} else if (event.content_block?.type === "tool_use") {
			const piName = piToolNameFor(event.content_block.name, customToolNameToPi);
			if (!piName) {
				return;
			}
			c.turnToolCallIds.push(event.content_block.id);
			const block = {
				type: "toolCall", id: event.content_block.id,
				name: piName,
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				index: event.index,
			};
			c.turnBlocks.push(block);
			c.turnToolArgStreams.set(block, new ToolCallArgumentsStream());
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput! });
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput! });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput! });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			const delta = event.delta.partial_json ?? "";
			const argStream = c.turnToolArgStreams.get(block);
			if (argStream) {
				const parsed = argStream.append(delta);
				if (argStream.text) block.arguments = parsed;
			}
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta, partial: c.turnOutput! });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		delete block.index;
		if (block.type === "text") {
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput! });
		} else if (block.type === "thinking") {
			c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput! });
		} else if (block.type === "toolCall") {
			c.turnSawToolCall = true;
			const argStream = c.turnToolArgStreams.get(block);
			c.turnToolArgStreams.delete(block);
			// CC's finished tool_use (already in assistantSteps) carries the input it
			// runs and records, e.g. "5" converted for an integer param. Copied so pi
			// can change its arguments without changing the recorded step.
			const finished = c.assistantSteps.get(c.turnStreamMessageId!)?.content
				.find((b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall" && b.id === block.id);
			if (finished) block.arguments = { ...finished.arguments };
			else {
				if (argStream?.text) {
					const { arguments: parsed, argumentsError } = argStream.finish();
					block.arguments = mapToolArgs(block.name, parsed);
					if (argumentsError) block.argumentsError = argumentsError;
				} else {
					block.arguments = mapToolArgs(block.name, block.arguments);
				}
			}
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput! });
		}
		return;
	}

	if (event?.type === "message_delta") {
		c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
		if (event.usage) recordUsage(c.turnOutput, event.usage, model, c.piSessionId);
		return;
	}

	if (event?.type === "message_stop") {
		dropUnfinishedStreamBlocks(c, `message_stop for ${c.turnStreamMessageId}`);
		c.turnStreamOpen = false;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall) {
		// Tool call complete — end this pi stream. The SDK will still yield an
		// assistant message for this turn, but currentPiStream=null causes
		// consumeQuery to skip it. The MCP handler blocks the generator until
		// pi delivers the tool result via the next streamSimple call.
		endToolUseTurn(c);
		return;
	}
}

/** Remove the blocks of the message that just stopped which never got their own
 *  content_block_stop, because the stream was cut inside them. A tool call left
 *  that way carries whatever JSON survived the cut — `{}` when no delta landed at
 *  all — under an id Claude Code drops from its own conversation before resuming
 *  the turn, so it will never dispatch that id and nothing could answer a result
 *  keyed to it; pi would reject the call, and its result would sit unmatched while
 *  the resumed call waited in a handler. A thinking block left that way has no
 *  signature.
 *
 *  Per block rather than per message: Claude Code keeps the blocks that did
 *  complete, tool calls included, and one it dispatched while pi was never told is
 *  the same deadlock the other way round. Nothing here ends the pi turn — with no
 *  finished tool call left the resume is more of this same turn, and a turn ended
 *  here would leave the real call with no stream to arrive on. */
function dropUnfinishedStreamBlocks(c: QueryContext, why: string): void {
	const dropped: string[] = [];
	for (let i = c.turnBlocks.length - 1; i >= c.turnStreamBlockStart; i--) {
		// `index` is deleted at content_block_stop, so it marks a block that never closed.
		if (c.turnBlocks[i].index === undefined) continue;
		dropped.push(`${c.turnBlocks[i].type}${c.turnBlocks[i].id ? `[${c.turnBlocks[i].id}]` : ""}`);
		c.turnToolArgStreams.delete(c.turnBlocks[i]);
		c.turnBlocks.splice(i, 1);
	}
	if (!dropped.length) return;
	c.turnToolCallIds = c.turnBlocks.filter((b: any) => b.type === "toolCall").map((b: any) => b.id);
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
}

/** Remove the blocks a stream Claude Code abandoned mid-message. Their own
 *  content_block_stop never came, so a thinking block has no signature and a tool
 *  call is one CC will never dispatch; left in, pi would run the tool and the turn
 *  would wait on a handler that never comes, or the next request would replay a
 *  broken block.
 *  The fallback then restarts those indices. pi's normal provider path tolerates that;
 *  pi-agent-core's experimental harness frame encoder keys blocks by contentIndex and
 *  rejects a repeated start, so it would need a change there to drive this provider. */
function dropAbandonedStreamBlocks(c: QueryContext, why: string): void {
	const dropped = c.turnBlocks.splice(c.turnStreamBlockStart);
	for (const block of dropped) c.turnToolArgStreams.delete(block);
	c.turnAssistantIds = c.turnAssistantIds.filter((id) => id !== c.turnStreamMessageId);
	c.turnToolCallIds = [];
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
	c.turnStreamOpen = false;
}

// The SDK always yields `assistant` messages (completed content blocks) after streaming.
// When stream_events already delivered the content, this is a no-op. But after
// resetTurnState (e.g. tool result delivery), if the next turn's assistant message
// arrives before any stream_events, this is the primary content path. Must maintain
// the same stream lifecycle as processStreamEvent — including ending the stream on
// tool_use to prevent deadlock with the MCP handler.
//
// It is also the content path when a stream stalls: Claude Code drops it and asks
// again without streaming ("Error streaming, falling back to non-streaming mode"),
// and the answer arrives one assistant message per content block, all under a new
// message id, with no stream_events of its own. turnSawStreamEvent is already set
// by the dead stream, so gating on it alone dropped that message: its tool calls
// never reached pi, CC sat in the MCP handler waiting for their results, and the
// turn hung on "Working" until the user aborted it.
function processAssistantMessage(message: SDKMessage, model: Model<any>, customToolNameToPi: Map<string, string>, c: QueryContext): void {
	const assistantMsg = (message as any).message;
	if (!assistantMsg?.content) return;
	// Claude Code reports API failures and its own quota/context notices as a
	// `<synthetic>` assistant message: a report, not model output. Streaming its text
	// pins the turn's output before the failure it describes, and a consumer that only
	// fails over before output commits (pi-model-fallback-alias) then cannot reach the
	// next provider. Keep the wording on the failed turn — the error event carries it —
	// but emit no events, so the turn still reads as a call that produced no output.
	// Issue #162.
	if (assistantMsg.model === "<synthetic>") {
		// The report can follow a stalled stream whose non-streaming retry also failed;
		// drop the abandoned partial blocks (unsigned thinking, a tool call CC will never
		// dispatch) the way the fallback path below would.
		if (c.turnSawStreamEvent && c.turnStreamOpen) dropAbandonedStreamBlocks(c, "synthetic failure report");
		for (const block of assistantMsg.content) {
			if (block.type === "text" && block.text) c.turnBlocks.push({ type: "text", text: block.text });
		}
		if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);
		return;
	}
	const id = assistantMsg.id;
	if (c.turnSawStreamEvent && (!id || id !== c.turnFallbackMessageId)) {
		// Same id was already delivered; a new id is CC's non-streaming fallback.
		// Drop the stalled stream's partial blocks if it never stopped. Deliberately
		// deliver even if it stopped, at the risk of duplication if CC renumbers it.
		if (!id || !c.turnStreamMessageId || id === c.turnStreamMessageId) return;
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `non-streaming fallback ${id}`);
		c.turnFallbackMessageId = id;
	}
	// Later blocks of the same id continue the message rather than starting it over.
	if (id !== c.turnStreamMessageId) {
		c.turnStreamMessageId = id;
		if (id && !c.turnAssistantIds.includes(id)) c.turnAssistantIds.push(id);
		c.turnToolCallIds = [];
	}
	for (const block of assistantMsg.content) {
		if (block.type === "text" && block.text) {
			pushTextBlock(c, block.text);
		} else if (block.type === "thinking") {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput! });
			if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput! });
			c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput! });
		} else if (block.type === "tool_use") {
			const piName = piToolNameFor(block.name, customToolNameToPi);
			if (!piName) {
				continue;
			}
			ensureTurnStarted(c);
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(block.id);
			c.turnBlocks.push({
				type: "toolCall", id: block.id,
				name: piName,
				arguments: mapToolArgs(piName, block.input),
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput! });
			c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock as any, partial: c.turnOutput! });
		}
	}
	if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);

	// End the stream on tool_use, same as processStreamEvent's message_stop handler.
	if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) endToolUseTurn(c);
}

/** Errors of queries that ended on a tool call Claude Code rejected while pi was
 *  running it, by pi session. That session's next provider call takes its entry. */
const rejectedToolCalls = new Map<string | null, { toolCallId: string; error: string }>();

/** Claude Code's own tool_result for a call of the current message that never
 *  reached our MCP handler: CC rejected it (a permission rule, a hook, input
 *  that is not JSON). Never matches an unserved tool name (pi never gets that
 *  id) or what CC writes for a dispatched call on interrupt. */
function toolCallRejection(message: SDKMessage, c: QueryContext): { toolCallId: string; describe: (when: string) => string } | undefined {
	if (message.type !== "user" || message.parent_tool_use_id !== null || !Array.isArray(message.message.content)) return undefined;
	const block = message.message.content.find((b) => b.type === "tool_result" && c.turnToolCallIds.includes(b.tool_use_id) && !c.dispatchedToolCalls.has(b.tool_use_id));
	if (block?.type !== "tool_result") return undefined;
	const id = block.tool_use_id;
	const call = [...c.assistantSteps.values()].flatMap((step) => step.content).find((b) => b.type === "toolCall" && b.id === id);
	if (call?.type !== "toolCall") throw new Error(`Claude Code answered tool call ${id}, but its assistant message never arrived`);
	const reason = typeof block.content === "string" ? block.content : (block.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
	return { toolCallId: id, describe: (when) => `Claude Code rejected pi's tool call "${call.name}" ${when}. Claude Code said: ${JSON.stringify(reason.trim())}` };
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
async function consumeQuery(
	sdkQuery: ReturnType<typeof query>,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	wasAborted: () => boolean,
	queryCtx: QueryContext,
): Promise<{ capturedSessionId?: string; failure?: Error }> {
	let capturedSessionId: string | undefined;
	let failure: Error | undefined;

	for await (const message of sdkQuery) {
		if (wasAborted() || queryCtx.discarded) break;
		const rejection = toolCallRejection(message, queryCtx);
		if (rejection) {
			// Stop CC even if pi already returned its result: CC could retry a tool
			// pi executed. If pi is still running it, its next provider call fails on
			// the note. An open stream fails now; its blocks stay so queued event
			// indices remain valid.
			const running = !queryCtx.currentPiStream;
			const beforePi = queryCtx.turnBlocks.some((b: any) => b.id === rejection.toolCallId);
			const error = rejection.describe(running ? "after pi had started running it" : beforePi ? "before pi started running it" : "after pi ran it");
			if (running) rejectedToolCalls.set(queryCtx.piSessionId, { toolCallId: rejection.toolCallId, error });
			// Commit before another call can sync, and prevent the SDK finalizer from
			// committing again with the old state identity. Stop the child before pi
			// sees the error so CC cannot send another request during teardown.
			queryCtx.commitRecording?.(true);
			queryCtx.discarded = true;
			activeQueryContexts.delete(queryCtx);
			queryCtx.stopProcess?.();
			if (queryCtx.currentPiStream && queryCtx.turnOutput) {
				queryCtx.turnOutput.stopReason = "error";
				queryCtx.turnOutput.errorMessage ??= error;
				endCurrentPiStream(queryCtx, { type: "error", reason: "error", error: queryCtx.turnOutput });
			}
			break;
		}
		tapRecording(message, customToolNameToPi, queryCtx);
		await reportHeldRateLimit(queryCtx, model);
		if (wasAborted() || queryCtx.discarded) break;
		// Everything below the currentPiStream guard is content, which there is
		// nowhere to put once a turn has ended on a tool call. Handle lifecycle
		// messages before that gate:
		//
		// - stdin: nothing else closes the CLI's stdin now that the prompt is a
		//   streamed generator (isSingleUserTurn=false), so missing this hangs the query.
		// - the failure a `result` carries: it is the only record that the turn
		//   failed at all. Behind the guard, a 429 arriving at a tool boundary
		//   logged nothing. It fails turnOutput only while the turn's stream is
		//   open; once ended, turnOutput is the message pi already recorded.
		// - rate-limit events: notifications to the user, which are most likely to
		//   fire during exactly the long tool-using turns the guard was skipping.
		let resultError: string | undefined;
		if (message.type === "result") {
			queryCtx.sawResult = true;
			resultError = resultErrorText(message);
			// A result ends a turn, not necessarily the query: steers not yet replayed
			// can still start a later turn.
			if (resultError !== undefined || queryCtx.pendingSteerUuids.size === 0) queryCtx.promptStream?.end();
			if (resultError !== undefined) {
				// Consume the rejection alongside the failure it caused, so a later
				// unrelated failure on this query doesn't inherit the label.
				if (queryCtx.rateLimitRejection) {
					resultError = describeRateLimitFailure(queryCtx.rateLimitRejection, resultError);
					queryCtx.rateLimitRejection = null;
				} else if (resultError.includes("out of extra usage") && !extraUsageByChoice(model, longContextSettings)) {
					// Extra Usage off or empty, and no plan window was rejected first.
					resultError += ` (${THIRD_PARTY_SUSPECT})`;
				}
				if (queryCtx.turnOutput && queryCtx.currentPiStream) {
					queryCtx.turnOutput.stopReason = "error";
					queryCtx.turnOutput.errorMessage = resultError;
				}
				// The failure ends the query. Closing stdin does not: Claude Code still
				// runs a steer it had queued, and that turn's stop reason would overwrite
				// this one. The caller commits and tears the query down as a failed one.
				failure = new Error(resultError);
				break;
			}
		}
		if (message.type === "rate_limit_event") {
			const info = (message as any).rate_limit_info;
			if (info) queryCtx.heldRateLimit = info;
			await reportHeldRateLimit(queryCtx, model);
			if (wasAborted() || queryCtx.discarded) break;
			// CC sets isUsingOverage only when a rejected plan window is served from Extra
			// Usage; overageInUse alone means the request was billed there anyway.
			if (info?.overageInUse === true && info.status !== "rejected" && info.isUsingOverage !== true
				&& !extraUsageByChoice(model, longContextSettings) && !queryCtx.warnedUnplannedOverage) {
				queryCtx.warnedUnplannedOverage = true;
				notice(`Claude Code request billed to Extra Usage: ${THIRD_PARTY_SUSPECT}, or this model needs usage credits on your plan`);
			}
			if (info?.status === "rejected") {
				// Held so the failure Claude Code sends next can be named as a rate limit.
				queryCtx.rateLimitRejection = info;
				// Lyrica's plan wait (docs/models.md, "Subscription plans") tells the user; this only names the failure.
				if (info.isUsingOverage) notice(`Claude plan limit reached (${info.rateLimitType ?? "unknown"}): requests are now billed to Extra Usage`);
			}
			continue;
		}
		if (message.type === "system" && message.subtype === "init") {
			capturedSessionId = message.session_id;
		}
		if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				break;
			case "assistant":
				// A completed echo can trail tool-result delivery. Record it for
				// its original step, never render it again into the new pi stream.
				if (!queryCtx.assistantSteps.get(message.message.id)?.emitted) processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				break;
			case "result": {
				// The failure itself was recorded above the guard, along with the served
				// context window. What is left here is the success path: push the result
				// text when no assistant message already delivered it.
				if (resultError === undefined && !queryCtx.turnSawStreamEvent && !queryCtx.turnStarted && message.subtype === "success") {
					pushTextBlock(queryCtx, message.result || "");
				}
				break;
			}
			case "system":
				break;
			case "user":
				// Prompt/tool-result echoes have no content events to emit. With
				// replay-user-messages, queued steers also arrive as user replays;
				// their lifecycle acknowledgement is handled above the stream guard.
				break;
			default:
				break;
		}
	}

	return { capturedSessionId, failure };
}

/** The trailing user turn as content blocks, or null if there isn't one.
 *  Blocks rather than text so image steers keep their images. */
function steerBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	const blocks = extractUserPromptBlocks(messages);
	if (blocks) return blocks;
	const text = extractUserPrompt(messages);
	return text ? [{ type: "text", text }] : null;
}

/** Releases this turn's tool results to their MCP handlers, after first pushing
 *  any steer to CC.
 *
 *  The ordering is mandatory, not an optimization. The steer and the MCP tool
 *  result travel back to CC over the same stdin FIFO. Awaiting the push ack
 *  (which resolves only once the SDK's write to stdin completed) before
 *  resolving any handler guarantees CC enqueues the steer *before* it reads the
 *  tool result, so its post-tool-call drain sees it and acts on it this turn.
 *  Resolve first and the steer misses the drain, silently degrading to
 *  follow-up semantics.
 *
 *  Both the post-tool-call drain and the FIFO ordering are CC CLI internals,
 *  not SDK contract — tests/int-tool-message.mjs is the tripwire if they move. */
async function deliverToolResults(
	c: QueryContext,
	results: McpResult[],
	steer: ContentBlockParam[] | null,
	contextLength: number,
	messages?: Context["messages"],
): Promise<void> {
	if (messages) c.recording.results(messages);
	if (steer) {
		if (c.promptStream) {
			const uuid = randomUUID();
			// Register before awaiting stdin: a result can arrive during the write.
			c.pendingSteerUuids.add(uuid);
			if (messages) c.recording.users(messages, turnStart(messages), uuid, false);
			try {
				await c.promptStream.push({ ...userMessage(steer, "next"), uuid });
			} catch (error) {
				// No replay acknowledgement means no coverage slot. The next sync
				// imports the steer from pi instead of trusting this write.
				c.pendingSteerUuids.delete(uuid);
			}
		}
	}
	for (const result of results) {
		const id = result.toolCallId;
		if (id && c.pendingToolCalls.has(id)) {
			const pending = c.pendingToolCalls.get(id)!;
			c.pendingToolCalls.delete(id);
			pending.resolve(result);
		} else if (id) {
			c.pendingResults.set(id, result);
		}
	}
	if (c.pendingToolCalls.size > 0) {
		notice(`Claude plan: ${c.pendingToolCalls.size} tool handler(s) still waiting; the provider may be stuck`);
	}
}

/** Abort teardown for one query: settle everything that would otherwise be left
 *  awaiting a subprocess we are about to kill. The pump abandons iteration on
 *  abort, so an in-flight prompt-stream push would hang forever and take
 *  tool-result delivery with it. */
function drainForAbort(c: QueryContext, promptStream: PromptStream): void {
	promptStream.fail(new Error("Operation aborted"));
	c.releasePendingToolCalls("Operation aborted");
}

/** The prompt a continuation query is opened with: the pi turn goes on, but its
 *  last message is a tool result rather than a prompt, and query() cannot resume
 *  a session without one. */
const CONTINUE_AFTER_REWRITE_PROMPT =
	"[Your context was compacted. What precedes this is a summary plus the most recent messages, "
	+ "ending with the tool result you were waiting for. Continue the task from there.]";

/** The prompt a resumed tool result is opened with: no query of this process
 *  was parked on it (a restart, a crash, a stall), so the turn goes on from
 *  history that ends at the result. */
const CONTINUE_AFTER_RESUME_PROMPT =
	"[Your session was interrupted and resumed. What precedes this ends with the tool result "
	+ "you were waiting for. Continue the task from there.]";

/** Drop a Claude Code query parked at a tool boundary whose conversation pi has
 *  since rewritten (/compact, tree navigation).
 *
 *  Delivering the turn's tool result into that query hands Claude Code the
 *  context pi just shrank: one pi turn is one CC query, and the query keeps its
 *  own context inside the CLI whatever pi does to its transcript. It answers off
 *  the pre-compaction conversation, reports the pre-compaction usage back, and pi
 *  crosses the same threshold at the next boundary — measured as one compaction
 *  per tool call with usage never dropping (issue #101). Dirty-tail marking
 *  alone does not prevent it: tool-result delivery never runs session sync.
 *
 *  The caller then takes the fresh-query path, where REBUILD imports pi's
 *  rewritten history — this tool result included, since it is already in that
 *  history — so the turn continues instead of ending here. Nothing is lost by
 *  killing the subprocess: pi owns the only copy of the conversation that counts. */
function discardRewrittenQuery(c: QueryContext): void {
	// A failed commit reaches the caller, but never leaves the query parked.
	try { c.commitRecording?.(true); }
	finally { dropParkedQuery(c); }
}

function dropParkedQuery(c: QueryContext): void {
	c.discarded = true;
	c.activeQuery = null;
	activeQueryContexts.delete(c);
	c.turnToolCallIds = [];
	c.promptStream?.fail(new Error("conversation rewritten"));
	c.promptStream = null;
	c.releasePendingToolCalls("Context changed; this query was discarded.");
	// Null when no query is running (a context discarded before launch).
	c.stopProcess?.();
	if (c.currentPiStream && c.turnOutput) {
		c.turnOutput.stopReason = "error";
		c.turnOutput.errorMessage = "Conversation replaced";
		endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
	}
	if (c.piSessionId) historyRewrittenBySession.delete(c.piSessionId);
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. */
function streamClaudeAgentSdk(user: ClaudePlanUser, model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	// pi hands providers a transcript (prompt/tools folded into system messages) — fold it
	// back out to the prompt/tools fields every syncSharedSession call below assumes (issue #106).
	context = toBridgeContext(context);
	// The plain prompt option: Claude Code's own prompt alone, none of the agent's. A one-off call (a title, a page read, a look,
	// a summary) keeps its prompt, which is its whole instruction.
	if (user.plain() && options?.sessionId && options.cacheRetention !== "none") context = { ...context, systemPrompt: undefined };
	if (options?.sessionId) bindSessionDirs(options.sessionId, user.dirs);

	// Pi's compaction, branch-summary and bug-report calls use cacheRetention:"none"
	// in completeSummarization. Their prompts are one-off, so route them to an isolated
	// persistSession:false CC process without session sync.
	if (options?.cacheRetention === "none") {
		return isolatedStreamFn(user, model, context, options);
	}

	if (options?.sessionId) noticeDroppedTurn(options.sessionId, context.messages);

	const stream = createAssistantMessageEventStream();
	// Report a failure before any query exists on the stream, as pi-ai's provider
	// contract expects, rather than as a synchronous exception.
	const failBeforeQuery = (err: unknown) => {
		const output = newAssistantOutput(model, "", "error", errorMessage(err));
		queueMicrotask(() => endStream(stream, { type: "error", reason: "error", error: output }));
		return stream;
	};

	const lastMsgRole = context.messages[context.messages.length - 1]?.role;

	// The result of a call Claude Code rejected while pi ran it ends the turn with
	// that error. Taken on every call, so it never outlives this one, and checked
	// before routing: the ending query can still look parked on the call. An aborted
	// run fails the same way, since the rejection is what ended the query.
	const rejected = rejectedToolCalls.get(options?.sessionId ?? null);
	rejectedToolCalls.delete(options?.sessionId ?? null);
	if (rejected && extractAllToolResults(context).some((r) => r.toolCallId === rejected.toolCallId)) {
		return failBeforeQuery(new Error(rejected.error));
	}

	const allResults = activeQueryContexts.size > 0 ? extractAllToolResults(context) : [];
	let resultCtx = allResults.length > 0 ? contextForToolResults(allResults, options?.sessionId ?? null) : undefined;

	// pi rewrote its history while this query sat parked at a tool boundary, so the
	// query answers about a conversation that no longer exists. Discard it and let
	// this tool result carry the turn into a fresh query over the rewritten history.
	// The staleness mark is per pi session: a subagent's compaction (its own
	// AgentSession, sharing this process) must not discard the parent's parked
	// query, and vice versa. Extensions can also edit the selected history without
	// a rewrite event; compare the live prefix before feeding this query a result.
	let divergence: ReturnType<LiveRecording["divergence"]>;
	try {
		divergence = resultCtx && !resultCtx.historyStale ? resultCtx.recording.divergence(nonSystemMessages(context.messages)) : undefined;
	} catch (error) {
		try { discardRewrittenQuery(resultCtx!); }
		catch (discardError) { return failBeforeQuery(discardError); }
		return failBeforeQuery(error);
	}
	const rewrittenUnderQuery = Boolean(resultCtx && (resultCtx.historyStale || divergence !== undefined));
	if (resultCtx && rewrittenUnderQuery) {
		try { discardRewrittenQuery(resultCtx); }
		catch (error) { return failBeforeQuery(error); }
		resultCtx = undefined;
	}


	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	// The parked query keeps the system prompt it started with: a mid-run prompt change
	// (a setActiveTools re-render, now that pi's tools and rules are forwarded) reaches
	// CC only at the next fresh query, which full-imports.
	if (resultCtx) {
		claimCurrentPiStream(stream, "tool-result", resultCtx, options);
		resultCtx.resetTurnState(model);
		resultCtx.bindRunSignal?.(options?.signal, stream);
		// User messages (steer/followUp) pi injected into context during the
		// active query: a steer sent while a tool was executing, drained by pi at
		// the turn boundary and appended alongside the tool result.
		const steer = lastMsgRole === "user" ? steerBlocks(context.messages) : null;
		// Delivery is async because the steer must reach CC's stdin *before* the
		// tool result does — see deliverToolResults. Detached so the provider
		// still returns its stream synchronously.
		void deliverToolResults(resultCtx, allResults, steer, context.messages.length, context.messages);
		return stream;
	}

	// --- Orphaned tool result (e.g. user aborted a tool call) ---
	// The query is gone but pi still delivered the result. Nothing to do — just
	// emit end_turn so pi waits for the next real user message. The discard
	// branch above already siphoned off the stale-query case, which goes on to a
	// rebuild instead — that one has somewhere to deliver the result to.
	// Only when this call's own signal is aborted: after an abort during a tool
	// call, pi calls back with the run's (already aborted) signal. A result that
	// arrives otherwise -- after a restart (a durable host resuming a run), a
	// crash, a stall, or an overflow/quota retry -- has no parked query either, and
	// falls through to the fresh-query path, which resumes the CC session and
	// delivers it.
	const lastMsg = context.messages[context.messages.length - 1];
	const unparkedToolResult = lastMsg?.role === "toolResult" && !rewrittenUnderQuery;
	if (unparkedToolResult && options?.signal?.aborted) {
		// No query owns this result, so there is no context to reset: resetTurnState
		// on a live parent's context would replace its turnOutput mid-stream,
		// stranding the blocks it had already emitted.
		const message = newAssistantOutput(model, "", "stop");
		queueMicrotask(() => endStream(stream, { type: "done", reason: "stop", message }));
		return stream;
	}

	// A fresh request replaces a parked query of this same pi session. Its
	// synchronous progress commit happens before sync takes a state identity.
	try {
		if (options?.sessionId) for (const parked of [...activeQueryContexts]) {
			if (parked.piSessionId === options.sessionId) discardRewrittenQuery(parked);
		}
	} catch (error) { return failBeforeQuery(error); }

	// --- Fresh query ---

	// 1. Reentrant queries get their own QueryContext so background subagents can
	//    run concurrently with the parent query.
	const queryCtx = new QueryContext();

	// Tools and trace readiness are resolved before anything is claimed or reset, so a
	// failure here leaves no half-built query behind -- in particular no stream claimed on
	// the shared context that nobody will ever end.
	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context);
	// pi's own prompt, whole: toBridgeContext joined pi's sections via pi-ai. No
	// capture lookup -- the prompt is forwarded as-is, as the preset's append by
	// default or as a plain string when provider.systemPromptPreset is off.
	try {
	} catch (err) {
		return failBeforeQuery(err);
	}
	const systemPromptText = context.systemPrompt;

	queryCtx.piSessionId = options?.sessionId ?? null;
	queryCtx.resetTurnState(model);
	claimCurrentPiStream(stream, "fresh-query", queryCtx, options);
	activeQueryContexts.add(queryCtx);
	let createdBeforeLaunch: { id: string; cwd: string } | undefined;
	void (async () => {
		await waitForSessionWriter(sessionStateFor(queryCtx.piSessionId)?.ccSessionId, options?.signal);
		if (queryCtx.discarded) return;

		const cwd = user.dirs.work;
		// cliModel is the actual id sent to Claude Code (may carry [1m]); model.id is the
		// pi-registered id. Log cliModel so debug lines reflect what CC actually received.
		const cliModel = claudeCodeModelId(model, longContextSettings);
		// Which pi session this query serves — the attribution key for history
		// rewrites (session_compact / session_tree) and for SessionState above.
		const piSessionId = options?.sessionId ?? null;
		// Read before the consume below: with no query parked (an overflow retried
		// after compaction), the session's mark is the only sign of the rewrite.
		const historyRewritten = rewrittenUnderQuery || (piSessionId !== null && historyRewrittenBySession.has(piSessionId));
		const promptDigest = createHash("sha256").update(JSON.stringify([SYSTEM_PROMPT_PRESET, systemPromptText ?? ""])).digest("hex");
		const promptBlocks = extractUserPromptBlocks(context.messages);
		let promptText = extractUserPrompt(context.messages) ?? "";
		if (!promptText && !promptBlocks && (historyRewritten || unparkedToolResult)) {
			promptText = historyRewritten ? CONTINUE_AFTER_REWRITE_PROMPT : CONTINUE_AFTER_RESUME_PROMPT;
		}

		const claudeExecutable = user.executable;
		const executable = claudeCodeProgram(claudeExecutable);
		// After a user or tool-result record, opening on stdin makes CC insert a
		// synthetic "No response requested." assistant reply. Write the prompt into
		// the transcript instead and let the bundled CC resume it (#274). An
		// alternate binary keeps the stdin path; it may not support this contract.
		const prompt = promptBlocks ?? promptText;
		const inlinePrompt = !claudeExecutable && prompt && canResumeInline(prompt) ? prompt : undefined;
		const syncResult = syncSharedSession(context.messages, cwd, customToolNameToSdk, cliModel, piSessionId, user.dirs.config, promptDigest, inlinePrompt);
		if (syncResult.created) {
			createdBeforeLaunch = { id: syncResult.targetSessionId, cwd };
			startedTranscripts.add(syncResult.targetSessionId);
		}
		// This query starts from the history pi has now: consume this session's
		// armed rewrite — a sibling pi session's stays armed for its own queries.
		if (piSessionId) historyRewrittenBySession.delete(piSessionId);
		const { sessionId: resumeSessionId, inlinePromptUuid } = syncResult;
		const recording = queryCtx.recording = new LiveRecording(syncResult.recorded, nonSystemMessages(context.messages));

		// Guard: empty prompt means the last context message isn't a user message.
		// This should never happen with per-query state.
		if (!promptText && !promptBlocks) {
			// Recover: use a continuation prompt so the SDK doesn't send an empty text block
			promptText = "[continue]";
		}

		// Always stream the prompt rather than passing a string: a parked input
		// generator is what lets us write steers to CC's stdin mid-turn. The cost is
		// that `isSingleUserTurn` is false, so the SDK no longer closes stdin on the
		// first result — consumeQuery ends the stream explicitly instead, or the
		// query would never terminate.
		const promptStream = makePromptStream();
		const stdinPromptUuid = randomUUID();
		const promptUuid = inlinePromptUuid ?? stdinPromptUuid;
		// A durable tool-result continuation has no user slot. Its synthetic
		// instruction belongs to the following assistant's boundary, not the
		// imported prior result: cuts before that assistant stop before the prompt.
		// Like a steer, the prompt is recorded only on CC's replay acknowledgement
		// or, when CC never replays it, on the query's first output (tapRecording):
		// a stdin write does not prove CC persisted its record.
		recording.users(context.messages, turnStart(context.messages), promptUuid, false, false);
		queryCtx.turnOpener = promptUuid;
		if (!inlinePromptUuid) {
			// A rejected push fails the query on its own.
			void promptStream.push({ ...userMessage(promptBlocks ?? [{ type: "text", text: promptText }]), uuid: stdinPromptUuid }).catch(() => {});
		}
		queryCtx.promptStream = promptStream;
		const mcpServers = buildMcpServers(mcpTools, queryCtx);

		const effort = effortForReasoning(model, options?.reasoning);
		const thinking = thinkingForReasoning(model, options?.reasoning);

		const extraArgs: Record<string, string | null> = { "replay-user-messages": null };
		// Opus 4.7 defaults thinking.display to "omitted" (empty thinking text in stream).
		// Force summarized so thinking_delta events arrive. See anthropics/claude-agent-sdk-python#830.
		if (effort) extraArgs["thinking-display"] = "summarized";

		// Suppress claude.ai cloud MCP servers (Figma/Canva/etc. auto-discovered via OAuth
		// when the user is logged into Anthropic). These are a separate code path from
		// filesystem MCP and are NOT blocked by --strict-mcp-config or settingSources.
		// The native CC binary gates them on env var ENABLE_CLAUDEAI_MCP_SERVERS: setting it
		// to "0"/"false"/"no"/"off" makes the loader return early before any cloud fetch.
		// DISABLE_AUTO_COMPACT=1: pi owns context-management and propagates its own
		// /compact via session_compact (claudePlanEvents.compacted). Letting CC
		// also autocompact would double-flush the prompt cache and races pi's
		// threshold with CC's, including CC's anti-thrashing guard (issue #8).
		// Manual /compact in CC still works (we never invoke it).
		const baseEnv = ccChildEnv(user.dirs, inlinePromptUuid ? { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1" } : {});
		// CC_CHILD_ENV ages every interrupted turn out (MAX_AGE_MS=1, #145); lift it
		// only for queries we explicitly want Claude Code to resume (#274).
		const childEnv = inlinePromptUuid ? { ...baseEnv, CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0" } : baseEnv;
		// Its error output is read and dropped: it can quote the conversation.
		const childProcess = new QueryProcess();
		const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
			cwd,
			env: childEnv,
			tools: [],
			permissionMode: "bypassPermissions",
			includePartialMessages: true,
			// No setting sources: no settings file anywhere can add hooks, an apiKeyHelper,
			// env, plugins or MCP servers. Its only sign-in is the user's own, in their folder.
			settingSources: [] as SettingSource[],
			// MCP auto-loading suppression: --strict-mcp-config makes the binary use ONLY the
			// mcpServers passed here (the agent's tools) and ignore every MCP entry on disk.
			strictMcpConfig: true,
			// includeGitInstructions:false drops the gitStatus block from the preset.
			// That block is the trailing suffix of the cached system block, and a
			// git-state transition (new file, staging, commit) rewrites it — busting
			// the prompt cache for the whole conversation from there on (see
			// diag/probe-git-cache.mjs). The bridge re-invokes CC per turn, so this
			// hit on every transition. Cost here is nil: the setting also strips
			// CC's git-workflow guidance from its Bash tool prompt, but the provider
			// path runs CC with `tools: []`, so those definitions never ship.
			settings: {
				autoMemoryEnabled: false,
				claudeMdExcludes: CLAUDE_MD_EXCLUDES,
				includeGitInstructions: false,
				// A user's output style is persona text written for standalone Claude Code; pi owns the persona here.
				outputStyle: "default",
			},
			// Over stdin: other accounts of the machine can read a command line.
			settingsDelivery: "initialize",
			systemPrompt: { type: "preset", preset: SYSTEM_PROMPT_PRESET, append: systemPromptText ?? undefined },
			model: cliModel,
			extraArgs,
			...(effort ? { effort } : {}),
			...(thinking ? { thinking } : {}),
			...(mcpServers ? { mcpServers } : {}),
			...(resumeSessionId ? { resume: resumeSessionId } : {}),
			...(syncResult.forkAt ? { forkSession: true, resumeSessionAt: syncResult.forkAt } : {}),
			// --session-id names a fresh launch or a fork's target; a prewritten
			// import resumes its own id, and CC rejects --session-id beside it.
			...(syncResult.created && (!resumeSessionId || syncResult.forkAt) ? { sessionId: syncResult.targetSessionId } : {}),
			pathToClaudeCodeExecutable: executable,
			spawnClaudeCodeProcess: childProcess.spawn,
		};

		// 3. Start SDK query and claim it for this context
		let wasAborted = false;
		const stopWriting = () => { sessionWriters.set(syncResult.targetSessionId, childProcess.exited); };
		// Only while the slot is still ours: a later query may already have claimed it.
		const releaseWriter = () => {
			if (sessionWriters.get(syncResult.targetSessionId) === childProcess.exited) sessionWriters.delete(syncResult.targetSessionId);
		};
		let sdkQuery: ReturnType<typeof query>;
		try { sdkQuery = queryImpl({ prompt: promptStream.stream, options: queryOptions }); }
		catch (error) {
			stopWriting();
			childProcess.terminate();
			await childProcess.exited;
			releaseWriter();
			// The outer catch deletes the session this sync created (createdBeforeLaunch).
			throw error;
		}
		createdBeforeLaunch = undefined;
		let expectedState = syncResult.state;
		/** The latest snapshot this query committed and has not saved yet. */
		let unsaved: SessionState | null = null;
		// Every commit ends this query's writing (abort, discard, failure, completion),
		// so later readers of its file wait for the child to exit. Memory is
		// authoritative at once; the file is saved after exit (persistRecording).
		const commitRecording = (dirty: boolean) => {
			stopWriting();
			// Costs the next turn a prefix-write; diag/audit-cache.mjs fails on it.
			if (piSessionId == null || sessionStateFor(piSessionId) !== expectedState || (syncResult.created && !recording.hasProgress)) return;
			const state: SessionState = { ...copyRecording(recording.recorded), ccSessionId: syncResult.targetSessionId, cwd, model: cliModel, promptDigest,
				dirtyTail: dirty || queryCtx.historyStale || recording.hasGaps };
			setSessionStateFor(piSessionId, state);
			expectedState = unsaved = state;
		};
		// A replayed uuid can precede its record on disk, so a pointer saved before
		// exit could outlive a crash naming records that never land. Save once per
		// snapshot, after the child exits, and only while it is still the current one.
		const persistRecording = async () => {
			sdkQuery.close();
			childProcess.close();
			await childProcess.exited;
			const state = unsaved;
			unsaved = null;
			if (!state || sharedSessions.get(piSessionId!) !== state) return;
			saveSessionState(dirsOf(piSessionId!).sessions, piSessionId!, state);
			// The transcript this one took the place of holds the conversation too, and no pointer names it now.
			const replaced = syncResult.state;
			if (replaced && replaced.ccSessionId !== state.ccSessionId) deleteSession(replaced.ccSessionId, replaced.cwd, user.dirs.config);
		};
		queryCtx.commitRecording = commitRecording;
		queryCtx.activeQuery = sdkQuery;

		// 4. Capture context for abort handling
		const abortCtx = queryCtx;

		const requestAbort = () => {
			stopWriting();
			// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
			// Both are needed — interrupt alone lets the current API call finish.
			void sdkQuery.interrupt().catch(() => {});
			try { sdkQuery.close(); } catch {}
			childProcess.close();
		};
		queryCtx.stopProcess = requestAbort;
		const onAbort = () => {
			if (wasAborted || queryCtx.discarded) return;
			wasAborted = true;
			// The final snapshot for an aborted query; a failed commit still tears it
			// down, then surfaces.
			try { commitRecording(true); }
			finally {
				activeQueryContexts.delete(abortCtx);
				abortCtx.turnToolCallIds = [];
				drainForAbort(abortCtx, promptStream);
				requestAbort();
			}
		};
		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		// A later run continuing this query from a tool result brings its own signal;
		// only the latest one is bound, and it is unbound when the query ends. Its abort
		// counts only while that run's stream is live: hosts that abort each request's
		// signal after it ends would otherwise kill the query parked at the next tool call.
		let unbindRunSignal = () => {};
		const bindRunSignal = (signal: AbortSignal | undefined, runStream: AssistantMessageEventStream) => {
			unbindRunSignal();
			unbindRunSignal = () => {};
			if (!signal || signal === options?.signal) return;
			const onRunAbort = () => {
				if (!completedStreams.has(runStream as object)) onAbort();
			};
			if (signal.aborted) return onRunAbort();
			signal.addEventListener("abort", onRunAbort, { once: true });
			unbindRunSignal = () => signal.removeEventListener("abort", onRunAbort);
		};
		queryCtx.bindRunSignal = bindRunSignal;

		// Ends the live pi stream with a query failure.
		const failStream = (error: unknown) => {
			queryCtx.activeQuery = null;
			activeQueryContexts.delete(queryCtx);
			if (queryCtx.turnOutput && queryCtx.currentPiStream) {
				queryCtx.turnOutput.stopReason = wasAborted ? "aborted" : "error";
				queryCtx.turnOutput.errorMessage ??= errorMessage(error);
				endCurrentPiStream(queryCtx, { type: "error", reason: wasAborted ? "aborted" : "error", error: queryCtx.turnOutput });
			}
		};
		// A query failure (SDK rejection, error result, abort). onAbort already
		// committed an aborted query's final snapshot. Its save follows child exit
		// in the finally below; a failure there is fatal, never retried.
		const failQuery = (error: unknown) => {
			if (queryCtx.discarded) return;
			try { if (!wasAborted) commitRecording(true); }
			finally { failStream(error); }
		};

		// Background consumer — its recording and CAS token belong to this query.
		void consumeQuery(sdkQuery, customToolNameToPi, model, () => wasAborted, queryCtx)
			.then(async ({ capturedSessionId, failure }) => {
				if (queryCtx.discarded) return;
				if (capturedSessionId && capturedSessionId !== syncResult.targetSessionId) {
					// A protocol violation is fatal and commits nothing, but the turn still ends.
					const error = new Error(`Claude Code initialized unexpected session ${capturedSessionId}; expected ${syncResult.targetSessionId}`);
					failStream(error);
					throw error;
				}
				if (failure) return failQuery(failure);
				if (wasAborted || options?.signal?.aborted) return failQuery(new Error("Operation aborted"));
				if (queryCtx.currentPiStream) recordAssistantEmission(queryCtx);
				commitRecording(!queryCtx.sawResult);
				// Completion waits for the save, so a failed one ends the turn with it.
				try { await persistRecording(); }
				catch (error) {
					failStream(error);
					throw error;
				}
				if (wasAborted) return failQuery(new Error("Operation aborted"));
				queryCtx.activeQuery = null;
				activeQueryContexts.delete(queryCtx);
				finalizeCurrentStream(queryCtx);
			}, failQuery)
			.finally(async () => {
				options?.signal?.removeEventListener("abort", onAbort);
				unbindRunSignal();
				queryCtx.bindRunSignal = null;
				queryCtx.commitRecording = null;
				queryCtx.stopProcess = null;
				promptStream.fail(new Error("query ended"));
				queryCtx.promptStream = null;
				queryCtx.releasePendingToolCalls("Query ended");
				queryCtx.activeQuery = null;
				activeQueryContexts.delete(queryCtx);
				stopWriting();
				try { await persistRecording(); }
				finally {
					// A call outside a pi session (a title, a page read, a look) is never resumed.
					if (syncResult.created && (piSessionId == null || !recording.hasProgress)) deleteSession(syncResult.targetSessionId, cwd, user.dirs.config);
					startedTranscripts.delete(syncResult.targetSessionId);
					releaseWriter();
				}
			});

	})().catch((error) => {
		if (createdBeforeLaunch) {
			deleteSession(createdBeforeLaunch.id, createdBeforeLaunch.cwd, user.dirs.config);
			startedTranscripts.delete(createdBeforeLaunch.id);
		}
		queryCtx.promptStream?.fail(error instanceof Error ? error : new Error(errorMessage(error)));
		queryCtx.promptStream = null;
		if (queryCtx.discarded) return;
		activeQueryContexts.delete(queryCtx);
		const output = newAssistantOutput(model, "", options?.signal?.aborted ? "aborted" : "error", errorMessage(error));
		endStream(stream, { type: "error", reason: output.stopReason as "error" | "aborted", error: output });
		queryCtx.currentPiStream = null;
	});
	return stream;
}

// --- Lyrica's entry points ---

/** One user's Claude plan, as the provider below sees it. */
export interface ClaudePlanUser {
	dirs: ClaudePlanDirs;
	/** The Claude Code program to run; the Agent SDK's own copy when unset. */
	executable?: string;
	/** The plain prompt option (docs/models.md, "Claude on the user's plan"): read at each call. */
	plain: () => boolean;
}

/**
 * Forgets a forgotten thread's Claude plan session (docs/models.md, "Claude on the user's plan"):
 * Claude Code's own transcript of it in the user's config folder, and the pointer to it.
 */
export function forgetClaudePlanSession(dirs: ClaudePlanDirs, piSessionId: string): void {
	const state = loadSessionState(dirs.sessions, piSessionId, () => {});
	if (state) {
		try { deleteSession(state.ccSessionId, state.cwd, dirs.config); } catch { /* already gone */ }
	}
	deleteSessionState(dirs.sessions, piSessionId);
	sessionDirs.delete(piSessionId);
}

/**
 * Forgets every Claude plan session whose pi session isn't in `keep`: threads forgotten while the
 * home was locked, which nothing named when they went. A pointer younger than `minAgeMs` stays, since
 * a thread made since `keep` was read may have one already. Then the transcripts no pointer names go
 * (one a restart cut off, say), but not a running query's. Returns how many went.
 */
export function sweepClaudePlanSessions(dirs: ClaudePlanDirs, keep: Iterable<string>, minAgeMs = 60_000, now = Date.now()): number {
	const kept = new Set([...keep].map((id) => statePath(dirs.sessions, id)));
	let gone = 0;
	for (const name of sessionStateFiles(dirs.sessions)) {
		const path = join(dirs.sessions, name);
		if (kept.has(path)) continue;
		try { if (statSync(path).mtimeMs >= now - minAgeMs) continue; } catch { continue; }
		const state = loadSessionStateAt(path, () => {});
		if (state) {
			try { deleteSession(state.ccSessionId, state.cwd, dirs.config); } catch { /* already gone */ }
		}
		rmSync(path, { force: true });
		gone++;
	}
	const named = new Set(sessionStateFiles(dirs.sessions).map((name) => loadSessionStateAt(join(dirs.sessions, name), () => {})?.ccSessionId));
	const transcripts = getProjectDir(dirs.work, dirs.config);
	let files: string[];
	try { files = readdirSync(transcripts); } catch { return gone; }
	for (const file of files) {
		if (!file.endsWith(".jsonl")) continue;
		const id = file.slice(0, -".jsonl".length);
		if (named.has(id) || startedTranscripts.has(id)) continue;
		try { if (statSync(join(transcripts, file)).mtimeMs >= now - minAgeMs) continue; } catch { continue; }
		deleteSession(id, dirs.work, dirs.config);
		gone++;
	}
	return gone;
}

/** The models Claude Code offers on a plan, as Lyrica's discovery lists them. */
export function claudePlanModels() {
	return applyLongContext(MODELS, longContextSettings);
}

/** The provider's stream for one user's Claude plan endpoint. */
export function claudePlanStream(user: ClaudePlanUser) {
	return (model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => streamClaudeAgentSdk(user, model, context, options);
}

/** Where the bridge's warnings go. */
export function onClaudePlanNotice(fn: (message: string) => void): void {
	notice = fn;
}

/**
 * Pi's session events the bridge reacts to, called from the thread's own
 * extension (extension/src/index.ts) in place of the bridge's own pi.on hooks.
 */
export const claudePlanEvents = {
	/** A new run: a stale tool rejection from the last one is dropped (#218). */
	agentStart(piSessionId: string): void {
		rejectedToolCalls.delete(piSessionId);
	},
	/** Pi compacted or moved in the session tree: the next sync rebuilds, and a parked query is discarded. */
	historyRewritten(piSessionId: string, event: string): void {
		// Only a session that called the plan in this process has anything to rebuild; one loaded later rebuilds anyway.
		if (!sessionDirs.has(piSessionId)) return;
		markRebuildForSession(piSessionId, event);
	},
	/** The session is closing: its parked queries close, keeping their progress for a later resume. */
	shutdown(piSessionId: string): void {
		closeSessionQueries(piSessionId);
	},
};
