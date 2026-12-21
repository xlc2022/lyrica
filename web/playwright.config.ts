import { existsSync } from "node:fs";
import { chromium, defineConfig, devices } from "@playwright/test";

// Each project gets its own lyricad (web/e2e/serve.ts), so every one starts locked, and the projects run side by
// side, one worker each: each web-*.spec.ts file at phone and at desktop size, and the setup page. Keep one spec
// file per project, since two files of a project would share its lyricad; a new web-*.spec.ts file goes in SPECS
// and in the e2e job's matrix (.github/workflows/ci.yml).
// Build the UI first: npm run build && npm run e2e -w @lyrica/web
const SPECS = ["chat", "messages", "workspace", "projects", "files", "models", "admin"];
const sizes = [
  { size: "phone", use: { ...devices["iPhone 13"], viewport: { width: 390, height: 844 }, defaultBrowserType: "chromium" as const } },
  { size: "desktop", use: { viewport: { width: 1280, height: 800 } } },
];
// Ports from 17341, each lyricad's fake model server 10 above its own (web/e2e/helpers.ts enter()) and its MCP server
// 30 above (e2e/serve.ts). Five specs fill a block of ten ports (17341-17350, then 17441-17450), so a block's fake
// models (+10) and MCP servers (+30) never meet another block's lyricads; the setup page's lyricad sits at 17391, clear
// of them all. Not lyricad's own 7341 and 7342: a sandbox can't reach those ports even on its own
// loopback, so the tests run inside one too.
const BASE = 17341;
const all = [
  ...SPECS.flatMap((spec, i) => sizes.map((s, j) => ({ name: `${s.size}-${spec}`, port: BASE + Math.floor(i / 5) * 100 + (i % 5) * 2 + j, use: s.use, testMatch: new RegExp(`web-${spec}\\.spec\\.ts`), setup: false }))),
  // A lyricad with no self.db, for the setup page (setup.spec.ts).
  { name: "setup", port: BASE + 50, use: { viewport: { width: 1280, height: 800 } }, testMatch: /setup\.spec\.ts/, setup: true },
];
// E2E_PROJECTS names the projects to run, comma-separated (E2E_PROJECTS=phone-chat,desktop-chat): only their lyricads
// start, where --project alone would start all fifteen. CI runs each spec's two sizes as a job of its own this way.
const chosen = (process.env.E2E_PROJECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const unknown = chosen.filter((name) => !all.some((s) => s.name === name));
if (unknown.length) throw new Error(`E2E_PROJECTS names no project: ${unknown.join(", ")} (have ${all.map((s) => s.name).join(", ")})`);
const servers = chosen.length ? all.filter((s) => chosen.includes(s.name)) : all;

/**
 * Playwright's own Chromium where it can run; a Lyrica sandbox's (CHROME_PATH) where it can't: none downloaded (the
 * sandbox skips the download when it has one), or no glibc loader at the usual path, as on NixOS. CI sets no CHROME_PATH.
 */
function browser(): string | undefined {
  const own = existsSync(chromium.executablePath()) && existsSync("/lib64/ld-linux-x86-64.so.2");
  return own ? undefined : process.env.CHROME_PATH || undefined;
}

export default defineConfig({
  testDir: "e2e",
  workers: servers.length,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? "github" : "list",
  use: {
    trace: "retain-on-failure",
    // Dictation records from a fake microphone, and Read aloud plays without a gesture.
    permissions: ["microphone"],
    launchOptions: { executablePath: browser(), args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
  },
  projects: servers.map((s) => ({ name: s.name, testMatch: s.testMatch, use: { ...s.use, baseURL: `http://127.0.0.1:${s.port}` } })),
  webServer: servers.map((s) => ({
    command: `npx tsx e2e/serve.ts ${s.port} ${s.port + 10}${s.setup ? " setup" : ""}`,
    url: `http://127.0.0.1:${s.port}/api/state`,
    reuseExistingServer: false,
    stdout: "pipe" as const,
  })),
});
