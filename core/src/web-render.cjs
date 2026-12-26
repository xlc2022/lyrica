// One temporary browser in RUN_TMP. No thread profile, downloads or interactive state.
const [url, limit, wait] = process.argv.slice(1);
(async () => {
  if (!/^https?:\/\//i.test(url)) throw new Error();
  const browser = await launch();
  try {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    await context.route("**/*", (route) => {
      const r = route.request();
      const skip = ["image", "media", "font"].includes(r.resourceType()) || !/^https?:/i.test(r.url());
      return skip ? route.abort() : route.continue();
    });
    const page = await context.newPage();
    try { await page.goto(url, { timeout: Number(limit) }); }
    catch (err) { if (err.name !== "TimeoutError") throw err; }
    await sleep(Number(wait));
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    process.stdout.write(JSON.stringify({ html, url: page.url() }) + "\n");
  } finally { await browser.close(); }
})().catch(() => process.stdout.write(JSON.stringify({ fail: "The page could not be rendered." }) + "\n"));
