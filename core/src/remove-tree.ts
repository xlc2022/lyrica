import { Worker } from "node:worker_threads";

// Removing a folder tree off lyricad's event loop (docs/daemon.md, "Removing folders").
// A thread's folder can hold a node_modules or a Nix store: hundreds of thousands of
// files. rmSync holds the event loop for the whole removal, and so, in practice, does
// fs/promises rm: its recursion settles thousands of callbacks in one turn of the loop
// (on Node 22.23, 100,000 files held it for 0.7 s either way). A worker thread runs
// rmSync on its own thread, so lyricad answers requests meanwhile. It is plain
// JavaScript evaluated in the worker, so it needs no loader for TypeScript.

const SOURCE = `
const { chmodSync, lstatSync, readdirSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");
// Gives every folder under dir its owner's write permission back, never following a symlink: Nix makes its store paths read-only.
function writable(dir) {
  let st;
  try { st = lstatSync(dir); } catch { return; }
  if (!st.isDirectory()) return;
  if (!(st.mode & 0o200)) chmodSync(dir, st.mode | 0o700);
  for (const name of readdirSync(dir)) writable(join(dir, name));
}
for (const path of workerData.paths) {
  if (workerData.writable) writable(path);
  rmSync(path, { recursive: true, force: true });
}
parentPort.postMessage("done");
`;

/**
 * Removes each path and everything under it, as `rmSync(path, { recursive: true, force: true })`
 * does (a symlink is removed, never followed; a missing path is no error), on a worker thread.
 * `writable` first gives read-only folders their owner's write permission back (a Nix store).
 * Rejects with the first failure; the paths before it are gone.
 */
export function removeTrees(paths: string[], opts: { writable?: boolean } = {}): Promise<void> {
  if (!paths.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(SOURCE, { eval: true, workerData: { paths, writable: opts.writable === true } });
    worker.once("message", () => { done = true; });
    worker.once("error", reject);
    worker.once("exit", (code) => (done ? resolve() : reject(new Error(`removing folders stopped (exit ${code})`))));
  });
}
