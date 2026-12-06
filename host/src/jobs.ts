// How far an image, video or text job has got (API.md, "Job progress"), for the chat's placeholder or status line.
// A client tags its job with X-Lyrica-Job; only the job's state, fraction and what it waits for are kept, and only while it runs.
import type { IncomingMessage } from "node:http";
import { invalid } from "./http.ts";

import type { Stage } from "./comfy.ts";
import type { QueuePhase, RunOptions } from "./scheduler.ts";

/** How long a tagged job (text or image) may wait for the GPU: long enough to load a very large model, or for another recipe's images on a 3090 (3 to 5 minutes each). */
export const TAGGED_WAIT_MS = 15 * 60_000;

/**
 * While queued, a tagged job also says what it waits for: other work on its GPUs (`busyWith`), or its model loading.
 * While running, an image or video job past sampling says what it does instead (`stage`).
 */
export interface JobState { state: "queued" | "running"; progress: number | null; busyWith?: string; loading?: true; stage?: Stage }

/** What a running job reports through, and how it queues: a tagged job waits up to TAGGED_WAIT_MS and says what for. */
export interface JobProgress { running(): void; progress(fraction: number, stage?: Stage): void; waiting(p: QueuePhase): void; queue: RunOptions }

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

export class Jobs {
  private readonly jobs = new Map<string, JobState>();

  /** The job's token from its request, or none; a malformed one is refused before anything runs. */
  token(req: IncomingMessage): string | undefined {
    const t = req.headers["x-lyrica-job"];
    if (t === undefined) return undefined;
    if (typeof t !== "string" || !TOKEN.test(t)) throw invalid("X-Lyrica-Job must be 16 to 64 letters, digits, - or _.");
    if (this.jobs.has(t)) throw invalid("That X-Lyrica-Job is already in use.");
    return t;
  }

  /** Runs `fn`, readable under `token` (queued until it calls `running`) until it ends. */
  async track<T>(token: string | undefined, fn: (job: JobProgress) => Promise<T>): Promise<T> {
    const job: JobState = { state: "queued", progress: null };
    if (token) this.jobs.set(token, job);
    const waiting = (p: QueuePhase) => {
      delete job.busyWith;
      delete job.loading;
      if (p.state === "loading") job.loading = true;
      else job.busyWith = p.busyWith;
    };
    try {
      return await fn({
        queue: token ? { waitLimit: TAGGED_WAIT_MS, phase: waiting } : {},
        running: () => {
          job.state = "running";
          delete job.busyWith;
          delete job.loading;
        },
        waiting,
        // Never backwards: a sampler that starts over doesn't undo the bar.
        progress: (f, stage) => {
          job.progress = Math.max(job.progress ?? 0, Math.min(1, Math.max(0, f)));
          if (stage) job.stage = stage;
          else delete job.stage;
        },
      });
    } finally {
      if (token) this.jobs.delete(token);
    }
  }

  get(token: string): JobState | undefined {
    const j = this.jobs.get(token);
    return j && { ...j };
  }
}
