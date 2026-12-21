// Helpers every package's tests share. No imports from the code under test, so host tests
// (type-checked with erasable syntax only) can use them too.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { vi } from "vitest";

/** Whether a command is on PATH. */
export const has = (cmd: string): boolean => { try { execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; } };

const root = process.getuid?.() === 0;
// Inside a Lyrica sandbox a nested one can't see the tools its /usr links to (on NixOS, the store).
const nested = process.env.LYRICA_SANDBOX === "1";
/** Why sandbox tests can't run here, if they can't. */
export const sandboxBlocked = root ? "running as root" : nested ? "running inside a Lyrica sandbox" : undefined;
/** A sandbox can start here: bwrap, not as root, not nested. */
export const sandboxRunnable = !sandboxBlocked && has("bwrap");
/** A sandbox with an encrypted home can start here: also gocryptfs, fusermount3 and /dev/fuse. */
export const homeRunnable = sandboxRunnable && has("gocryptfs") && has("fusermount3") && existsSync("/dev/fuse");

/**
 * Reads `read` until `ok` holds for its value (by default, until it is truthy) and returns that value,
 * or fails after `timeout` ms naming the last value read.
 */
export async function until<T>(read: () => T | Promise<T>, ok: (t: T) => boolean = (t) => Boolean(t), timeout = 8000): Promise<T> {
  let last: T | undefined;
  try {
    return await vi.waitFor(async () => {
      last = await read();
      if (!ok(last)) throw new Error("not yet");
      return last;
    }, { timeout, interval: 20 });
  } catch {
    throw new Error(`timed out; last: ${String(JSON.stringify(last)).slice(0, 4000)}`);
  }
}
