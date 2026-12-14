import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_INPUT_IMAGE_BYTES, ThreadImages, Users, Workspace } from "../src/index.ts";
import { cleanPng } from "../src/models/images.ts";
import { mp4, png } from "./fake-images.ts";
import { freshKeyring, profile } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), "lyrica-image-files-")); dirs.push(root);
  const home = join(root, "home"); mkdirSync(home);
  const files = new ThreadImages(() => home, () => ["threads", "web%2Fa"], async () => ({ stream: Readable.from([png]), size: png.length }));
  return { root, home, files };
}
const has = (cmd: string) => { try { execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; } };
const fuse = process.getuid?.() !== 0 && existsSync("/dev/fuse") && has("gocryptfs") && has("fusermount3");
if (process.env.LYRICA_SANDBOX_TESTS === "require" && !fuse) throw new Error("encrypted image home tests require gocryptfs, fusermount3 and /dev/fuse as an unprivileged user");

describe("image storage boundaries (principles 2 and 4)", () => {
  it("reads a 4096-pixel PNG over 20 MB for a model host, and refuses it where a cloud model may take it", async () => {
    const { home } = setup();
    const big = Buffer.concat([png, Buffer.alloc(30 * 1024 * 1024)]);
    const files = new ThreadImages(() => home, () => ["threads", "web%2Fa"], async () => ({ stream: Readable.from([big]), size: big.length }));
    await expect(files.read("/workspace/images/big.png")).rejects.toThrow("an input image is at most 20 MB");
    expect((await files.read("/workspace/images/big.png", MAX_INPUT_IMAGE_BYTES)).input.bytes.length).toBe(big.length);
  });
  it("saves exclusively inside the thread folder, strips metadata again and refuses an images symlink", () => {
    const { root, home, files } = setup();
    const text = Buffer.alloc(18); text.writeUInt32BE(6); text.write("tEXt", 4); text.write("secret", 8);
    const dirty = Buffer.concat([png.subarray(0, 33), text, png.subarray(33)]);
    const paths = files.save([{ ...cleanPng(png), bytes: dirty }]);
    expect(readFileSync(join(home, "threads", "web%2Fa", "images", paths[0]!.split("/").at(-1)!))).toEqual(png);
    expect(files.save([cleanPng(png)])[0]).not.toBe(paths[0]);
    rmSync(join(home, "threads", "web%2Fa", "images"), { recursive: true });
    symlinkSync(root, join(home, "threads", "web%2Fa", "images"));
    expect(() => files.save([cleanPng(png)])).toThrow();
    expect(readdirSync(root)).toEqual(["home"]);
  });
  it("saves a clip under its own name with its poster as its thumbnail, and serves it as MP4 in byte ranges", async () => {
    const { root, home, files } = setup();
    const text = Buffer.alloc(18); text.writeUInt32BE(6); text.write("tEXt", 4); text.write("secret", 8);
    const poster = { ...cleanPng(png), bytes: Buffer.concat([png.subarray(0, 33), text, png.subarray(33)]) };
    const clip = { bytes: mp4, type: "video/mp4" as const, width: 1280, height: 704, frames: 121, fps: 24, duration: 5.04, audio: false, poster };
    const path = files.saveVideo(clip);
    const name = path.split("/").at(-1)!;
    expect(path).toMatch(/^\/workspace\/videos\/[0-9a-f-]{36}\.mp4$/);
    expect(readFileSync(join(home, "threads", "web%2Fa", "videos", name))).toEqual(mp4);
    expect(readFileSync(join(home, "threads", "web%2Fa", ".lyrica", "thumbs", "videos", `${name}.png`))).toEqual(png);
    const whole = files.content(path);
    whole.stream.destroy();
    expect(whole).toMatchObject({ type: "video/mp4", size: mp4.length });
    const part = files.content(path, { start: 4, end: 7 });
    expect(Buffer.concat(await part.stream.toArray())).toEqual(Buffer.from("ftyp"));
    expect(() => files.content(path, { start: mp4.length })).toThrow(RangeError);
    expect(() => files.saveVideo({ ...clip, bytes: png })).toThrow(/MP4/);
    expect(readdirSync(root)).toEqual(["home"]);
  });
  it("sets rejected attempts aside with their thumbnails and records, brings a pick back, and deletes only made rejects", () => {
    const { root, home } = setup();
    const moves: [string, string][] = [], removed: string[] = [];
    const files = new ThreadImages(() => home, () => ["threads", "web%2Fa"], async () => ({ stream: Readable.from([png]), size: png.length }),
      () => {}, () => false, (from, to) => { moves.push([from, to]); }, paths => { removed.push(...paths); });
    const [a, b] = files.save([cleanPng(png), cleanPng(png)]);
    const dir = join(home, "threads", "web%2Fa"), name = (p: string) => p.split("/").at(-1)!;
    mkdirSync(join(dir, ".lyrica", "thumbs", "images"), { recursive: true });
    writeFileSync(join(dir, ".lyrica", "thumbs", "images", `${name(a!)}.png`), png);
    expect(files.reject([a!, `images/${name(b!)}`])).toEqual([`/workspace/images/rejected/${name(a!)}`, `/workspace/images/rejected/${name(b!)}`]);
    expect(readdirSync(join(dir, "images", "rejected")).sort()).toEqual([name(a!), name(b!)].sort());
    expect(existsSync(join(dir, ".lyrica", "thumbs", "images", `${name(a!)}.png`))).toBe(false);
    expect(moves[0]).toEqual([a, `/workspace/images/rejected/${name(a!)}`]);
    // Already rejected stays; a pick by its old path finds it in rejected/.
    expect(files.reject([a!])).toEqual([`/workspace/images/rejected/${name(a!)}`]);
    expect(files.pick(a!)).toBe(a);
    expect(existsSync(join(dir, "images", name(a!)))).toBe(true);
    // Only the tool's own results in this thread's images folder.
    writeFileSync(join(dir, "mine.png"), png);
    expect(() => files.reject(["/workspace/mine.png"])).toThrow(/only images the image tool made/);
    expect(() => files.reject(["/workspace/images/../mine.png"])).toThrow(/only images/);
    expect(() => files.reject([a!, "/workspace/images/00000000-0000-0000-0000-000000000000.png"])).toThrow(/isn't there/);
    expect(existsSync(join(dir, "images", name(a!)))).toBe(true);
    symlinkSync(root, join(dir, "images", "11111111-1111-1111-1111-111111111111.png"));
    expect(() => files.reject(["/workspace/images/11111111-1111-1111-1111-111111111111.png"])).toThrow(/isn't there/);
    writeFileSync(join(dir, "images", "rejected", "keep.png"), png);
    expect(files.clearRejected()).toEqual([`/workspace/images/rejected/${name(b!)}`]);
    expect(removed).toEqual([`/workspace/images/rejected/${name(b!)}`]);
    expect(readdirSync(join(dir, "images", "rejected"))).toEqual(["keep.png"]);
    rmSync(join(dir, "images", "rejected", "keep.png"));
    files.reject([a!]);
    expect(files.clearRejected()).toHaveLength(1);
    expect(existsSync(join(dir, "images", "rejected"))).toBe(false);
    expect(files.clearRejected()).toEqual([]);
  });
  it("saves a project chat's results in its shared folder, where the chat still shows them", () => {
    const { home } = setup();
    const chat = new ThreadImages(() => home, () => ["threads", "p1"], async () => ({ stream: Readable.from([png]), size: png.length }),
      () => {}, () => true);
    const [path] = chat.save([cleanPng(png)]);
    expect(path).toMatch(/^\/workspace\/shared\/images\/[0-9a-f-]{36}\.png$/);
    expect(readFileSync(join(home, "threads", "p1", "shared", "images", path!.split("/").at(-1)!))).toEqual(png);
    const shown = chat.content(path!); shown.stream.destroy();
    expect(shown.type).toBe("image/png");
  });
  it("doesn't save results while the user's encrypted home is unmounted", async () => {
    const keyring = await freshKeyring(), users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true }); await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const files = workspace.imageFiles({ userId: ada.id, pool: "private", threadId: "web/a" });
    expect(() => files.save([cleanPng(png)])).toThrow(/not mounted/);
    keyring.lockUser(ada.id);
    expect(() => files.save([cleanPng(png)])).toThrow(/locked/);
  });
});

describe.skipIf(!fuse)("images in a real encrypted home", () => {
  it("saves under the thread's encrypted folder and keeps no readable PNG on disk after unmount", async () => {
    const keyring = await freshKeyring(), users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true }); await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const t = { userId: ada.id, pool: "private" as const, threadId: "web/a" };
    try {
      await workspace.mountHome(ada.id);
      const [path] = workspace.imageFiles(t).save([cleanPng(png)]);
      expect(readFileSync(join(workspace.threadDir(t), "images", path!.split("/").at(-1)!))).toEqual(png);
    } finally { await workspace.unmountHome(ada.id); }
    expect(readdirSync(workspace.homeDir(ada.id))).toEqual([]);
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path); else expect(readFileSync(path).subarray(0, 8)).not.toEqual(png.subarray(0, 8));
      }
    };
    walk(join(users.userDir(ada.id), "home.crypt"));
  });
});
