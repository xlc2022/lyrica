import { expect } from "vitest";

/** At least 64 KB of `unit` repeated, then `end`. */
export const fill = (unit: string, end = "") => unit.repeat(Math.ceil(65536 / unit.length)) + end;

/** Returns what `run` gives, and expects it to use under `limit` ms of this thread's CPU. Not the clock: on a busy runner that also
 *  counts the wait for a core, which failed a 35 ms case at 323 ms. `what` names the case in a failure. */
export const quick = <T>(run: () => T, limit = 300, what = ""): T => {
  const started = process.threadCpuUsage();
  const out = run();
  const { user, system } = process.threadCpuUsage(started);
  expect((user + system) / 1000, `${what} ms of CPU`.trim()).toBeLessThan(limit);
  return out;
};
