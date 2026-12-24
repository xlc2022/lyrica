// Reads a GGUF file's metadata (the key-value header) and its tensors' names and shapes, never their data.
import { closeSync, fstatSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";
import { deserialize, serialize } from "node:v8";

export type GgufValue = string | number | bigint | boolean | GgufValue[] | null;

class Reader {
  private buf = Buffer.alloc(0);
  private pos = 0; // in buf
  private filePos = 0;
  private readonly fd: number;

  constructor(fd: number) {
    this.fd = fd;
  }

  private need(n: number): void {
    if (this.buf.length - this.pos >= n) return;
    const rest = this.buf.subarray(this.pos);
    const chunk = Buffer.alloc(Math.max(n - rest.length, 1 << 20));
    const got = readSync(this.fd, chunk, 0, chunk.length, this.filePos);
    this.filePos += got;
    this.buf = Buffer.concat([rest, chunk.subarray(0, got)]);
    this.pos = 0;
    if (this.buf.length < n) throw new Error("GGUF header ends early");
  }

  /** Where the next read starts in the file. */
  get at(): number {
    return this.filePos - (this.buf.length - this.pos);
  }

  bytes(n: number): Buffer {
    this.need(n);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** Skip within the buffer, or seek without allocating a buffer the size of the array. */
  skip(n: number): void {
    if (n <= this.buf.length - this.pos) {
      this.pos += n;
      return;
    }
    const end = this.at + n;
    if (!Number.isSafeInteger(end) || end > fstatSync(this.fd).size) throw new Error("GGUF header ends early");
    this.filePos = end;
    this.pos = this.buf.length;
  }

  // Tokenizers can contain hundreds of thousands of strings. Read their lengths in place.
  skipStrings(count: number): void {
    for (let i = 0; i < count; i++) {
      this.need(8);
      const len = this.buf.readUInt32LE(this.pos);
      if (len > 64 << 20 || this.buf.readUInt32LE(this.pos + 4)) throw new Error("GGUF string too long");
      this.pos += 8;
      this.skip(len);
    }
  }

  u32 = () => this.bytes(4).readUInt32LE();
  u64 = () => this.bytes(8).readBigUInt64LE();
  string = () => {
    const len = Number(this.u64());
    if (len > 64 << 20) throw new Error("GGUF string too long");
    return this.bytes(len).toString("utf8");
  };
}

// GGUF scalar widths, indexed by gguf_metadata_value_type. Strings and arrays vary.
const WIDTH = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];

/** Reads one value; arrays longer than `keepArrays` are skipped (returned as null). */
function value(r: Reader, type: number, keepArrays: number): GgufValue {
  switch (type) {
    case 0: return r.bytes(1).readUInt8();
    case 1: return r.bytes(1).readInt8();
    case 2: return r.bytes(2).readUInt16LE();
    case 3: return r.bytes(2).readInt16LE();
    case 4: return r.u32();
    case 5: return r.bytes(4).readInt32LE();
    case 6: return r.bytes(4).readFloatLE();
    case 7: return r.bytes(1).readUInt8() !== 0;
    case 8: return r.string();
    case 9: {
      const itemType = r.u32();
      const count = Number(r.u64());
      if (count > keepArrays) {
        const width = WIDTH[itemType];
        if (width) r.skip(count * width);
        else if (itemType === 8) r.skipStrings(count);
        else for (let i = 0; i < count; i++) value(r, itemType, 0);
        return null;
      }
      const items: GgufValue[] = [];
      for (let i = 0; i < count; i++) items.push(value(r, itemType, keepArrays));
      return items;
    }
    case 10: return r.u64();
    case 11: return r.bytes(8).readBigInt64LE();
    case 12: return r.bytes(8).readDoubleLE();
    default: throw new Error(`unknown GGUF value type ${type}`);
  }
}

/** A file can be replaced at the same path with the same size, even on another drive. */
export function fileVersion(file: string | BigIntStats): string {
  const s = typeof file === "string" ? statSync(file, { bigint: true }) : file;
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

// Only immutable per-file data crosses scans. Serialized entries give a byte budget and
// leave each caller its own copy. Projectors, shards and draft relationships are rebuilt.
const headers = new Map<string, { version: string; data: Buffer }>();
const MAX_BYTES = 32 * 1024 ** 2;
let used = 0;
type ModelHeader = { meta: Record<string, GgufValue>; bytes: Record<string, number> | null };

function cached(path: string, version: string): ModelHeader | undefined {
  const hit = headers.get(path);
  if (!hit) return;
  headers.delete(path);
  if (hit.version !== version) {
    used -= hit.data.length;
    return;
  }
  headers.set(path, hit);
  return deserialize(hit.data);
}

/** Read the metadata and tensor offsets together for text discovery. A broken tensor
 * directory still leaves the model visible, with no estimate of expert sizes. */
export function readGgufModel(path: string, continuation = false): ModelHeader {
  const version = fileVersion(path);
  const hit = cached(path, version);
  if (hit) return hit;
  const header = withHeader<ModelHeader>(path, (meta, tensors) => {
    // Other shards can omit all model fields. Adapters and image GGUFs only
    // need metadata here, even for a very large tensor directory.
    if (!continuation && (meta["tokenizer.ggml.model"] === undefined || meta["general.type"] === "adapter")) {
      return { meta, bytes: {} };
    }
    try {
      return { meta, bytes: tensors(false).bytes };
    } catch {
      return { meta, bytes: null };
    }
  });
  if (fileVersion(path) !== version) throw new Error("GGUF changed during scan");
  if (!header.bytes) return header;
  const data = serialize(header);
  if (data.length <= MAX_BYTES) {
    while (headers.size >= 512 || used + data.length > MAX_BYTES) {
      const oldest = headers.keys().next().value!;
      used -= headers.get(oldest)!.data.length;
      headers.delete(oldest);
    }
    headers.set(path, { version, data });
    used += data.length;
  }
  return header;
}

/** Stop after the requested keys when a caller only needs a few fields before the tokenizer. */
export function readGguf(path: string, until?: readonly string[]): Record<string, GgufValue> {
  if (!until && headers.has(path)) {
    const hit = cached(path, fileVersion(path));
    if (hit) return hit.meta;
  }
  return withHeader(path, (meta) => meta, until);
}

/**
 * A GGUF file's tensors by name, each shape in PyTorch's order (GGUF lists the
 * innermost dimension first), as the safetensors header gives them.
 */
export function readGgufTensors(path: string): Record<string, number[]> {
  return withHeader(path, (_, tensors) => tensors(true).shapes);
}

/** A GGUF file's tensors by name, each with the bytes its data takes in the file (up to the next tensor's, with its padding). */
export function readGgufTensorBytes(path: string): Record<string, number> {
  return withHeader(path, (_, tensors) => tensors(false).bytes);
}

const ORIG_SHAPE = "comfy.gguf.orig_shape.";

/** Keep the reader at the tensor directory so the caller can decide whether
 * it needs offsets or shapes after seeing the metadata. */
function withHeader<T>(path: string, read: (meta: ModelHeader["meta"], tensors: (shapes: boolean) => ReturnType<typeof tensorInfo>) => T, until?: readonly string[]): T {
  const fd = openSync(path, "r");
  try {
    const r = new Reader(fd);
    if (r.bytes(4).toString("latin1") !== "GGUF") throw new Error("not a GGUF file");
    const version = r.u32();
    if (version < 2 || version > 3) throw new Error(`unsupported GGUF version ${version}`);
    const tensorCount = Number(r.u64());
    const count = Number(r.u64());
    const meta: Record<string, GgufValue> = {};
    for (let i = 0; i < count; i++) {
      const key = r.string();
      meta[key] = value(r, r.u32(), 64);
      if (until?.every((k) => Object.hasOwn(meta, k))) break;
    }
    return read(meta, (shapes) => tensorInfo(r, fd, meta, tensorCount, shapes));
  } finally {
    closeSync(fd);
  }
}

function tensorInfo(r: Reader, fd: number, meta: ModelHeader["meta"], tensorCount: number, keepShapes: boolean) {
  const shapes: Record<string, number[]> = {};
  const offsets: [string, number][] = [];
  for (let i = 0; i < tensorCount; i++) {
    const name = r.string();
    const dims = r.u32();
    if (dims > 8) throw new Error("GGUF tensor has too many dimensions");
    const shape: number[] = [];
    if (keepShapes) for (let d = 0; d < dims; d++) shape.unshift(Number(r.u64()));
    else r.skip(8 * dims);
    r.u32(); // type
    offsets.push([name, Number(r.u64())]);
    if (keepShapes) shapes[name] = shape;
  }
  // The data starts at the next multiple of the alignment after the header; each tensor runs to the next one, the last to the end of the file.
  const align = Number(meta["general.alignment"] ?? 32);
  const start = Math.ceil(r.at / align) * align;
  const end = fstatSync(fd).size - start;
  const sorted = [...offsets].sort((a, b) => a[1] - b[1]);
  const bytes: Record<string, number> = {};
  sorted.forEach(([name, at], i) => (bytes[name] = (sorted[i + 1]?.[1] ?? end) - at));
  // ComfyUI-GGUF flattens tensors of more than four dimensions (Wan's 5-D
  // patch embedding) and keeps the true shape, already in PyTorch's order, here.
  if (keepShapes) for (const [key, v] of Object.entries(meta)) {
    const name = key.startsWith(ORIG_SHAPE) ? key.slice(ORIG_SHAPE.length) : null;
    if (name && name in shapes && Array.isArray(v) && v.every((d) => typeof d === "number")) shapes[name] = v as number[];
  }
  return { shapes, bytes };
}

/** Writes a GGUF header with the given metadata and tensor infos (PyTorch shapes, data offsets) but no tensor data: for tests and fakes. */
export function ggufBytes(meta: Record<string, string | number | boolean | number[] | boolean[]>, tensors: Record<string, number[]> = {}, offsets: Record<string, number> = {}): Buffer {
  const parts: Buffer[] = [Buffer.from("GGUF"), u32(3), u64(Object.keys(tensors).length), u64(Object.keys(meta).length)];
  for (const [k, v] of Object.entries(meta)) {
    parts.push(str(k));
    if (typeof v === "string") parts.push(u32(8), str(v));
    else if (Array.isArray(v)) parts.push(u32(9), u32(typeof v[0] === "boolean" ? 7 : 5), u64(v.length), ...(typeof v[0] === "boolean" ? (v as boolean[]).map((b) => Buffer.from([b ? 1 : 0])) : (v as number[]).map(i32)));
    else if (typeof v === "boolean") parts.push(u32(7), Buffer.from([v ? 1 : 0]));
    else if (Number.isInteger(v)) parts.push(u32(4), u32(v));
    else { const b = Buffer.alloc(4); b.writeFloatLE(v); parts.push(u32(6), b); }
  }
  for (const [name, shape] of Object.entries(tensors)) parts.push(str(name), u32(shape.length), ...[...shape].reverse().map(u64), u32(0), u64(offsets[name] ?? 0));
  return Buffer.concat(parts);
}
function u32(n: number) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function i32(n: number) { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }
function u64(n: number) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function str(s: string) { const b = Buffer.from(s, "utf8"); return Buffer.concat([u64(b.length), b]); }

/**
 * A GGUF that only helps another model, never a model of its own: a vision
 * projector (`mmproj` in its name), or a draft (`mtp-…` or `dflash-…`, or
 * anything in an `MTP` or `DFlash` folder). `path` is relative, with `/`.
 */
export function isCompanion(path: string): boolean {
  const parts = path.split("/");
  const name = parts[parts.length - 1]!.toLowerCase();
  return name === "glm-5.3-flash-vocab.gguf" || name.includes("mmproj") || DRAFT_FILE.test(name) || parts.slice(0, -1).some((p) => DRAFT_FOLDER.test(p));
}

export const DRAFT_FILE = /^(mtp|dflash)[-_.]/i;
export const DRAFT_FOLDER = /^(mtp|dflash)$/i;
