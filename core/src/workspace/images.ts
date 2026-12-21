// Principles 2 and 4: image bytes live in the user's mounted encrypted home.
import { randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { open as openAsync } from "node:fs/promises";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import { cleanPng, type GeneratedImage, type ImageInput } from "../models/images.ts";
import { isMp4, MAX_CLIP_BYTES, MAX_EXTEND_BYTES, type GeneratedVideo } from "../models/videos.ts";
import { looksLikeText, sniffImage } from "./ops.ts";
import { WORKDIR } from "./sandbox.ts";
import type { ThreadFiles } from "./files.ts";

/** An upload, and an image a vision model looks at: what cloud models take. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/**
 * An image the image tool gives a model (a reference, or the image to edit, upscale or animate): a model host takes
 * up to 64 MB and resizes it to its working size; a cloud image model still refuses past 20 MB (models/images.ts).
 */
export const MAX_INPUT_IMAGE_BYTES = 64 * 1024 * 1024;
/** How much of a clip's end goes to a host to extend it: H3's continuation reads its last 26 frames, about 1.1 s at 24 fps. */
const CLIP_END_SECONDS = 2;
const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
/** Where a thread's rejected attempts go, inside its images folder. */
export const REJECTED_DIR = "rejected";
/** A name the image tool gave (`save`): only these can be rejected or picked. */
const MADE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;
export interface WorkspaceImage { input: ImageInput }
export interface HomeFile { stream: Readable; size: number; type: string }
/** Bytes `start` to `end`, both included, as a Range request asks; past the end is cut to it. */
export interface ByteRange { start: number; end?: number }
export class HomeFileMissing extends Error {}

/** Open each directory without following symlinks, anchored to the mounted home.
 * Directory descriptors remain valid if the sandbox renames a directory meanwhile. */
function inDir<T>(home: string, parts: string[], create: boolean, run: (fd: number) => T): T {
  let fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of parts) {
      if (!part || part === "." || part === ".." || part.includes("/")) throw new Error("invalid image path");
      const path = `/proc/self/fd/${fd}/${part}`;
      if (create) {
        try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      }
      const next = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    return run(fd);
  } finally { closeSync(fd); }
}

/** Async sibling of inDir: keeps the same fd-anchored O_NOFOLLOW traversal while allowing async file writes. */
async function inDirAsync<T>(home: string, parts: string[], create: boolean, run: (fd: number) => Promise<T>): Promise<T> {
  let fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of parts) {
      if (!part || part === "." || part === ".." || part.includes("/")) throw new Error("invalid image path");
      const path = `/proc/self/fd/${fd}/${part}`;
      if (create) {
        try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      }
      const next = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    return await run(fd);
  } finally { closeSync(fd); }
}

/** Writes bytes to an exclusive, non-symlink file inside an anchored directory fd on the libuv threadpool. */
async function writeInDir(dir: number, name: string, bytes: Uint8Array): Promise<void> {
  const fh = await openAsync(`/proc/self/fd/${dir}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await fh.writeFile(bytes); } finally { await fh.close(); }
}

function imageInput(bytes: Buffer, limit = MAX_IMAGE_BYTES): ImageInput {
  if (bytes.length > limit) throw new Error(`an input image is at most ${mb(limit)}`);
  const type = sniffImage(bytes);
  if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") throw new Error("an input image must be PNG, JPEG or WebP");
  return { bytes, type };
}

function partsOf(path: string): string[] {
  const parts = path.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) throw new HomeFileMissing("file not found");
  return parts;
}

function fileIn<T>(home: string, parts: string[], run: (fd: number, name: string) => T): T {
  if (!parts.length || parts.some(p => partsOf(p).length !== 1)) throw new HomeFileMissing("file not found");
  try { return inDir(home, parts.slice(0, -1), false, fd => run(fd, parts.at(-1)!)); }
  catch (err) {
    if (["ENOENT", "ELOOP", "ENOTDIR", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw new HomeFileMissing("file not found");
    throw err;
  }
}

/** Principle 2: serve an anchored regular file, never a grant or a symlink. */
function readHomeFile(home: string, parts: string[], range?: ByteRange): HomeFile {
  return fileIn(home, parts, (dir, name) => {
    const fd = openSync(`/proc/self/fd/${dir}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new HomeFileMissing("file not found");
      const head = Buffer.alloc(Math.min(512, stat.size)); readSync(fd, head, 0, head.length, 0);
      const type = sniffImage(head) ?? (isMp4(head) ? "video/mp4" : head.subarray(0, 5).toString() === "%PDF-" ? "application/pdf" :
        looksLikeText(head) ? "text/plain; charset=utf-8" : "application/octet-stream");
      if (range && (range.start >= stat.size || (range.end !== undefined && range.end < range.start))) throw new RangeError("the range is outside the file");
      const end = range ? { start: range.start, end: Math.min(range.end ?? stat.size - 1, stat.size - 1) } : { start: 0 };
      return { stream: createReadStream("", { fd, autoClose: true, ...end }), size: stat.size, type };
    } catch (err) { closeSync(fd); throw err; }
  });
}

export class ThreadImages {
  /** home must check the key and mount on every access; thread names its relative folder in that home. */
  constructor(private readonly home: () => string, private readonly thread: () => string[],
    private readonly readWorkspace: (path: string) => Promise<{ stream: Readable; size: number }>,
    /** Hears of the images saved, as the agent sees their paths. */
    private readonly made: (paths: string[]) => void = () => {},
    /** Whether images go to the thread's shared/ (a project chat's, read by its threads at /shared) instead of images/. */
    private readonly shared: () => boolean = () => false,
    /** Hears of an image moved by reject or pick, as the agent sees both paths, so its record of who made it moves along. */
    private readonly moved: (from: string, to: string) => void = () => {},
    /** Hears of the rejects clearRejected deleted, as the agent saw their paths, so their records go too. */
    private readonly removed: (paths: string[]) => void = () => {},
    /** The thread's files, whose sandbox runs ffmpeg to cut a clip's end and join the next seconds on. */
    private readonly clips?: () => Pick<ThreadFiles, "clipHead" | "clipTail" | "joinClips">) {}

  private folder(kind: "images" | "videos" = "images"): string[] { return this.shared() ? ["shared", kind] : [kind]; }

  /**
   * One of the agent's images by the path it names, in the images folder or its rejected/: the file's name and
   * whether it is rejected now. A path given in the images folder that has since been rejected is found there.
   */
  private attempt(path: string): { name: string; rejected: boolean } {
    const relative = path.startsWith(`${WORKDIR}/`) ? path.slice(WORKDIR.length + 1) : path.replace(/^\.\//, "");
    const folder = this.folder().join("/");
    const name = posix.basename(relative);
    const dir = posix.dirname(relative);
    if (!MADE_NAME.test(name) || (dir !== folder && dir !== `${folder}/${REJECTED_DIR}`)) {
      throw new Error(`only images the image tool made in ${folder}/ can be rejected or picked`);
    }
    const base = [...this.thread(), ...this.folder()];
    const there = (parts: string[]) => {
      try { return inDir(this.home(), parts, false, fd => lstatSync(`/proc/self/fd/${fd}/${name}`).isFile()); }
      catch (err) { if (["ENOENT", "ENOTDIR", "ELOOP"].includes((err as NodeJS.ErrnoException).code ?? "")) return false; throw err; }
    };
    const inRejected = there([...base, REJECTED_DIR]);
    if (dir === folder && there(base)) return { name, rejected: false };
    if (inRejected) return { name, rejected: true };
    if (dir !== folder && there(base)) return { name, rejected: false };
    throw new Error(`${path} isn't there`);
  }

  /** Moves a made image between the images folder and its rejected/, taking its thumbnail and record along. */
  private move(name: string, reject: boolean): string {
    const base = [...this.thread(), ...this.folder()];
    const [fromDir, toDir] = reject ? [base, [...base, REJECTED_DIR]] : [[...base, REJECTED_DIR], base];
    inDir(this.home(), fromDir, false, from => inDir(this.home(), toDir, true, to => {
      const target = `/proc/self/fd/${to}/${name}`;
      try { lstatSync(target); throw new Error(`${name} is already in ${reject ? REJECTED_DIR : "the images folder"}`); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      renameSync(`/proc/self/fd/${from}/${name}`, target);
    }));
    const seen = (dir: string[]) => posix.join(WORKDIR, ...dir.slice(this.thread().length), name);
    // The panel keeps a thumbnail per path (ThreadFiles.thumb); the old path's goes now rather than at its next prune.
    const thumbs = [...this.thread(), ".lyrica", "thumbs", ...fromDir.slice(this.thread().length)];
    for (const file of [name, `${name}.png`, `${name}.jpg`]) {
      try { inDir(this.home(), thumbs, false, fd => unlinkSync(`/proc/self/fd/${fd}/${file}`)); } catch { /* none kept */ }
    }
    this.moved(seen(fromDir), seen(toDir));
    return seen(toDir);
  }

  /**
   * Sets the agent's attempts aside in the images folder's rejected/, all or none: each must carry the tool's own uuid name
   * in this thread's images folder. One already rejected stays where it is. Returns where each is now.
   */
  reject(paths: string[]): string[] {
    const found = paths.map(p => this.attempt(p));
    const done: string[] = [];
    try {
      return found.map(f => {
        if (f.rejected) return posix.join(WORKDIR, ...this.folder(), REJECTED_DIR, f.name);
        const to = this.move(f.name, true); done.push(f.name); return to;
      });
    } catch (err) {
      for (const name of done) { try { this.move(name, false); } catch { /* left rejected */ } }
      throw err;
    }
  }

  /**
   * Deletes, for good, every attempt in the images folder's rejected/ that the tool made, with its thumbnail, and the
   * folder once empty. Anything else the agent put there stays. Returns the paths deleted.
   */
  clearRejected(): string[] {
    const base = [...this.thread(), ...this.folder()];
    const thumbs = [...this.thread(), ".lyrica", "thumbs", ...this.folder(), REJECTED_DIR];
    let names: string[];
    try {
      names = inDir(this.home(), [...base, REJECTED_DIR], false, fd => readdirSync(`/proc/self/fd/${fd}`).filter(n => MADE_NAME.test(n) && lstatSync(`/proc/self/fd/${fd}/${n}`).isFile()).map(n => {
        unlinkSync(`/proc/self/fd/${fd}/${n}`); return n;
      }));
    } catch (err) { if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return []; throw err; }
    for (const n of names) for (const file of [n, `${n}.png`, `${n}.jpg`]) {
      try { inDir(this.home(), thumbs, false, fd => unlinkSync(`/proc/self/fd/${fd}/${file}`)); } catch { /* none kept */ }
    }
    try { inDir(this.home(), base, false, fd => rmdirSync(`/proc/self/fd/${fd}/${REJECTED_DIR}`)); } catch { /* not empty */ }
    const paths = names.map(n => posix.join(WORKDIR, ...this.folder(), REJECTED_DIR, n));
    if (paths.length) this.removed(paths);
    return paths;
  }

  /** The agent's pick among its attempts: a rejected one comes back to the images folder. Returns its path there. */
  pick(path: string): string {
    const f = this.attempt(path);
    return f.rejected ? this.move(f.name, false) : posix.join(WORKDIR, ...this.folder(), f.name);
  }

  content(path: string, range?: ByteRange): HomeFile {
    const home = this.home();
    const relative = path.startsWith(`${WORKDIR}/`) ? path.slice(WORKDIR.length + 1) : path;
    return readHomeFile(home, [...this.thread(), ...partsOf(relative)], range);
  }

  /** `limit`: the most bytes the caller's model takes, 20 MB unless it says (MAX_INPUT_IMAGE_BYTES for the image tool). */
  async read(path: string, limit = MAX_IMAGE_BYTES): Promise<WorkspaceImage> {
    const bytes = await this.readCapped(path, limit, () => `an input image is at most ${mb(limit)}`);
    return { input: imageInput(bytes, limit) };
  }

  /** A clip from the workspace (`motion`'s driving clip, one to edit or upscale): an MP4 of at most 1 GiB, read in memory only. */
  async readClip(path: string): Promise<Uint8Array> {
    const bytes = await this.readCapped(path, MAX_CLIP_BYTES, size => `${path} is ${mb(size)}; a clip is at most ${mb(MAX_CLIP_BYTES)}`);
    if (!isMp4(bytes)) throw new Error(`${path} isn't an MP4 clip`);
    return bytes;
  }

  /**
   * A clip whose first `seconds` are all a host reads (motion's driving clip, a clip to edit): those seconds and one
   * more, cut in the sandbox, so a long clip isn't sent whole. The whole clip, as readClip, where ffmpeg isn't installed.
   */
  async clipStart(path: string, seconds: number, signal?: AbortSignal): Promise<Uint8Array> {
    // The extra second covers a cut that ends a frame or two short, which would shorten the host's clip.
    const bytes = this.clips ? await this.clips().clipHead(path, seconds + 1, signal) : undefined;
    if (!bytes) return this.readClip(path);
    if (!isMp4(bytes)) throw new Error(`${path} isn't an MP4 clip`);
    return bytes;
  }

  /**
   * The end of a clip to `extend`, all a host reads to continue it: its last CLIP_END_SECONDS from the keyframe before
   * them, as they are. A clip of any length extends, since the rest never leaves the workspace.
   */
  async clipEnd(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (!this.clips) throw new Error("This thread can't extend clips.");
    const bytes = await this.clips().clipTail(path, CLIP_END_SECONDS, signal);
    if (!isMp4(bytes)) throw new Error(`${path} isn't an MP4 clip`);
    if (bytes.length > MAX_EXTEND_BYTES) throw new Error(`${path}'s last keyframes are ${mb(bytes.length)} apart; a clip's end is at most ${mb(MAX_EXTEND_BYTES)}`);
    return bytes;
  }

  /** `path` with a host's next seconds (`added`) joined on, saved as a new clip; its first frame is the poster. */
  async saveExtended(path: string, added: GeneratedVideo, signal?: AbortSignal): Promise<{ path: string; video: GeneratedVideo }> {
    if (!this.clips) throw new Error("This thread can't extend clips.");
    const j = await this.clips().joinClips(path, Buffer.from(added.bytes), signal);
    signal?.throwIfAborted();
    const video: GeneratedVideo = { ...added, bytes: j.bytes, width: j.width, height: j.height, frames: j.frames, fps: j.fps, duration: j.frames / j.fps, audio: j.audio, poster: cleanPng(j.poster) };
    return { path: await this.saveVideo(video), video };
  }

  /** A workspace file in memory, refused past `limit` bytes before and while it streams. */
  private async readCapped(path: string, limit: number, tooBig: (size: number) => string): Promise<Buffer> {
    const file = await this.readWorkspace(path);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      if (file.size > limit) throw new Error(tooBig(file.size));
      for await (const chunk of file.stream) {
        const bytes = Buffer.from(chunk); size += bytes.length;
        if (size > limit) throw new Error(tooBig(size));
        chunks.push(bytes);
      }
    } finally { file.stream.destroy(); }
    return Buffer.concat(chunks);
  }

  /** Exclusive PNG names, no sidecars or prompt metadata, and no writes through a symlink. */
  async save(images: GeneratedImage[]): Promise<string[]> {
    const folder = this.folder();
    const paths = await inDirAsync(this.home(), [...this.thread(), ...folder], true, async dir => {
      const saved: string[] = [];
      for (const image of images) {
        const png = cleanPng(image.bytes);
        const name = `${randomUUID()}.png`;
        await writeInDir(dir, name, png.bytes);
        saved.push(posix.join(WORKDIR, ...folder, name));
      }
      return saved;
    });
    this.made(paths);
    return paths;
  }

  /**
   * A clip under an exclusive MP4 name in videos/ (shared/videos/ in a project chat), with its poster as the clip's
   * thumbnail (`.lyrica/thumbs/<its path>.png`, as ThreadFiles.thumb keeps one), so deleting the clip deletes it.
   */
  async saveVideo(video: GeneratedVideo): Promise<string> {
    if (!isMp4(video.bytes)) throw new Error("a clip must be an MP4");
    const folder = this.folder("videos"), name = `${randomUUID()}.mp4`;
    const home = this.home();
    // The poster first: the panel then never sees a clip without its thumbnail.
    await inDirAsync(home, [...this.thread(), ".lyrica", "thumbs", ...folder], true, dir => writeInDir(dir, `${name}.png`, cleanPng(video.poster.bytes).bytes));
    await inDirAsync(home, [...this.thread(), ...folder], true, dir => writeInDir(dir, name, video.bytes));
    const path = posix.join(WORKDIR, ...folder, name);
    this.made([path]);
    return path;
  }
}
