// A model host's models folders (docs/briefs/models-folders.md): the main one, "Main", and extra ones on other
// drives, read as one. Hosts from before modelsFolders report the main folder alone.
import type { HostModelsFolder, HostStatus } from "./api.ts";

/** Every models folder of a host, the main one first. */
export function foldersOf(s: HostStatus): HostModelsFolder[] {
  return s.modelsFolders?.length ? s.modelsFolders : [{ name: "Main", path: s.modelsFolder.path, free: s.modelsFolder.free, size: null }];
}

/** The folders a download can go into: those whose drive is mounted. */
export const mountedFolders = (s: HostStatus) => foldersOf(s).filter((f) => !f.unmounted);

/** Free bytes over every mounted folder, folders on one file system counted once. */
export function totalFree(s: HostStatus): number {
  const disks = new Set<number>();
  let total = 0;
  for (const f of mountedFolders(s)) {
    if (f.free === null) continue;
    if (f.disk !== undefined) {
      if (disks.has(f.disk)) continue;
      disks.add(f.disk);
    }
    total += f.free;
  }
  return total;
}

/** The most one download can use: the picked folder's free space, or the largest of any mounted folder. */
export function freeFor(s: HostStatus, folder?: string): number {
  const list = mountedFolders(s);
  const picked = folder ? list.find((f) => f.name === folder) : undefined;
  if (picked) return picked.free ?? 0;
  return Math.max(0, ...list.map((f) => f.free ?? 0));
}
