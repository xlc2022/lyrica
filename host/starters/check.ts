// Checks every starter file against its hub: each file exists, its SHA-256 is the one pinned here, and its size
// matches, and image parts that need an account's token say so. Run in CI (it needs the internet):
//   node host/starters/check.ts          report, and fail on a mismatch or a missing pin
//   node host/starters/check.ts --write  fill in missing pins, sizes and tokens from the hub
// Image starters are checked at the repository's head (main); text starters, companions and Headless Koharu at
// their pinned revision. A file that isn't in Git LFS has no SHA-256 on the hub; its size is checked, and the
// pinned revision fixes its content.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const dir = new URL(".", import.meta.url).pathname;
const write = process.argv.includes("--write");
let failed = false;
type Tree = { path: string; size?: number; lfs?: { oid: string; size: number } }[];
const trees = new Map<string, Promise<Tree>>();

async function huggingFace(repo: string, revision: string): Promise<Tree> {
  // A dataset's repository is datasets/owner/name, and its API lives under /api/datasets/.
  const api = repo.startsWith("datasets/") ? `datasets/${repo.slice(9)}` : `models/${repo}`;
  const files: Tree = [];
  // A big repository's listing comes in pages, each linking the next.
  for (let url: string | undefined = `https://huggingface.co/api/${api}/tree/${revision}?recursive=true`; url;) {
    const res = await fetch(url);
    if (!res.ok) return files;
    files.push(...((await res.json()) as Tree));
    url = /<([^>]{1,2000})>; rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
  }
  return files;
}

// Civitai's files as host/src/fetch/hubs.ts lists them: <version>/<file name>, with Civitai's SHA-256.
async function civitai(model: string): Promise<Tree> {
  const res = await fetch(`https://civitai.com/api/v1/models/${model}`);
  if (!res.ok) return [];
  const body = (await res.json()) as { modelVersions?: { id: number; files?: { name: string; sizeKB: number; hashes?: { SHA256?: string } }[] }[] };
  return (body.modelVersions ?? []).flatMap((v) => (v.files ?? []).map((x) => ({
    path: `${v.id}/${x.name}`,
    lfs: { oid: (x.hashes?.SHA256 ?? "").toLowerCase(), size: Math.round(x.sizeKB * 1024) },
  })));
}

function tree(source: string, repo: string, revision: string) {
  const key = `${source} ${repo} ${revision}`;
  if (!trees.has(key)) trees.set(key, source === "civitai" ? civitai(repo) : huggingFace(repo, revision));
  return trees.get(key)!;
}

/** Whether the hub refuses the file to a caller without a token; undefined when it doesn't say (busy, unreachable). */
const locks = new Map<string, Promise<boolean | undefined>>();
function locked(source: string, repo: string, path: string): Promise<boolean | undefined> {
  const url = source === "civitai" ? `https://civitai.com/api/download/models/${path.split("/")[0]}`
    : `https://huggingface.co/${repo}/resolve/main/${path.split("/").map(encodeURIComponent).join("/")}`;
  if (!locks.has(url)) {
    locks.set(url, fetch(url, { method: "HEAD", redirect: "manual" }).then(({ status }) => (status === 401 ? true : status < 400 ? false : undefined), () => undefined));
  }
  return locks.get(url)!;
}

/** Checks one file; `strict` for image parts, which always have a SHA-256 and a size. */
async function check(name: string, source: string, repo: string, revision: string, f: { path: string; sha256?: string; size?: number; token?: true }, strict: boolean) {
  const files = await tree(source, repo, revision);
  const hub = files.find((x) => x.path === f.path);
  const line = `${name}: ${source === "civitai" ? "civitai:" : ""}${repo}/${f.path}`;
  if (!hub) {
    console.log(`MISSING ${line}`);
    // A Civitai model's files, to pick the right one from.
    if (source === "civitai") for (const x of files) console.log(`  has ${x.path} sha256=${x.lfs?.oid} size=${x.lfs?.size}`);
    failed = true;
    return;
  }
  const size = hub.lfs?.size ?? hub.size;
  if (strict) {
    const token = await locked(source, repo, f.path);
    if (token !== undefined && token !== !!f.token) {
      console.log(`TOKEN ${line} pinned=${!!f.token} hub=${token}`);
      if (!write) failed = true;
      else if (token) f.token = true;
      else delete f.token;
    }
    if (hub.lfs && f.size === undefined) {
      console.log(`UNSIZED ${line} hub=${size}`);
      if (!write) failed = true;
    }
  }
  if (!hub.lfs) {
    // Not in Git LFS: the hub gives a Git SHA-1 only, so the size is what can be compared.
    if (strict && !f.sha256) {
      console.log(`UNPINNED ${line} (not an LFS file; pin its SHA-256 by hand)`);
      failed = true;
    } else if (f.size !== size) {
      console.log(`${f.size === undefined ? "UNSIZED" : "SIZE"} ${line} pinned=${f.size} hub=${size}`);
      if (write) f.size = size;
      else failed = true;
    } else console.log(`ok ${line} (not an LFS file, size only)`);
    return;
  }
  if (!/^[0-9a-f]{64}$/.test(hub.lfs.oid)) {
    // A gated repository hides its checksums from anonymous callers; the host still checks the hub's checksum when
    // it downloads with a token.
    console.log(`GATED ${line} (the hub hides its checksum)`);
  } else if (!f.sha256) {
    console.log(`UNPINNED ${line} sha256=${hub.lfs.oid} size=${size}`);
    if (write) f.sha256 = hub.lfs.oid;
    else failed = true;
  } else if (f.sha256 !== hub.lfs.oid) {
    console.log(`MISMATCH ${line} pinned=${f.sha256} hub=${hub.lfs.oid}`);
    failed = true;
  } else if (f.size !== undefined && f.size !== size && !strict) {
    console.log(`SIZE ${line} pinned=${f.size} hub=${size}`);
    failed = true;
  } else console.log(`ok ${line}`);
  if (write) f.size = size;
}

const json = (folder: string) => readdirSync(dir + folder).filter((f) => f.endsWith(".json")).sort()
  .map((f) => ({ file: `${folder}/${f}`, path: dir + folder + "/" + f, body: JSON.parse(readFileSync(dir + folder + "/" + f, "utf8")) }));
const save = (path: string, body: unknown) => write && writeFileSync(path, JSON.stringify(body, null, 2) + "\n");

for (const { file, path, body } of json("image")) {
  for (const p of body.parts) await check(file, p.source, p.repo, "main", p, true);
  save(path, body);
}
for (const folder of ["text", "companions"]) {
  for (const { file, path, body } of json(folder)) {
    for (const f of body.files) await check(file, "huggingface", body.repo, body.revision, f, false);
    save(path, body);
  }
}
for (const { file, path, body } of json("koharu")) {
  for (const g of body.groups) for (const f of g.files) await check(file, "huggingface", g.repo, g.revision, f, false);
  save(path, body);
}
process.exit(failed ? 1 : 0);
