// Each thread's commands under a memory.high (docs/workspace.md, "Memory per thread"): what lyricad writes into its
// delegated cgroup, read against a folder laid out as systemd leaves it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cgroups } from "../src/index.ts";

const GiB = 2 ** 30;
const UNIT = "/system.slice/lyricad.service";
let fs: string;
const at = (...parts: string[]) => join(fs, UNIT, ...parts);

beforeEach(() => {
  fs = mkdtempSync(join(tmpdir(), "lyrica-cgroups-"));
  mkdirSync(at("daemon"), { recursive: true });
  writeFileSync(at("cgroup.controllers"), "cpu io memory pids\n");
  writeFileSync(at("cgroup.subtree_control"), "");
  writeFileSync(at("cgroup.procs"), "");
});
afterEach(() => rmSync(fs, { recursive: true, force: true }));

describe("lyricad's cgroups", () => {
  it("caps all sandboxes and each thread's, and reads a thread's use", () => {
    const c = Cgroups.open({ fs, self: `${UNIT}/daemon`, memory: 32 * GiB });
    expect(readFileSync(at("cgroup.subtree_control"), "utf8")).toBe("+memory");
    expect(readFileSync(at("sandboxes", "memory.high"), "utf8")).toBe(String(24 * GiB));
    const leaf = c.leaf("u1:t1");
    expect(leaf).toBe(at("sandboxes", "u1%3At1"));
    expect(readFileSync(join(leaf, "memory.high"), "utf8")).toBe(String(16 * GiB));
    // The kernel's files, as a thread with a build and a full /tmp leaves them.
    writeFileSync(join(leaf, "memory.current"), `${5 * GiB}\n`);
    writeFileSync(join(leaf, "memory.stat"), `anon ${2 * GiB}\nfile ${3 * GiB}\nkernel 1024\nshmem ${GiB}\n`);
    expect(c.usage("u1:t1")).toEqual({ current: 5 * GiB, high: 16 * GiB, anon: 2 * GiB, shmem: GiB, cache: 2 * GiB });
    expect(c.usage("u1:t2")).toBeUndefined();
  });

  it("refuses, with the fix, when lyricad isn't in its unit's daemon subgroup", () => {
    expect(() => Cgroups.open({ fs, self: "/system.slice/lyrica-update.service", memory: GiB })).toThrow(/not its unit's daemon subgroup: restart lyricad from its systemd unit/);
    writeFileSync(at("cgroup.controllers"), "cpu pids\n");
    expect(() => Cgroups.open({ fs, self: `${UNIT}/daemon`, memory: GiB })).toThrow(/memory controller/);
  });

  it("moves lyricad down into its daemon subgroup itself on systemd without DelegateSubgroup=", () => {
    rmSync(at("daemon"), { recursive: true });
    writeFileSync(at("cgroup.procs"), "4242\n");
    Cgroups.open({ fs, self: UNIT, memory: GiB });
    expect(readFileSync(at("daemon", "cgroup.procs"), "utf8")).toBe("4242");
    expect(readFileSync(at("sandboxes", "memory.high"), "utf8")).toBe(String(Math.floor(0.75 * GiB)));
  });
});
