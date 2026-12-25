// Discovery owns no serving state. Only the folder list and plain catalogue data
// cross the worker boundary. The GGUF and image caches live here between scans.
import { parentPort } from "node:worker_threads";
import { Folders, type Folder } from "./folders.ts";
import { pairDrafts, projectorFiles, scanTextModels, type Adapter, type DraftFolder } from "./library.ts";
import { scanParts } from "./parts.ts";

/** Sent while a scan goes on, so a slow disk isn't taken for a stopped worker. */
export const PROGRESS = "progress";

function discover({ roots, images }: { roots: Folder[]; images: boolean }) {
  let told = Date.now();
  const seen = () => {
    if (Date.now() - told < 1000) return;
    told = Date.now();
    parentPort!.postMessage(PROGRESS);
  };
  const skipped: { path: string; error: string }[] = [];
  const report = { seen, skipped: (path: string, error: string) => void skipped.push({ path, error }) };
  const folders = new Folders(roots);
  const adapters: Adapter[] = [];
  const drafts: DraftFolder[] = [];
  const resolve = (id: string) => folders.resolve(id);
  const text = folders.scan((dir) => scanTextModels(dir, adapters, resolve, drafts, report), (m) => m.id);
  // A vLLM assistant can live on a different drive from its target.
  pairDrafts(text.items, drafts, resolve);
  const listed = new Set<string>();
  const projectors = folders.scan((dir) => projectorFiles(dir, seen), (p) => p.path);
  return {
    models: text.items,
    adapters: adapters.filter((a) => !listed.has(a.path) && listed.add(a.path)).sort((a, b) => a.path.localeCompare(b.path)),
    projectors: projectors.items.map(({ folder: _, ...p }) => p),
    duplicates: [...text.duplicates, ...projectors.duplicates],
    parts: images ? folders.scan((dir) => scanParts(dir, seen), (p) => p.file).items : [],
    skipped,
  };
}

export type Catalogue = ReturnType<typeof discover>;

parentPort!.on("message", (request) => parentPort!.postMessage(discover(request)));
