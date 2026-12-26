// Listing a repository's files on Hugging Face or ModelScope, with each file's
// size and checksum as the hub publishes them.
import { DownloadError, type Net } from "./net.ts";

/** Where a file came from: a hub, a link, or the user's own computer through Lyrica (`upload`). */
export type Source = "huggingface" | "modelscope" | "civitai" | "url" | "upload";

export interface Card {
  baseModel: string[];
  baseModelRelation: string | null;
}

export interface HubFile {
  path: string;
  size: number;
  /** SHA-256 for large (LFS) files. */
  sha256: string | null;
  /** The git blob SHA-1 for small files, which is all the hub publishes for them. */
  gitSha1: string | null;
}

export interface Listing {
  revision: string;
  gated: boolean;
  card: Card | null;
  files: HubFile[];
}

export interface Hub {
  host: string;
  list(repo: string, revision: string | undefined, token?: string): Promise<Listing>;
  fileUrl(repo: string, revision: string, path: string): string;
  /** The hub's own repository names, when they aren't owner/name. */
  checkRepo?(repo: unknown): string;
}

// A Hugging Face dataset is written datasets/<owner>/<name> (Headless Koharu's fonts).
const REPO = /^(datasets\/)?[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

export function checkRepo(repo: unknown, hub?: Hub): string {
  if (hub?.checkRepo) return hub.checkRepo(repo);
  if (typeof repo !== "string" || !REPO.test(repo) || repo.includes("..")) throw new DownloadError("That isn't a repository name (owner/name).");
  return repo;
}

/** A file path inside a repository: relative, no `..`, no backslashes. */
export function checkRepoPath(path: unknown): string {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.split("/").some((p) => p === ".." || p === "." || p === "")) {
    throw new DownloadError("That isn't a file path in the repository.");
  }
  return path;
}

const ALLOWED = [".bin", ".gguf", ".safetensors", ".onnx", ".json", ".txt", ".jinja", ".model", ".tiktoken", ".otf", ".ttf"];
/** A published SHA-256, or null: a gated repository read without a token names each file's as 64 asterisks. */
const published = (v: unknown): string | null => (typeof v === "string" && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : null);
const PICKLE = [".pt", ".pth", ".ckpt", ".pkl", ".pickle"];
/**
 * A voice model's voices (Kokoro's ONNX export): raw float32 arrays named
 * .bin, which only the speech server reads, as plain numbers. Checked when
 * downloaded to be neither a pickle nor a zip.
 */
export const VOICE_FILE = /(^|\/)voices\/[\w-]+\.bin$/;
/**
 * A whisper.cpp model (`ggml-….bin`): ggml's own format, which holds numbers
 * and no code. Checked when downloaded to start with ggml's magic.
 */
export const WHISPER_FILE = /(^|\/)ggml-[\w.-]+\.bin$/;

/** A path whose model file ends in small letters (`Mine.GGUF` is saved as `Mine.gguf`), as the scan and the servers look for it. */
export const lowerEnding = (path: string) => path.replace(/\.(gguf|safetensors|bin)$/i, (e) => e.toLowerCase());

/** Whether a file may be downloaded, and why not. */
export function verdict(path: string): { allowed: boolean; reason: string | null } {
  const name = path.toLowerCase();
  if (PICKLE.some((e) => name.endsWith(e))) return { allowed: false, reason: "Pickle files can run code when loaded." };
  if (name.endsWith(".py")) return { allowed: false, reason: "Code is never downloaded." };
  if (!ALLOWED.some((e) => name.endsWith(e))) return { allowed: false, reason: "Only GGUF, safetensors, ONNX and .bin files, the small files a model folder needs, and fonts (OTF, TTF) are downloaded." };
  return { allowed: true, reason: null };
}

function card(data: any): Card | null {
  if (!data) return null;
  const base = data.base_model;
  const baseModel = Array.isArray(base) ? base.filter((b) => typeof b === "string") : typeof base === "string" ? [base] : [];
  const relation = typeof data.base_model_relation === "string" ? data.base_model_relation : null;
  return baseModel.length || relation ? { baseModel, baseModelRelation: relation } : null;
}

export function huggingFace(net: Net, base = "https://huggingface.co"): Hub {
  const host = new URL(base).hostname;
  return {
    host,
    async list(repo, revision = "main", token) {
      checkRepo(repo);
      const dataset = repo.startsWith("datasets/"), kind = dataset ? "datasets" : "models";
      const enc = (dataset ? repo.slice("datasets/".length) : repo).split("/").map(encodeURIComponent).join("/");
      const info = await net.json({ url: `${base}/api/${kind}/${enc}/revision/${encodeURIComponent(revision)}`, token, tokenHost: host });
      const sha = typeof info.sha === "string" ? info.sha : revision;
      // The tree comes in pages of 1,000 entries; each names the next in its Link header, on the hub itself.
      const tree: unknown[] = [];
      let url: string | undefined = `${base}/api/${kind}/${enc}/tree/${encodeURIComponent(sha)}?recursive=true`;
      for (let pages = 0; url; pages++) {
        if (pages === 200) throw new DownloadError("The repository lists too many files.");
        const page = await net.page({ url, token, tokenHost: host });
        if (Array.isArray(page.body)) tree.push(...page.body);
        const next = page.next ? new URL(page.next, base) : undefined;
        if (next && next.origin !== new URL(base).origin) throw new DownloadError("The hub's next page is on another server.");
        url = next?.href;
      }
      const files: HubFile[] = tree
        .filter((f: any) => f.type === "file" && typeof f.path === "string")
        .map((f: any) => ({
          path: f.path,
          size: Number(f.lfs?.size ?? f.size ?? 0),
          sha256: published(f.lfs?.oid),
          gitSha1: !f.lfs && typeof f.oid === "string" ? f.oid : null,
        }));
      return { revision: sha, gated: !!info.gated, card: card(info.cardData), files };
    },
    fileUrl(repo, revision, path) {
      return `${base}/${repo}/resolve/${encodeURIComponent(revision)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    },
  };
}

export function modelScope(net: Net, base = "https://modelscope.cn"): Hub {
  const host = new URL(base).hostname;
  return {
    host,
    async list(repo, revision = "master", token) {
      checkRepo(repo);
      const body = await net.json({ url: `${base}/api/v1/models/${repo}/repo/files?Revision=${encodeURIComponent(revision)}&Recursive=true`, token, tokenHost: host });
      const files: HubFile[] = (body?.Data?.Files ?? [])
        .filter((f: any) => f.Type !== "tree" && typeof f.Path === "string")
        .map((f: any) => ({ path: f.Path, size: Number(f.Size ?? 0), sha256: published(f.Sha256), gitSha1: null }));
      return { revision, gated: false, card: null, files };
    },
    fileUrl(repo, revision, path) {
      return `${base}/api/v1/models/${repo}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encodeURIComponent(path)}`;
    },
  };
}

/**
 * Civitai: a "repository" is a model, by its number; its files are every
 * version's, each at `<version>/<file name>`, with the SHA-256 Civitai
 * publishes. The download links come from the listing, so a file is listed
 * before it is fetched (as every download is).
 */
export function civitai(net: Net, base = "https://civitai.com"): Hub {
  const host = new URL(base).hostname;
  const links = new Map<string, string>();
  return {
    host,
    checkRepo(repo) {
      if (typeof repo !== "string" || !/^\d{1,12}$/.test(repo)) throw new DownloadError("That isn't a Civitai model (its number, or its page's link).");
      return repo;
    },
    async list(repo, _revision, token) {
      this.checkRepo!(repo);
      const model = await net.json({ url: `${base}/api/v1/models/${repo}`, token, tokenHost: host });
      const files: HubFile[] = [];
      for (const v of Array.isArray(model?.modelVersions) ? model.modelVersions : []) {
        if (!Number.isInteger(v?.id)) continue;
        for (const f of Array.isArray(v.files) ? v.files : []) {
          if (typeof f?.name !== "string" || f.name.includes("/") || typeof f.downloadUrl !== "string") continue;
          const url = new URL(f.downloadUrl, base);
          // Only Civitai's own download links, which take the token and redirect to its storage.
          if (url.protocol !== "https:" || url.hostname !== host) continue;
          const path = `${v.id}/${f.name}`;
          links.set(`${repo}/${path}`, url.href);
          files.push({ path, size: Math.round(Number(f.sizeKB ?? 0) * 1024), sha256: published(f.hashes?.SHA256), gitSha1: null });
        }
      }
      const latest = model?.modelVersions?.[0]?.id;
      return { revision: Number.isInteger(latest) ? String(latest) : "latest", gated: false, card: null, files };
    },
    fileUrl(repo, _revision, path) {
      const link = links.get(`${repo}/${path}`);
      if (!link) throw new DownloadError(`${path} isn't in that model.`);
      return link;
    },
  };
}
