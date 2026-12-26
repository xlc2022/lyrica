import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import ssh2 from "ssh2";
import { cleanOutput, maskKeys, onFloor } from "./machines.ts";
import { capOutput, noInput, sniffImage, type ExecutionTarget, type ToolOps } from "./ops.ts";
import { cleanPath, within, type MachineConfig } from "./settings.ts";
import { isMissing, isRefused, type SshSession, type SshTransport } from "./transport.ts";

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * A new ed25519 key pair in OpenSSH format, generated in memory. ssh2 drops a
 * public key's leading zero byte (1 key in 256), which OpenSSH can't load, so
 * such a key is drawn again.
 */
export function generateSshKey(comment: string): { privateKey: string; publicKey: string } {
  for (;;) {
    const { private: privateKey, public: publicKey } = ssh2.utils.generateKeyPairSync("ed25519", { comment });
    const blob = Buffer.from(publicKey.split(" ")[1]!, "base64");
    if (blob.length === 51) return { privateKey, publicKey }; // "ssh-ed25519" and a 32-byte key, each with its length
  }
}

/** The public half of a stored private key, in authorized_keys form. */
export function publicKeyOf(privateKey: string): string {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  const key = Array.isArray(parsed) ? parsed[0]! : parsed;
  return [key.type, key.getPublicSSH().toString("base64"), key.comment].filter(Boolean).join(" ");
}

export interface SshTargetOptions {
  /** The SSH client: Workspace.sshTransport, a sandboxed helper per connection. */
  transport: SshTransport;
  /**
   * The address to connect to, checked before every connection (the
   * machine's network check). Default: the configured host.
   */
  address?: () => Promise<string>;
  /** Called after each connection is made. */
  connected?: () => void;
  /** Called when a connection fails: the machine couldn't be reached or logged in to, or showed another host key. */
  failed?: (keyChanged: boolean) => void;
}

/**
 * A machine reached over SSH. The private key is handed over in memory, and
 * the host key must be the one the user confirmed. A failed connection fails the
 * operation: nothing ever falls back to running locally. Command output is
 * cleaned of terminal control and private keys, and write and edit never
 * touch SSH's or sudo's files.
 */
export class SshTarget implements ExecutionTarget {
  readonly name: string;
  private conn: Promise<SshSession> | undefined;
  /** Set by close(): a connection still in flight then reports nothing, so it can't overwrite a cleared state. */
  private closed = false;

  constructor(private readonly cfg: MachineConfig, private readonly o: SshTargetOptions) {
    this.name = `ssh:${cfg.name}`;
  }

  folders(): string[] { return this.cfg.root ? [`${this.cfg.name}:${this.cfg.root}`] : []; }

  async cwd(): Promise<string> { return this.cfg.root ?? this.home(); }
  async home(): Promise<string> { return (await this.connect()).home; }

  reconnect(): void {
    void this.conn?.then((c) => c.close(), () => {});
    this.conn = undefined;
  }

  close(): void {
    this.closed = true;
    void this.conn?.then((c) => c.close(), () => {});
    this.conn = undefined;
  }

  private connect(): Promise<SshSession> {
    if (this.conn) return this.conn;
    const { name, hostKey } = this.cfg;
    const conn = (async () => {
      const host = this.o.address ? await this.o.address() : this.cfg.host;
      let seen: string | undefined;
      const session = await this.o.transport.connect(
        { host, port: this.cfg.port, username: this.cfg.username, privateKey: this.cfg.privateKey },
        (fp) => { seen = fp; return fp === hostKey; },
      ).catch((err: Error) => {
        const changed = seen !== undefined && seen !== hostKey;
        this.report(() => this.o.failed?.(changed));
        throw changed ? new Error(`its host key changed (now ${seen}); confirm the new key to use it again`) : err;
      });
      session.onClose(() => { if (this.conn === conn) this.conn = undefined; });
      this.report(() => this.o.connected?.());
      return session;
    })().catch((err: Error) => { throw new Error(`ssh ${name}: ${err.message}`); });
    this.conn = conn;
    conn.catch(() => { if (this.conn === conn) this.conn = undefined; });
    return conn;
  }

  /** Runs a state callback unless closed; its own failure never changes the connection's outcome. */
  private report(fn: () => void): void {
    if (this.closed) return;
    try { fn(); } catch { /* the state is only shown, never relied on */ }
  }

  private async session(): Promise<SshSession> { return this.connect(); }

  /** The path itself, after its deepest existing folder's symlinks are followed. */
  private async resolved(p: string): Promise<string> {
    const s = await this.session();
    let probe = p;
    const rest: string[] = [];
    for (;;) {
      try {
        return posix.join(await s.realpath(probe), ...rest.reverse());
      } catch (err) {
        if (!isMissing(err) || probe === "/") throw err;
        rest.push(posix.basename(probe));
        probe = posix.dirname(probe);
      }
    }
  }

  async readChunks(path: string, chunk: number, o: { onSize: (size: number) => void; onChunk: (piece: Buffer) => Promise<void>; signal?: AbortSignal }): Promise<void> {
    const p = await this.inside(path);
    const s = await this.session();
    // The file itself, past any symlink, must be a regular file: a device or a pipe (/dev/zero) has no end to copy to.
    const st = await s.lstat(await this.resolved(p));
    if (!st) throw new Error(`${p} is missing on ${this.cfg.name}`);
    if (st.file !== true || typeof st.size !== "number") throw new Error(`${p} isn't a regular file on ${this.cfg.name}`);
    o.onSize(st.size);
    // Read up to the size it had: a file that grows meanwhile is copied as it was when the copy began.
    for (let at = 0; at < st.size;) {
      if (o.signal?.aborted) throw new Error("aborted");
      const piece = await s.readHead(p, Math.min(chunk, st.size - at), at);
      if (!piece.length) break;
      await o.onChunk(piece);
      at += piece.length;
    }
  }

  /** Keeps read, write and edit inside the root, following remote symlinks. */
  private async inside(path: string): Promise<string> {
    const p = cleanPath(path);
    const root = this.cfg.root;
    if (!root) return p;
    if (!within(p, root)) throw new Error(`${p} is outside ${root} on ${this.cfg.name}`);
    const real = await this.resolved(p).catch((err) => {
      if (isMissing(err)) throw new Error(`${root} is missing on ${this.cfg.name}`);
      throw err;
    });
    if (!within(real, await (await this.session()).realpath(root))) throw new Error(`${p} leads outside ${root} on ${this.cfg.name}`);
    return p;
  }

  /** Like inside, and refuses SSH's and sudo's files, before and after symlinks. */
  private async writable(path: string): Promise<string> {
    const p = await this.inside(path);
    if (onFloor(p) || onFloor(await this.resolved(p))) throw new Error(`${p} is SSH's or sudo's; write and edit never change it on a machine`);
    return p;
  }

  /**
   * For a file the agent owns (or a new one), writes a temp file in the same
   * folder with the old file's mode and group, then renames it over the
   * target, so a reader never sees a truncated file. A file someone else
   * owns, one whose group can't be kept, or one in a folder the agent can't create
   * files in is written in place, so it keeps its owner. Any other failure of the temp
   * file (a full disk) is the error: writing in place would empty the file first. A symlink at the
   * target is refused.
   */
  private async write(path: string, content: string | Buffer): Promise<void> {
    const s = await this.session();
    const old = await s.lstat(path);
    if (old?.symlink) throw new Error(`${path} is a symlink; not writing through it`);
    const inPlace = () => s.writeFile(path, content);
    const tmp = posix.join(posix.dirname(path), `.${posix.basename(path)}.${randomBytes(6).toString("hex")}`);
    const drop = () => s.unlink(tmp).catch(() => {});
    try {
      await s.writeFile(tmp, content, 0o600);
    } catch (err) {
      await drop();
      if (isRefused(err)) return inPlace();
      throw new Error(`${path} couldn't be written on ${this.cfg.name} (${(err as Error).message}); it is as it was`);
    }
    try {
      if (old) {
        const mine = (await s.lstat(tmp))!;
        if (mine.uid !== old.uid) { await drop(); return inPlace(); }
        if (mine.gid !== old.gid) {
          const kept = await s.chown(tmp, old.uid, old.gid).then(() => true, () => false);
          if (!kept) { await drop(); return inPlace(); }
        }
      }
      await s.chmod(tmp, old ? old.mode & 0o7777 : 0o644);
      await s.rename(tmp, path);
    } catch (err) {
      await drop();
      throw err;
    }
  }

  ops(): ToolOps {
    // edit reads the file as it is, so writing it back keeps any key in it; read masks keys.
    // The path is checked before anything else happens.
    const at = async (p: string, check: (p: string) => Promise<string>) => { const q = await check(p); return { s: await this.session(), q }; };
    const inside = (p: string) => at(p, (x) => this.inside(x));
    const writable = (p: string) => at(p, (x) => this.writable(x));
    const rawRead = async (p: string) => { const { s, q } = await inside(p); return s.readFile(q); };
    const writeFile = async (p: string, content: string | Buffer) => this.write(await this.writable(p), content);
    return {
      read: {
        readFile: async (p) => maskKeys(await rawRead(p)),
        access: async (p) => { const { s, q } = await inside(p); return s.check(q, "r"); },
        detectImageMimeType: async (p) => { const { s, q } = await inside(p); return sniffImage(await s.readHead(q, 16)); },
      },
      write: {
        writeFile,
        mkdir: async (dir) => {
          const { s, q } = await writable(dir);
          if (await s.exec(`mkdir -p -- ${quote(q)}`, { onData: () => {} }) !== 0) throw new Error(`could not create ${dir} on ${this.cfg.name}`);
        },
      },
      edit: { readFile: rawRead, writeFile, access: async (p) => { const { s, q } = await writable(p); return s.check(q, "r+"); } },
      bash: {
        exec: async (command, cwd, { onData, onRaw, signal, timeout, stdin, handOff }) => {
          const base = await this.cwd();
          const dir = within(posix.normalize(cwd), base) ? posix.normalize(cwd) : base;
          const out = capOutput(onData);
          const clean = cleanOutput((d) => { out.push(d); onRaw?.(d); });
          const session = await this.session();
          const group = groupRun(stdin ? command : noInput(command), stdin && handOff ? handOff.ready : undefined);
          try {
            // As `ssh host cmd` runs it, in the account's own environment; Debian's sshd leaves /usr/sbin and /sbin off a plain user's PATH, so they go on its end.
            const code = await session.exec(`export PATH="$PATH:/usr/sbin:/sbin" && cd ${quote(dir)} && ${group.run}`, { onData: (d) => clean.push(d), signal, timeout, ...(stdin ? { stdin, ...(handOff ? { after: [handOff.ready, handOff.prompt] } : {}) } : {}) });
            return { exitCode: code };
          } catch (err) {
            // Stopped, timed out or cut off: SSH's KILL reaches only the shell, so what the command started goes by its process group.
            await session.exec(group.kill, { onData: () => {}, timeout: 10 }).catch(() => {});
            throw err;
          } finally {
            clean.end();
            out.end();
          }
        },
      },
    };
  }
}

/**
 * A command run in its own session, so stopping it ends everything it
 * started (docs/workspace.md, "Background commands"): `run` starts it with
 * setsid in the account's shell (sh where that is fish or csh), keeps its process group's id in a file
 * named for this run while it runs and passes its exit code on; `kill` ends
 * that group and removes the file. A machine with no setsid runs the
 * command as before, and `kill` finds no file.
 *
 * With `ready` (a sudo password to come on the input, ops.ts handOff), the
 * command ends by exec-ing sudo, and the account's own shell closes its copy
 * of the input before it prints `ready`: once sudo prompts, no shell of the
 * account holds the input the password is written to.
 */
export function groupRun(command: string, ready?: string): { run: string; kill: string } {
  const file = `"\${TMPDIR:-/tmp}/lyrica-run-${randomBytes(8).toString("hex")}"`;
  const say = ready ? `printf '%s\\n' ${quote(ready)}` : "";
  // Its input goes through descriptor 3: dash gives a background command /dev/null before it reads `<&0`. dash's kill
  // takes a group after `--` only with `-s`.
  // The account's own shell, unless it is one that can't read the agent's commands.
  const shell = 's="${SHELL:-/bin/sh}"; case "$s" in */fish|*/csh|*/tcsh) s=/bin/sh;; esac; ';
  return {
    run: ready
      ? `if command -v setsid >/dev/null 2>&1; then ${shell}exec 3<&0; setsid "$s" -c ${quote(command)} <&3 3<&- & p=$!; exec 0<&- 3<&-; ${say}; echo "$p" > ${file}; wait "$p"; r=$?; rm -f ${file}; exit "$r"; else ${say}; ${command}
fi`
      : `if command -v setsid >/dev/null 2>&1; then ${shell}exec 3<&0; setsid "$s" -c ${quote(command)} <&3 3<&- & p=$!; exec 3<&-; echo "$p" > ${file}; wait "$p"; r=$?; rm -f ${file}; exit "$r"; else ${command}
fi`,
    kill: `f=${file}; if [ -f "$f" ]; then kill -s KILL -- "-$(cat "$f")" 2>/dev/null; rm -f "$f"; fi`,
  };
}
