// Principle 1: translating a line of a picture from a crop, so everything outside the line comes back as it was.
import { crc32, deflateSync } from "node:zlib";
import { decodePng } from "./page.ts";

/** An image as 8-bit RGBA pixels, row by row. */
export interface Pixels { width: number; height: number; data: Buffer }
/** A box in an image's pixels: left, top, right and bottom, the right and bottom edges outside it. */
export type Box = readonly [number, number, number, number];

/** How far a masked edit can reach past its mask: the host grows it by 24 pixels and blends 31 more (host/API.md). */
export const MASK_REACH = 64;
/** How far a translate crop runs past its line's box: past MASK_REACH, a ring that must come back unchanged. */
export const CROP_MARGIN = 96;

/** An 8-bit RGB or RGBA PNG as RGBA pixels. Throws for any other PNG. */
export function pngPixels(png: Uint8Array): Pixels {
  const img = decodePng(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
  if (img.channels === 4) return { width: img.width, height: img.height, data: img.data };
  const data = Buffer.alloc(img.width * img.height * 4);
  for (let i = 0, j = 0; i < img.data.length; i += 3, j += 4) { data[j] = img.data[i]!; data[j + 1] = img.data[i + 1]!; data[j + 2] = img.data[i + 2]!; data[j + 3] = 255; }
  return { width: img.width, height: img.height, data };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
}

/** RGBA pixels as a PNG, each row unfiltered. */
export function encodePng(img: Pixels): Buffer {
  const stride = img.width * 4, raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) img.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** The part of `img` in `box`, white where the box runs past the image. */
export function crop(img: Pixels, box: Box): Pixels {
  const [x0, y0, x1, y1] = box, width = x1 - x0, height = y1 - y0, data = Buffer.alloc(width * height * 4, 255);
  for (let y = Math.max(0, y0); y < Math.min(img.height, y1); y++) {
    const from = Math.max(0, x0), to = Math.min(img.width, x1);
    if (to > from) img.data.copy(data, ((y - y0) * width + from - x0) * 4, (y * img.width + from) * 4, (y * img.width + to) * 4);
  }
  return { width, height, data };
}

/** Puts `piece` into `img` with its top left at (x, y), leaving out what falls outside `img`. Changes `img`. */
export function paste(img: Pixels, piece: Pixels, x: number, y: number): void {
  for (let py = 0; py < piece.height; py++) {
    const ty = y + py;
    if (ty < 0 || ty >= img.height) continue;
    const from = Math.max(0, -x), to = Math.min(piece.width, img.width - x);
    if (to > from) piece.data.copy(img.data, (ty * img.width + x + from) * 4, (py * piece.width + from) * 4, (py * piece.width + to) * 4);
  }
}

/** A black image of `width` by `height` with `box` white: a mask. */
export function boxMask(width: number, height: number, box: Box): Pixels {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = x >= box[0] && x < box[2] && y >= box[1] && y < box[3] ? 255 : 0, i = (y * width + x) * 4;
    data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
  }
  return { width, height, data };
}

/** How many pixels differ between two images of one size outside `keep`, alpha left out. */
export function changedOutside(a: Pixels, b: Pixels, keep: Box): number {
  let n = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    if (x >= keep[0] && x < keep[2] && y >= keep[1] && y < keep[3]) continue;
    const i = (y * a.width + x) * 4;
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) n++;
  }
  return n;
}

const luma = (d: Buffer, i: number) => (d[i]! * 299 + d[i + 1]! * 587 + d[i + 2]! * 114) / 1000;
/**
 * Clears the lettering of the speech bubble or caption that `box` sits in, without a model. The bubble is found from
 * its paper: pixels of the box's commonest tone, grown outwards across steps of at most 16 in luma (so a gradient
 * carries it, while the sharp edge of a stroke or outline stops it), within the box widened by its own size each
 * way. Everything that region encloses, islands that touch neither the window's edge nor reach past a quarter of the
 * bubble's area, lie mostly within 16 pixels of the box, and look like lettering (small, in one ink), is lettering; grown by 2 pixels for soft edges, it is filled from the paper around it, outside in.
 * Outlines, tails and art join the outside, so they stay. Changes `img`; returns how many pixels it cleared and the
 * box and what it cleared together, which a masked edit after it should cover.
 */
export function eraseLettering(img: Pixels, box: Box): { cleared: number; area: Box } {
  const bw = box[2] - box[0], bh = box[3] - box[1];
  const x0 = Math.max(0, box[0] - bw), y0 = Math.max(0, box[1] - bh);
  const x1 = Math.min(img.width, box[2] + bw), y1 = Math.min(img.height, box[3] + bh);
  const near = (p: number) => { const x = p % w + x0, y = Math.floor(p / w) + y0; return x >= box[0] - slack && x < box[2] + slack && y >= box[1] - slack && y < box[3] + slack; };
  const w = x1 - x0, h = y1 - y0, d = img.data;
  const at = (x: number, y: number) => ((y0 + y) * img.width + x0 + x) * 4;
  const L = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) L[y * w + x] = luma(d, at(x, y));
  // The paper's tone: the box's commonest luma, in 16 steps.
  const counts = new Array<number>(16).fill(0);
  for (let y = box[1] - y0; y < box[3] - y0; y++) for (let x = box[0] - x0; x < box[2] - x0; x++) counts[Math.min(15, L[y * w + x]! >> 4)]!++;
  const step = counts.indexOf(Math.max(...counts));
  const paper = new Uint8Array(w * h), stack: number[] = [];
  for (let y = box[1] - y0; y < box[3] - y0; y++) for (let x = box[0] - x0; x < box[2] - x0; x++) {
    const p = y * w + x;
    if (Math.min(15, L[p]! >> 4) === step) { paper[p] = 1; stack.push(p); }
  }
  while (stack.length) {
    const p = stack.pop()!, px = p % w, py = (p - px) / w;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = px + dx, ny = py + dy, n = ny * w + nx;
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && !paper[n] && Math.abs(L[n]! - L[p]!) <= 16) { paper[n] = 1; stack.push(n); }
    }
  }
  const area = paper.reduce((a, b) => a + b, 0);
  // Paper that reaches the window's edge ran out of an open bubble into the page: then only what lies wholly in the
  // box is taken, since the box is drawn inside the bubble's outline.
  let leaked = false;
  for (let x = 0; x < w && !leaked; x++) leaked = !!(paper[x] || paper[(h - 1) * w + x]);
  for (let y = 0; y < h && !leaked; y++) leaked = !!(paper[y * w] || paper[y * w + w - 1]);
  const slack = leaked ? 0 : 16;
  // The paper's colour: the mean of the paper in the box.
  const pc = [0, 0, 0];
  let pn = 0;
  for (let y = box[1] - y0; y < box[3] - y0; y++) for (let x = box[0] - x0; x < box[2] - x0; x++) {
    if (!paper[y * w + x]) continue;
    const i = at(x, y); pc[0]! += d[i]!; pc[1]! += d[i + 1]!; pc[2]! += d[i + 2]!; pn++;
  }
  for (let c = 0; c < 3; c++) pc[c] = pc[c]! / Math.max(1, pn);
  /**
   * Whether an island looks like lettering: no wider or taller than most of the box (a panel's border, a bubble
   * meeting another), and in one ink: nearly every pixel a blend of its darkest pixel and the paper, where a drawing
   * has colours of its own.
   */
  const lettering = (island: number[]) => {
    let minX = w, maxX = 0, minY = h, maxY = 0, ink = 0, inkL = 256;
    for (const p of island) {
      const px = p % w, py = (p - px) / w;
      minX = Math.min(minX, px); maxX = Math.max(maxX, px); minY = Math.min(minY, py); maxY = Math.max(maxY, py);
      if (L[p]! < inkL) { inkL = L[p]!; ink = p; }
    }
    if (maxX - minX + 1 > bw * 0.8 || maxY - minY + 1 > bh * 0.8) return false;
    const k = at(ink % w, Math.floor(ink / w)), a = [d[k]!, d[k + 1]!, d[k + 2]!], v = [pc[0]! - a[0]!, pc[1]! - a[1]!, pc[2]! - a[2]!];
    const vv = v[0]! ** 2 + v[1]! ** 2 + v[2]! ** 2 || 1;
    let off = 0;
    for (const p of island) {
      const i = at(p % w, Math.floor(p / w)), u = [d[i]! - a[0]!, d[i + 1]! - a[1]!, d[i + 2]! - a[2]!];
      const t = Math.max(0, Math.min(1, (u[0]! * v[0]! + u[1]! * v[1]! + u[2]! * v[2]!) / vv));
      if ((u[0]! - t * v[0]!) ** 2 + (u[1]! - t * v[1]!) ** 2 + (u[2]! - t * v[2]!) ** 2 > 48 ** 2) off++;
    }
    return off * 10 <= island.length;
  };

  // Islands of everything else: those the paper encloses are lettering.
  const seen = new Int32Array(w * h), hole = new Uint8Array(w * h);
  let islands = 0;
  let ax0 = box[0], ay0 = box[1], ax1 = box[2], ay1 = box[3];
  for (let s = 0; s < w * h; s++) {
    if (paper[s] || seen[s]) continue;
    const island: number[] = [];
    let edge = false;
    const id = ++islands;
    seen[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop()!, px = p % w, py = (p - px) / w;
      island.push(p);
      if (px === 0 || py === 0 || px === w - 1 || py === h - 1) edge = true;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx, ny = py + dy, n = ny * w + nx;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && !paper[n] && !seen[n]) { seen[n] = id; stack.push(n); }
      }
    }
    // Lettering sits in the box: an island mostly outside it is art the paper reached through a gap.
    if (edge || island.length > area / 4 || island.filter(near).length * (leaked ? 1 : 2) < island.length || !lettering(island)) continue;
    for (const p of island) {
      const px = p % w, py = (p - px) / w;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = px + dx, ny = py + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && (paper[ny * w + nx] || seen[ny * w + nx] === id)) hole[ny * w + nx] = 1;
      }
    }
  }
  for (let p = 0; p < w * h; p++) if (hole[p]) { const x = p % w + x0, y = Math.floor(p / w) + y0; ax0 = Math.min(ax0, x); ay0 = Math.min(ay0, y); ax1 = Math.max(ax1, x + 1); ay1 = Math.max(ay1, y + 1); }
  // Fill from the outside in: each pass sets the holes beside known pixels to their mean.
  let open = hole.reduce((a, b) => a + b, 0);
  const cleared = open;
  while (open) {
    const next: [number, number, number, number][] = [];
    for (let p = 0; p < w * h; p++) {
      if (!hole[p]) continue;
      const px = p % w, py = (p - px) / w;
      let r = 0, g = 0, b = 0, n = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = px + dx, ny = py + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || hole[ny * w + nx]) continue;
        const i = at(nx, ny); r += d[i]!; g += d[i + 1]!; b += d[i + 2]!; n++;
      }
      if (n) next.push([p, r / n, g / n, b / n]);
    }
    if (!next.length) break;
    for (const [p, r, g, b] of next) { const i = at(p % w, Math.floor(p / w)); d[i] = Math.round(r); d[i + 1] = Math.round(g); d[i + 2] = Math.round(b); hole[p] = 0; }
    open -= next.length;
  }
  return { cleared, area: [ax0, ay0, ax1, ay1] };
}
