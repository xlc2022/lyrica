import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Vitest starts one worker per core but one. Most tests wait on a child process, a socket or a timer rather than the
// CPU, so on a 4-core machine 7 workers finished the suite in 185 s against 3 workers' 271 s. Each worker past that
// added about 0.23 GiB and no speed: 12 workers took 180 s and peaked at 3.6 GiB, with two tests failing under the
// load. Eight bounds a many-core machine near 3 GiB; fewer cores keep the default. `--maxWorkers` overrides it.
const MAX_WORKERS = Math.max(1, Math.min(8, availableParallelism() - 1));

export default defineConfig({
  // The CI runners share one machine, so a busy run is several times slower than a quiet one. Each
  // test's setup (argon2, a database, a daemon) runs in a hook, which sat at vitest's 10 s default and
  // failed a run on main when the runner was loaded.
  // Tests that print times expect UTC, as on the runners; a host in another zone (a developer's machine) gets it too.
  test: { include: ["*/test/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000, env: { TZ: "UTC" }, setupFiles: ["./test-env.ts"], maxWorkers: MAX_WORKERS },
});
