// Signing a user's Claude plan in and out with Claude Code's own commands
// (docs/models.md, "Claude on the user's plan"). Lyrica's code, not the bridge's.
//
// `claude auth login` runs with the user's own CLAUDE_CONFIG_DIR. With stdin
// not a terminal it prints the claude.ai address to open, then reads the code
// that page shows from stdin; lyricad shows the address in place and writes the
// code the user pastes. The credential stays where Claude Code wrote it: lyricad
// never reads, stores or relays it, and keeps only what `claude auth status`
// says (signed in, and the account when it names one).

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ClaudePlanDirs } from "@lyrica/core";
import { ccChildEnv, claudeCodeProgram } from "./cc-child.ts";

/** Whether Claude Code runs on this server, asked of `claude --version` at most once a minute. */
let installed: { at: number; ok: Promise<boolean>; known?: boolean } | undefined;
export function claudeCodeInstalled(executable?: string): Promise<boolean> {
	if (installed && Date.now() - installed.at < 60_000) return installed.ok;
	const asked: { at: number; ok: Promise<boolean>; known?: boolean } = { at: Date.now(), ok: Promise.resolve(false), known: installed?.known };
	asked.ok = new Promise<boolean>((resolve) => {
		let program: string;
		try { program = claudeCodeProgram(executable); } catch { resolve(false); return; }
		const child = spawn(program, ["--version"], { env: { PATH: process.env.PATH ?? "" }, stdio: "ignore", timeout: 10_000 });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	}).then((ok) => { asked.known = ok; return ok; });
	installed = asked;
	return asked.ok;
}

/** The last answer `claudeCodeInstalled` had, without waiting; undefined before the first. */
export const claudeCodeKnownInstalled = (): boolean | undefined => installed?.known;

/** How long a sign-in waits for its code before Claude Code is stopped. */
const SIGN_IN_MS = 15 * 60_000;
/** How long `claude auth status` and `logout` may take. */
const COMMAND_MS = 30_000;

/** The first line of a failed command's output, with anything shaped like a token or code left out. */
function firstLine(text: string): string {
	// Its prompt for the code ends without a newline, so what it says next can share that line.
	const line = text.split("\n").map((l) => l.replace(/^\s*paste code[^>]*>/i, "").trim()).find(Boolean) ?? "";
	return line.replace(/[A-Za-z0-9_\-#.]{24,}/g, "…").slice(0, 200);
}

function run(program: string, dirs: ClaudePlanDirs, args: string[], timeoutMs = COMMAND_MS): Promise<{ code: number | null; out: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(program, args, { cwd: dirs.work, env: ccChildEnv(dirs), stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
		const out: Buffer[] = [];
		child.stdout.on("data", (d: Buffer) => out.push(d));
		child.stderr.on("data", (d: Buffer) => out.push(d));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, out: Buffer.concat(out).toString() }));
	});
}

/** What `claude auth status` says, or signed out when it can't say. */
export async function claudeStatus(dirs: ClaudePlanDirs, executable?: string): Promise<{ loggedIn: boolean; email?: string }> {
	try {
		const { code, out } = await run(claudeCodeProgram(executable), dirs, ["auth", "status", "--json"]);
		if (code !== 0) return { loggedIn: false };
		const status = JSON.parse(out) as { loggedIn?: unknown; email?: unknown; account?: { email?: unknown } };
		const email = typeof status.email === "string" ? status.email : typeof status.account?.email === "string" ? status.account.email : undefined;
		return { loggedIn: status.loggedIn === true, ...(email ? { email } : {}) };
	} catch {
		return { loggedIn: false };
	}
}

/** Signs the user's Claude Code out; their folder keeps nothing it could sign in with. */
export async function claudeSignOut(dirs: ClaudePlanDirs, executable?: string): Promise<void> {
	let done;
	try {
		done = await run(claudeCodeProgram(executable), dirs, ["auth", "logout"]);
	} catch {
		// Claude Code isn't on this server, or can't start: what it would sign in with goes all the same.
		rmSync(join(dirs.config, ".credentials.json"), { force: true });
		return;
	}
	const { code, out } = done;
	if (code !== 0) throw new Error(`Claude Code couldn't sign out: ${firstLine(out) || `exit ${code}`}`);
}

/** A Claude sign-in under way: open `url`, approve, and hand `finish` the code the page shows. */
export interface ClaudeSignIn {
	url: string;
	finish(code: string): Promise<{ email?: string }>;
	cancel(): void;
}

/**
 * Starts `claude auth login --claudeai` in the user's folder and resolves with
 * the address it prints. Nothing it prints is logged.
 */
export function startClaudeSignIn(dirs: ClaudePlanDirs, executable?: string): Promise<ClaudeSignIn> {
	const child = spawn(claudeCodeProgram(executable), ["auth", "login", "--claudeai"], { cwd: dirs.work, env: ccChildEnv(dirs), stdio: ["pipe", "pipe", "pipe"], timeout: SIGN_IN_MS });
	let out = "";
	const exited = new Promise<number | null>((resolve) => {
		child.on("close", (code) => resolve(code));
		child.on("error", () => resolve(null));
	});
	child.stdin.on("error", () => {}); // it may exit before reading the code; its exit says why
	return new Promise((resolve, reject) => {
		let shown = false;
		const read = (d: Buffer) => {
			out += d.toString();
			const url = /visit:\s*(https:\/\/\S+)/.exec(out)?.[1];
			if (url && !shown) {
				shown = true;
				resolve({
					url,
					async finish(code) {
						const pasted = code.trim();
						if (!pasted || /\s/.test(pasted) || pasted.length > 2000) throw new Error("that doesn't look like the code claude.ai showed");
						child.stdin.end(`${pasted}\n`);
						const exit = await exited;
						if (exit !== 0) throw new Error(`Claude Code refused the sign-in: ${firstLine(out.slice(out.indexOf(url) + url.length)) || `exit ${exit}`}`);
						const status = await claudeStatus(dirs, executable);
						if (!status.loggedIn) throw new Error("Claude Code finished but isn't signed in; start again");
						return status.email ? { email: status.email } : {};
					},
					cancel: () => { if (child.exitCode === null) child.kill("SIGTERM"); },
				});
			}
		};
		child.stdout.on("data", read);
		child.stderr.on("data", read);
		void exited.then((code) => {
			if (!shown) reject(new Error(code === null ? "Claude Code couldn't be started" : `Claude Code gave no address to open: ${firstLine(out) || `exit ${code}`}`));
		});
	});
}
