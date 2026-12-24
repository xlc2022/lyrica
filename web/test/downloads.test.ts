// A download's words, a repository's name and the files it offers (web/src/downloads.ts), as the Downloads tab shows them.
import { describe, expect, it } from "vitest";
import { civitaiModel, clearFinished, companionsOf, downloadWords, fileChoices, repoName, resumeProblem, secondsLeft, size, speed, speeds, timeLeft, toSend, type HostDownload, type HubFiles } from "../src/downloads.ts";

const GB = 2 ** 30;
const download = (d: Partial<HostDownload>): HostDownload => ({
  id: "d1", source: "huggingface", repo: "unsloth/Qwen3-8B-GGUF", url: null, path: "lyrica/huggingface/unsloth/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf",
  size: 4.7 * GB, received: 1.2 * GB, state: "downloading", verified: null, error: null, startedAt: "2026-10-12T10:00:00Z", ...d,
});

describe("a download in words", () => {
  it("names the file, where from and to, and its progress", () => {
    expect(downloadWords(download({}), "box")).toEqual({
      label: "Qwen3-8B-Q4_K_M.gguf", from: "from Hugging Face to box", progress: { phase: "Downloading", got: "1.2 GB", of: "4.7 GB" }, percent: 25,
    });
    expect(downloadWords(download({ state: "verifying", received: 4.7 * GB }), "box").progress).toEqual({ phase: "Checking the checksum", got: "4.7 GB", of: "4.7 GB" });
    expect(downloadWords(download({ state: "queued", received: 0, source: "modelscope" }), "box")).toMatchObject({ from: "from ModelScope to box", progress: { phase: "Queued", got: "0 GB" }, percent: 0 });
    expect(downloadWords(download({ size: null }), "box")).toEqual({ label: "Qwen3-8B-Q4_K_M.gguf", from: "from Hugging Face to box", progress: { phase: "Downloading", got: "1.2 GB" } });
  });

  it("names a link by its site, from the path once the link is gone", () => {
    expect(downloadWords(download({ source: "url", repo: null, url: "https://example.org/m/vae.safetensors?sig=x", path: "lyrica/url/example.org/vae.safetensors" }), "box").from).toBe("from example.org to box");
    expect(downloadWords(download({ source: "url", repo: null, path: "lyrica/url/example.org/vae.safetensors", state: "done", verified: false }), "box")).toEqual({
      label: "vae.safetensors", from: "from example.org to box", ending: { dot: "away", word: "Unverified", note: "no checksum given" },
    });
  });

  it("says an upload comes from your computer, and is paused while no tab sends it", () => {
    const up = download({ source: "upload", repo: null, path: "lyrica/upload/mine.gguf", state: "uploading" });
    expect(downloadWords(up, "box")).toMatchObject({ label: "mine.gguf", from: "from your computer to box", progress: { phase: "Uploading" }, percent: 25 });
    expect(downloadWords(up, "box", true).progress?.phase).toBe("Paused");
    expect(downloadWords({ ...up, state: "verifying" }, "box").progress?.phase).toBe("Checking the file");
    expect(downloadWords({ ...up, state: "done", verified: false }, "box").ending).toEqual({ dot: "up", word: "Uploaded" });
  });

  it("carries on a paused upload only with its own file, counting just what is left against free space", () => {
    const up = download({ source: "upload", repo: null, path: "lyrica/upload/mine.gguf", state: "uploading", size: 30 * GB, received: 22 * GB });
    expect(toSend([{ name: "mine.gguf", size: 30 * GB }, { name: "new.gguf", size: 2 * GB }], [up])).toBe(10 * GB);
    expect(toSend([{ name: "mine.gguf", size: 29 * GB }], [up])).toBe(29 * GB);
    expect(resumeProblem(up, { name: "mine.gguf", size: 30 * GB })).toBe("");
    expect(resumeProblem(up, { name: "other.gguf", size: 30 * GB })).toBe("Not mine.gguf (30.0 GB). Resumes with the same file.");
  });

  it("says how it ended", () => {
    expect(downloadWords(download({ state: "done", verified: true }), "box").ending).toEqual({ dot: "up", word: "Verified" });
    expect(downloadWords(download({ state: "cancelled" }), "box").ending).toEqual({ dot: "none", word: "Cancelled" });
    expect(downloadWords(download({ state: "failed", error: "Start this download again to give the token." }), "box").ending)
      .toEqual({ dot: "down", word: "Failed", note: "Start this download again to give the token." });
  });

  it("writes sizes in GB, TB above, and MB under a tenth of a GB", () => {
    expect(size(16.8 * GB)).toBe("16.8 GB");
    expect(size(1.5 * 1024 * GB)).toBe("1.50 TB");
    expect(size(0.02 * GB)).toBe("20 MB");
    expect(size(300)).toBe("1 MB");
    expect(size(0)).toBe("0 GB");
  });
});

describe("a repository's name", () => {
  it("takes owner/name, or a page's link on either hub", () => {
    expect(civitaiModel(" 2731465 ")).toBe("2731465");
    expect(civitaiModel("https://civitai.com/models/2731465/qwen3-vl-4b-abliterated?modelVersionId=3071760")).toBe("2731465");
    expect(civitaiModel("https://example.com/models/2731465")).toBeUndefined();
    expect(civitaiModel("org/repo")).toBeUndefined();
    expect(repoName(" unsloth/Qwen3-8B-GGUF ")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(repoName("https://huggingface.co/unsloth/Qwen3-8B-GGUF/tree/main")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(repoName("https://huggingface.co/unsloth/Qwen3-8B-GGUF/blob/main/Qwen3-8B-Q4_K_M.gguf")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(repoName("https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF/files")).toBe("Qwen/Qwen3-8B-GGUF");
  });
  it("refuses anything else", () => {
    expect(repoName("Qwen3-8B")).toBeUndefined();
    expect(repoName("https://example.org/a/b/c")).toBeUndefined();
    expect(repoName("")).toBeUndefined();
  });
});

describe("what a repository offers", () => {
  const file = (path: string, size: number, more: Partial<HubFiles["files"][number]> = {}) => ({ path, size, allowed: true, reason: null, present: false, fits: true, ...more });
  it("offers each GGUF file, a split one once with its shards, and says which are here or too big", () => {
    const list: HubFiles = { source: "huggingface", repo: "a/b", gated: false, free: 20 * GB, files: [
      file("README.md", 4000, { allowed: false, reason: "Unsupported file type." }),
      file("m-Q4_K_M.gguf", 5 * GB, { present: true }),
      file("m-Q8_0.gguf", 30 * GB, { fits: false }),
      file("big/m-Q6_K-00002-of-00002.gguf", 8 * GB),
      file("big/m-Q6_K-00001-of-00002.gguf", 8 * GB),
      file("config.json", 1000),
    ] };
    expect(fileChoices(list)).toEqual({
      choices: [
        { key: "m-Q4_K_M.gguf", label: "m-Q4_K_M.gguf", files: ["m-Q4_K_M.gguf"], size: 5 * GB, present: true, fits: true },
        { key: "m-Q8_0.gguf", label: "m-Q8_0.gguf", files: ["m-Q8_0.gguf"], size: 30 * GB, present: false, fits: false },
        { key: "big/m-Q6_K", label: "big/m-Q6_K.gguf", files: ["big/m-Q6_K-00001-of-00002.gguf", "big/m-Q6_K-00002-of-00002.gguf"], size: 16 * GB, present: false, fits: true, parts: 2 },
      ],
      refused: [],
    });
  });
  it("offers a vision projector and MTP files after the models, and ticks the right ones with a model", () => {
    const list: HubFiles = { source: "huggingface", repo: "a/b", gated: false, free: 100 * GB, files: [
      file("mmproj-F32.gguf", 2 * GB), file("mmproj-BF16.gguf", GB), file("m-Q4_K_M.gguf", 5 * GB), file("m-Q8_0.gguf", 9 * GB),
      file("MTP/mtp-m-Q4_K_M.gguf", GB / 2), file("MTP/mtp-m-Q8_0.gguf", GB),
    ] };
    const { choices } = fileChoices(list);
    expect(choices.map((c) => [c.key, c.kind])).toEqual([
      ["m-Q4_K_M.gguf", undefined], ["m-Q8_0.gguf", undefined],
      ["mmproj-F32.gguf", "vision"], ["mmproj-BF16.gguf", "vision"], ["MTP/mtp-m-Q4_K_M.gguf", "mtp"], ["MTP/mtp-m-Q8_0.gguf", "mtp"],
    ]);
    expect(companionsOf(choices, "m-Q8_0.gguf")).toEqual(["mmproj-BF16.gguf", "MTP/mtp-m-Q8_0.gguf"]);
    // One already on the host isn't ticked again.
    expect(companionsOf(choices.map((c) => (c.kind === "vision" ? { ...c, present: true } : c)), "m-Q4_K_M.gguf")).toEqual(["MTP/mtp-m-Q4_K_M.gguf"]);
  });
  it("offers DFlash files as a model's companions too", () => {
    const list: HubFiles = { source: "huggingface", repo: "a/b", gated: false, free: 100 * GB, files: [
      file("m-Q4_K.gguf", 5 * GB), file("m-Q8_0.gguf", 9 * GB), file("dflash-m-Q4_K.gguf", GB), file("dflash/dflash-m-Q8_0.gguf", GB),
    ] };
    const { choices } = fileChoices(list);
    expect(choices.map((c) => c.kind)).toEqual([undefined, undefined, "dflash", "dflash"]);
    expect(companionsOf(choices, "m-Q8_0.gguf")).toEqual(["dflash/dflash-m-Q8_0.gguf"]);
    expect(companionsOf(choices, "m-Unbound-Q8_0.gguf")).toEqual(["dflash/dflash-m-Q8_0.gguf"]);
    expect(companionsOf(choices, "other-Q8_0.gguf")).toEqual([]);
  });
  it("offers a safetensors repository whole, and names the big files it leaves out", () => {
    const list: HubFiles = { source: "huggingface", repo: "a/b", gated: false, free: 10 * GB, files: [
      file("model.safetensors", 16 * GB), file("config.json", 1000),
      file("model.pt", 16 * GB, { allowed: false, reason: "Pickle files can run code when loaded." }),
      file("training_args.pkl", 20 * 2 ** 20, { allowed: false, reason: "Pickle files can run code when loaded." }),
    ] };
    expect(fileChoices(list)).toEqual({
      choices: [{ key: "*", label: "Whole repository", files: ["model.safetensors", "config.json"], size: 16 * GB + 1000, present: false, fits: false }],
      refused: ["2 files are left out. Pickle files can run code when loaded."],
    });
  });
});

it("shows a download's speed from one look to the next, smoothed", () => {
  const seen = new Map();
  const d = (received: number) => [{ id: "a", state: "downloading" as const, received }];
  expect(speeds(d(0), seen, 0).get("a")).toBeUndefined();
  expect(speeds(d(100 * 2 ** 20), seen, 2000).get("a")).toBe(50 * 2 ** 20);
  expect(speeds(d(300 * 2 ** 20), seen, 4000).get("a")).toBe(75 * 2 ** 20);
  expect(speed(75 * 2 ** 20)).toBe("75 MB/s");
  expect(speed(1.5 * 2 ** 30)).toBe("1.5 GB/s");
  expect(speeds([{ id: "a", state: "verifying", received: 0 }], seen, 6000).size).toBe(0);
  expect(seen.size).toBe(0);
});

it("estimates the time left from bytes remaining and the observed speed, and drops it without enough data", () => {
  const d = { size: 4.7 * GB, received: 1.2 * GB };
  expect(secondsLeft(d, 50 * 2 ** 20)).toBeCloseTo((3.5 * GB) / (50 * 2 ** 20), 6);
  expect(secondsLeft(d, undefined)).toBeUndefined();
  expect(secondsLeft(d, 0)).toBeUndefined();
  expect(secondsLeft({ size: null, received: 1.2 * GB }, 50 * 2 ** 20)).toBeUndefined();
  expect(secondsLeft({ size: 4.7 * GB, received: 4.7 * GB }, 50 * 2 ** 20)).toBeUndefined();
  expect(secondsLeft({ size: 4.7 * GB, received: 4.8 * GB }, 50 * 2 ** 20)).toBeUndefined();
  expect(timeLeft(45)).toBe("45 s");
  expect(timeLeft(59.6)).toBe("1 min");
  expect(timeLeft(119)).toBe("2 min");
  expect(timeLeft(3599)).toBe("1 h");
  expect(timeLeft(3600)).toBe("1 h");
  expect(timeLeft(3 * 86400)).toBe("3 days");
  // The estimate follows the speed the row displays: below half a megabyte a second it reads 0 MB/s and shows none.
  expect(speed(0.49 * 2 ** 20)).toBe("0 MB/s");
  expect(secondsLeft(d, 0.49 * 2 ** 20)).toBeUndefined();
  expect(speed(0.5 * 2 ** 20)).toBe("1 MB/s");
  expect(secondsLeft(d, 0.5 * 2 ** 20)).toBeCloseTo((3.5 * GB) / (0.5 * 2 ** 20), 6);
});

it("drops a stalled download's estimate once the speed the row shows is 0 MB/s", () => {
  const seen = new Map();
  const MiB = 2 ** 20;
  const start = GB + 100 * MiB;
  const d = (received: number) => [{ id: "a", state: "downloading" as const, received, size: 47 * GB }];
  speeds(d(GB), seen, 0);
  let rate = speeds(d(start), seen, 2000).get("a")!;
  expect(speed(rate)).toBe("50 MB/s");
  let at = 2000;
  // Six two-second reads with no new bytes halve the smoothed speed to 0.78125 MB/s, still shown as 1 MB/s with an estimate.
  for (let i = 0; i < 6; i++) rate = speeds(d(start), seen, at += 2000).get("a")!;
  expect(speed(rate)).toBe("1 MB/s");
  expect(secondsLeft({ received: start, size: 47 * GB }, rate)).toBeDefined();
  expect(timeLeft(secondsLeft({ received: start, size: 47 * GB }, rate)!)).toBe("17 h");
  // The next read reads 0 MB/s: no estimate is shown rather than an unbounded days figure.
  rate = speeds(d(start), seen, at += 2000).get("a")!;
  expect(speed(rate)).toBe("0 MB/s");
  expect(secondsLeft({ received: start, size: 47 * GB }, rate)).toBeUndefined();
});

it("shortens a download's time left as more arrives and the observed speed rises", () => {
  const seen = new Map();
  const GBps = 2 ** 20;
  const d = (received: number) => [{ id: "a", state: "downloading" as const, received, size: 10 * GB }];
  expect(speeds(d(GB), seen, 0).get("a")).toBeUndefined();
  const first = GB + 100 * GBps;
  const rate1 = speeds(d(first), seen, 2000).get("a")!;
  const left1 = secondsLeft({ received: first, size: 10 * GB }, rate1)!;
  expect(left1).toBeCloseTo((10 * GB - first) / (50 * GBps), 6);
  expect(timeLeft(left1)).toBe("3 min");
  const second = 1.5 * GB;
  const rate2 = speeds(d(second), seen, 4000).get("a")!;
  const left2 = secondsLeft({ received: second, size: 10 * GB }, rate2)!;
  expect(left2).toBeLessThan(left1);
  expect(timeLeft(left2)).toBe("1 min");
});

it("clears every finished ID once after walking the pages, even if deletes leave the list unchanged", async () => {
  const entries = Array.from({ length: 205 }, (_, i) => ({ endpointId: "host", download: { id: String(i) } }));
  const offsets: number[] = [], removed: string[] = [];
  await clearFinished(async (offset) => {
    expect(removed).toEqual([]);
    offsets.push(offset);
    return { entries: entries.slice(offset, offset + 100), total: entries.length };
  }, async (entry) => { removed.push(entry.download.id); });
  expect(offsets).toEqual([0, 100, 200]);
  expect(removed).toEqual(entries.map(e => e.download.id));
});

it("clears the other finished downloads when one can't be deleted, then says why", async () => {
  const removed: string[] = [];
  await expect(clearFinished(async () => ({ entries: ["a", "b", "c"].map((id) => ({ endpointId: "host", download: { id } })), total: 3 }),
    async ({ download }) => { if (download.id === "a") throw new Error("box is down"); removed.push(download.id); })).rejects.toThrow("box is down");
  expect(removed).toEqual(["b", "c"]);
});
