// Shared by the sandbox's two node -e drivers. Load only from the read-only tool
// installation. Neither driver needs the checkout or the thread's node_modules.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = (promise) => promise.catch(() => {});
async function launch(options) {
  const root = process.env.LYRICA_CAMOUCAT ?? "/opt/lyrica/tools/lib/camoucat";
  const tmp = process.env.LYRICA_BROWSER_TMP ?? "/run/lyrica/tmp";
  Object.assign(process.env, {
    HOME: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: tmp + "/config", XDG_CACHE_HOME: tmp + "/cache",
    CAMOUCAT_TELEMETRY: "0", DO_NOT_TRACK: "1",
  });
  const { Camoucat } = await import(require("node:url").pathToFileURL(root + "/node_modules/camoucat/index.js").href);
  return Camoucat({
    executable_path: root + "/browser/camoucat",
    headless: true, os: "linux", canvas_noise: true, disable_coop: false,
    telemetry: false, geoip: false, exclude_addons: ["UBO"],
    ...(process.env.LYRICA_PROXY ? { proxy: { server: process.env.LYRICA_PROXY, bypass: process.env.NO_PROXY } } : {}),
    ...options,
    // Keep Firefox's service worker subsystem enabled. Disabling it also
    // disables Playwright's route handlers, including the form approval gate.
    firefox_user_prefs: { "browser.sessionstore.resume_from_crash": false },
  });
}
