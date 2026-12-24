// The inner loop of recall's scan by meaning (vector-cache.ts): one query against every held vector. In JavaScript it
// takes a number at a time, and 50,000 vectors held lyricad's event loop for 0.19 s; WebAssembly's SIMD takes sixteen
// at a time, which is quicker than handing the same loop to a worker thread.
//
// MODULE is this source, assembled with wabt 1.0.37 (`wat2wasm`). Change the two together:
//
// (module
//   (memory (export "memory") 1)
//   (func (export "dots") (param $codes i32) (param $q i32) (param $rows i32) (param $dim i32) (param $out i32)
//     (local $i i32) (local $sum v128) (local $c v128)
//     (loop $row
//       (local.set $sum (v128.const i32x4 0 0 0 0))
//       (local.set $i (i32.const 0))
//       (loop $step
//         (local.set $c (v128.load (i32.add (local.get $codes) (local.get $i))))
//         (local.set $sum (i32x4.add (local.get $sum) (i32x4.add
//           (i32x4.dot_i16x8_s (i16x8.extend_low_i8x16_s (local.get $c)) (v128.load (i32.add (local.get $q) (i32.shl (local.get $i) (i32.const 1)))))
//           (i32x4.dot_i16x8_s (i16x8.extend_high_i8x16_s (local.get $c)) (v128.load offset=16 (i32.add (local.get $q) (i32.shl (local.get $i) (i32.const 1))))))))
//         (br_if $step (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $dim))))
//       (i32.store (local.get $out) (i32.add
//         (i32.add (i32x4.extract_lane 0 (local.get $sum)) (i32x4.extract_lane 1 (local.get $sum)))
//         (i32.add (i32x4.extract_lane 2 (local.get $sum)) (i32x4.extract_lane 3 (local.get $sum)))))
//       (local.set $out (i32.add (local.get $out) (i32.const 4)))
//       (local.set $codes (i32.add (local.get $codes) (local.get $dim)))
//       (br_if $row (local.tee $rows (i32.sub (local.get $rows) (i32.const 1)))))))
const MODULE = [
  "AGFzbQEAAAABCQFgBX9/f39/AAMCAQAFAwEAAQcRAgZtZW1vcnkCAARkb3RzAAAKowEBoAECAX8CewNA/QwAAAAAAAAAAAAAAAAAAAAAIQZBAC",
  "EFA0AgACAFav0ABAAhByAGIAf9hwEgASAFQQF0av0ABAD9ugEgB/2IASABIAVBAXRq/QAEEP26Af2uAf2uASEGIAVBEGoiBSADSQ0ACyAEIAb9",
  "GwAgBv0bAWogBv0bAiAG/RsDamo2AgAgBEEEaiEEIAAgA2ohACACQQFrIgINAAsL",
].join("");

/** Rows copied into the module's memory at a time: the vectors themselves stay where they are. */
const BLOCK = 128;
/** The largest number a 16-bit step of the query may be, and the largest a row's sum may reach. */
const MAX_16 = 32767, MAX_32 = 2 ** 31 - 1;

// Node has WebAssembly; the types of this build (no DOM) don't.
declare const WebAssembly: { Module: new (bytes: Uint8Array) => object; Instance: new (module: object) => { exports: unknown } };
interface Scan { memory: { buffer: ArrayBuffer; grow(pages: number): number }; dots(codes: number, q: number, rows: number, dim: number, out: number): void }
let scan: Scan | undefined;

/**
 * The product of `q` with each of the `rows` vectors of `dim` whole numbers (-127 to 127) in `codes`. `q` is rounded to
 * 16 bits (fewer past 516 numbers, so no sum overflows), far finer than the codes, so the rounding of the codes stays
 * the only one that counts.
 */
export function dots(codes: Int8Array, dim: number, rows: number, q: Float32Array): Float32Array {
  const out = new Float32Array(rows);
  let max = 0;
  for (const x of q) max = Math.max(max, Math.abs(x));
  if (!max || !rows) return out;
  scan ??= new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(MODULE, "base64"))).exports as Scan;
  // The loop reads sixteen numbers at a time, so a row is filled up with zeros to a multiple of that.
  const width = Math.ceil(dim / 16) * 16;
  const atRows = width * 2, atOut = atRows + width * BLOCK, need = atOut + BLOCK * 4;
  const short = need - scan.memory.buffer.byteLength;
  if (short > 0) scan.memory.grow(Math.ceil(short / 65536));
  const bytes = new Int8Array(scan.memory.buffer);
  const whole = new Int16Array(scan.memory.buffer, 0, width).fill(0);
  const sums = new Int32Array(scan.memory.buffer, atOut, BLOCK);
  const per = Math.min(MAX_16, Math.floor(MAX_32 / (127 * dim))) / max;
  for (let i = 0; i < dim; i++) whole[i] = Math.trunc(q[i]! * per);
  bytes.fill(0, atRows, atOut);
  for (let from = 0; from < rows; from += BLOCK) {
    const n = Math.min(BLOCK, rows - from);
    if (width === dim) bytes.set(codes.subarray(from * dim, (from + n) * dim), atRows);
    else for (let r = 0; r < n; r++) bytes.set(codes.subarray((from + r) * dim, (from + r + 1) * dim), atRows + r * width);
    scan.dots(atRows, 0, n, width, atOut);
    for (let r = 0; r < n; r++) out[from + r] = sums[r]! / per;
  }
  return out;
}
