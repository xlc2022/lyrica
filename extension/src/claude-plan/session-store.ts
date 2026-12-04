import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidRecordingError, validateRecording, type SessionState } from "./session-sync.ts";

const FORMAT_VERSION = 1;

function stateFileName(piSessionId: string): string {
	const hash = createHash("sha256").update(piSessionId, "utf16le").digest("hex");
	return `s-${hash}.json`;
}

/** Where one pi session's pointer is kept, in the user's own `sessions` folder. */
export function statePath(dir: string, piSessionId: string): string {
	return join(dir, stateFileName(piSessionId));
}

function reject(onReject: (message: string) => void, reason: string): null {
	onReject(`Rejected persisted Claude session state: ${reason}`);
	return null;
}

export function loadSessionState(dir: string, piSessionId: string, onReject: (message: string) => void): SessionState | null {
	return loadSessionStateAt(statePath(dir, piSessionId), onReject);
}

/** The pointers kept in a `sessions` folder, by file name, whatever pi session they were for. */
export function sessionStateFiles(dir: string): string[] {
	try { return readdirSync(dir).filter((name) => /^s-[0-9a-f]{64}\.json$/.test(name)); } catch { return []; }
}

/** One pointer read by its path. */
export function loadSessionStateAt(path: string, onReject: (message: string) => void): SessionState | null {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}

	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) return reject(onReject, "invalid JSON");
		throw error;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return reject(onReject, "expected an object");
	const stored = value as Record<string, unknown>;
	if (!("version" in stored)) return reject(onReject, "missing version");
	if (stored.version !== FORMAT_VERSION) return reject(onReject, `unsupported version; expected ${FORMAT_VERSION}`);
	for (const key of ["ccSessionId", "cwd", "model", "promptDigest", "digests", "uuids", "cuttable"] as const) {
		if (!(key in stored)) return reject(onReject, `missing ${key}`);
	}
	for (const key of ["ccSessionId", "cwd", "model", "promptDigest"] as const) {
		if (typeof stored[key] !== "string") return reject(onReject, `${key} must be a string`);
		if (stored[key] === "") return reject(onReject, `${key} must not be empty`);
	}
	if (!Array.isArray(stored.digests) || !Array.isArray(stored.uuids) || !Array.isArray(stored.cuttable)) {
		return reject(onReject, "digests, uuids, and cuttable must be arrays");
	}
	try {
		validateRecording({ digests: stored.digests as string[], uuids: stored.uuids as (string | null)[], cuttable: stored.cuttable as boolean[] });
	} catch (error) {
		if (error instanceof InvalidRecordingError) return reject(onReject, error.message);
		throw error;
	}
	return {
		ccSessionId: stored.ccSessionId as string,
		cwd: stored.cwd as string,
		model: stored.model as string,
		promptDigest: stored.promptDigest as string,
		digests: stored.digests as string[],
		uuids: stored.uuids as (string | null)[],
		cuttable: stored.cuttable as boolean[],
		dirtyTail: true,
	};
}

export function saveSessionState(dir: string, piSessionId: string, state: SessionState): void {
	for (const key of ["ccSessionId", "cwd", "model", "promptDigest"] as const) {
		if (typeof state[key] !== "string" || state[key] === "") throw new Error(`${key} must be a non-empty string`);
	}
	validateRecording(state);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = join(dir, stateFileName(piSessionId));
	const tempPath = join(dir, `.${randomUUID()}.tmp`);
	const contents = JSON.stringify({
		version: FORMAT_VERSION,
		ccSessionId: state.ccSessionId,
		cwd: state.cwd,
		model: state.model,
		promptDigest: state.promptDigest,
		digests: state.digests,
		uuids: state.uuids,
		cuttable: state.cuttable,
	});
	writeFileSync(tempPath, contents, { flag: "wx", mode: 0o600 });
	chmodSync(tempPath, 0o600);
	renameSync(tempPath, path);
}

export function deleteSessionState(dir: string, piSessionId: string): void {
	rmSync(statePath(dir, piSessionId), { force: true });
}
