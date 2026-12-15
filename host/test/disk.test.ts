import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diskReads } from "../src/disk.ts";

describe("diskReads", () => {
  const folder = mkdtempSync(join(tmpdir(), "lyrica-disk-"));
  const dev = statSync(folder, { bigint: true }).dev;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  const stats = (lines: string[]) => {
    const file = join(folder, `diskstats-${Math.random()}`);
    writeFileSync(file, lines.join("\n"));
    return file;
  };

  it("counts the models folder's own device", () => {
    const read = diskReads(folder, stats([`   8       0 sda 10 0 2048 0`, `   ${major} ${minor} own 10 0 4 0`]));
    expect(read?.()).toBe(4 * 512);
  });

  it("reports no progress, with the reason, when that device isn't listed, rather than summing the other disks", () => {
    const reasons: string[] = [];
    expect(diskReads(folder, stats([`   8       0 sda 10 0 2048 0`, `   259 0 nvme0n1 10 0 4096 0`]), (r) => reasons.push(r))).toBeNull();
    expect(reasons).toEqual([expect.stringContaining(`device ${major}:${minor} isn't listed`)]);
  });
});
