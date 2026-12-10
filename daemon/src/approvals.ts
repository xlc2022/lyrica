// What an approval is for, in one line (docs/delegation.md, "Watching
// threads"): the tool, where it runs, a gist of the call, and the warning
// that made a suspect command ask. The watcher's look, the project's thread
// lines and card, and the notification all say it, so nobody has to open the
// thread to learn whether a wait is a merge, a read or a branch delete. The
// gist is the call's first line with a leading `cd` dropped, long quoted text
// (a PR body, a commit message) elided, anything shaped like a key or token
// hidden, and the whole cut short: never a body, a secret or a file's text.
import type { PermissionRequest } from "./api.ts";
import { HIDDEN, redactUrl } from "./redact.ts";

/** The most of a call's gist a summary keeps. */
export const GIST = 120;
/** Quoted text longer than this is a body or a message, shown as `"…"`. */
const QUOTED = 24;
const SECRET_NAME = /key|token|secret|pass|auth|credential|cookie/i;

type Request = Pick<PermissionRequest, "tool" | "args"> & Partial<Pick<PermissionRequest, "machine" | "warning" | "server" | "serverTool" | "subagent">>;

/** One line naming what a request would do: `bash on nas: du -sh /srv — <warning>`, `read: <path>`, `a plan`. */
export function approvalSummary(r: Request): string {
  if (r.tool === "propose_plan") return "a plan";
  const who = r.server ? `${r.server}'s ${r.serverTool ?? r.tool}` : `${r.tool}${r.machine ? ` on ${r.machine}` : ""}`;
  const gist = approvalGist(r);
  return `${who}${gist ? `: ${gist}` : ""}${r.subagent ? ` (for its ${r.subagent.role} subagent)` : ""}`;
}

/** The call's gist, with the warning that made it ask; undefined for a plan or a call with nothing to show. */
export function approvalGist(r: Request): string | undefined {
  if (r.tool === "propose_plan") return undefined;
  const call = gistOf(r.args);
  const warning = r.warning?.trim();
  return [call, warning].filter(Boolean).join(" — ") || undefined;
}

function gistOf(args: unknown): string | undefined {
  if (typeof args === "string") return commandGist(args);
  if (!args || typeof args !== "object") return undefined;
  const { machine: _, ...a } = args as Record<string, unknown>;
  if (typeof a.command === "string") return commandGist(a.command);
  if (typeof a.browse === "string") return commandGist(a.browse);
  // A file tool names its path, never the text it would write.
  if (typeof a.path === "string") return commandGist(a.path);
  if (typeof a.repository === "string") return commandGist(a.repository);
  if (typeof a.action === "string") return commandGist([a.action, a.vm].filter((x) => typeof x === "string" || typeof x === "number").join(" "));
  for (const v of Object.values(a)) if (typeof v === "string" && v.trim()) return commandGist(v);
  return undefined;
}

/** A command's first line as words, a leading `cd <dir> &&` dropped, long quotes elided and secrets hidden, cut to `GIST`. */
export function commandGist(command: string): string | undefined {
  const { words, more } = split(command);
  while (words[0] === "cd" && words.length > 2 && (words[2] === "&&" || words[1]!.endsWith(";"))) words.splice(0, words[2] === "&&" ? 3 : 2);
  const shown = words.map((w, i) => hide(w, words[i - 1]));
  let text = shown.join(" ");
  if (!text) return undefined;
  if (text.length > GIST) text = `${text.slice(0, GIST - 1)}…`;
  else if (more) text += " …";
  return text;
}

/**
 * The first line's words, read in one pass: a quote keeps its spaces and newlines in one word, and a quote longer than
 * `QUOTED`, or holding a key, becomes `"…"`. `more`: the command goes on past its first line.
 */
function split(command: string): { words: string[]; more: boolean } {
  const words: string[] = [];
  let word = "", quote = "", quoted = "";
  const close = () => {
    const long = quoted.length > QUOTED || quoted.split(/\s/).some(keyLike);
    word += `${quote}${long ? "…" : quoted}${quote}`;
    quote = ""; quoted = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) { if (ch === quote) close(); else quoted += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "\n") {
      if (word) words.push(word);
      return { words, more: !!command.slice(i + 1).trim() };
    }
    if (ch === " " || ch === "\t") { if (word) words.push(word); word = ""; continue; }
    word += ch;
  }
  if (quote) close();
  if (word) words.push(word);
  return { words, more: false };
}

/** A word long enough, with no slash, and mixing letters and digits, to be a key or a token. */
function keyLike(w: string): boolean {
  return w.length >= 24 && !w.includes("/") && /[0-9]/.test(w) && /[A-Za-z]/.test(w) && /^[A-Za-z0-9_+=.:-]+$/.test(w);
}

/** A word as a summary shows it: a URL's credentials, a secret-named value, a value after a secret flag or `Bearer`, and anything key-like hidden. */
function hide(word: string, before: string | undefined): string {
  if (before && (/^bearer$/i.test(before) || (before.startsWith("-") && SECRET_NAME.test(before)))) return HIDDEN;
  if (word.includes("://")) return redactUrl(word);
  const eq = word.indexOf("=");
  if (eq > 0 && SECRET_NAME.test(word.slice(0, eq))) return `${word.slice(0, eq + 1)}${HIDDEN}`;
  if (keyLike(eq > 0 ? word.slice(eq + 1) : word)) return eq > 0 ? `${word.slice(0, eq + 1)}${HIDDEN}` : HIDDEN;
  return word;
}
