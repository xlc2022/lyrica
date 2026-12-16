import { readFileSync, statSync } from "node:fs";

const SECTOR = 512;

/**
 * Bytes read so far from the block device that holds `folder`, as
 * `/proc/diskstats` counts them: a running total since boot, so a load's
 * progress is the difference from when it began. Null, with the reason in
 * `why`, where that device can't be read: a host without `/proc/diskstats`,
 * or a filesystem whose device isn't listed there (a multi-device one, such
 * as btrfs or ZFS, reports a device of its own). Loads then report no
 * progress rather than another disk's reads.
 */
export function diskReads(folders: string | string[], diskstats = "/proc/diskstats", why: (reason: string) => void = () => {}): (() => number) | null {
  // Several models folders (folders.ts): the reads of each device that holds one, counted once. The main folder's
  // device must be readable; an extra folder's that isn't (a drive not mounted, a multi-device filesystem) is left out.
  const list = typeof folders === "string" ? [folders] : folders;
  const readers = new Map<string, () => number>();
  for (const [i, folder] of list.entries()) {
    const r = deviceReads(folder, diskstats, i === 0 ? why : () => {});
    if (!r) {
      if (i === 0) return null;
      continue;
    }
    readers.set(r.key, r.read);
  }
  return () => [...readers.values()].reduce((n, read) => n + read(), 0);
}

function deviceReads(folder: string, diskstats: string, why: (reason: string) => void): { key: string; read: () => number } | null {
  let device: { major: bigint; minor: bigint };
  try {
    const dev = statSync(folder, { bigint: true }).dev;
    // Linux's dev_t: major in bits 8-19 and 32-43, minor in bits 0-7 and 20-31.
    device = { major: ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn), minor: (dev & 0xffn) | ((dev >> 12n) & ~0xffn) };
  } catch (e) {
    why(`the models folder can't be read: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
    return null;
  }
  const read = (): number | null => {
    for (const line of readFileSync(diskstats, "utf8").split("\n")) {
      const f = line.trim().split(/\s+/);
      if (f.length < 6) continue;
      if (BigInt(f[0]!) === device.major && BigInt(f[1]!) === device.minor) return Number(f[5]) * SECTOR;
    }
    return null;
  };
  try {
    if (read() === null) {
      why(`the models folder's device ${device.major}:${device.minor} isn't listed in ${diskstats}`);
      return null;
    }
  } catch {
    why(`${diskstats} can't be read`);
    return null;
  }
  return {
    key: `${device.major}:${device.minor}`,
    read: () => {
      const n = read();
      if (n === null) throw new Error("the models folder's device is no longer listed");
      return n;
    },
  };
}
