import { statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { Worker } from "node:worker_threads";
import type { Folders } from "./folders.ts";
import { HostError } from "./http.ts";
import { errorKind, type Logger } from "./log.ts";
import type { Catalogue } from "./scan-worker.ts";

type Counts = { models: number; parts: number; proposals: number };
type Waiter = (result: Counts | HostError) => void;

/** How long the worker may go without reaching another file. A slow disk or a large library takes as long as it needs. */
const STALLED = 120_000;
const unavailable = () => new HostError(503, "unavailable", "The model scan did not complete. Scan the host again.");

/** Recheck the marker and mount at publication. A missing extra drive must
 * never be replaced by whatever happens to be underneath its mount point. */
function mounts(folders: Folders): string {
  return JSON.stringify(folders.readable.map(({ name, dir, hostPath }) => {
    const st = statSync(dir, { throwIfNoEntry: false });
    return [name, dir, hostPath, st?.dev, st?.ino];
  }));
}

/** One scan and at most one follow-up. A caller needs a traversal that began
 * after it asked. A known file change also invalidates the running traversal. */
export class Scanner {
  private worker?: Worker;
  private active?: { mounts: string; stale: boolean; timer: NodeJS.Timeout; callers: Set<Waiter> };
  private next = new Set<Waiter>();
  private closed = false;
  private retryAt = 0;
  private readonly folders: Folders;
  private readonly images: () => boolean;
  private readonly publish: (data: Catalogue) => Counts;
  private readonly log: Logger;

  constructor(folders: Folders, images: () => boolean, publish: (data: Catalogue) => Counts, log: Logger) {
    this.folders = folders;
    this.images = images;
    this.publish = publish;
    this.log = log;
  }

  invalidate(): void {
    if (this.active) this.active.stale = true;
  }

  scan(res?: ServerResponse): Promise<Counts> {
    if (this.closed || Date.now() < this.retryAt || res?.destroyed) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const leave = () => finish(unavailable());
      const finish: Waiter = (result) => {
        res?.off("close", leave);
        this.next.delete(finish);
        this.active?.callers.delete(finish);
        if (result instanceof HostError) reject(result);
        else resolve(result);
      };
      res?.once("close", leave);
      this.next.add(finish);
      this.begin();
    });
  }

  private begin(): void {
    if (this.active || !this.next.size || this.closed) return;
    try {
      if (!this.worker) {
        const worker = new Worker(new URL("./scan-worker.ts", import.meta.url), { env: {}, execArgv: [] });
        this.worker = worker;
        worker.on("message", (data: Catalogue | string) => this.received(worker, data));
        const lost = (cause: unknown) => {
          if (this.worker === worker) this.failed("worker", cause);
        };
        worker.on("error", lost);
        worker.on("exit", lost);
      }
      this.active = { mounts: mounts(this.folders), stale: false, timer: setTimeout(() => this.failed("timeout"), STALLED), callers: this.next };
      this.next = new Set();
      this.worker.postMessage({ roots: this.folders.list, images: this.images() });
    } catch (e) {
      this.failed("start", e);
    }
  }

  private received(worker: Worker, data: Catalogue | string): void {
    if (this.worker !== worker) return;
    if (typeof data === "string") this.active?.timer.refresh();
    else this.complete(data);
  }

  private complete(data: Catalogue): void {
    const job = this.active;
    if (!job) return;
    clearTimeout(job.timer);
    try {
      if (job.stale || job.mounts !== mounts(this.folders)) {
        for (const caller of job.callers) this.next.add(caller);
      } else {
        if (![data.models, data.adapters, data.projectors, data.duplicates, data.parts, data.skipped].every(Array.isArray)) {
          this.failed("result");
          return;
        }
        let result: Counts | HostError;
        try {
          result = this.publish(data);
        } catch (e) {
          // The worker did its part: a catalogue the host couldn't take in full says why, and keeps the worker's cache.
          if (!(e instanceof HostError)) throw e;
          result = e;
        }
        for (const caller of job.callers) caller(result);
      }
    } catch (e) {
      this.failed("publication", e);
      return;
    }
    this.active = undefined;
    this.begin();
  }

  private failed(reason: string, cause?: unknown): void {
    this.log("scan failed", { reason, ...(cause instanceof Error ? { error: errorKind(cause) } : {}) });
    this.retryAt = Date.now() + 1000;
    void this.stop();
  }

  private async stop(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    if (this.active) {
      clearTimeout(this.active.timer);
      for (const caller of this.active.callers) caller(unavailable());
      this.active = undefined;
    }
    for (const caller of this.next) caller(unavailable());
    await worker?.terminate();
  }

  close(): Promise<void> {
    this.closed = true;
    return this.stop();
  }
}
