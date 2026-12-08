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
