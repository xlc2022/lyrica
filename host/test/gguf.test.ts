import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ggufBytes, readGguf, readGgufModel, readGgufTensors } from "../src/gguf.ts";
import { scanTextModels } from "../src/library.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-header-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  return { dir, path: join(dir, "model.gguf") };
}

function length(n: number) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

// Replace one array's element type and payload, keeping the metadata and tensor after it.
function array(type: number, data: Buffer, count = 65) {
  const b = ggufBytes({ tokens: [], trailing: "ok" }, { weight: [4, 8] });
  const at = b.indexOf("tokens") + 6 + 4;
  b.writeUInt32LE(type, at);
  return Buffer.concat([b.subarray(0, at + 4), length(count), data, b.subarray(at + 12)]);
}

it("skips tokenizer strings across the reader buffer and keeps following metadata and tensor offsets", () => {
  const { path } = fixture();
  const payload = Buffer.concat([length(1 << 20), Buffer.alloc(1 << 20), ...Array.from({ length: 64 }, () => length(0))]);
  const b = array(8, payload);
  const padded = Math.ceil(b.length / 32) * 32;
  writeFileSync(path, Buffer.concat([b, Buffer.alloc(padded - b.length + 80)]));
  expect(readGguf(path)).toEqual({ tokens: null, trailing: "ok" });
  expect(readGgufTensors(path)).toEqual({ weight: [4, 8] });
  expect(readGgufModel(path, true).bytes).toEqual({ weight: 80 });
});

it("retains 64 items and skips longer fixed-width and nested arrays", () => {
  const { path } = fixture();
  writeFileSync(path, array(0, Buffer.alloc(64, 7), 64));
  expect(readGguf(path).tokens).toEqual(Array(64).fill(7));
  for (const [type, width] of [[0, 1], [2, 2], [6, 4], [11, 8], [9, 12]] as const) {
    writeFileSync(path, array(type, Buffer.alloc(65 * width)));
    expect(readGguf(path)).toEqual({ tokens: null, trailing: "ok" });
  }
});

it("rejects truncated and invalid skipped values, even as the last field, but preserves early key reads", () => {
  const { path } = fixture();
  const end = ggufBytes({ arch: "ok", tokens: Array(65).fill(1) }).subarray(0, -1);
  writeFileSync(path, end);
  expect(readGguf(path, ["arch"])).toEqual({ arch: "ok" });
  expect(() => readGguf(path)).toThrow();
  for (const b of [array(8, length(2 ** 32)), array(8, length(2 ** 20)), array(12, Buffer.alloc(0), 2 ** 60), array(13, Buffer.alloc(0))]) {
    writeFileSync(path, b);
    expect(() => readGguf(path)).toThrow();
  }
});

it("reuses only the same file and still lists a model with unreadable tensor details", () => {
  const { dir, path } = fixture();
  const replace = (name: string, broken = false) => {
    const b = ggufBytes({ "general.basename": name, "general.architecture": "llama", "llama.block_count": 2, "tokenizer.ggml.model": "gpt2" },
      { "blk.0.ffn_up_exps.weight": [8], "output.weight": [8] }, { "output.weight": 64 });
    writeFileSync(path + ".tmp", broken ? b.subarray(0, -2) : b);
    utimesSync(path + ".tmp", 100, 100);
    renameSync(path + ".tmp", path);
  };
  replace("old");
  const scan = () => scanTextModels(dir)[0]!;
  expect(scan().expertLayers).toEqual([64, 0]);
  expect(scan().identity.basename).toBe("old");
  replace("new");
  expect(scan().identity.basename).toBe("new");
  replace("bad", true);
  expect(scan().identity.basename).toBe("bad");
  expect(scan().expertLayers).toBeUndefined();
});
