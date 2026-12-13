import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { State } from "./api.ts";

/**
 * A release's version, from git rather than a number kept in a file: an update tag's name without `update/`
 * (`update/2026-11-08` → `2026-11-08`), and `main-<commit>` for the latest merge (the label `main`). The model
 * host's updater names its releases the same way (host/update.sh).
 */
export function releaseVersion(tag: string | undefined, commit: string | undefined): string | undefined {
  if (tag?.startsWith("update/") && tag.length > 7) return tag.slice(7);
  if (tag === "main" && commit && /^[0-9a-f]{12,40}$/.test(commit)) return `main-${commit.slice(0, 12)}`;
  return undefined;
}

/** In a git checkout: the newest update tag, the commits since and the commit (`git describe`), `update/` left out. */
export function describeVersion(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["describe", "--tags", "--match", "update/*", "--always", "--dirty"],
      { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim();
    return out.replace(/^update\//, "") || undefined;
  } catch { return undefined; }
}

/**
 * The version and the build. The version: from RELEASE.json's tag (written when a release is built), else
 * RELEASE.json's version (install.sh's first release), else LYRICA_VERSION (the NixOS module), else
 * `git describe`, else "dev". The build: RELEASE.json's commit, else LYRICA_BUILD, else the git commit, else "dev".
 */
export const BUILD: Pick<State, "version" | "build"> = (() => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  let release: { commit?: unknown; tag?: unknown; version?: unknown } = {};
  try { release = JSON.parse(readFileSync(join(root, "RELEASE.json"), "utf8")) as typeof release; } catch { /* not a built release */ }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  let build = (str(release.commit) ?? "").slice(0, 12);
  build ||= process.env.LYRICA_BUILD?.trim() || "";
  if (!build) {
    try { build = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim(); } catch { /* not a checkout */ }
  }
  const version = releaseVersion(str(release.tag), str(release.commit)) ?? str(release.version)
    ?? (process.env.LYRICA_VERSION?.trim() || undefined) ?? describeVersion(root) ?? "dev";
  return { version, build: build || "dev" };
})();
