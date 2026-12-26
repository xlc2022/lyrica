// The shapes of Pi's ReadOperations, WriteOperations, EditOperations and
// BashOperations, restated so core stays free of Pi. They are structurally
// identical, so the extension passes them straight to Pi's create*Tool.

export interface ToolOps {
  read: {
    readFile(path: string): Promise<Buffer>;
    access(path: string): Promise<void>;
    detectImageMimeType(path: string): Promise<string | null>;
  };
  write: {
    /** A Buffer is written as is: putting back a snapshot (Pi's tools pass text). */
    writeFile(path: string, content: string | Buffer): Promise<void>;
    /** Adds to the end of a file, for a copy written in pieces. The sandbox has it. */
    appendFile?(path: string, content: Buffer): Promise<void>;
    mkdir(dir: string): Promise<void>;
  };
  edit: {
    readFile(path: string): Promise<Buffer>;
    writeFile(path: string, content: string | Buffer): Promise<void>;
    access(path: string): Promise<void>;
  };
  bash: {
    exec(command: string, cwd: string, options: {
      onData: (data: Buffer) => void;
      /** Everything the command prints, cleaned and masked as `onData` is but not cut short: kept with the thread (docs/workspace.md, "Command output"). */
      onRaw?: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
      /**
       * Variables set for this command inside the sandbox, such as `LYRICA_TOKENS_USED`. Pi's `env` is lyricad's own
       * environment and never reaches a command; only these do. Machines ignore them.
       */
      vars?: Record<string, string>;
      /** What the command reads on its standard input, then end of input: a secret from a card (machines only). Without it, nothing is written. */
      stdin?: Buffer;
      /**
       * With `stdin`, a sudo password: the command must end by exec-ing sudo with `prompt` as its prompt. The
       * account's shell lets go of the input and prints `ready`, sudo prints `prompt`, and only then is `stdin`
       * written, so no shell of the account holds it then (a process of the account
       * that opened it earlier still could: docs/workspace.md, Root steps). Both lines are left out of the output.
       */
      handOff?: { ready: string; prompt: string };
    }): Promise<{ exitCode: number | null }>;
  };
}

/** Where the agent's tools run: "sandbox" or "ssh:<name>". */
export interface ExecutionTarget {
  readonly name: string;
  /** The directory relative paths resolve against, as the target sees it. */
  cwd(): Promise<string>;
  /** The home folder a `~` in a path means there: never lyricad's own, which Pi would put in its place. */
  home(): Promise<string>;
  /** A unique alias of this thread’s own folder, so git worktree records differ across sandboxes. */
  worktreeRoot?(): Promise<string>;
  ops(): ToolOps;
  /** Host folders, or `<ssh name>:<path>`, for pages about them. */
  folders(): string[];
  /** Runs argv, no shell, under the target's own network rules (the sandbox has it; web_fetch uses it). */
  run?(argv: string[], o?: { signal?: AbortSignal; timeoutMs?: number; cwd?: string; onData?: (data: Buffer) => void; maxBytes?: number }): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
  /** The credentials its runs hold (the sandbox's tokens), so they can be hidden in output and kept out of calls that leave. */
  secrets?(): string[];
  /**
   * A machine's file in pieces of at most `chunk` bytes, for a copy that never holds the whole file: its size first,
   * then each piece in order. Only a regular file, inside the machine's root. Pieces are as on disk: keys are not masked.
   */
  readChunks?(path: string, chunk: number, o: { onSize: (size: number) => void; onChunk: (piece: Buffer) => Promise<void>; signal?: AbortSignal }): Promise<void>;
  /** Drops a machine's kept connection, so the next call connects afresh (one left from before a reboot can look open). */
  reconnect?(): void;
}

/**
 * A command that gets no input, as run by a POSIX shell: it reads /dev/null, not the pipe or socket the shell was given.
 * rg with no path searches that pipe instead of the folder, and finds nothing or waits for ever. The shell itself still
 * starts with the socket, by which bash decides to read the account's ~/.bashrc.
 */
export const noInput = (command: string) => `exec </dev/null; ${command}`;

export const SECRET_HIDDEN = "[credential hidden]";

/** Whether `text` holds any of `secrets`. */
export const holdsSecret = (text: string, secrets: readonly string[]): boolean => secrets.some((s) => text.includes(s));

/** `content` with each of `secrets` replaced. Bytes are kept as they are otherwise. */
export function maskSecrets(content: Buffer, secrets: readonly string[]): Buffer {
  if (!secrets.length) return content;
  let s = content.toString("latin1");
  let changed = false;
  for (const secret of secrets) {
    const raw = Buffer.from(secret).toString("latin1");
    if (s.includes(raw)) { s = s.split(raw).join(SECRET_HIDDEN); changed = true; }
  }
  return changed ? Buffer.from(s, "latin1") : content;
}

/**
 * Passes output on with each of `secrets` replaced, holding back the end of
 * a chunk only while it could be the start of one, so a secret split across
 * two chunks is caught too and other output isn't delayed.
 */
export function secretMasker(secrets: readonly string[], onData: (data: Buffer) => void): { push(data: Buffer): void; end(): void } {
  if (!secrets.length) return { push: onData, end: () => {} };
  const raw = secrets.map((s) => Buffer.from(s).toString("latin1"));
  const longest = Math.max(...raw.map((s) => s.length - 1));
  /** How many bytes at the end of `s` begin a secret. */
  const pending = (s: string) => {
    for (let k = Math.min(longest, s.length); k > 0; k--) if (raw.some((r) => r.startsWith(s.slice(-k)))) return k;
    return 0;
  };
  let held: Buffer = Buffer.alloc(0);
  return {
    push(data) {
      const all = maskSecrets(Buffer.concat([held, data]), secrets);
      const cut = all.length - pending(all.toString("latin1"));
      held = all.subarray(cut);
      if (cut) onData(all.subarray(0, cut));
    },
    end() {
      if (held.length) onData(maskSecrets(held, secrets));
      held = Buffer.alloc(0);
    },
  };
}

/** Image type from the first bytes of a file, for the types Pi's read tool shows as images. */
export function sniffImage(head: Buffer): string | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** Text by its first bytes, whatever its name: no NUL and valid UTF-8, with a character cut off at the end allowed. */
export function looksLikeText(head: Buffer): boolean {
  if (head.includes(0)) return false;
  // Streaming, the decoder holds back a character the sample cuts off at its end instead of failing on it.
  try { new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true }); return true; } catch { return false; }
}

const HEAD = 20 * 1024;
const TAIL = 20 * 1024;
const LINES = 800;

/**
 * Passes on the first 20 KB or 800 lines of command output, then keeps only as much of its end.
 * Pi writes any output over its limits (50 KB or 2,000 lines) to a plaintext
 * temp file on the host, so what reaches Pi always stays under them. The
 * whole output goes to `onRaw` beside it, which keeps it encrypted.
 */
export function capOutput(onData: (data: Buffer) => void): { push(data: Buffer): void; end(): void } {
  let sent = 0;
  let lines = 0;
  let tail: Buffer[] = [];
  let tailBytes = 0;
  let dropped = 0;
  /** How many bytes of `data` still fit in the head, under both its limits and never ending inside a character. */
  const fits = (data: Buffer) => {
    let n = 0;
    const room = Math.min(data.length, HEAD - sent);
    while (n < room && lines < LINES) if (data[n++] === 10) lines++;
    if (n < data.length) while (n > 0 && (data[n]! & 0xc0) === 0x80) n--;
    sent += n;
    return n;
  };
  return {
    push(data) {
      if (!tail.length) {
        const n = fits(data);
        if (n) onData(data.subarray(0, n));
        if (n === data.length) return;
        data = data.subarray(n);
      }
      tail.push(data);
      tailBytes += data.length;
      while (tail.length > 1 && tailBytes - tail[0]!.length >= TAIL) {
        tailBytes -= tail[0]!.length;
        dropped += tail.shift()!.length;
      }
    },
    end() {
      if (!tail.length) return;
      const rest = Buffer.concat(tail);
      tail = [];
      const first = Math.max(0, rest.length - TAIL);
      let at = rest.length;
      for (let n = 0; at > first && !(rest[at - 1] === 10 && ++n === LINES);) at--;
      // Never starting inside a character.
      for (let n = 0; n < 3 && at < rest.length && (rest[at]! & 0xc0) === 0x80; n++) at++;
      dropped += at;
      if (dropped) onData(Buffer.from(`\n[… ${dropped} bytes of output left out …]\n`));
      onData(rest.subarray(at));
    },
  };
}
