import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { State } from "./api.ts";

/**
 * The version from the repository's package.json, and the build: the commit in
 * RELEASE.json (written when a release is built), else LYRICA_BUILD (the NixOS
 * module), else the git commit, else "dev".
 */
export const BUILD: Pick<State, "version" | "build"> = (() => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  let version = "0";
  try { version = String((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "0"); } catch { /* no package.json beside us */ }
  let build = "";
  try { build = String((JSON.parse(readFileSync(join(root, "RELEASE.json"), "utf8")) as { commit?: string }).commit ?? "").slice(0, 12); } catch { /* not a built release */ }
  build ||= process.env.LYRICA_BUILD?.trim() || "";
  if (!build) {
    try { build = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim(); } catch { /* not a checkout */ }
  }
  return { version, build: build || "dev" };
})();
