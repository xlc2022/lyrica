import { Worker } from "node:worker_threads";

// Removing a folder tree off lyricad's event loop (docs/daemon.md, "Removing folders").
// A thread's folder can hold a node_modules or a Nix store: hundreds of thousands of
// files. rmSync holds the event loop for the whole removal, and so, in practice, does
// fs/promises rm: its recursion settles thousands of callbacks in one turn of the loop
// (on Node 22.23, 100,000 files held it for 0.7 s either way). A worker thread runs
// rmSync on its own thread, so lyricad answers requests meanwhile. It is plain
// JavaScript evaluated in the worker, so it needs no loader for TypeScript.

const SOURCE = `
const { chmodSync, lstatSync, readdirSync, rmdirSync, rmSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");
const failed = [];
// Whether path is a folder, never following a symlink; its owner may list and change it from here on.
function opened(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return false;
  if ((st.mode & 0o700) !== 0o700) chmodSync(path, (st.mode & 0o7777) | 0o700);
  return true;
}
// One rmSync takes most trees. What stops it (a read-only folder, a busy one) is met entry by entry, so the rest still goes.
function remove(path) {
  try { rmSync(path, { recursive: true, force: true }); return; } catch {}
  try {
    if (!opened(path)) { rmSync(path, { force: true }); return; }
    const before = failed.length;
    for (const name of readdirSync(path)) remove(join(path, name));
    if (failed.length === before) rmdirSync(path);
  } catch (err) { failed.push(err.code || err.name); }
}
for (const path of workerData.paths) {
  const before = failed.length;
  remove(path);
  if (failed.length === before) continue;
  // The folder that holds it may be the read-only one.
  failed.length = before;
  try { opened(dirname(path)); } catch {}
  remove(path);
}
parentPort.postMessage(failed);
`;

/** What removeTrees couldn't remove: how many files and folders, and why. Its message names none of them, so it can go in the log. */
export class NotRemoved extends Error {
  override name = "NotRemoved";
  constructor(codes: string[]) {
    super(`${codes.length} ${codes.length === 1 ? "file or folder" : "files or folders"} couldn't be removed (${[...new Set(codes)].join(", ")})`);
  }
}

/**
 * Removes each path and everything under it on a worker thread. A symlink is removed, never followed; a missing
 * path is no error. Read-only folders get their owner's permissions back first: Go's module cache and Nix's
 * store are made of them. Goes on past what it can't remove, then rejects with NotRemoved.
 */
export function removeTrees(paths: string[]): Promise<void> {
  if (!paths.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let failed: string[] | undefined;
    const worker = new Worker(SOURCE, { eval: true, workerData: { paths } });
    worker.once("message", (codes: string[]) => { failed = codes; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (!failed) reject(new Error(`removing folders stopped (exit ${code})`));
      else if (failed.length) reject(new NotRemoved(failed));
      else resolve();
    });
  });
}
