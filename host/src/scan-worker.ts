// Discovery owns no serving state. Only the folder list and plain catalogue data
// cross the worker boundary. The GGUF and image caches live here between scans.
import { parentPort } from "node:worker_threads";
import { Folders, type Folder } from "./folders.ts";
import { pairDrafts, projectorFiles, scanTextModels, type Adapter, type DraftFolder } from "./library.ts";
import { scanParts } from "./parts.ts";

function discover({ roots, images }: { roots: Folder[]; images: boolean }) {
  const folders = new Folders(roots);
  const adapters: Adapter[] = [];
  const drafts: DraftFolder[] = [];
  const resolve = (id: string) => folders.resolve(id);
  const text = folders.scan((dir) => scanTextModels(dir, adapters, resolve, drafts), (m) => m.id);
  // A vLLM assistant can live on a different drive from its target.
  pairDrafts(text.items, drafts, resolve);
  const seen = new Set<string>();
  const projectors = folders.scan(projectorFiles, (p) => p.path);
  return {
    models: text.items,
    adapters: adapters.filter((a) => !seen.has(a.path) && seen.add(a.path)).sort((a, b) => a.path.localeCompare(b.path)),
    projectors: projectors.items.map(({ folder: _, ...p }) => p),
    duplicates: [...text.duplicates, ...projectors.duplicates],
    parts: images ? folders.scan(scanParts, (p) => p.file).items : [],
  };
}

export type Catalogue = ReturnType<typeof discover>;

parentPort!.on("message", (request) => parentPort!.postMessage(discover(request)));
