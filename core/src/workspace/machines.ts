// What applies to a machine whatever the modes: the suspect commands that
// always ask, the paths write and edit never touch, and what the agent's command
// output loses on the way back. The boundary is the account's own rights and
// the root-owned keys file; these are a warning layer on top.

import { networkInterfaces } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { posix } from "node:path";
import { removePrivateKeys, PRIVATE_KEY_BEGIN as BEGIN, PRIVATE_KEY_END as END } from "../secrets.ts";
import { dropKey, keyBlob, keysFile, RELOAD_SSHD, sshdRule } from "./machine-cleanup.ts";
import { NOT_NIXOS, nixosSudo, nixosSudoModule, nixString, sudoersCommand } from "./sudoers.ts";
import { within } from "./settings.ts";

export interface SuspectCommand {
  /** What it does, in the permission card's warning sentence. */
  warning: string;
  /** Matches one simple command's words, its program name first. */
  test(words: string[]): boolean;
  /** Asks in the sandbox too, not only on a machine: work that can't be undone wherever it runs. */
  everywhere?: true;
  /** Git throwing away uncommitted or untracked work, which is saved first in the sandbox (`discardingGit`). */
  discards?: true;
  /** What of it that save doesn't keep (`git clean -x`'s ignored files), so it still asks once the save is made. */
  unsaved?(words: string[]): boolean;
}

/**
 * Where a suspect command is about to run; the sandbox gets only the
 * `everywhere` rules, and `saved` (the sandbox once its git work is saved
 * first) drops the `discards` rules but for what the save misses.
 */
export type SuspectWhere = "machine" | "sandbox" | "saved";
/** What Allow in this thread stores as the machine for a sandbox command (no machine's name has a colon). */
export const SANDBOX_ALLOW = ":sandbox";
/** What Allow in this thread stores as the command for a machine's first use: that machine stops asking for its first call in that thread (no command is this word). */
export const MACHINE_USE = ":use";

const TOP_FOLDERS = "bin|boot|dev|etc|home|lib|lib32|lib64|opt|proc|root|run|sbin|srv|sys|usr|var";
/** `/`, `/*`, a home folder or a top-level system folder, with or without a trailing `/` or `/*`. */
const SWEEPING = new RegExp(`^(?:/|~|\\$HOME|\\$\\{HOME\\}|/home/[^/]+|/(?:${TOP_FOLDERS}))/?\\*?$`);
const flags = (words: string[]) => words.slice(1).filter((w) => w.startsWith("-"));
const args = (words: string[]) => words.slice(1).filter((w) => !w.startsWith("-"));
/** A short flag cluster holding the letter (`-rf`, `-fr`, `-Rf`), never a long `--flag`. */
const short = (letter: string) => (w: string) => new RegExp(`^-[a-zA-Z]*${letter}`).test(w);
/** Git's own options that take the next word (`git -C dir push`, `git -c k=v …`). */
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
/** A git command's subcommand and the words after it, past git's own options; undefined for anything but git. */
function gitSub(w: string[]): string[] | undefined {
  if (w[0] !== "git") return undefined;
  let i = 1;
  while (i < w.length && w[i]!.startsWith("-")) i += GIT_VALUE_FLAGS.has(w[i]!) ? 2 : 1;
  return w.slice(i);
}

/** sfdisk's and fdisk's options that only read; with none of them, they write the table they're given. */
const TABLE_READS = new Set(["-l", "--list", "-d", "--dump", "-J", "--json", "-s", "--show-size", "-V", "--verify", "-F", "--list-free", "-g", "--show-geometry", "-x", "--list-details", "-h", "--help", "-v", "--version"]);
/** sgdisk's options that write: zap, clear, new, delete, replicate, load a backup, convert MBR. */
const SGDISK_WRITES = /^(?:-[a-zA-Z]*[ZzondRlg]|--(?:zap-all|zap|clear|new|delete|replicate|load-backup|mbrtogpt))/;
/** A disk's partition table rewritten or its signatures wiped: sfdisk or fdisk given a table, sgdisk's writes, parted's, wipefs -a, blkdiscard. */
function partitions(w: string[]): boolean {
  const opts = flags(w);
  switch (w[0]) {
    case "sfdisk": case "fdisk": return !opts.some((f) => TABLE_READS.has(f.split("=")[0]!));
    case "sgdisk": return opts.some((f) => SGDISK_WRITES.test(f));
    case "parted": return args(w).some((a) => ["mklabel", "mktable", "mkpart", "rm", "resizepart"].includes(a));
    case "wipefs": return opts.some((f) => short("[ao]")(f) || f === "--all" || f.startsWith("--offset"));
    case "blkdiscard": return true;
    default: return false;
  }
}

/**
 * Commands almost never right on a machine, and (`everywhere`) work that can't
 * be undone wherever it runs: a recursive delete, and git throwing away
 * commits or changes. A short, fixed list: never grown one scare at a time.
 */
export const SUSPECT_COMMANDS: readonly SuspectCommand[] = [
  { everywhere: true, warning: "This deletes everything, a home folder or a system folder.", test: (w) => w[0] === "rm" && args(w).some((a) => SWEEPING.test(a)) },
  { everywhere: true, warning: "This deletes a folder and everything in it.", test: (w) => w[0] === "rm" && flags(w).some((f) => short("[rR]")(f) || f === "--recursive") },
  {
    everywhere: true,
    warning: "This rewrites the branch on the remote: commits there that aren't here are lost.",
    test: (w) => { const g = gitSub(w); return g?.[0] === "push" && g.slice(1).some((a) => a.startsWith("--force") || short("f")(a) || a.startsWith("+")); },
  },
  {
    everywhere: true,
    discards: true,
    warning: "This throws away uncommitted changes.",
    test: (w) => {
      const g = gitSub(w);
      if (!g) return false;
      return (g[0] === "reset" && g.includes("--hard"))
        || (g[0] === "checkout" && (g.includes("--") || g.includes("--force") || g.slice(1).some((a) => a === "." || a === "*" || short("f")(a))))
        || (g[0] === "switch" && (g.includes("--discard-changes") || g.includes("--force") || g.slice(1).some(short("f"))))
        || (g[0] === "restore" && g.length > 1 && (!g.includes("--staged") && !g.slice(1).some(short("S")) || g.includes("--worktree") || g.slice(1).some(short("W"))));
    },
  },
  {
    everywhere: true,
    discards: true,
    warning: "This deletes untracked files for good.",
    test: (w) => { const g = gitSub(w); return g?.[0] === "clean" && !g.includes("--dry-run") && !g.slice(1).some(short("n")); },
    unsaved: (w) => gitSub(w)!.slice(1).some(short("[xX]")),
  },
  {
    everywhere: true,
    warning: "This deletes a branch, or a stash with its changes.",
    test: (w) => {
      const g = gitSub(w);
      if (!g) return false;
      const rest = g.slice(1);
      return (g[0] === "branch" && (rest.some(short("D")) || ((rest.includes("--delete") || rest.some(short("d"))) && (rest.includes("--force") || rest.some(short("f"))))))
        || (g[0] === "push" && (rest.includes("--delete") || rest.some(short("d"))))
        || (g[0] === "stash" && (g[1] === "drop" || g[1] === "clear"));
    },
  },
  { warning: "This formats a disk, erasing what's on it.", test: (w) => /^mkfs(\..+)?$|^mke2fs$/.test(w[0]!) },
  { warning: "This writes straight onto a device, overwriting what's on it.", test: (w) => w[0] === "dd" && w.some((a) => a.startsWith("of=/dev/")) },
  { warning: "This rewrites a disk's partitions or wipes it, erasing what's on it.", test: partitions },
  {
    warning: "This changes permissions or owners across the whole system.",
    test: (w) => (w[0] === "chmod" || w[0] === "chown" || w[0] === "chgrp") && flags(w).some((f) => /^-[a-zA-Z]*R|^--recursive$/.test(f))
      && args(w).some((a) => /^\/+\*?$/.test(a)),
  },
  { warning: "This deletes an account.", test: (w) => w[0] === "userdel" || w[0] === "deluser" },
  {
    warning: "This shuts the machine down or restarts it.",
    test: (w) => ["shutdown", "reboot", "poweroff", "halt"].includes(w[0]!) || (w[0] === "systemctl" && w.some((a) => ["reboot", "poweroff", "halt", "kexec"].includes(a)))
      || (w[0] === "init" && (w[1] === "0" || w[1] === "6")),
  },
  { warning: "This destroys a virtual machine or container and its disks.", test: (w) => (w[0] === "qm" || w[0] === "pct") && w[1] === "destroy" },
];

/** Words that only run what follows them, the shell's own keywords among them (`then rm -rf x`). */
const PREFIXES = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "sudo", "doas", "env", "nohup", "exec", "command", "time", "nice", "ionice", "builtin", "timeout", "xargs", "stdbuf", "chroot", "setsid", "flock", "coproc", "ld.so"]);
/** Wrappers whose first plain word is theirs, not the program: chroot's folder, timeout's duration, flock's file. */
const TAKES_WORD = new Set(["chroot", "timeout", "flock"]);
/** The dynamic loader run by hand (`ld-linux-x86-64.so.2 --library-path … prog`): a wrapper that runs the program after its options. */
export const LOADER = /^ld(?:64|-[\w.-]+)?\.so(?:\.\d+)*$/;
/** Their flags that take the next word as a value (`sudo -u root`, `nice -n 5`, `timeout -s KILL`). */
const VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-U", "-D", "-R", "-T", "-r", "-t", "--user", "--group", "--host", "--prompt", "--close-from", "--other-user", "--chdir", "--chroot", "--command-timeout", "--role", "--type"],
  doas: ["-u", "-C"], nice: ["-n", "--adjustment"], ionice: ["-c", "-n", "-p", "--class", "--classdata", "--pid"], timeout: ["-s", "-k", "--signal", "--kill-after"],
  xargs: ["-I", "-P", "-L", "-d", "-n", "-s", "-a", "--max-procs", "--delimiter", "--max-args", "--max-chars", "--arg-file", "-E"], env: ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"], exec: ["-a"], time: ["-f", "-o", "--format", "--output"], chroot: ["--userspec", "--groups"], flock: ["-w", "--timeout", "-E", "--conflict-exit-code"],
  "ld.so": ["--library-path", "--preload", "--audit", "--argv0", "--inhibit-rpath", "--glibc-hwcaps-prepend", "--glibc-hwcaps-mask"],
};
/** Whether a wrapper's flag takes the next word: one of its VALUE_FLAGS, or a group of short ones ending in one (`sudo -iu root`; in `-uroot` the rest is the value). */
function takesNext(wrapper: string, flag: string): boolean {
  const values = VALUE_FLAGS[wrapper];
  if (!values) return false;
  if (flag.startsWith("--")) return values.includes(flag);
  const at = [...flag].findIndex((c, i) => i > 0 && values.includes(`-${c}`));
  return at > 0 && at === flag.length - 1;
}
/** Shells whose `-c` argument is a command line; rules.ts shares this list. */
export const SHELLS = new Set(["sh", "bash", "rbash", "dash", "ash", "zsh", "ksh", "mksh", "oksh", "pdksh", "yash", "posh", "csh", "tcsh", "fish"]);

/** A shell's long options that take the next word as their value (`bash --rcfile F`). */
const SHELL_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);

/**
 * The command lines a shell's words run: its `-c` line, wherever `-c` stands among its options: alone (`bash -c`),
 * in a group (`bash -ec`, `sh -xc`, `bash -lc`) or after others (`bash -e -c`, `bash -o pipefail -c`). As the
 * shell does, it is the first word after the options. fish's `--command` and its `-C`/`--init-command` lines count
 * too. `words` start at the shell. An option this doesn't know may take a value (`zsh --emulate sh -c …`), so when
 * a plain word comes before any `-c`, the scan resumes at a later `-c` group: a false card on `bash x.sh -c y` is
 * the cheap side. `sure` says the `-c`/`--command` line is what the shell runs, found without that guess; an init
 * line or a guessed one is still read for commands, but the shell stays opaque (rules.ts).
 */
export function shellLines(words: string[]): { lines: string[]; sure: boolean } {
  const lines: string[] = [];
  const fish = posix.basename(words[0] ?? "") === "fish";
  let c = false, guessed = false, script = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const plain = !/^[-+]/.test(w) || w === "-";
    if (w === "--" || plain) {
      // bash reads a lone `-` as `--`, and POSIX sh ignores it: either way the next word runs.
      const at = w === "--" || w === "-" ? i + 1 : i;
      if (c) { if (words[at] !== undefined) { lines.push(words[at]!); script = true; } break; }
      const later = words.findIndex((x, k) => k > i && /^-[A-Za-z]*c[A-Za-z]*$/.test(x));
      if (later < 0) break;
      guessed = true; i = later - 1; continue;
    }
    if (w === "--command" || (fish && w === "--init-command")) {
      if (words[i + 1] !== undefined) { lines.push(words[++i]!); if (w === "--command") { script = true; break; } }
      continue;
    }
    const named = /^--(?:command|init-command)=/.exec(w);
    if (named && (fish || w.startsWith("--command="))) {
      lines.push(w.slice(named[0].length));
      if (w.startsWith("--command=")) { script = true; break; }
      continue;
    }
    if (w.startsWith("--")) { if (SHELL_VALUE_OPTIONS.has(w)) i++; continue; }
    if (w[0] === "-" && w.includes("c")) c = true;
    if (fish && w[0] === "-" && w.endsWith("C") && words[i + 1] !== undefined) { lines.push(words[++i]!); continue; }
    // Each `o` or `O` in a group takes a word of its own, in order (`bash -oc pipefail 'rm …'`).
    i += w.length - w.replace(/[oO]/g, "").length;
  }
  return { lines, sure: script && !guessed };
}

/** The name an assignment sets: `NAME=…`, `NAME+=…`, `NAME[…]=…`; undefined for any other word. */
export const assignedName = (w: string): string | undefined => /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(?:[^[\]]|\[[^[\]]*\])*\])?\+?=/.exec(w)?.[1];
const assigns = (w: string) => assignedName(w) !== undefined;
/** Words that make a line more than straight-through commands. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "while", "until", "do", "done", "case", "esac", "for", "select", "function", "coproc", "!", "[[", "]]"]);
/** Names bash sets or reads itself, so a value given on the line isn't what a later `$NAME` gives (or changes how words split and programs are found). */
const SPECIAL = /^(?:BASH\w*|UID|EUID|PPID|SHELLOPTS|RANDOM|SRANDOM|SECONDS|LINENO|EPOCH\w*|HISTCMD|FUNCNAME|GROUPS|DIRSTACK|PIPESTATUS|OPT\w*|IFS|PATH|CDPATH|ENV|HOME)$/;

/**
 * A command line's simple commands, each as words with quotes removed and the
 * program's path dropped (after any leading assignments and redirections). A `$NAME` or
 * `${NAME}` is replaced with its value when the line plainly sets it first
 * (`L=/path; "$L" --version`), as in {@link knownValues}.
 */
export function simpleCommands(command: string): string[][] {
  const values = knownValues(command);
  const known = new Map<string, string>();
  return parse(command).commands.map((parsed) => {
    let words = parsed;
    if (values.size) {
      words = parsed.map((w) => w.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (ref, a, b) => known.get(a ?? b) ?? ref));
      // An assignment on its own sets the name for what comes after it on the line.
      if (words.every(assigns)) for (const w of words) { const name = w.slice(0, w.indexOf("=")); if (values.has(name)) known.set(name, values.get(name)!); }
    }
    let at = 0;
    for (let n; at < words.length && (n = redirection(words[at]!) || (assigns(words[at]!) ? 1 : 0)); at += n);
    return at >= words.length ? words : words.map((w, i) => (i === at ? posix.basename(w) : w));
  });
}

/**
 * The names a command line sets once to a plain value, each with its value.
 * Only a line read straight through, in one shell, is trusted: one with no
 * pipe, background, `&&` or `||`, subshell, group, substitution, here
 * document, comment, single quote, backslash, shell keyword, nested shell or
 * find `-exec`. The assignment stands unquoted on its own; its value is
 * letters, digits and `_ . / : @ % + , -` only, so it can't split or glob;
 * and the name appears nowhere else on the line but as `$NAME` or
 * `${NAME}`, so nothing else (`read`, `unset`, `for`, a second assignment)
 * can change it. Anything else leaves `$NAME` as it is.
 */
export function knownValues(command: string): Map<string, string> {
  const values = new Map<string, string>();
  const rest = command.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "").replace(/(?<!\d)\d*>&\d+|&>>?/g, "");
  if (/[|&(){}`'\\#]|<</.test(rest)) return values;
  const parsed = parse(command).commands;
  if (parsed.some((words) => words.some((w) => KEYWORDS.has(w) || SHELLS.has(posix.basename(w)) || FIND_RUNS.has(w)))) return values;
  // Where each name stands but as `$NAME` or `${NAME}`, or -1 when it does more than once: read in one pass, not one for each assignment.
  const uses = new Map<string, number>();
  for (const m of command.matchAll(/(?<![A-Za-z0-9_$]|\$\{)[A-Za-z_][A-Za-z0-9_]*/g)) uses.set(m[0], uses.has(m[0]) ? -1 : m.index);
  for (const words of parsed) {
    if (!words.every(assigns)) continue;
    for (const w of words) {
      const name = w.slice(0, w.indexOf("=")), value = w.slice(w.indexOf("=") + 1), at = uses.get(name) ?? -1;
      if (SPECIAL.test(name) || !/^[\w./:@%+,-]+$/.test(value)) continue;
      if (at >= 0 && (!at || /[\s;]/.test(command[at - 1]!)) && command[at + name.length] === "=") values.set(name, value);
    }
  }
  return values;
}

/** find's options that run a command. */
const FIND_RUNS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Programs whose input is plainly not shell: a here-document only they read is data or their own code, not commands. */
const READS_INPUT = /^(?:python[\d.]*|node|perl|ruby|jq|cat|tee)$/;
/** Those that hand their input on as it is, so what follows them in a pipeline reads it. */
const HANDS_ON = /^(?:cat|tee)$/;
/** Programs that only filter or show what another one prints: in a pipeline after `python3 <<EOF` none of them can run it. */
const FILTERS = /^(?:python[\d.]*|node|perl|ruby|jq|cat|tee|head|tail|grep|egrep|fgrep|rg|wc|sort|uniq|cut|tr|sed|awk|column|nl|fold|less)$/;

/** ssh's options that take the next word, before the host. */
const SSH_VALUE_OPTION = /^-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]$/;
/** A command quoted for something else to run: on another machine, as another user, or by a trap when the shell ends or gets a signal. */
export interface QuotedCommand { words: string[]; trap: boolean }
/**
 * The lines a command hands on, quoted, for something other than a shell on the line to run: `ssh HOST '…'`,
 * `su USER -c '…'` and `runuser`, `env -S '…'`, `flock FILE -c '…'`, `trap '…' EXIT`.
 */
function quotedLines(words: string[]): { line: string; trap: boolean }[] {
  const lines: { line: string; trap: boolean }[] = [];
  const add = (line: string | undefined, trap = false) => { if (line) lines.push({ line, trap }); };
  const run = unwrapped(words), before = words.slice(0, words.length - run.length).map((w) => posix.basename(w));
  const after = (from: number, flag: RegExp) => { const at = words.findIndex((w, i) => i > from && flag.test(w)); return at < 0 ? undefined : words[at]!.startsWith("--") && words[at]!.includes("=") ? words[at]!.slice(words[at]!.indexOf("=") + 1) : words[at + 1]; };
  const env = before.indexOf("env"), flock = before.indexOf("flock");
  // env puts the words after the text behind it.
  const split = env < 0 ? -1 : words.findIndex((w, i) => i > env && i < before.length && /^(?:-[A-Za-z]*S|--split-string)/.test(w));
  if (split >= 0) { const attached = /^(?:-[A-Za-z]*S|--split-string=)(.+)$/s.exec(words[split]!); add([...attached ? [attached[1]!] : [], ...words.slice(split + 1)].join(" ")); }
  if (flock >= 0) add(after(flock, /^(?:-c|--command)$/));
  if (run[0] === "su" || run[0] === "runuser") add(after(before.length, /^(?:-[A-Za-z]*c|--command(?:=.*)?)$/));
  if (run[0] === "trap") { const line = run[1] === "--" ? run[2] : run[1]; if (!line?.startsWith("-")) add(line, true); }
  if (run[0] === "ssh") {
    let i = 1;
    while (i < run.length && run[i]!.startsWith("-")) i += SSH_VALUE_OPTION.test(run[i]!) ? 2 : 1;
    add(run.slice(i + 1).join(" "));
  }
  return lines;
}

// An unquoted `{` or `}` inside a word, marked so brace expansion can tell it from a quoted one.
const OPEN = "\u0001", CLOSE = "\u0002";
/** How many words one word's brace expansion may make, and how many braces it may open, before the line counts as opaque. */
const BRACE_LIMIT = 256;
const BRACES_OPEN = 64;

/** A `{a..e}` or `{1..9..2}` sequence's words, `undefined` if it isn't one, or `null` if it makes too many. */
function sequence(inner: string): string[] | null | undefined {
  const m = /^(?:(-?\d+)\.\.(-?\d+)|([A-Za-z])\.\.([A-Za-z]))(?:\.\.(-?\d+))?$/.exec(inner);
  if (!m) return undefined;
  const letters = !!m[3];
  const from = letters ? m[3]!.charCodeAt(0) : Number(m[1]), to = letters ? m[4]!.charCodeAt(0) : Number(m[2]);
  const step = Math.abs(Number(m[5] ?? 1)) || 1;
  if (Math.abs(to - from) / step + 1 > BRACE_LIMIT) return null;
  // `{01..10}` pads every number to the wider end, as bash does.
  const width = !letters && [m[1]!, m[2]!].some((e) => /^-?0\d/.test(e)) ? Math.max(m[1]!.length, m[2]!.length) : 0;
  const out: string[] = [];
  for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? step : -step) {
    out.push(letters ? String.fromCharCode(n) : (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(width - (n < 0 ? 1 : 0), "0"));
  }
  return out;
}

/** Bash's brace expansion of a word with marked braces (`r{m,}` is `rm r`), into `out`; false if it makes too many words. */
function expand(word: string, out: string[]): boolean {
  for (let open = word.indexOf(OPEN); open >= 0; open = word.indexOf(OPEN, open + 1)) {
    let depth = 0, close = -1;
    const commas: number[] = [];
    for (let i = open; i < word.length; i++) {
      if (word[i] === OPEN) depth++;
      else if (word[i] === CLOSE && --depth === 0) { close = i; break; }
      else if (word[i] === "," && depth === 1) commas.push(i);
    }
    if (close < 0) break;
    const parts = commas.length ? [...commas, close].map((c, k) => word.slice(k ? commas[k - 1]! + 1 : open + 1, c)) : sequence(word.slice(open + 1, close));
    if (parts === null) return false;
    // Not an expansion (`{}`, `{x}`): this brace is just a character.
    if (!parts) continue;
    const head = word.slice(0, open), tail = word.slice(close + 1);
    return parts.every((part) => expand(head + part + tail, out));
  }
  if (out.length >= BRACE_LIMIT) return false;
  out.push(word);
  return true;
}

/** How deep substitutions, nested shells and here-documents are followed before the rest counts as unread. */
const DEPTH_LIMIT = 50;
/** How many characters a line's scans may read in all before the rest counts as unread: nested text is read again at each level. */
const workLimit = (command: string) => 65536 + 2 * command.length;
/** How many here-documents one line may open before it counts as unread. */
const HEREDOC_LIMIT = 64;
/** What one `parse` fills: the commands, those quoted for something else to run, how many characters it may still read, and whether a limit cut it short. */
interface Reading { commands: string[][]; quoted: QuotedCommand[]; work: { left: number; cut: boolean } }
const reading = (command: string): Reading => ({ commands: [], quoted: [], work: { left: workLimit(command), cut: false } });
/** Stands for text `parse` couldn't read as commands (a quote left open, nesting too deep): opaque, and suspect. */
export const UNREAD = "$unread";
/** Words a simple command may follow without its first word losing its place (`then case …`). */
const LEADS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "time"]);
/** `"${name#`, `%`, `/`, `^`, `,` or `~`: a pattern, where single quotes quote even inside double quotes. */
const PATTERN = /\$\{[!#]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]{0,99}\])?[#%/^,~]/y;
const NAMED = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/y;
const matchAt = (pattern: RegExp, text: string, at: number) => { pattern.lastIndex = at; return pattern.exec(text)?.[0]; };

/** What a scan is inside of: single quotes, double quotes, a `${…}` in double quotes (a pattern in it or not),
 * or the body of a here-document, where only substitutions run. */
type Quote = "'" | '"' | "${" | "${#" | "body";
/** Offsets of one segment of a line: where it starts and ends, and where its own command line ends, before any here-document body. */
export type Segment = [number, number, number];

const ANSI: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const ANSI_CODE = /x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})/y;

/** The text of a `$'…'` whose first character is at `at`, its escapes read as bash reads them (`$'\\x72m'` is `rm`), and where it closes; undefined if it doesn't. */
function ansiQuoted(command: string, at: number): { value: string; end: number } | undefined {
  let end = at;
  while (end < command.length && command[end] !== "'") end += command[end] === "\\" ? 2 : 1;
  if (end >= command.length) return undefined;
  const text = command.slice(at, end);
  let value = "";
  for (let i = 0; i < text.length; i++) {
    let ch = text[i]!;
    if (ch === "\\") {
      const next = text[++i]!;
      ANSI_CODE.lastIndex = i;
      const code = ANSI_CODE.exec(text);
      if (code) {
        const n = code[4] ? parseInt(code[4], 8) & 255 : parseInt(code[1] ?? code[2] ?? code[3]!, 16);
        ch = n > 0x10ffff ? "\ufffd" : String.fromCodePoint(n);
        i += code[0].length - 1;
      } else if (next === "c" && i + 1 < text.length) ch = String.fromCharCode(text.charCodeAt(++i) & 31);
      else ch = ANSI[next] ?? (/[\\'"?]/.test(next) ? next : `\\${next}`);
    }
    // A NUL ends the text, though not the quote.
    if (ch === "\0") break;
    value += ch === OPEN || ch === CLOSE ? "\ufffd" : ch;
  }
  return { value, end };
}

/** A here-document's delimiter after `<<` at `at`: `EOF`, `'EOF'`, `"EOF"`, `\EOF` or `E"O"F`; quoted in any way, its body doesn't expand. */
function delimiter(command: string, at: number): { word: string; tabs: boolean; quoted: boolean; end: number } | undefined {
  let i = at + 2, word = "", quoted = false, quote = "";
  const tabs = command[i] === "-";
  if (tabs) i++;
  while (command[i] === " " || command[i] === "\t") i++;
  for (; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\n" && quote) return undefined;
    if (quote) { if (ch === quote) quote = ""; else word += ch; continue; }
    if (/[\s;&|()<>]/.test(ch)) break;
    if (ch === "'" || ch === '"') { quote = ch; quoted = true; continue; }
    if (ch === "\\") { i++; if (command[i] !== "\n") { quoted = true; word += command[i] ?? ""; } continue; }
    word += ch;
  }
  return quote || (!word && !quoted) ? undefined : { word, tabs, quoted, end: i };
}

/**
 * Reads `command` once from `from`, as bash does, and adds its simple commands to `out`, those in substitutions,
 * `-c` lines and here-documents included. With `sub` it stops at the `)` that closes the substitution. `flawed`: a
 * quote or substitution was left open (or a part of it was too deep), so the words may not be the ones bash runs; with a
 * quote open, `open` is where the text it hides starts.
 */
function scan(command: string, into: Reading, depth: number, options: { from?: number; sub?: boolean; body?: boolean; segments?: Segment[] } = {}): { end: number; open: number; flawed: boolean } {
  if (depth > DEPTH_LIMIT || into.work.left <= 0) { into.work.cut = true; return { end: command.length, open: -1, flawed: true }; }
  // A text is taken off the count before it is read, so what it holds is counted with it already gone; a substitution, whose end isn't known yet, after.
  if (!options.sub) into.work.left -= 1 + command.length;
  const read = scanLine(command, into, depth, options);
  if (options.sub) into.work.left -= 1 + read.end - (options.from ?? 0);
  return read;
}

function scanLine(command: string, into: Reading, depth: number, { from = 0, sub = false, body = false, segments }: { from?: number; sub?: boolean; body?: boolean; segments?: Segment[] } = {}): { end: number; open: number; flawed: boolean } {
  const out = into.commands;
  let words: string[] = [], word = "", flawed = false, open = -1, start = from;
  // A word has begun, even an empty one (`''#x`): a `#` in it is no comment.
  let begun = false;
  // Part of the word is quoted: it is no keyword, and an empty one (`''`) is still a word.
  let literal = false;
  // Unquoted `${…}` left open: a `#` inside one is part of the word, not a comment, even after a blank.
  let params = 0;
  // Where the last unquoted `<` or `>` stood: a `&` or `|` right after it belongs to the redirection.
  let redirect = -2;
  const quotes: Quote[] = body ? ["body"] : [];
  const enter = (quote: Quote, at: number) => { if (!quotes.length) open = at; quotes.push(quote); begun = true; if (quote === "'" || quote === '"') literal = true; };
  // Open groups and `case`s, so a substitution ends at its own `)`; `((` is arithmetic, with no here-document in it.
  const groups: ("(" | "((" | "case" | "array")[] = [];
  let arithmetic = 0;
  // The outermost `((` or `$((`: where it stands in `groups`, the commands read in it, and where the `(` right inside it
  // closed. `((` also opens two subshells, so what it holds is dropped only once `))` shows it is arithmetic.
  let math: { at: number; first: number; made: Set<string[]>; inner: number; sure: boolean; loop: boolean } | undefined;
  // In a `case`, where a pattern stands: after `in`, and after `;;`, `;&` or `;;&`. It runs nothing.
  let pattern = false, bracketed = false, semicolon = -2;
  // `ended`: an operator ended the reader's pipeline, so a later `|` isn't its own, unless it closes a group around it.
  const heredocs: { word: string; tabs: boolean; quoted: boolean; reader: string[]; from: number; to?: number; piped?: boolean; ended?: boolean }[] = [];
  const regroup = () => { for (const h of heredocs) { h.ended = false; h.to = undefined; } };
  // Whether the first `n` words only lead to a command (`if`, `!`): how many do is kept, so a long run of them is read once.
  let led = 0;
  const onlyLeads = (n = words.length) => { while (led < n && LEADS.has(words[led]!)) led++; return led >= n; };
  const flushWord = () => {
    const keyword = !literal, empty = literal && !word;
    begun = literal = false;
    if (empty) words.push("");
    if (!word) return;
    if (keyword && word === "case" && !pattern && groups.at(-1) !== "array" && onlyLeads()) { groups.push("case"); if (math) math.sure = false; }
    else if (keyword && word === "esac" && !bracketed && groups.at(-1) === "case" && !words.length) { groups.pop(); pattern = false; }
    else if (keyword && word === "in" && groups.at(-1) === "case" && !pattern && words.at(-2) === "case" && onlyLeads(words.length - 2)) {
      words.push(word); word = "";
      flush(); pattern = true; return;
    }
    if (word.includes(OPEN)) {
      const made: string[] = [];
      // Too many words to read is an opaque part, which asks while any Forbid rule exists.
      if (word.split(OPEN, BRACES_OPEN + 2).length > BRACES_OPEN + 1 || !expand(word, made)) { out.push(["$braces"]); made.splice(0, made.length, word); }
      for (const w of made) { const plain = w.replaceAll(OPEN, "{").replaceAll(CLOSE, "}"); if (plain) words.push(plain); }
    } else words.push(word.includes(CLOSE) ? word.replaceAll(CLOSE, "}") : word);
    word = "";
  };
  /** Ends a simple command at the operator `by`. */
  const flush = (by = "") => {
    flushWord();
    if (!words.length) return;
    const current = words; words = []; led = 0;
    // A pattern is one word up to `|` or `)`; anything else here isn't one, and is read as a command.
    if (pattern) { if (current.length === 1 && /^[|()]$/.test(by)) return; pattern = false; }
    // An array's elements (`files=(a b)`) run nothing.
    if (groups.at(-1) === "array" && (by === "\n" || by === ")")) return;
    if (current[0] === "done" || current[0] === "fi" || current[0] === "esac") regroup();
    out.push(current);
    math?.made.add(current);
    for (const { line, trap } of quotedLines(current)) {
      const inner: Reading = { ...into, commands: [] };
      scan(line, inner, depth + 1);
      into.quoted.push(...inner.commands.map((words) => ({ words, trap })));
    }
    const shellAt = (words: string[]) => words.findIndex(w => SHELLS.has(posix.basename(w)));
    const readShell = (words: string[]) => {
      const { lines, sure } = shellLines(words);
      for (const line of lines) if (scan(line, into, depth + 1).flawed && sure) flawed = true;
    };
    const first = shellAt(current);
    if (first >= 0) readShell(current.slice(first));
    // Each command find runs goes up to the next one, so a line of many is read once; the first shell was read above.
    const runs = current.flatMap((w, i) => FIND_RUNS.has(w) ? [i + 1] : []);
    for (const [n, at] of runs.entries()) {
      const nested = current.slice(at, runs[n + 1] === undefined ? undefined : runs[n + 1]! - 1);
      if (nested.length) out.push(nested);
      const shell = shellAt(nested);
      if (shell >= 0 && at + shell !== first) readShell(nested.slice(shell));
    }
  };
  const cut = (at: number) => { if (!params) { segments?.push([start, at, at]); start = at + 1; } };
  for (let i = from; i < command.length; i++) {
    const ch = command[i]!, quote = quotes.at(-1);
    if (quote === "'") { if (ch === "'") quotes.pop(); else word += ch; continue; }
    if (ch === "\\") {
      const next = command[++i];
      // Bash removes a backslash and the newline after it: the word, or the line, goes on.
      if (next === "\n") { if (redirect === i - 2) redirect = i; continue; }
      begun = literal = true;
      // In double quotes a backslash stays, but before the characters it escapes there.
      word += !quote || next === undefined || /[$`"\\]/.test(next) ? next ?? "" : `\\${next}`;
      continue;
    }
    if (ch === '"' && quote !== "body") { if (quote === '"') quotes.pop(); else enter('"', i); continue; }
    if (ch === "'" && (!quote || quote === "${#")) { enter("'", i); continue; }
    // A `#` that starts a word starts a comment, which runs nothing, to the end of the line: an apostrophe in it
    // (`# it's built`) would otherwise open a quote that hides the next lines' commands. Only where a word starts,
    // and outside an open `${`, as bash reads it: `''#x`, `a#b`, `$#`, `${#x}` and `${x:-a #b}` are words.
    if (!quote && ch === "#" && !word && !begun && !params) {
      if (math) math.sure = false;
      const nl = command.indexOf("\n", i);
      i = (nl < 0 ? command.length : nl) - 1; continue;
    }
    // Substitutions execute even inside double quotes. Keep their commands separately.
    if (ch === "`") {
      let end = i + 1;
      while (end < command.length && command[end] !== "`") end += command[end] === "\\" ? 2 : 1;
      // Bash takes one level of backslashes off before it reads the commands.
      const inner = command.slice(i + 1, end).replace(quote === '"' ? /\\([$`"\\])/g : /\\([$`\\])/g, "$1");
      if (scan(inner, into, depth + 1).flawed || end >= command.length) flawed = true;
      word += "$substitution"; i = end; continue;
    }
    if (ch === "$") {
      const next = command[i + 1];
      if (next === "(") {
        const inner = scan(command, into, depth + 1, { from: i + 2, sub: true });
        if (inner.flawed) flawed = true;
        // Left open, it took the rest of the line, and what it couldn't read of it.
        if (inner.end >= command.length) { word += "$substitution"; flush(); segments?.push([start, command.length, command.length]); return { ...inner, flawed: true }; }
        word += "$substitution"; i = inner.end; continue;
      }
      // `$"rm"` is a translated string: the same as `"rm"`.
      if (next === '"' && !quote) continue;
      // `${NAME}` is one word, not a group; any other unquoted `${…}` splits as its text does.
      const named = matchAt(NAMED, command, i);
      if (named) { word += named; i += named.length - 1; continue; }
      if (next === "{" && quote !== "body") {
        if (quote) enter(matchAt(PATTERN, command, i) ? "${#" : "${", i); else params++;
        word += "${"; i++; continue;
      }
      if (next === "'" && !quote) {
        const text = ansiQuoted(command, i + 2);
        if (!text) { enter("'", i++); continue; }
        begun = literal = true; word += text.value; i = text.end; continue;
      }
      word += ch;
      if (next === "$") { word += next; i++; }
      continue;
    }
    if (quote) { if (ch === "}" && quote !== '"' && quote !== "body") quotes.pop(); word += ch; continue; }
    // A here-document is the program's input, not commands: its body is skipped, but for the
    // substitutions an unquoted delimiter lets run. `<<<` gives a word instead, and in arithmetic `<<` shifts.
    if (ch === "<" && command[i + 1] === "<") {
      if (params || arithmetic) { word += "<<"; i++; continue; }
      if (command[i + 2] === "<") { flushWord(); word = "<<<"; i += 2; continue; }
      const found = delimiter(command, i);
      if (found && heredocs.length >= HEREDOC_LIMIT) flawed = true;
      else if (found) { flushWord(); heredocs.push({ ...found, reader: words, from: out.length }); i = found.end - 1; continue; }
    }
    if (ch === "\n" && heredocs.length) {
      flush(ch);
      let at = i + 1;
      for (const h of heredocs.splice(0)) {
        const first = at;
        let end = command.length, joined = "";
        while (at < command.length) {
          const nl = command.indexOf("\n", at);
          const next = nl < 0 ? command.length : nl + 1;
          let line = command.slice(at, nl < 0 ? command.length : nl), tabs = 0;
          if (h.tabs) while (line[tabs] === "\t") tabs++;
          line = joined + line.slice(tabs);
          if (line === h.word) { end = at; at = next; break; }
          // In a substitution the `)` that ends it may stand on the delimiter's line.
          if (sub && !joined && line.startsWith(h.word) && line.includes(")", h.word.length)) { end = at; at += tabs + h.word.length; break; }
          // A body that expands joins a line that ends in a backslash to the next, so that one can't be the delimiter alone.
          let slashes = 0;
          if (!h.quoted) while (line[line.length - 1 - slashes] === "\\") slashes++;
          // No more of it than shows it isn't the delimiter, so a long run of such lines stays linear.
          joined = slashes % 2 ? line.slice(0, Math.min(line.length - 1, h.word.length + 1)) : "";
          at = next;
          end = at;
        }
        const text = command.slice(first, end), reader = unwrapped(h.reader)[0] ?? "";
        // The body is commands unless its reader is plainly not a shell and nothing later in a pipeline could run it.
        const handed = h.piped && (HANDS_ON.test(reader) || !out.slice(h.from, h.to).every((c) => FILTERS.test(unwrapped(c)[0] ?? "")));
        if (!handed && READS_INPUT.test(reader)) { if (!h.quoted && scan(text, into, depth + 1, { body: true }).flawed) flawed = true; continue; }
        const read = scan(text, into, depth + 1);
        // Any other reader's body is often prose: an apostrophe in it hides no substitution, which still runs.
        if (!h.quoted && read.open >= 0) scan(text.slice(read.open), into, depth + 1, { body: true });
        if (read.flawed && SHELLS.has(reader)) flawed = true;
      }
      if (!params) { segments?.push([start, at, i]); start = at; }
      i = at - 1; continue;
    }
    // `2>&1`, `>&2`, `<&3`, `>|f` and `&>f` are redirections, not the end of a command; one ends the word before it, but for the
    // number it redirects (`/>x` is `/` and `>x`).
    if (redirect === i - 1 && (ch === "&" || (ch === "|" && command[redirect] === ">"))) { word += ch; continue; }
    if (ch === "&" && command[i + 1] === ">" && command[i - 1] !== "&" && !params) { flushWord(); word = ch; continue; }
    if ((ch === "<" || ch === ">") && !params && !arithmetic) {
      if (redirect !== i - 1 && word !== "&" && !/^\d{1,9}$/.test(word)) flushWord();
      word += ch; redirect = i; continue;
    }
    // `{` and `}` group commands only as words of their own; inside a word they are brace expansion, as in `r{m,}`.
    if (ch === "{") { if (!word && !begun && (i + 1 >= command.length || /\s/.test(command[i + 1]!))) { flush(ch); cut(i); } else word += OPEN; continue; }
    if (ch === "}") {
      if (!word && (params || !begun)) { flush(ch); if (!params) regroup(); cut(i); begun = true; } else word += CLOSE;
      if (params) params--;
      continue;
    }
    if (/[;&|\n()]/.test(ch)) {
      const loop = words[0] === "for";
      const doubled = ch === "(" && command[i + 1] === "(" && !word && (loop || onlyLeads());
      const array = ch === "(" && !literal && !arithmetic && !pattern && word.endsWith("=") && assigns(word);
      const leading = ch === "(" && pattern && !word && !words.length && groups.at(-1) === "case";
      const processed = ch === "(" && redirect === i - 1;
      flush(ch);
      // A pattern may have a `(` before it (`(esac)`), where `esac` is a pattern too.
      bracketed = leading;
      // A pipe or process substitution after a here-document, in its own pipeline, could hand its body to a shell.
      if ((ch === "|" && command[i + 1] !== "|" && command[i - 1] !== "|") || processed) for (const h of heredocs) if (!h.ended) h.piped = true;
      if (ch === ";" || ch === "\n") { if (math && !(math.loop && ch === ";")) math.sure = false; }
      if (!params && groups.at(-1) === "case" && semicolon === i - 1 && (ch === ";" || ch === "&")) pattern = true;
      if (ch === ";" || (ch === "&" && semicolon === i - 1)) semicolon = i;
      // `|&` is a pipe; any other `;`, `&`, `&&` or `||` ends the pipeline.
      if (ch === ";" || (ch === "&" && command[i - 1] !== "|") || (ch === "|" && command[i + 1] === "|")) for (const h of heredocs) if (!h.ended) { h.ended = true; h.to = out.length; }
      if (!params && ch === "(" && !leading) {
        const own = sub && i === from, group = doubled || own ? "((" : array ? "array" : "(";
        if (group === "((" && !arithmetic++) math = { at: groups.length, first: out.length, made: new Set(), inner: own ? -2 : -1, sure: true, loop };
        groups.push(group);
      }
      if (!params && ch === ")") {
        const group = groups.at(-1);
        if (!group && sub) return { end: i, open: -1, flawed };
        // In a `case` it ends a pattern.
        if (group === "case") pattern = false; else groups.pop();
        regroup();
        if (group === "((") arithmetic--;
        if (math && groups.length === math.at + 1 && group !== "case" && math.inner === -1) math.inner = i;
        if (math && group !== "case" && groups.length === math.at) {
          // `$((` closes at `))`, `((` where the `(` right inside it closed just before.
          if (math.sure && (math.inner === -2 ? command[i + 1] === ")" : math.inner === i - 1)) { const { first, made } = math; for (const c of out.splice(first)) if (!made.has(c)) out.push(c); }
          math = undefined;
        }
      }
      cut(i); continue;
    }
    if (/\s/.test(ch)) { flushWord(); continue; }
    word += ch;
  }
  flush();
  segments?.push([start, command.length, command.length]);
  const hides = quotes.length > (body ? 1 : 0);
  return { end: command.length, open: hides ? open : -1, flawed: flawed || sub || hides };
}

function parse(command: string): Reading {
  const into = reading(command);
  if (scan(command, into, 0).flawed || into.work.cut) into.commands.push([UNREAD]);
  return into;
}

/** The commands a line hands on quoted (`quotedLines`), each as `simpleCommands` gives them: checked for what they do, never opaque. */
export function quotedCommands(command: string): QuotedCommand[] {
  return parse(command).quoted;
}

/**
 * The command's segments, split where `simpleCommands` splits (unquoted
 * `; & | ( )`, newlines, and `{` or `}` on their own). A substitution or a
 * here-document's body stays in the segment that holds it.
 */
export function segments(command: string): Segment[] {
  const out: Segment[] = [];
  scan(command, reading(command), 0, { segments: out });
  return out;
}

/** How many words a redirection at `w` takes: one (`2>/dev/null`, `2>&1`), two with its file apart (`> log`), or 0 when `w` isn't one. */
export function redirection(w: string): number {
  const m = /^(?:\d{0,9}|&)(?:<<<|<>|<&|>&|>>|>\||<|>)/.exec(w);
  return !m ? 0 : m[0].length === w.length ? 2 : 1;
}
/** A command's words without its redirections, wherever they stand. */
function unredirected(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length;) { const n = redirection(words[i]!); if (!n) out.push(words[i]!); i += n || 1; }
  return out;
}

/** A simple command without what stands before its program (redirections, assignments, `sudo -u root`, `env X=1`, `timeout 5`), its program's path dropped. */
export function unwrapped(parsed: string[]): string[] {
  let wrapper = "", own = false, at = 0;
  while (at < parsed.length) {
    const w = parsed[at]!;
    const redirected = redirection(w);
    if (redirected) { at += redirected; continue; }
    if (own && !w.startsWith("-")) { own = false; at++; continue; }
    const name = LOADER.test(posix.basename(w)) ? "ld.so" : posix.basename(w);
    if (PREFIXES.has(name)) { wrapper = name; own = TAKES_WORD.has(name); at++; continue; }
    if (w.startsWith("-")) { at += takesNext(wrapper, w) ? 2 : 1; continue; }
    if (assigns(w)) { at++; continue; }
    break;
  }
  const words = parsed.slice(at);
  if (words.length) words[0] = posix.basename(words[0]!);
  return words;
}

/** Where `cd <target>` leaves the shell, when it can be told: an absolute or home path, or one relative to a known folder. */
function movedTo(cwd: string | undefined, target: string | undefined): string | undefined {
  if (target === undefined) return "~";
  if (target.startsWith("/") || /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/.test(target)) return target;
  if (target === "-" || target.includes("$") || !cwd) return undefined;
  return joined(cwd, target);
}

/** No path is longer (Linux's PATH_MAX), so a line of thousands of `cd`s stays quick to read. */
const PATH_LIMIT = 4096;
const joined = (from: string, to: string): string | undefined => from.length + to.length > PATH_LIMIT ? undefined : posix.join(from, to);

/**
 * The warning for a suspect command, or undefined. On a machine every rule
 * applies; in the sandbox only those marked `everywhere`, and once its git
 * work is saved (`saved`) not those marked `discards`, unless the save misses
 * part of what they throw away. A `cd` earlier on
 * the line moves where a later relative `rm` points, so `cd / && rm -rf *`
 * is read as `rm -rf /*`.
 */
export function suspectCommand(command: string, where: SuspectWhere = "machine"): string | undefined {
  const rules = where === "machine" ? SUSPECT_COMMANDS : SUSPECT_COMMANDS.filter((s) => s.everywhere)
    .map((s) => (where === "saved" && s.discards ? { ...s, test: (w: string[]) => s.test(w) && !!s.unsaved?.(w) } : s));
  let cwd: string | undefined;
  for (const parsed of simpleCommands(command)) {
    if (parsed[0] === UNREAD) return "Part of this command can't be read, such as text after a quote left open, so it isn't checked for deletes.";
    const words = unwrapped(unredirected(parsed));
    if (!words.length) continue;
    if (words[0] === "cd" || words[0] === "pushd") { cwd = movedTo(cwd, args(words)[0]); continue; }
    const seen = words[0] === "rm" && cwd ? words.map((w, i) => (i && w && !w.startsWith("-") && !w.startsWith("/") && !w.startsWith("~") && !w.startsWith("$") ? posix.join(cwd!, w) : w)) : words;
    const hit = rules.find((s) => s.test(seen));
    if (hit) return hit.warning;
  }
  for (const { words: parsed, trap } of quotedCommands(command)) {
    const words = unwrapped(unredirected(parsed));
    if (!words.length || (trap && words[0] === "rm" && args(words).every((w) => TEMPORARY.test(w)))) continue;
    const hit = rules.find((s) => s.test(words));
    if (hit) return hit.warning;
  }
  return undefined;
}

/** What a script's own cleanup deletes when it ends (`trap 'rm -rf "$tmp"' EXIT`): a folder it named in a variable, or one under /tmp. */
const TEMPORARY = /^(?:\$(?:\{(?!HOME\}|PWD\}|OLDPWD\})\w+\}|(?!(?:HOME|PWD|OLDPWD)\b)[A-Za-z_]\w*)|\/tmp\/(?!\.{0,2}(?:\/|$))[^/*?[]+)$/;

/**
 * `git checkout src/a.ts`: git throws the file's changes away, or switches to a branch of that name, and only the
 * repository can tell which. So the work is saved first, and it is no suspect command, or every switch would ask.
 */
function checksOut(words: string[]): boolean {
  const g = gitSub(words);
  return g?.[0] === "checkout" && args(g).length > 0 && !flags(g).some((f) => short("[bBtd]")(f) || /^--(?:orphan|track|detach)(?:=|$)/.test(f));
}

/**
 * The folders, relative to where the command starts unless absolute, in
 * which a git command on the line throws away uncommitted or untracked work
 * (`reset --hard`, `checkout -- .`, `clean`, …) or may (`checkout a.ts`),
 * so that work can be saved first. A `cd` or `pushd` earlier on the line,
 * and git's own `-C`, move it.
 */
export function discardingGit(command: string): string[] {
  const rules = SUSPECT_COMMANDS.filter((s) => s.discards);
  const dirs = new Set<string>();
  let cwd = ".";
  const move = (from: string, to: string | undefined) => (!to || to === "-" || to.includes("$") ? from : to.startsWith("/") ? to : joined(from, to) ?? from);
  for (const parsed of simpleCommands(command)) {
    const words = unwrapped(unredirected(parsed));
    if (!words.length) continue;
    if (words[0] === "cd" || words[0] === "pushd") { cwd = move(cwd, args(words)[0]); continue; }
    if (!checksOut(words) && !rules.some((s) => s.test(words))) continue;
    let dir = cwd;
    for (let i = 1; i < words.length && words[i]!.startsWith("-"); i += GIT_VALUE_FLAGS.has(words[i]!) ? 2 : 1) if (words[i] === "-C") dir = move(dir, words[i + 1]);
    dirs.add(dir);
  }
  return [...dirs];
}

/** A word that names a folder only once the shell has expanded it: a variable, a substitution, home, a glob. */
const UNRESOLVED = /[$`~*?[]/;

/** What may stand beside git on a line whose discards are saved first: they read, and can't move where git runs. */
const BESIDE_GIT = new Set(["cd", "pushd", "git", "ls", "cat", "head", "tail", "grep", "wc", "echo", "printf", "true"]);

/**
 * Whether every folder `discardingGit` names is exactly the one its git
 * throws work away in, so a save there covers it and the card can go. An
 * allow list, since the ways to move git are open-ended: every simple
 * command on the line is `cd` or `pushd` to a written folder, plain git
 * (its only own options `-C` to a written folder, `--no-pager`, `-P`), or a
 * tool that only reads (`BESIDE_GIT`), with no wrapper (`env`, `sudo`,
 * `eval`, …) or variable assignment in front; no `GIT_DIR` or
 * `GIT_WORK_TREE` anywhere; and once the line moves, no subshell, group,
 * substitution, background job, here document, or `cd` in a pipeline.
 * Nor may `git stash pop` or `git stash branch` stand before the discard:
 * the work it brings back isn't in the folder yet when the save is made.
 */
export function discardsKnown(command: string): boolean {
  if (command.includes("GIT_DIR") || command.includes("GIT_WORK_TREE")) return false;
  const rules = SUSPECT_COMMANDS.filter((s) => s.discards);
  let moves = false, unstashed = false;
  for (const words of simpleCommands(command)) {
    if (!words.length) continue;
    if (!BESIDE_GIT.has(words[0]!)) return false;
    if (words[0] === "cd" || words[0] === "pushd") {
      const to = args(words)[0];
      if (to === undefined || to === "-" || UNRESOLVED.test(to)) return false;
      moves = true;
    } else if (words[0] === "git") {
      for (let i = 1; i < words.length && words[i]!.startsWith("-"); i++) {
        if (words[i] === "-C") { const to = words[++i]; if (to === undefined || UNRESOLVED.test(to)) return false; }
        else if (words[i] !== "--no-pager" && words[i] !== "-P") return false;
      }
      if (unstashed && rules.some((s) => s.test(words))) return false;
      const g = gitSub(words)!;
      if (g[0] === "stash" && (g[1] === "pop" || g[1] === "branch")) unstashed = true;
    }
  }
  if (!moves) return true;
  // Where the line may run part of itself apart: a subshell, group, substitution, background job, here document or pipe.
  const plain = command.replaceAll("&&", "").replaceAll(">&", "").replaceAll("&>", "");
  if (/[(){}`&<]/.test(plain)) return false;
  return !command.replaceAll("\\\n", "").split("&&").flatMap((p) => p.split(";")).flatMap((p) => p.split("\n"))
    .some((part) => part.replaceAll("||", "").includes("|") && /\b(?:cd|pushd)\b/.test(part));
}

/** How many folders a line may leave the shell in, as far as can be told, before its relative deletes count as unknown. */
const PLACES_LIMIT = 16;

/**
 * The folders a command deletes with `rm -r` (or `-R`, `--recursive`), as
 * written (a glob or a leading `~` included), against where it has `cd`ed
 * or `pushd`ed to (starting at "."), so a git checkout inside one can be
 * saved first. Where the line may go back (a subshell, `popd`, `cd -`), each
 * folder it may be in counts. `unknown` holds those that can't be told: a
 * name made from a variable or a substitution, or one after a `cd` to such a name.
 */
export function removedFolders(command: string): { folders: string[]; unknown: string[] } {
  const folders = new Set<string>(), unknown = new Set<string>();
  const returns = /[()]|\bpopd\b|\b(?:cd|pushd)\s+-(?:\s|$)/.test(command);
  let places: string[] | undefined = ["."];
  const home = (w: string) => w.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, "~");
  const rooted = (w: string) => w.startsWith("/") || /^~(?:\/|$)/.test(w);
  const from = (to: string): string[] | undefined => {
    if (to.includes("$")) return undefined;
    if (rooted(to)) return [to];
    const all = places?.map((p) => joined(p, to));
    return all?.every((p) => p !== undefined) ? all as string[] : undefined;
  };
  for (const parsed of simpleCommands(command)) {
    const words = unwrapped(unredirected(parsed));
    if (words[0] === "cd" || words[0] === "pushd") {
      const to = words[1] === "-" ? undefined : home(args(words)[0] ?? "~");
      if (to === undefined) continue;
      const moved = from(to);
      places = moved && returns ? [...new Set([...places ?? [], ...moved])] : moved;
      if (places && places.length > PLACES_LIMIT) places = undefined;
      continue;
    }
    if (words[0] !== "rm") continue;
    let opts = true;
    const targets: string[] = [];
    let recursive = false;
    for (const w of words.slice(1)) {
      if (opts && w === "--") { opts = false; continue; }
      if (opts && w.startsWith("-") && w !== "-") { if (w === "--recursive" || (!w.startsWith("--") && /[rR]/.test(w))) recursive = true; continue; }
      targets.push(w);
    }
    if (recursive) for (const t of targets) {
      if (!t) continue;
      const found = from(home(t));
      if (found) for (const f of found) folders.add(f); else unknown.add(t);
    }
  }
  return { folders: [...folders], unknown: [...unknown] };
}

/**
 * Folders that a build, a test run or an install writes and makes again:
 * deleting one loses nothing the thread can't regenerate, once the sandbox
 * shows it is git-ignored output in the thread's own folder (`regenerable`).
 */
export const BUILD_OUTPUTS: ReadonlySet<string> = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", "test-results", "playwright-report", "blob-report",
  ".next", ".nuxt", ".svelte-kit", ".turbo", ".vite", ".parcel-cache",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv",
]);

/**
 * The folders a sandbox line deletes when its only suspect commands are
 * `rm -r` of build output (`BUILD_OUTPUTS`, by name), as written against
 * any `cd` before them; undefined when anything else on the line is
 * suspect, or the folders can't be told for sure. Each `rm` is plain (no
 * wrapper, path or assignment in front), names its folders in full (no
 * variable, glob, `~` or brace), and comes before any other work on the
 * line, so nothing the line runs first can change what it deletes between
 * the check and the delete. A line that moves keeps to `cd` or `pushd` to
 * a written folder joined to the rest by `&&` alone (a failed `cd`
 * stops it), with no `popd`, `CDPATH`, subshell, group, substitution,
 * pipe, background job or here document.
 */
export function generatedRemovals(command: string): string[] | undefined {
  if (command.includes("CDPATH")) return undefined;
  const rules = SUSPECT_COMMANDS.filter((s) => s.everywhere);
  const out: string[] = [];
  let cwd = ".";
  let moves = false;
  let worked = false;
  for (const parsed of simpleCommands(command)) {
    const words = unwrapped(parsed);
    if (!words.length) continue;
    if (words[0] === "popd" || words[0] === UNREAD) return undefined;
    if (words[0] === "cd" || words[0] === "pushd") {
      const to = args(words)[0];
      if (parsed[0] !== words[0] || to === undefined || to === "-" || UNRESOLVED.test(to)) return undefined;
      const moved = to.startsWith("/") ? to : joined(cwd, to);
      if (moved === undefined) return undefined;
      cwd = moved;
      moves = true;
      continue;
    }
    if (!rules.some((s) => s.test(words))) { worked = true; continue; }
    if (parsed[0] !== "rm" || worked) return undefined;
    let opts = true;
    let recursive = false;
    const targets: string[] = [];
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      // A redirection (`2>`, `>/dev/null`) is the shell's, not a folder; on its own, so is the file after it.
      if (/^(?:\d*|&)[<>]/.test(w)) { if (/^(?:\d*|&)[<>]+$/.test(w)) i++; continue; }
      if (opts && w === "--") { opts = false; continue; }
      if (opts && w.startsWith("-") && w !== "-") { if (w === "--recursive" || (!w.startsWith("--") && /[rR]/.test(w))) recursive = true; continue; }
      targets.push(w);
    }
    if (!recursive || !targets.length) return undefined;
    for (const t of targets) {
      if (UNRESOLVED.test(t) || t.includes(OPEN) || !BUILD_OUTPUTS.has(posix.basename(t))) return undefined;
      out.push(t.startsWith("/") ? t : posix.join(cwd, t));
    }
  }
  if (!out.length || quotedCommands(command).some(({ words }) => rules.some((s) => s.test(unwrapped(unredirected(words)))))) return undefined;
  // A `cd` that fails must stop the line, so after one every step is joined by `&&` alone.
  if (moves && /[(){}`&<;|\n]/.test(command.replaceAll("&&", "").replaceAll(">&", "").replaceAll("&>", ""))) return undefined;
  return out;
}

/**
 * The files a command plainly writes before it runs: the targets of its `>`
 * and `>>` redirections and of `tee`. A name made from a variable or a
 * substitution, or under /dev, isn't known, so it isn't listed; nor is a
 * relative name after a `cd` or `pushd`, which moves where it points.
 */
export function writtenFiles(command: string): string[] {
  const out: string[] = [];
  let moved = false;
  const add = (w: string | undefined) => { if (w && !w.includes("$") && !/\s/.test(w) && !w.startsWith("/dev/") && (!moved || w.startsWith("/"))) out.push(w); };
  for (const words of simpleCommands(command)) {
    if (words[0] === "cd" || words[0] === "pushd") { moved = true; continue; }
    for (let i = 0; i < words.length; i++) {
      const m = /^(?:\d*|&)>>?(.*)$/.exec(words[i]!);
      if (m && !m[1]!.startsWith("&")) add(m[1] || words[++i]);
    }
    const tee = words.indexOf("tee");
    if (tee >= 0) for (const w of words.slice(tee + 1)) { if (/^(?:\d*|&)?[<>]/.test(w)) break; if (!w.startsWith("-")) add(w); }
  }
  return [...new Set(out)];
}

/** Where write and edit never go on a machine, in any mode: SSH's keys and config, and sudo's rules. */
export function onFloor(path: string): boolean {
  return path.split("/").includes(".ssh") || within(path, "/etc/ssh") || path.startsWith("/etc/sudoers");
}

export const KEY_REMOVED = "[private key removed]";

/** A file's contents with any private-key block replaced. Bytes are kept as they are otherwise. */
export function maskKeys(content: Buffer): Buffer {
  const s = content.toString("latin1");
  return /PRIVATE KEY(?: BLOCK)?-----/.test(s) ? Buffer.from(removePrivateKeys(s, KEY_REMOVED), "latin1") : content;
}

// Terminal control: CSI and OSC sequences, other escapes, and control characters but tab and newline.
// eslint-disable-next-line no-control-regex
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]|[\x00-\x08\x0b-\x1f\x7f]/g;
// What of it is kept, for foldOutput to play as a terminal would: carriage return, backspace, and the CSI cursor
// moves and erases (ESC[2K, ESC[1A, ESC[10G), so a progress bar reads as its latest state rather than its frames run together.
// eslint-disable-next-line no-control-regex
const MOVE = /^(?:[\r\b]|\x1b\[[0-9;]*[A-HJKdfsu`])$/;
const strip = (m: string) => (MOVE.test(m) ? m : "");
/** A line longer than this is passed on without waiting for its end. */
const LONG_LINE = 8 * 1024;

/**
 * Command output from a machine, cleaned line by line before it is passed
 * on: terminal control sequences stripped but for the cursor moves and
 * erases foldOutput plays (a line holding a key loses those too), private-key blocks replaced
 * with a marker. A partial line waits for its end, unless it gets long.
 */
export function cleanOutput(onData: (data: Buffer) => void): { push(data: Buffer): void; end(): void } {
  let partial = "";
  let inKey = false;
  // Keeps a character split across chunks whole (Chinese output, say).
  const decoder = new StringDecoder("utf8");
  /** The line as passed on, or undefined when it is dropped (inside a key). */
  const line = (l: string): string | undefined => {
    const clean = l.replace(CONTROL, "");
    if (inKey) {
      if (END.test(clean)) inKey = false;
      return undefined;
    }
    const begin = BEGIN.exec(clean);
    if (!begin) return l.replace(CONTROL, strip);
    inKey = !END.test(clean.slice(begin.index));
    return `${clean.slice(0, begin.index)}${KEY_REMOVED}`;
  };
  const emit = (lines: string[], last: boolean) => {
    const out = lines.map((l, i) => {
      const cleaned = line(l);
      return cleaned === undefined ? "" : cleaned + (!last || i < lines.length - 1 ? "\n" : "");
    }).join("");
    if (out) onData(Buffer.from(out));
  };
  return {
    push(data) {
      const lines = (partial + decoder.write(data)).split("\n");
      partial = lines.pop()!;
      if (partial.length > LONG_LINE) {
        // Pass a long line on, but hold back from its last "-----", where a key's header may be starting.
        const cut = partial.lastIndexOf("-----");
        const at = cut <= 0 || partial.length > 4 * LONG_LINE ? partial.length : cut;
        lines.push(partial.slice(0, at));
        partial = partial.slice(at);
        emit(lines, true);
        return;
      }
      if (lines.length) emit(lines, false);
    },
    end() {
      partial += decoder.end();
      if (partial) emit([partial], true);
      partial = "";
    },
  };
}

/** This computer's own addresses, as a machine sees Lyrica connect from them. */
export function ownAddresses(): string[] {
  return Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal).map((a) => a!.address.replace(/%.*$/, ""));
}

/**
 * The authorized_keys line for a machine: no forwarding, agent or pty. It
 * names no `from=` addresses: what a machine sees Lyrica connect from changes
 * when its server moves network or reaches it through NAT, and a line pinned
 * to the old addresses would lock the agent out with no way back in from Lyrica.
 */
export function authorizedKeysLine(publicKey: string): string {
  return `restrict ${publicKey}`;
}

/**
 * What makes a machine ready, to paste whole as a user with sudo: the agent's
 * account, made when the machine doesn't have it yet (password `*`, which
 * matches nothing yet doesn't lock the account, so sshd still takes its key),
 * the key in a root-owned file sshd reads for that account, so nothing the agent runs can add
 * one, and the host key's fingerprint. Writes go through `sudo tee`, never a
 * shell redirect, which would run as the user. The commands are one `&&`
 * chain, so the shell reads all of them before sudo asks for a password (a
 * later pasted line would otherwise be read as the password) and stops at
 * the first that fails. It first stops on NixOS (`NOT_NIXOS`), where its
 * sshd rule would never be read. On the user's own account (`asUser`) there is
 * nothing to protect from the agent, so the user adds the key to their own keys
 * file, without sudo. On NixOS (`nixos`), see `nixosSetup`.
 */
export function machineSetup(account: string, keyLine: string, asUser = false, nixos = false): { setup: string; rebuild?: string } {
  if (nixos) return nixosSetup(account, keyLine, asUser);
  const line = keyLine.replaceAll("'", "'\\''");
  // An earlier line for the same key (an older setup's, say with `from=`) goes, so running the setup again leaves one line.
  const blob = keyBlob(keyLine)!;
  if (asUser) {
    return { setup: chain([
      `# The agent's key, in your own keys file: run as ${account}, without sudo`,
      "install -d -m 700 ~/.ssh",
      "touch ~/.ssh/authorized_keys",
      dropKey(blob, "~/.ssh/authorized_keys"),
      // A last line with no newline would take the agent's key onto its end.
      '{ [ -z "$(tail -c 1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys; }',
      `printf '%s\\n' '${line}' >> ~/.ssh/authorized_keys`,
      "chmod 600 ~/.ssh/authorized_keys",
      ...FINGERPRINT,
    ]) };
  }
  const keys = keysFile(account);
  return { setup: chain([
    "# Not on NixOS, which needs System: NixOS",
    NOT_NIXOS,
    "",
    "# The agent's account, made if it isn't there yet; with no password, only its key logs in",
    `{ id -u ${account} > /dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash --password '*' ${account}; }`,
    "",
    "# The agent's key, in a file only root can change, beside any key already there",
    "sudo install -d -m 755 /etc/ssh/authorized_keys",
    `sudo touch ${keys}`,
    `sudo ${dropKey(blob, keys)}`,
    `{ [ -z "$(sudo tail -c 1 ${keys})" ] || echo | sudo tee -a ${keys} > /dev/null; }`,
    `printf '%s\\n' '${line}' | sudo tee -a ${keys} > /dev/null`,
    `sudo chmod 644 ${keys}`,
    sshdMatch(account),
    "sudo sshd -t",
    RELOAD_SSHD,
    ...FINGERPRINT,
  ]) };
}

const FINGERPRINT = ["", "# The host key's fingerprint, to compare with the one Lyrica shows", "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub"];

/**
 * NixOS's sshd reads no sshd_config.d and its sudo no sudoers.d (nixpkgs
 * sshd.nix and sudo.nix), so the shell setup's rule would never be read.
 * There the setup is a module for the system configuration: the agent's account,
 * with its key in /etc/ssh/authorized_keys.d/<account>, which NixOS builds
 * read-only from the configuration, and a Match rule, last in sshd's config
 * (`lib.mkAfter`), that reads only that file for that account and takes no password.
 * Then a rebuild and the fingerprint. On the user's own account only the
 * key, in the same file: theirs to keep beside any key in ~/.ssh.
 */
function nixosSetup(account: string, keyLine: string, asUser: boolean): { setup: string; rebuild: string } {
  const key = `openssh.authorizedKeys.keys = [ ${nixString(keyLine)} ];`;
  // A name with a dot (first.last) would read as a nested path: it is quoted.
  const user = `users.users.${/^[A-Za-z_][A-Za-z0-9_-]*$/.test(account) ? account : nixString(account)}`;
  const setup = asUser
    ? ["{", "  # The agent's key, beside your own", `  ${user}.${key}`, "}"]
    : [
      "{ lib, ... }: {",
      "  # The agent's account, with its key in a file built from this configuration, which only a rebuild changes",
      `  ${user} = {`,
      "    isNormalUser = true;",
      `    ${key}`,
      "  };",
      "",
      "  # Only that file logs the agent in: not ~/.ssh, and never a password",
      "  services.openssh.extraConfig = lib.mkAfter ''",
      `    Match User ${account}`,
      "        AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u",
      "        PasswordAuthentication no",
      "        KbdInteractiveAuthentication no",
      "  '';",
      "}",
    ];
  return { setup: setup.join("\n"), rebuild: chain(["sudo nixos-rebuild switch", ...FINGERPRINT]) };
}

/**
 * sshd's rule for the agent's account: its keys from the root-owned file, and no
 * password login, so a sudo password the user gives that account (Sudo, with
 * password) never opens SSH.
 */
const sshdMatch = (account: string) =>
  `printf 'Match User ${account}\\n    AuthorizedKeysFile /etc/ssh/authorized_keys/%%u\\n    PasswordAuthentication no\\n    KbdInteractiveAuthentication no\\n' | sudo tee ${sshdRule(account)} > /dev/null`;

/** Lines as one `&&` chain: each command but the last ends in `&&`; comments and blank lines stay as they are, which the shell skips inside a chain. */
function chain(lines: string[]): string {
  const last = lines.findLastIndex((l) => l !== "" && !l.startsWith("#"));
  return lines.map((l, i) => (l === "" || l.startsWith("#") || i === last ? l : `${l} &&`)).join("\n");
}

/**
 * The optional sudo rights, each a command to paste on its own. `everything`:
 * sudo without a password, only for models the user really trusts. `password`:
 * sudo with a password the user chooses at `passwd`'s prompt, which they then
 * type on a root step's card for each run (docs/workspace.md, "Root steps");
 * it first rewrites the agent's sshd rule so the password can't open SSH. Both add to
 * /etc/sudoers.d/lyrica the way the agent's run-as-root card does, checked by visudo
 * before sudo reads it. Exact commands are built on the page from the commands
 * the user types (`checkSudoers`, `sudoersCommand`).
 */
export function machineSudo(account: string, nixos = false): { everything: string; password: string } {
  if (nixos) {
    return {
      everything: nixosSudoModule(nixosSudo(account, ["ALL"])),
      password: [nixosSudoModule(nixosSudo(account, ["ALL"], false)), "", "# After the rebuild, run this and type the password twice at its prompt (a comment, so the file stays valid Nix):", `#   sudo passwd ${account}`].join("\n"),
    };
  }
  return {
    everything: sudoersCommand([`${account} ALL=(root) NOPASSWD: ALL`]),
    password: chain([
      "# Not on NixOS, which needs System: NixOS",
      NOT_NIXOS,
      "",
      "# No SSH login with a password for the agent's account",
      sshdMatch(account),
      "sudo sshd -t",
      RELOAD_SSHD,
      "",
      `# The password, typed twice at the prompt`,
      `sudo passwd ${account}`,
      "",
      "# Sudo for the agent's account, asking for that password",
      sudoersCommand([`${account} ALL=(root) ALL`]),
    ]),
  };
}
