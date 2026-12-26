import { posix } from "node:path";
import { assignedName, LOADER, quotedCommands, redirection, SHELLS, shellLines, simpleCommands, UNREAD, unwrapped } from "./machines.ts";
import type { CommandRule } from "../types/index.ts";
export type { CommandRule } from "../types/index.ts";

/** What `decide` answers: a rule, or an opaque part that asks (prefix ""), with the part and the script it is in. */
export interface Verdict extends CommandRule { part?: string; script?: string }
/** A script the gate read: its text, and the scripts it runs or sources first, read the same way (`sourcedFiles`). */
export type ScriptText = string | { text: string; sourced: readonly (ScriptText | undefined)[] };
const textOf = (script: ScriptText) => typeof script === "string" ? script : script.text;
/** What a new project starts with (docs/workspace.md, "Command rules"): the person removes or changes them in Project settings. */
export const DEFAULT_COMMAND_RULES: readonly CommandRule[] = [
  { prefix: "git push --force", decision: "forbid" },
  { prefix: "git push -f", decision: "forbid" },
  { prefix: "rm -rf /", decision: "forbid" },
  { prefix: "rm -fr /", decision: "forbid" },
];
const SHELL = { test: (w: string) => SHELLS.has(w) };
const WRAPPER_NAMES = ["sudo", "doas", "env", "nohup", "exec", "command", "time", "nice", "ionice", "builtin", "timeout", "xargs", "stdbuf", "chroot", "setsid", "flock", "coproc"];
const WRAPPERS = new RegExp(`^(?:${WRAPPER_NAMES.join("|")})$`);
const WRAPPER = { test: (w: string) => WRAPPERS.test(w) || LOADER.test(w) };
const assignment = (w: string) => assignedName(w) !== undefined;
const plain = (w: string | undefined) => !!w && /^[a-z][a-z0-9:_-]*$/.test(w);
const programs = (words: string[]) => words.filter(w => !assignment(w));
/** A command's words from its program (or wrapper) on, past the redirections and assignments before it. */
const fromProgram = (words: string[]) => { let i = 0; for (let n; i < words.length && (n = redirection(words[i]!) || (assignment(words[i]!) ? 1 : 0)); i += n); return programs(words.slice(i)); };
// What a glob in the program's name must not be able to name: a shell, wrapper or eval hides what runs.
// Built on use: machines.ts imports this module back, so SHELLS isn't defined yet while this one loads.
const hiding = () => [...SHELLS, ...WRAPPER_NAMES, "eval", "source", "."];
/** Whether a program glob (`/…/bin/*-gcc`) can only name programs no rule or check cares about: every word it
 * expands to fits the pattern, so if none of `named` fits, nor a loader, it hides nothing. Only `*` and `?` in the
 * name are read; a `[` set, or a name that could end like a loader (`.so`, `.so.2`), stays opaque. */
const harmlessGlob = (word: string, named: readonly string[]) => {
  const name = posix.basename(word);
  if (/[[\]]/.test(name) || !/[^*?\do]$/.test(name)) return false;
  const pattern = new RegExp(`^${name.replace(/[.+^${}()|\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);
  return ![...hiding(), ...named].some(n => pattern.test(n));
};
/** `names`, the first words of the project's Ask and Forbid rules, lets a harmless program glob through (`harmlessGlob`).
 * `expansions` false lets a program named by a variable (`"$package" --help`, `"$inno" --test`) through: a program
 * behaves as it always does, whatever name reaches it (the owner's call, 2026-12-07). Only an Allow rule, which must
 * know the program, needs it spelled out. A command's output as the program (`$(…)`, `` `…` ``), or a shell handed an
 * expansion to run, still hides what runs. */
const opaque = (words: string[], names?: readonly string[], expansions = true) => {
  // `command -v` and `-V` only look a name up; they run nothing.
  if (words[0] === "command" && /^-[vV]+$/.test(words[1] ?? "")) return false;
  const wrapped = WRAPPER.test(words[0] ?? "");
  const candidates = wrapped ? words : words.slice(0, 1);
  // A glob only hides the program where the program is: the wrapper's own words and the program after them, not
  // its arguments (a quoted URL's `?`, a grep pattern's `*`).
  // A word after a flag may be that flag's value rather than the program, so the next word counts too, and so on.
  let at = wrapped ? words.length - unwrapped(words).length : 0;
  const flag = (w: string | undefined) => !!w && w.startsWith("-") && !w.includes("=");
  while (wrapped && flag(words[at - 1]) && at + 1 < words.length) { at++; while (flag(words[at]) && at + 1 < words.length) at++; }
  const named = words.slice(0, at + 1);
  // A wrapper runs a program, and `command`, `builtin` and `time` the shell's own: an `eval`, `source` or `.` hides what
  // runs where the program stands, and is a plain argument after it (`timeout 60 docker build .`).
  if (named.some(w => /^(?:eval|source|\.)$/.test(w))) return true;
  // `[` globs only with a `]` after it: a lone `[` is the test command (`[ "$n" = 1 ]`).
  return named.some((w, i) => (/[*?]/.test(w) || (w.includes("[") && w.indexOf("]", w.indexOf("[")) > 0)) && !(names && i === at && harmlessGlob(w, names))) || candidates.some((w, i) => (expansions ? /[$`]/.test(w) : /^\$(?:substitution|braces|unread|[@*])|`/.test(w)) 
    // A shell handed an expansion (`bash -c "$cmd"`) runs a whole line nobody wrote out, not a program.
    || (SHELL.test(posix.basename(w)) && (!shellLines(words.slice(i)).sure || (!expansions && words.slice(i + 1).some(a => a.startsWith("$"))))))
    // A variable may name a wrapper (`env`, a loader), so a shell or eval among its words still hides what runs.
    || (!expansions && !!words[0]?.startsWith("$") && words.slice(1).some(w => SHELL.test(posix.basename(w)) || /^(?:eval|source|\.)$/.test(w)));
};

/** Validate and normalize saved prefixes; saving a prefix again replaces it. */
export function commandRules(value: unknown): CommandRule[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("A list has at most 100 command rules.");
  const unique = new Map<string, CommandRule>();
  for (const rule of value) {
    if (!rule || typeof rule.prefix !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(rule.prefix)) throw new Error("A command prefix has no control characters.");
    const words = rule.prefix.trim().split(/\s+/);
    if (!rule.prefix.trim() || words.length > 8 || words.some((w: string) => w.length > 64)) throw new Error("A command prefix has 1 to 8 words, each at most 64 characters.");
    if (!["allow", "ask", "forbid"].includes(rule.decision)) throw new Error("A command rule is Allow, Ask or Forbid.");
    const prefix = words.join(" ");
    unique.set(prefix, { prefix, decision: rule.decision });
  }
  return [...unique.values()];
}

// A sourced script runs in the agent's shell, so it can change what the rest of the line means. It is seen through only
// when every command in it is one of these, which set things up and run nothing else, and it sets none of the
// variables bash itself acts on (PATH is allowed: a changed PATH is no more than running a program by its path).
const SETUP = new Set(["export", "readonly", "declare", "typeset", "local", "unset", "set", "cd", "pushd", "popd", "echo", "true", "false", ":", "test", "[", "umask", "return",
  "pwd", "nproc", "dirname", "basename", "realpath", "readlink", "uname", "getconf"]);
const CONDITION = new Set(["if", "then", "else", "elif", "fi", "!"]);
const SHELL_READS = /^(?:BASH\w*|ENV|IFS|PS\d|PROMPT_COMMAND|SHELLOPTS|CDPATH|GLOBIGNORE)$/;
const LITERAL = /^[\w./@%+,:-]+$/;
const SOURCES = /^(?:source|\.)$/;
export const SCRIPT_LIMIT = 64 * 1024;
/** How many scripts on one line the gate reads; one past it stays opaque. */
export const SCRIPTS_READ = 8;

// A `#!` line is a comment to the shell that sources the file.
const withoutShebang = (script: string) => script.replace(/^#!.*/, "");

/** Whether a sourced script only sets things up (docs/workspace.md, "Command rules"). */
export function setupOnly(script: string): boolean {
  if (script.length > SCRIPT_LIMIT) return false;
  return simpleCommands(withoutShebang(script)).every(part => {
    let words = part;
    while (words.length && CONDITION.has(words[0]!)) words = words.slice(1);
    if (words[0]?.startsWith("#")) return true;
    const run = programs(words);
    if (run.length && !SETUP.has(run[0]!)) return false;
    // A nameref (`declare -n r=BASH_ENV`) would set one of bash's own variables under another name.
    if (/^(?:declare|typeset|local)$/.test(run[0] ?? "") && run.some(w => /^-\w*n/.test(w))) return false;
    return words.every(w => !assignment(w) || !SHELL_READS.test(assignedName(w)!));
  });
}

// Shells whose scripts `parse` reads, and the options that only change how one runs. zsh, ksh and mksh (and fish)
// have syntax of their own that runs code (a zsh glob qualifier, ksh's `${ cmd; }`), so their scripts stay opaque.
const SCRIPT_SHELLS = /^(?:sh|bash|dash)$/;
const SHELL_OPTION = /^(?:[-+][euxvfnpCB]+|--(?:norc|noprofile|posix))$/;

// Not `B`: with brace expansion off, `source /w/{a,b}.sh` reads a different file than the one the gate read. Named
// options from a short list: `-o posix` changes how `.` finds a file, `-o keyword` what counts as an assignment.
const SET_OPTION = /^[-+][euxvfnpCE]+$/;
const SET_NAMES = /^(?:pipefail|errexit|nounset|xtrace|verbose|errtrace|functrace|noclobber)$/;
/** Whether `set`'s words are only options (`-eu`, `-o pipefail`), never arguments that would replace `$1`… */
const setOptions = (args: string[]) => {
  for (let i = 0; i < args.length; i++) {
    if (SET_OPTION.test(args[i]!)) continue;
    if (/^[-+][euxvfnpCE]*o$/.test(args[i]!) && SET_NAMES.test(args[i + 1] ?? "")) { i++; continue; }
    return false;
  }
  return true;
};

// Builtins and plain programs that change no file but by a redirection the gate reads, and run nothing else
// (`read -r sha < /w/target`, `printf '%s' "$x" > /dev/null`, `wait "$pid"`).
const INERT = new Set(["read", "printf", "echo", "true", "false", ":", "test", "[", "wait", "sleep", "exit"]);
// A name bash itself never acts on: its own are upper case (`PATH`, `BASH_ENV`, `IFS`).
const OWN_NAME = /^[a-z_][a-z0-9_]*$/;
const REDIRECT = /^(?:\d*|&)(?:>>?|>\|)$/;
const DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);
/** Whether a part next to a script run can't change a script or how a shell runs one: a plain assignment to a name
 * of the command's own, or an `INERT` command that writes nowhere but `/dev/null`, `/dev/stdout` or `/dev/stderr`. With `writes` (only after the last run) it may
 * also write literal files not named like one of `scripts`. Before a run a name proves nothing: a link (`/w/link` →
 * `b.sh`) or a hard link writes the script under another name. */
function inert(raw: string[], scripts: readonly string[], writes = false): boolean {
  const words = programs(raw);
  if (!words.length) return raw.every(w => OWN_NAME.test(w.slice(0, w.indexOf("="))));
  if (words.length !== raw.length || !INERT.has(words[0]!)) return false;
  // `read` and `printf -v` set a variable: only one of the command's own.
  if (words[0] === "read" && !words.slice(1).every((w, i, a) => w === "-r" || OWN_NAME.test(w) || w === "<" || a[i - 1] === "<")) return false;
  if (words[0] === "printf" && words[1] === "-v") return false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    // Reading a literal file (`< /w/t`, `<file`) and copying a descriptor (`2>&1`, `>&-`) write nothing.
    if (/^\d*<$/.test(word) && LITERAL.test(words[i + 1] ?? "")) { i++; continue; }
    if (/^\d*<[^<>&]/.test(word) && LITERAL.test(word.replace(/^\d*</, ""))) continue;
    if (/^\d*>&(?:\d+|-)$/.test(word)) continue;
    const joined = /^(?:\d*|&)(?:>>?|>\|)([^&|>].*)$/.exec(word);
    const target = REDIRECT.test(word) ? words[++i] : joined ? joined[1] : undefined;
    // Any other word holding `<` or `>` may open a file for writing (`1<>file`, `>&file`, `<<<`): not inert.
    if (target === undefined) { if (/[<>]/.test(word)) return false; continue; }
    // Only these exact devices: `/dev/../w/b.sh` and `/dev/shm/link` are files a script could be.
    if (DEVICES.has(target)) continue;
    if (!writes || !LITERAL.test(target) || scripts.includes(posix.basename(target))) return false;
  }
  return true;
}
// A `&` that sends a job to the background, not `&&`, `&>` or `>&`.
const BACKGROUND = /(?:^|[^&>|])&(?![&>])/;

interface Run { at: number; cds: string[]; path: string; shell: boolean }
/** The parts of a parsed line `decide` may look through: `source FILE`, `. FILE`, or shells running scripts
 * (`bash FILE …`, `bash -eu FILE`, `timeout 60 sh /abs/FILE`), each with a literal path. Before a run, and between
 * runs, only `cd DIR`s, `set` options and `inert` parts may stand, so nothing on the line can change a file between
 * the gate reading it and the shell running it. After the last run anything may follow, unless the line puts a job in
 * the background (`bash /w/a.sh & …`): then the rest must be inert too, since it runs while the script starts.
 * A source must be the line's only run: what it sets changes what a later script would do.
 * `parts` are the line's words as parsed, assignments kept: a variable set for the shell (`BASH_ENV=… bash`,
 * `env PS4=… bash -x`) runs code the script doesn't show, so a part with one isn't looked through. */
function sourcing(parts: string[][], background = false): Run[] {
  const cds: string[] = [];
  const runs: Run[] = [];
  const names = scriptNames(parts);
  const last = parts.findLastIndex(raw => script(raw, programs(raw)));
  for (const [at, raw] of parts.entries()) {
    const words = programs(raw);
    const run = script(raw, words);
    if (run) {
      if (runs.some(r => !r.shell) || (!run.shell && runs.length)) return [];
      runs.push({ at, cds: [...cds], ...run });
      continue;
    }
    if (words.length === raw.length) {
      // `cd -` goes back to the last folder, and `-P`/`-L` are flags: none is a folder to resolve against.
      if (words[0] === "cd" && words.length === 2 && LITERAL.test(words[1]!) && !words[1]!.startsWith("-")) { cds.push(words[1]!); continue; }
      // `set -e`, `set -euo pipefail` and the like only change how the shell runs, not which file it reads.
      if (words[0] === "set" && words.length > 1 && setOptions(words.slice(1))) continue;
    }
    if (inert(raw, names, at > last)) continue;
    // Anything else: no script is looked through before it, and none after it.
    if (!runs.length || background) return [];
    break;
  }
  if (background && runs.length && runs.some(r => !r.shell)) return [];
  return runs;
}

/** The names of every script a shell runs or sources on the line, for `inert` to keep its writes off them. */
const scriptNames = (parts: string[][]) => parts.flatMap(raw => { const run = script(raw, programs(raw)); return run ? [posix.basename(run.path)] : []; });

/** One part as a script run: `source FILE`, `. FILE`, or `sh`, `bash` or `dash` running FILE. */
function script(raw: string[], words: string[]): { path: string; shell: boolean } | undefined {
  if (words.length !== raw.length) return undefined;
  const wrapped = WRAPPER.test(words[0] ?? "");
  // chroot reads the path inside another root.
  if (wrapped && words.some(w => posix.basename(w) === "chroot")) return undefined;
  const run = wrapped ? unwrapped(words) : words;
  const source = !wrapped && SOURCES.test(run[0] ?? "");
  const shell = SCRIPT_SHELLS.test(run[0] ?? "");
  let i = 1;
  while (shell) {
    if (SHELL_OPTION.test(run[i] ?? "")) i++;
    else if (/^[-+]o$/.test(run[i] ?? "") && /^\w+$/.test(run[i + 1] ?? "")) i += 2;
    else break;
  }
  const path = run[i];
  // Without a slash, bash looks the name up on PATH first, so which file it is isn't known; behind a wrapper
  // (`env -C`, `sudo -D`) the folder may change, so the path must be absolute.
  return (source || shell) && path && LITERAL.test(path) && path.includes("/") && !path.startsWith("-") && (!wrapped || path.startsWith("/"))
    ? { path, shell } : undefined;
}

/** A script the line writes first (after only `cd DIR`s) with `cat > /path <<'EOF'` (or `cat <<'EOF' > /path`), quoted so the body is taken
 * as it stands: the body, and the line before and after it. */
function writtenScript(command: string): { path: string; text: string; head: string; rest: string } | undefined {
  const m = /^(?:\s*cd\s+(?!-)[\w./@%+,:-]+\s*&&)*\s*cat\s*(?:>\s*(\/[\w./@%+,:-]+)\s*<<\s*(['"])([A-Za-z0-9_]+)\2|<<\s*(['"])([A-Za-z0-9_]+)\4\s*>\s*(\/[\w./@%+,:-]+))[ \t]*\n/.exec(command);
  if (!m) return undefined;
  const delimiter = (m[3] ?? m[5])!, body = m[0].length;
  // The body ends at the first line that is the delimiter alone.
  const close = new RegExp(`(?:^|\\n)${delimiter}(?:\\n|$)`).exec(command.slice(body));
  if (!close) return undefined;
  const end = body + close.index + close[0].length;
  return { path: (m[1] ?? m[6])!, text: command.slice(body, body + close.index + (close[0].startsWith("\n") ? 1 : 0)), head: command.slice(0, end), rest: command.slice(end) };
}

/** The scripts a command runs or sources that the gate should know before `decide`, in order: a script's text, when
 * the line wrote it just before; otherwise the file to read, with the `cd`s before it to resolve it from. */
export function sourcedFiles(command: string): { cds: string[]; path: string; text?: string }[] {
  const written = writtenScript(command);
  const runs = sourcing(simpleCommands(written?.rest ?? command), BACKGROUND.test(command));
  if (written) return runs.length === 1 && runs[0]!.path === written.path && written.text.length <= SCRIPT_LIMIT ? [{ cds: [], path: written.path, text: written.text }] : [];
  return runs.map(({ cds, path }) => ({ cds, path }));
}

/** The first of `sourcedFiles`. */
export function sourcedFile(command: string): { cds: string[]; path: string; text?: string } | undefined {
  return sourcedFiles(command)[0];
}

/** Whether every command in a script is inert, as `inert` reads a line's parts, so it can't rewrite a later script. */
const inertScript = (script: string, names: readonly string[]) => script.length <= SCRIPT_LIMIT && simpleCommands(withoutShebang(script)).every(part => {
  const words = programs(part);
  return (words[0] === "cd" && words.length === 2) || (words[0] === "set" && setOptions(words.slice(1))) || inert(part, names);
});

const definesAlias = (script: string) => simpleCommands(withoutShebang(script)).some(part => programs(part).includes("alias"));

/** A rule's words, its program by name alone, as the commands are read: `./deploy.sh` is `deploy.sh` wherever it is. */
const ruleWords = (rule: CommandRule) => { const [program = "", ...rest] = rule.prefix.split(" "); return [posix.basename(program) || program, ...rest]; };

const worst = (results: (Verdict | undefined)[]) => results.find(r => r?.decision === "forbid") ?? results.find(r => r?.decision === "ask")
  ?? (results.length && results.every(r => r?.decision === "allow") ? results[0] : undefined);

/** `sourced` is the text of each script `sourcedFiles` names, in its order, when the gate has it (one text: the first).
 * A script given with its own `sourced` is decided the same way, so a script it runs first is read too. */
export function decide(command: string, rules: readonly CommandRule[], sourced?: ScriptText | readonly (ScriptText | undefined)[]): Verdict | undefined {
  // A script written on the line and then run: the writing is checked as it is, the run with the script's own text.
  const written = writtenScript(command);
  const known = written && sourcedFile(command)?.text;
  if (written && known !== undefined) return worst([decide(written.head, rules), decide(written.rest, rules, known)]);
  const raw = simpleCommands(command);
  const parts = raw.map(fromProgram);
  const rank = { allow: 0, ask: 1, forbid: 2 };
  const texts = sourced === undefined ? [] : Array.isArray(sourced) ? sourced as readonly (ScriptText | undefined)[] : [sourced as ScriptText];
  const runs = texts.length ? sourcing(raw, BACKGROUND.test(command)) : [];
  // Each script read counts as its own commands. A forbidden command in one is refused whatever else it does. A script
  // a shell runs can't change the rest of the line, so its own commands are the whole of it; one sourced is seen through
  // only if it just sets things up. An alias the script defines may be expanded (dash does by default, bash after
  // `shopt -s expand_aliases`), so its commands aren't what `parse` reads: a script with one stays opaque. A script
  // that names a later one on the line (`cp x /w/b.sh`, `> /w/b.sh`) may rewrite it after the gate read it, so the
  // later one stays opaque.
  const names = scriptNames(raw);
  const inside = new Map<number, Verdict | undefined>();
  const seen = new Set<number>();
  for (const [n, run] of runs.entries()) {
    const read = texts[n];
    if (read === undefined) continue;
    const text = textOf(read);
    const found = decide(withoutShebang(text), rules, typeof read === "string" ? undefined : read.sourced);
    // An opaque part names the innermost script it is in.
    const verdict = found?.prefix === "" && !found.script ? { ...found, script: run.path } : found;
    inside.set(run.at, verdict);
    // Any earlier script that does more than inert work (`cp -r /stash/. /w/`, `git checkout -- .`) may rewrite this one.
    const rewritten = runs.slice(0, n).some((_, e) => { const t = texts[e]; return t === undefined || !inertScript(textOf(t), names); });
    if (verdict?.decision === "forbid" || (!rewritten && (run.shell ? !definesAlias(text) : setupOnly(text)))) seen.add(run.at);
  }
  /** The rules a command's words meet, the one that decides first. */
  const met = (words: string[]) => rules.filter(rule => {
    const prefix = ruleWords(rule);
    if (rule.decision === "allow") return !opaque(words) && prefix.every((w, i) => w === words[i]);
    return words.some((w, i) => {
      if (posix.basename(w) !== prefix[0]) return false;
      let at = i + 1;
      return prefix.slice(1).every(p => { while (at < words.length && words[at] !== p) at++; return at++ < words.length; });
    });
  }).sort((a, b) => b.prefix.split(" ").length - a.prefix.split(" ").length || rank[b.decision] - rank[a.decision]);
  const results = parts.map((words, at): Verdict | undefined => {
    // A script seen through counts as its own commands: a rule it breaks is broken here, and otherwise it hides nothing.
    const own = inside.get(at);
    if (seen.has(at) && own && own.decision !== "allow") return own;
    const hit = met(words)[0];
    if (hit?.decision === "forbid") return hit;
    if (!seen.has(at) && opaque(words, rules.filter(r => r.decision !== "allow").map(r => ruleWords(r)[0]!), false) && rules.some(r => r.decision === "forbid")) return { prefix: "", decision: "ask", ...(words[0] === UNREAD ? {} : { part: words.join(" ") }) } as Verdict;
    return hit;
  });
  // What the line hands on quoted for something else to run (`ssh host '…'`, `trap '…' EXIT`) meets Ask and Forbid rules too.
  const handed = quotedCommands(command).flatMap(({ words }) => met(words).filter(r => r.decision !== "allow").slice(0, 1));
  return worst([...results, ...handed]);
}

/**
 * The user's own rules and, in a project, the project's: each list decides on its own, and the strictest answer wins
 * (Forbid, then Ask, then Allow), so a longer Allow in one list never lifts the other's Forbid.
 */
export function decideAll(command: string, lists: readonly (readonly CommandRule[])[], sourced?: ScriptText | readonly (ScriptText | undefined)[]): Verdict | undefined {
  const results = lists.map(rules => decide(command, rules, sourced));
  return results.find(r => r?.decision === "forbid") ?? results.find(r => r?.decision === "ask") ?? results.find(r => r?.decision === "allow");
}

/**
 * The prefix a card may offer to always allow. Only when its Allow rule, saved where the answer saves it (the last
 * list: the project's, or the user's own outside one), would let this very command run without asking.
 */
export function alwaysAllowOffer(command: string, lists: readonly (readonly CommandRule[])[], sourced?: ScriptText | readonly (ScriptText | undefined)[]): string | undefined {
  const prefix = alwaysAllowPrefix(command);
  if (!prefix) return undefined;
  const saved: CommandRule[] = [...(lists.at(-1) ?? []).filter(r => r.prefix !== prefix), { prefix, decision: "allow" }];
  return decideAll(command, [...lists.slice(0, -1), saved], sourced)?.decision === "allow" ? prefix : undefined;
}

export function alwaysAllowPrefix(command: string): string | undefined {
  const parts = simpleCommands(command);
  if (parts.length !== 1) return undefined;
  const words = programs(parts[0]!);
  const program = words[0];
  if (!program || opaque(words) || SHELL.test(program) || WRAPPER.test(program) || /^(?:python.*|node|perl|ruby)$/.test(program)) return undefined;
  const prefix = [program];
  if (plain(words[1])) {
    prefix.push(words[1]!);
    if (["run", "exec", "x"].includes(words[1]!) && ["npm", "pnpm", "yarn", "cargo", "uv", "poetry", "bun"].includes(program) && plain(words[2])) prefix.push(words[2]!);
  }
  try { return commandRules([{ prefix: prefix.join(" "), decision: "allow" }])[0]!.prefix; } catch { return undefined; }
}
