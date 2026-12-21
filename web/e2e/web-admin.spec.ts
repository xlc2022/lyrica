// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// The phone check, Models, tasks, downloads, images, administration, questions and push.
// Tests run in order on this file's own lyricad per size.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, openProjectSettings, threadIdOf, sendTo, hitHeight, noHorizontalScroll, fetchReal, SLEEP_FIXTURE } from "./helpers.ts";
import type { ModelsPage } from "../src/api.ts";

test.describe.configure({ mode: "serial" });
// Routes that fetch the real response (fakeHost, fakeImages) can still be running when a test ends.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

test("no horizontal scrolling and big enough tap targets on a phone", async ({ page, baseURL }) => {
  test.skip(!phone(page), "phone only");
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await noHorizontalScroll(page);
  for (const button of [
    page.getByRole("button", { name: "Show threads" }), page.getByRole("button", { name: "Thread settings" }), page.getByRole("button", { name: "Thread actions" }),
    page.getByRole("button", { name: /^Model:/ }), page.getByRole("button", { name: "Attach or switch tools" }),
    page.getByRole("button", { name: "Send" }),
  ]) {
    const box = await button.boundingBox();
    expect(box!.height, await button.textContent() ?? "").toBeGreaterThanOrEqual(44);
  }
  await openSettings(page);
  await noHorizontalScroll(page);
  for (const hash of ["memory", "settings/permissions", "settings/network", "admin/users"]) {
    await page.goto(`/#/u/${userId}/${hash}`);
    // Not networkidle: the shell's user stream stays open for as long as the page does.
    await expect(page.locator("header.head h1")).toBeVisible();
    await expect(page.locator(".loading")).toHaveCount(0);
    await noHorizontalScroll(page);
  }
});

test("Models: the user menu's Models opens Overview, Hosts and endpoints lists the endpoints and Edit renames one, Recent calls names the chat call, Clean up is empty, and Settings → Endpoints lands on the hosts tab", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/models-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  // A chat call for Recent calls.
  await newThread(page, "General");
  await send(page, "Which model answers");
  await expect(page.getByText("You said: Which model answers")).toBeVisible();
  const calls = await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/models/calls`) as { task: string; label: string; endpointName: string }[];
  const chat = calls.find((c) => c.task === "chat")!;
  expect(chat).toBeTruthy();
  const answered = `${chat.label.replace(/^(?:shared\.)?[^/]+\//, "")} · ${chat.endpointName}`;

  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.locator(".user-switch").click();
  await page.locator('a[data-nav="models"]').click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models$`));
  await expect(page.getByRole("heading", { level: 1, name: "Models" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("2 local and 2 cloud endpoints · 2 text models");
  // An earlier test may have taken the fake speech server down, and the daemon remembers a down endpoint for 30 s.
  await expect(page.locator('[data-tile="endpoints"]')).toContainText(/[34]\s*of 4 up/);
  await expect(page.locator('[data-tile="backend"]')).toContainText("cloud-model");
  await expect(page.locator('[data-tile="backend"]')).toContainText("local-model");
  await expect(page.locator('[data-tile="cleanup"]')).toHaveAttribute("title", "Nothing to clean up");
  const summary = page.getByRole("region", { name: "Hosts and endpoints" });
  for (const name of ["gpu", "router", "speech", "openai"]) await expect(summary.locator("li.hostrow").filter({ hasText: new RegExp(`^${name}`) })).toBeVisible();
  const recent = page.getByRole("region", { name: "History", exact: true });
  // History lists the page's newest calls, up to ten, not just the newest one.
  const pageCalls = (await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/models/page`) as { calls: unknown[] }).calls;
  expect(pageCalls.length).toBeGreaterThan(0);
  expect(pageCalls.length).toBeLessThanOrEqual(10);
  await expect(recent.locator("tbody tr")).toHaveCount(pageCalls.length);
  await noHorizontalScroll(page);
  await shot("overview");

  // Recent calls: the chat call, its thread a link.
  await recent.getByRole("link", { name: "Show all" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/calls$`));
  await expect(page.getByRole("heading", { level: 1, name: "Call history" })).toBeVisible();
  const row = page.locator("tr[data-task=chat]").first();
  await expect(row).toContainText(answered);
  await expect(row.getByRole("link")).toBeVisible();
  await noHorizontalScroll(page);
  await shot("calls");

  // Hosts and endpoints: each endpoint is up; Edit renames one, and back.
  await page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: "Hosts and endpoints" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Hosts and endpoints" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add model host" })).toBeInViewport();
  for (const name of ["gpu", "router"]) await expect(page.locator("li.ep-row").filter({ hasText: new RegExp(`^${name}`) })).toContainText("Up");
  for (const name of ["speech", "openai"]) await expect(page.locator("li.ep-row").filter({ hasText: new RegExp(`^${name}`) })).toContainText(/Up|Unreachable/);
  await noHorizontalScroll(page);
  await shot("hosts");
  const rename = async (from: string, to: string) => {
    await page.locator("li.ep-row").filter({ hasText: new RegExp(`^${from} `) }).getByRole("button", { name: "Edit" }).click();
    const drawer = page.getByRole("complementary", { name: `Edit ${from}` });
    await drawer.getByLabel("Name", { exact: true }).fill(to);
    await drawer.getByRole("button", { name: "Save" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator("li.ep-row .name").filter({ hasText: new RegExp(`^${to} local$`) })).toBeVisible();
  };
  await rename("gpu", "gpu-box");
  await rename("gpu-box", "gpu");

  // A model router no longer lists has Remove in its model list, which asks first and then drops it.
  const endpoints = await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/endpoints`) as { id: string; name: string }[];
  const routerId = endpoints.find((e) => e.name === "router")!.id;
  await page.evaluate(async (path) => { await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: "old-model" }) }); }, `/api/u/${userId}/endpoints/${routerId}/models`);
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const body = await (await fetchReal(route)).json() as ModelsPage;
    for (const ep of body.endpoints) for (const m of ep.models) if (m.modelId === "old-model") m.status = "missing";
    // The page before the reload may still be asking: the reload drops that request, so there is nothing left to answer.
    await route.fulfill({ json: body }).catch((err: Error) => { if (!String(err).includes("Route is already handled")) throw err; });
  });
  await page.reload();
  const routerRow = page.locator("li.ep-row").filter({ hasText: /^router / });
  await routerRow.getByRole("button", { name: /^\d+ models?$/ }).click();
  const old = routerRow.locator("li[data-offering]").filter({ hasText: "old-model" });
  await expect(old.locator(".pill")).toHaveText("missing");
  await expect(routerRow.locator("li[data-offering]").filter({ hasText: "cloud-model" }).getByRole("button", { name: "Remove" })).toHaveCount(0);
  await noHorizontalScroll(page);
  await shot("missing-model");
  // Enabled: off takes a model out of everything but this list; All switches every model shown at once.
  // old-model, not cloud-model: switching off drops a model from the column lists the Tasks test expects.
  // The box is controlled: it changes once the page has reloaded.
  await old.getByRole("checkbox", { name: "Enabled: old-model" }).click();
  await expect(old).toHaveClass(/off/);
  await expect(old.getByRole("checkbox", { name: "Enabled: old-model" })).not.toBeChecked();
  const allBox = routerRow.getByRole("checkbox", { name: "All: router" });
  await expect(allBox).not.toBeChecked();
  expect(await allBox.evaluate((el: HTMLInputElement) => el.indeterminate)).toBe(true);
  await shot("disabled-model");
  await allBox.click();
  await expect(old.getByRole("checkbox", { name: "Enabled: old-model" })).toBeChecked();
  await expect(allBox).toBeChecked();
  // A missing model has Remove on its row; Remove missing models… in the ⋯ drops every missing or gone one after one confirm.
  await expect(old.getByRole("button", { name: "Remove old-model" })).toBeVisible();
  await routerRow.getByRole("button", { name: "Actions for router" }).click();
  await shot("missing-menu");
  await page.getByRole("menuitem", { name: "Remove missing models…" }).click();
  const ask = page.getByRole("dialog", { name: "Remove old-model?" });
  await ask.getByRole("button", { name: "Remove" }).click();
  await expect(ask).toHaveCount(0);
  await expect(old).toHaveCount(0);
  await page.unroute(/\/api\/u\/[^/]+\/models\/page$/);

  // Add endpoint: the plain-HTTP warning for a local endpoint off this machine.
  await page.getByRole("button", { name: "Add endpoint" }).click();
  const add = page.getByRole("complementary", { name: "Add endpoint" });
  const local = add.getByRole("checkbox", { name: "Local" });
  const cloud = add.getByRole("checkbox", { name: "Cloud" });
  await expect(local).not.toBeChecked();
  await expect(cloud).not.toBeChecked();
  await add.getByLabel("Name").fill("lan-box");
  await add.getByLabel("OpenAI-compatible URL").fill("http://192.168.1.50:1234/v1");
  await expect(add.getByRole("button", { name: "Save" })).toBeDisabled();
  await local.check();
  await expect(add.getByRole("note")).toContainText("Plain HTTP");
  await expect(add.getByRole("button", { name: "Save" })).toBeEnabled();
  await cloud.check();
  await expect(local).not.toBeChecked();
  await expect(add.getByRole("note")).toHaveCount(0);
  await local.check();
  await expect(cloud).not.toBeChecked();
  await shot("add-endpoint");
  await add.getByLabel("OpenAI-compatible URL").fill("http://127.0.0.1:1234/v1");
  await expect(add.getByRole("note")).toHaveCount(0);
  if (phone(page)) await noHorizontalScroll(page);
  await add.getByRole("button", { name: "Close" }).click();

  // Clean up: nothing to do.
  await page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: /^Clean up/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Clean up" })).toBeVisible();
  await expect(page.getByText("Nothing to clean up.")).toBeVisible();
  await noHorizontalScroll(page);
  await shot("cleanup");

  // The old Settings → Endpoints address lands on the hosts tab.
  await page.goto(`/#/u/${userId}/settings/endpoints`);
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/hosts$`));
  await expect(page.getByRole("heading", { level: 1, name: "Hosts and endpoints" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
});

test("the sidebar's status panel shows the endpoints on any page, and a very long endpoint name is truncated without overflow", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  // The endpoints are seeded through the API after the app first loads; reload once so the shell's fetch sees them.
  await page.reload();
  // The shell polls the endpoints' status, so the panel shows on home too, not only in Models.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const line = page.locator(".side .status-line");
  await expect(line).toBeVisible();
  // The two local endpoints share the top row; each cloud one has its own line, with when it was last checked in mono.
  for (const name of ["gpu", "speech"]) await expect(line.locator(".status-row .status-item").filter({ hasText: name })).toBeVisible();
  for (const name of ["router", "openai"]) {
    const item = line.locator(".status-item").filter({ hasText: name });
    await expect(item).toBeVisible();
    await expect(item.locator(".status-state", { hasText: "checked" }).locator(".num")).toHaveText(/^\d+$/);
  }
  // A text endpoint with no measured turn in the past day shows no speed, and its tooltip says so; a speech-only one never mentions speed.
  const gpuItem = line.locator(".status-item").filter({ hasText: "gpu" });
  await expect(gpuItem.locator(".status-state", { hasText: "tok/s" })).toHaveCount(0);
  await expect(gpuItem).toHaveAttribute("title", "gpu · no turns in the past day");
  await expect(line.locator(".status-item").filter({ hasText: "speech" })).toHaveAttribute("title", "speech");
  await noHorizontalScroll(page);

  // A very long name ellipsizes in place, with the whole of it in the tooltip, and never pushes the sidebar wide.
  const eps = await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/endpoints`) as { id: string; name: string }[];
  const gpuId = eps.find((e) => e.name === "gpu")!.id;
  const routerId = eps.find((e) => e.name === "router")!.id;
  const LONG = "gpu-with-a-name-long-enough-to-ellipsize"; // the longest a name may be (40 chars), and too wide for half the panel's top row
  const rename = (id: string, name: string) => page.evaluate(async ([path, name]) => {
    const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  }, [`/api/u/${userId}/endpoints/${id}`, name] as const);
  await rename(gpuId, LONG);
  await page.reload();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const renamed = line.locator(".status-item").filter({ hasText: LONG });
  await expect(renamed).toBeVisible();
  await expect(renamed).toHaveAttribute("title", new RegExp(`^${LONG} · `));
  const nameBox = renamed.locator(".status-name");
  await expect(nameBox).toBeVisible();
  expect(await nameBox.evaluate((el) => el.scrollWidth > el.clientWidth), `the long name should ellipsize at ${page.viewportSize()!.width} px`).toBe(true);
  await noHorizontalScroll(page);

  // A cloud row with a very long name: the name ellipsizes first and "checked N s ago" stays visible; the tooltip holds the whole line.
  const LONG_CLOUD = "router-with-a-name-long-enough-to-trim"; // within the 40-char name limit, and too wide for a cloud line beside its checked time
  await rename(routerId, LONG_CLOUD);
  await page.reload();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const cloudItem = line.locator(".status-item").filter({ hasText: LONG_CLOUD });
  await expect(cloudItem).toBeVisible();
  await noHorizontalScroll(page); // settle the drawer before measuring or shooting
  expect(await cloudItem.locator(".status-name").evaluate((el) => el.scrollWidth > el.clientWidth), `the long cloud name should ellipsize at ${page.viewportSize()!.width} px`).toBe(true);
  const checked = cloudItem.locator(".status-state", { hasText: "checked" });
  await expect(checked).toHaveText(/· checked \d+ (s|min) ago/);
  await expect(checked).toBeInViewport();
  // Nothing of it is clipped away: the checked time ends inside the item's own box.
  const [itemBox, checkedBox] = [await cloudItem.boundingBox(), await checked.boundingBox()];
  expect(checkedBox!.x + checkedBox!.width).toBeLessThanOrEqual(itemBox!.x + itemBox!.width + 1);
  await expect(cloudItem).toHaveAttribute("title", new RegExp(`^${LONG_CLOUD} · .+ · checked \\d+ (s|min) ago$`));
  if (page.viewportSize()?.width === 390) await page.screenshot({ path: "shots/status-390.png" });

  // Back as they were, for the tests that follow.
  await rename(gpuId, "gpu");
  await rename(routerId, "router");

  // With measured turns, the speed follows the name in mono, and the tooltip adds prompt speed and how many turns it covers.
  await page.route("**/models/page", async (route) => {
    const body = await (await route.fetch()).json() as ModelsPage;
    body.endpointUses = [{ endpointId: gpuId, calls: 9, tokPerSec: 41.6, promptTokPerSec: 812.3, speedCalls: 9 },
      ...body.endpointUses.filter((u) => u.endpointId !== gpuId)];
    await route.fulfill({ json: body });
  });
  await page.reload();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const fast = line.locator(".status-item").filter({ hasText: "gpu" });
  await expect(fast.locator(".status-state", { hasText: "tok/s" })).toHaveText("· 42 tok/s");
  await expect(fast).toHaveAttribute("title", "gpu · 42 tok/s · 812 prompt tok/s · last 9 turns");
  await noHorizontalScroll(page);
  if (page.viewportSize()?.width === 390) await page.screenshot({ path: "shots/status-speed-390.png" });
  // No unroute here: it doesn't wait for a status refresh still in route.fetch, which then failed the next test with
  // "route.fetch: Test ended". The afterEach unrouteAll ignores that in-flight request.
});

test("Tasks: the table shows each column's models; a cell's drawer adds, reorders and removes, and Same as points a task at another; the Preset menu switches, saves and edits a preset; Settings → Model profiles lands here", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/tasks-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  // A second cloud chat model, added by hand on router, for a fallback.
  const api = (method: string, path: string, data?: unknown) => page.evaluate(async ([method, path, data]) => {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json() as unknown;
  }, [method, `/api/u/${userId}${path}`, data] as const);
  const endpoints = await api("GET", "/endpoints") as { id: string; name: string; models: { modelId: string }[] }[];
  const router = endpoints.find((e) => e.name === "router")!;
  if (!router.models.some((m) => m.modelId === "cloud-mini")) await api("POST", `/endpoints/${router.id}/models`, { modelId: "cloud-mini" });

  // The Backend tile leads to Tasks.
  await page.goto(`/#/u/${userId}/models`);
  await page.locator('[data-tile="backend"]').click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/tasks$`));
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  await expect(page.locator('tr[data-task="image.edit"] + tr[data-task="image.translate"] + tr[data-task="image.upscale"] + tr[data-task="video"]')).toHaveCount(1);
  await expect(page.locator('tr[data-task="image.translate"]')).toContainText("Image translation");
  if (process.env.SCREENSHOTS) { await page.locator('tr[data-task="image.translate"]').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SCREENSHOTS}/tasks-translate-${page.viewportSize()!.width}.png` }); }
  await expect(page.locator('tr[data-task="image.upscale"]')).toContainText("Image upscaling");
  const local = page.locator('tr[data-task="chat"] [data-col="Private threads"]'), general = page.locator('tr[data-task="chat"] [data-col="General threads"]');
  await expect(local).toContainText("local-model");
  await expect(general).toContainText("cloud-model");
  await expect(general).toContainText("no fallback");
  // Titles follow cheap subagents: the default the first entry brings.
  await expect(page.locator('tr[data-task="title"] [data-col="General threads"]')).toContainText("= Cheap subagents");
  await noHorizontalScroll(page);
  await shot("table");

  // Conversation for General threads: Add… offers the column's local and cloud text models, so cloud-mini and local-model, not the speech models.
  await general.click();
  await expect(general).toHaveAttribute("aria-pressed", "true");
  const drawer = page.getByRole("complementary", { name: "Edit Conversation" });
  await expect(drawer.getByRole("heading", { level: 2, name: "Conversation", exact: true })).toHaveAttribute("title", "General threads column · Custom");
  await drawer.getByRole("button", { name: "Add…" }).click();
  const picker = drawer.getByRole("region", { name: "Add to Conversation" });
  await expect(picker.locator(".pick-row")).toHaveCount(2);
  await expect(picker).toContainText("local-model");
  await expect(picker).not.toContainText("whisper");
  await expect(picker).not.toContainText("kokoro");
  await drawer.getByLabel("Search models").fill("mini");
  if (phone(page)) await noHorizontalScroll(page);
  await shot("picker");
  const put = () => page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/columns/general/chat"));
  let saved = put();
  await picker.locator(".pick-row").filter({ hasText: "cloud-mini" }).getByRole("button", { name: "Add" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(general).toContainText("+1 fallback");
  const entries = drawer.locator("li.oentry");
  await expect(entries).toHaveCount(2);
  await expect(entries.nth(0).getByRole("button", { name: "Move up" })).toBeDisabled();
  await expect(entries.nth(1).getByRole("button", { name: "Move down" })).toBeDisabled();
  await noHorizontalScroll(page);
  await shot("drawer");
  // ↑ puts cloud-mini first; × takes it out again.
  saved = put();
  await entries.nth(1).getByRole("button", { name: "Move up" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(entries.nth(0)).toContainText("cloud-mini");
  await expect(general.locator(".m")).toContainText("cloud-mini");
  // Dragging a row by its number does what the arrows do, down and back up again: a mouse on a desktop, and on a
  // phone a finger that holds the row first.
  const cdp = phone(page) ? await page.context().newCDPSession(page) : undefined;
  const drag = async (from: number, to: number, name?: string) => {
    const a = (await entries.nth(from).locator(".onum").boundingBox())!, b = (await entries.nth(to).boundingBox())!;
    const x = a.x + a.width / 2, y0 = a.y + a.height / 2, y1 = to > from ? b.y + b.height * 0.8 : b.y + b.height * 0.2;
    const at = (k: number) => y0 + ((y1 - y0) * k) / 5;
    if (cdp) {
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x, y }] });
      await touch("touchStart", y0);
      await page.waitForTimeout(400);
      for (let k = 1; k <= 5; k++) await touch("touchMove", at(k));
      if (name) { await page.waitForTimeout(300); await shot(name); }
      await touch("touchEnd");
      return;
    }
    await page.mouse.move(x, y0);
    await page.mouse.down();
    for (let k = 1; k <= 5; k++) await page.mouse.move(x, at(k));
    if (name) { await page.waitForTimeout(300); await shot(name); }
    await page.mouse.up();
  };
  saved = put();
  await drag(0, 1, "drawer-drag");
  expect((await saved).ok()).toBe(true);
  await expect(entries.nth(1)).toContainText("cloud-mini");
  await expect(general.locator(".m")).toContainText("cloud-model");
  saved = put();
  await drag(1, 0);
  expect((await saved).ok()).toBe(true);
  await expect(entries.nth(0)).toContainText("cloud-mini");
  await expect(general.locator(".m")).toContainText("cloud-mini");
  saved = put();
  await entries.nth(0).getByRole("button", { name: "Remove" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(entries).toHaveCount(1);
  await expect(entries.nth(0).getByRole("button", { name: "Remove" })).toBeDisabled();
  await expect(general).toContainText("cloud-model");
  await expect(general).toContainText("no fallback");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(general).toHaveAttribute("aria-pressed", "false");

  // Same as points Titles at Cheap subagents, which then can't follow another task itself; Compaction and Watching threads follow it too.
  const titles = page.locator('tr[data-task="title"] [data-col="General threads"]');
  await titles.click();
  const edit = page.getByRole("complementary", { name: "Edit Titles" });
  await expect(edit.getByRole("heading", { level: 2, name: "Titles", exact: true })).toHaveAttribute("title", "General threads column · Custom");
  await edit.getByLabel("Task to share with").selectOption({ label: "Cheap subagents" });
  await expect(titles).toContainText("= Cheap subagents");
  await edit.getByRole("button", { name: "Close" }).click();
  await page.locator('tr[data-task="subagent.cheap"] [data-col="General threads"]').click();
  const cheap = page.getByRole("complementary", { name: "Edit Cheap subagents" });
  await expect(cheap.getByRole("radio", { name: "Same as" })).toBeDisabled();
  await expect(cheap).toContainText("Compaction, Titles and Watching threads use this list.");
  await expect(cheap.getByRole("radio", { name: "Same as" })).toHaveAccessibleDescription("Compaction, Titles and Watching threads use this list.");
  await cheap.getByRole("button", { name: "Close" }).click();

  // The Preset menu: the built-ins, switching a column, editing a followed column into Custom, Save to, New preset and its edit and delete.
  const generalHead = page.locator(".ttable thead th").nth(2);
  const generalPreset = generalHead.locator("button.preset-button");
  const menu = () => page.getByRole("dialog", { name: "Preset" });
  const item = (name: string) => menu().getByRole("button", { name, exact: true });
  await expect(generalPreset).toContainText("Custom");
  await generalPreset.click();
  await expect(item("Cloud")).toBeVisible();
  await expect(item("Local")).toBeVisible();
  await expect(item("Save as preset…")).toBeVisible();
  await expect(item("New preset…")).toBeVisible();
  await item("Cloud").click();
  await expect(generalPreset).toContainText("Cloud");
  await expect(general).toContainText("No model");
  // Editing a followed column makes it Custom, and the menu offers to save it back to the preset it came from.
  await general.click();
  const edit2 = page.getByRole("complementary", { name: "Edit Conversation" });
  await expect(edit2.getByRole("heading", { level: 2, name: "Conversation", exact: true })).toHaveAttribute("title", "General threads column · Cloud");
  await edit2.getByRole("button", { name: "Add…" }).click();
  const picker2 = edit2.getByRole("region", { name: "Add to Conversation" });
  await picker2.getByLabel("Search models").fill("cloud-model");
  await picker2.locator(".pick-row").filter({ hasText: "cloud-model" }).getByRole("button", { name: "Add" }).click();
  await edit2.getByRole("button", { name: "Close" }).click();
  await expect(generalPreset).toContainText("Custom");
  await expect(general).toContainText("cloud-model");
  await generalPreset.click();
  await expect(item("Save to Cloud")).toBeVisible();
  await item("Save to Cloud").click();
  await expect(generalPreset).toContainText("Cloud");
  await expect(general).toContainText("cloud-model");

  // New preset makes one from the column's table; its edit renames and Delete removes it, leaving the column on Cloud.
  await generalPreset.click();
  await item("New preset…").click();
  const newPreset = page.getByRole("complementary", { name: "New preset" });
  await newPreset.getByLabel("Name", { exact: true }).fill("Work");
  await newPreset.getByRole("button", { name: "Save" }).click();
  await expect(newPreset).toHaveCount(0);
  await generalPreset.click();
  await expect(item("Work")).toBeVisible();
  await item("Edit Work").click();
  const editPreset = page.getByRole("complementary", { name: "Work" });
  await editPreset.getByLabel("Name", { exact: true }).fill("Deep work");
  await editPreset.getByRole("button", { name: "Save" }).click();
  await expect(editPreset).toHaveCount(0);
  await generalPreset.click();
  await item("Edit Deep work").click();
  const editPreset2 = page.getByRole("complementary", { name: "Deep work" });
  await editPreset2.getByRole("button", { name: "Delete preset…" }).click();
  await page.getByRole("dialog", { name: "Delete Deep work?" }).getByRole("button", { name: "Delete" }).click();
  await expect(editPreset2).toHaveCount(0);

  // The old Settings → Model profiles address lands here, and Settings → Sleep's on the Sleep page.
  await page.goto(`/#/u/${userId}/settings/profiles`);
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/tasks$`));
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  await page.goto(`/#/u/${userId}/settings/sleep`);
  await expect(page.getByRole("heading", { level: 1, name: "Sleep" })).toBeVisible();
  await expect(page.locator(".sleep-pool[data-pool=general]").getByRole("checkbox", { name: "Fallback" })).toBeVisible();
  await page.goto(`/#/u/${userId}/settings`);
  await expect(page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Sleep" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Model profiles" })).toHaveCount(0);
});

test("New preset summary: +N fallbacks and a red gone model", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  // General chat follows a gone offering first, with two fallbacks after it, so the New preset summary shows both.
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    type M = { id: string; modelId: string; status?: string };
    const real = await (await fetchReal(route)).json() as {
      endpoints: { kind: string; models: M[] }[];
      presets: { columns: { general: { preset: unknown; entries: Record<string, unknown> } } };
    };
    const cloud = real.endpoints.find((e) => e.kind === "cloud" && e.models.some((m) => m.modelId === "cloud-model"))!;
    const live = cloud.models.find((m) => m.modelId === "cloud-model")!;
    cloud.models.push({ ...live, id: "off-gone", modelId: "gone-model", status: "gone" });
    real.presets.columns.general.preset = null;
    real.presets.columns.general.entries.chat = [{ offeringId: "off-gone" }, { offeringId: live.id }, { offeringId: live.id }];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(real) });
  });
  // The shell fetches …/models/page when the app first loads, before this mock existed; reload once so its answer comes through it.
  await page.reload();
  await page.goto(`/#/u/${userId}/models/tasks`);
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  await page.locator(".ttable thead th").nth(2).locator("button.preset-button").click();
  await page.getByRole("button", { name: "New preset…" }).click();
  const summary = page.getByRole("complementary", { name: "New preset" }).locator("ul.preset-summary");
  await expect(summary).toContainText("gone-model");
  await expect(summary).toContainText("+2 fallbacks");
  await expect(summary.locator(".pill.bad").first()).toHaveText("gone");
});

test("Tasks: Fast images and Quality images each list only their tier's models; Fast images without a list starts from Quality images'", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/tasks-${name}-${page.viewportSize()!.width}.png`, scale: "device" }); };
  // General Quality images holds a fast-only model, a quality-only one and one for both; Fast images has no list yet.
  type M = { id: string; modelId: string; label: string; image?: boolean; useFor?: string };
  type Page = { endpoints: { kind: string; models: M[] }[]; presets: { columns: { general: { preset: unknown; entries: Record<string, unknown> } } } };
  const lists: Record<string, { offeringId: string }[]> = { "image.create": ["art-fast", "art-quality", "art-both"].map((offeringId) => ({ offeringId })) };
  const saved: { task: string; ids: string[] }[] = [];
  let last: Page | undefined;
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as Page;
    const cloud = real.endpoints.find((e) => e.kind === "cloud" && e.models.some((m) => m.modelId === "cloud-model"))!;
    const live = cloud.models.find((m) => m.modelId === "cloud-model")!;
    for (const [id, useFor] of [["art-fast", "fast"], ["art-quality", "quality"], ["art-both", "both"], ["art-fast-2", "fast"]] as const)
      cloud.models.push({ ...live, id, modelId: id, label: id, image: true, useFor });
    real.presets.columns.general.preset = null;
    Object.assign(real.presets.columns.general.entries, lists);
    last = real;
    await route.fulfill({ json: real });
  });
  await page.route(/\/columns\/general\/image\.(fast|create)$/, async (route) => {
    const task = route.request().url().split("/").at(-1)!;
    // As lyricad does: the first edit to Quality images gives a Fast images without a list a copy of it as it was.
    if (task === "image.create" && !lists["image.fast"]) last!.presets.columns.general.entries["image.fast"] = lists["image.fast"] = lists["image.create"]!;
    lists[task] = (route.request().postDataJSON() as { models: { offeringId: string }[] }).models;
    saved.push({ task, ids: lists[task]!.map((e) => e.offeringId) });
    last!.presets.columns.general.entries[task] = lists[task];
    await route.fulfill({ json: last!.presets });
  });
  await page.reload();
  await page.goto(`/#/u/${userId}/models/tasks`);
  await expect(page.locator('tr[data-task="vision"] + tr[data-task="image.fast"] + tr[data-task="image.create"] + tr[data-task="image.edit"]')).toHaveCount(1);
  const fast = page.locator('tr[data-task="image.fast"]'), quality = page.locator('tr[data-task="image.create"]');
  await expect(fast.locator("td.task")).toHaveText("Fast images");
  await expect(quality.locator("td.task")).toHaveText("Quality images");
  const fcell = fast.locator('[data-col="General threads"]'), qcell = quality.locator('[data-col="General threads"]');
  await expect(fcell.locator(".m")).toContainText("art-fast");
  await expect(fcell.locator(".sub")).toHaveText("+1 fallback");
  await expect(qcell.locator(".m")).toContainText("art-quality");
  await expect(qcell.locator(".sub")).toHaveText("+1 fallback");
  await noHorizontalScroll(page);
  await fcell.scrollIntoViewIfNeeded();
  await shot("images-tiers");

  // Quality images: art-quality and art-both, no Same as; moving saves only what it shows, so the fast-only model leaves its list.
  await qcell.click();
  const drawer = page.getByRole("complementary", { name: "Edit Quality images" });
  await expect(drawer.getByRole("radiogroup")).toHaveCount(0);
  const rows = drawer.locator("li.oentry");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("art-quality");
  await expect(rows.nth(1)).toContainText("art-both");
  await rows.nth(1).getByRole("button", { name: "Move up" }).click();
  await expect.poll(() => saved.at(-1)).toEqual({ task: "image.create", ids: ["art-both", "art-quality"] });
  await drawer.getByRole("button", { name: "Add…" }).click();
  await expect(drawer.getByRole("region", { name: "Add to Quality images" }).locator(".pick-row").filter({ hasText: "art-fast" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Close" }).click();

  // Fast images kept the fast models Quality images had (art-fast stays first); its picker offers fast models only.
  await expect(fcell.locator(".m")).toContainText("art-fast");
  await fcell.click();
  const fdrawer = page.getByRole("complementary", { name: "Edit Fast images" });
  await expect(fdrawer.locator("li.oentry")).toHaveCount(2);
  await expect(fdrawer.locator("li.oentry").nth(0)).toContainText("art-fast");
  await expect(fdrawer.locator("li.oentry").nth(1)).toContainText("art-both");
  await fdrawer.getByRole("button", { name: "Add…" }).click();
  const picker = fdrawer.getByRole("region", { name: "Add to Fast images" });
  await expect(picker.locator(".pick-row").filter({ hasText: "art-quality" })).toHaveCount(0);
  await picker.locator(".pick-row").filter({ hasText: "art-fast-2" }).getByRole("button", { name: "Add" }).click();
  await expect.poll(() => saved.at(-1)).toEqual({ task: "image.fast", ids: ["art-fast", "art-both", "art-fast-2"] });
  await shot("images-tiers-drawer");
});

test("Text models: a row per model with starred first; a row opens to its copies, and a copy's Settings saves Temperature as yours", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/text-models-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const inView = () => page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(".page-body")!;
    const past = [...document.querySelectorAll<HTMLElement>(".ldetail *, .drawer *")].filter((el) => el.offsetParent && el.getBoundingClientRect().right > innerWidth + 1);
    return { wide: body.scrollWidth > body.clientWidth + 1, past: past.map((el) => `${el.tagName}.${el.className}`) };
  });
  await page.goto(`/#/u/${userId}/models/text`);
  await expect(page.getByRole("heading", { level: 1, name: "Text models" })).toBeVisible();
  const facts = page.locator(".head .cap");
  await expect(facts).toHaveText(/^\d+ models · \d+ copies on 4 endpoints · 0 starred$/);
  const rows = page.locator("li.lrow");
  const row = (name: string) => rows.filter({ has: page.getByRole("button", { name: new RegExp(`^(Un)?[Ss]tar ${name}$`) }) });
  const local = row("local-model");
  await expect(local.locator(".meta")).toHaveText("local · 1 copy · gpu");
  await noHorizontalScroll(page);
  expect(await inView()).toEqual({ wide: false, past: [] });

  // A star puts the model first; Starred shows only it.
  await local.getByRole("button", { name: "Star local-model" }).click();
  await expect(facts).toContainText("· 1 starred");
  await expect(rows.first().getByRole("button", { name: "Unstar local-model" })).toHaveAttribute("aria-pressed", "true");
  if (phone(page)) {
    for (const target of [rows.first().getByRole("button", { name: "Unstar local-model" }), rows.first().locator(".lrow-main"), page.getByRole("button", { name: "Starred", exact: true })]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  }
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await page.getByLabel("Search models").fill("no such model");
  await expect(page.getByText("No models match.")).toBeVisible();
  await page.getByLabel("Search models").fill("");
  await shot("list");

  // The row opens in place to its copy, with Settings in the copy's line.
  await local.locator(".lrow-main").click();
  await expect(local.locator(".lrow-main")).toHaveAttribute("aria-expanded", "true");
  const detail = local.locator(".ldetail");
  await expect(detail.locator("tr[data-offering]")).toHaveCount(1);
  await expect(detail.locator(".model-name")).toHaveText("local-model");
  await expect(detail.locator(".model-endpoint")).toHaveText(" · gpu");
  await expect(detail.locator(".copy-name")).toContainText("local");
  await noHorizontalScroll(page);
  expect(await inView()).toEqual({ wide: false, past: [] });
  await shot("detail");

  // Settings: Sampling only on a plain endpoint, with its Context window; Temperature saved is yours.
  const settings = detail.getByRole("button", { name: "Settings for local-model on gpu" });
  await settings.click();
  const drawer = page.getByRole("complementary", { name: "Settings for local-model" });
  await expect(drawer.getByRole("group", { name: "Settings" })).toHaveCount(0);
  await expect(drawer.getByLabel("Context window")).toBeVisible();
  // An empty field shows what applies instead: the window planned by, and the longest reply it allows.
  await expect(drawer.getByLabel("Context window")).toHaveAttribute("placeholder", /^[\d,]+$/);
  await expect(drawer.getByLabel("Maximum reply length")).toHaveAttribute("placeholder", /^[\d,]+$/);
  const temperature = drawer.getByLabel("Temperature", { exact: true });
  await temperature.fill("0.4");
  const put = () => page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/settings"));
  let saved = put();
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(drawer).toHaveCount(0);
  await expect(page.locator(".toast")).toContainText("Saved.");
  await settings.click();
  await expect(temperature).toHaveValue("0.4");
  await expect(drawer.locator(".srow").filter({ has: page.getByLabel("Temperature", { exact: true }) })).toContainText("yours");
  await noHorizontalScroll(page);
  expect(await inView()).toEqual({ wide: false, past: [] });
  await shot("settings");
  // Reset takes it back to the endpoint's defaults.
  await drawer.getByRole("button", { name: "Reset" }).click();
  await expect(temperature).toHaveValue("");
  saved = put();
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(drawer).toHaveCount(0);

  // A speaking model's Settings is its voice drawer.
  const kokoro = row("kokoro");
  await kokoro.locator(".lrow-main").click();
  await kokoro.locator(".ldetail").getByRole("button", { name: "Settings for kokoro on speech" }).click();
  const voice = page.getByRole("complementary", { name: "kokoro settings" });
  await expect(voice).toBeVisible();
  await voice.getByRole("button", { name: "Close" }).click();
  await expect(voice).toHaveCount(0);

  await local.getByRole("button", { name: "Unstar local-model" }).click();
  await expect(facts).toContainText("· 0 starred");
});

/**
 * The e2e has no model host: a made-up one, "box", joins the Models page's answer, and its host-backed calls are
 * answered here. Returns what was posted to start a download.
 */
/** Opens an Image models group, which starts collapsed unless it holds a starred model. */
async function openGroup(page: Page, name: string) {
  const b = page.getByRole("region", { name, exact: true }).locator(".arch-head button");
  if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
}

async function fakeHost(page: Page, downloads: Record<string, unknown>[], models: Record<string, unknown>[] = []) {
  const GB = 2 ** 30;
  const started: unknown[] = [];
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models });
    real.hosts.push({ endpointId: "ep-box", status: {
      name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: downloads.filter((d) => d.state === "downloading").length },
      modelsFolder: { path: "/srv/models", free: 96 * GB },
    } });
    await route.fulfill(json(real));
  });
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/downloads(\/[^/?]+)?(\?[^/]*)?$/, async (route) => {
    const method = route.request().method();
    const id = /downloads\/([^/]+)$/.exec(route.request().url())?.[1];
    if (method === "GET") {
      const finished = downloads.filter((d) => !["queued", "downloading", "uploading", "verifying"].includes(String(d.state)));
      return route.fulfill(json({ downloads: new URL(route.request().url()).searchParams.has("preview") ? [...downloads.filter((d) => !finished.includes(d)), ...finished.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, 20)] : downloads, finishedTotal: finished.length }));
    }
    if (method === "POST") { started.push(route.request().postDataJSON()); return route.fulfill(json({ downloads: [] })); }
    // DELETE cancels a running one, or clears a finished one from the list.
    const at = downloads.findIndex((d) => d.id === id);
    if (downloads[at]!.state === "downloading") downloads[at] = { ...downloads[at], state: "cancelled" };
    else downloads.splice(at, 1);
    return route.fulfill(json({}));
  });
  await page.route(/\/api\/u\/[^/]+\/models\/downloads\/history\?/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const q = (query.get("q") ?? "").toLowerCase();
    const entries = downloads.filter((d) => !["queued", "downloading", "verifying"].includes(String(d.state)))
      .filter((d) => Object.values(d).join(" ").toLowerCase().includes(q)).map((download) => ({ endpointId: "ep-box", download }));
    const offset = Number(query.get("offset") ?? 0), limit = Number(query.get("limit") ?? 20);
    return route.fulfill(json({ total: entries.length, entries: entries.slice(offset, offset + limit) }));
  });
  // Text starters: one here, one too big for its GPUs, a model's two sizes, and a voice.
  const textStarters = [
    { id: "big-27b", model: "m/big", name: "Big 27B", kind: "chat", server: "llamacpp", vision: true, repo: "a/big-GGUF", size: 17 * GB, needs: 22 * GB, state: "available", fits: "gpu" },
    { id: "huge", model: "m/huge", name: "Huge Flash", kind: "chat", server: "llamacpp", vision: false, repo: "a/huge-GGUF", size: 80 * GB, needs: 168 * GB, state: "available", fits: "too_big" },
    { id: "small-9b", model: "m/s9", name: "Small 9B", variantOf: "Small", variant: "9B", kind: "chat", server: "llamacpp", vision: true, repo: "a/s9-GGUF", size: 6.6 * GB, needs: 8 * GB, state: "here", fits: "gpu" },
    { id: "small-4b", model: "m/s4", name: "Small 4B", variantOf: "Small", variant: "4B", kind: "chat", server: "llamacpp", vision: true, repo: "a/s4-GGUF", size: 3.4 * GB, needs: 6.5 * GB, state: "available", fits: "gpu" },
    { id: "embed", model: "m/e", name: "Embed 0.6B", kind: "embedding", server: "llamacpp", vision: false, repo: "a/e-GGUF", size: 0.6 * GB, needs: 1 * GB, state: "here", fits: "gpu" },
    { id: "voice", model: "m/v", name: "Voice 82M", kind: "speak", server: "speech", vision: false, repo: "a/v", size: 0.4 * GB, needs: 1 * GB, state: "available", fits: "gpu" },
  ];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/text-starters(\/[^/]+\/download)?$/, (route) => {
    const id = /text-starters\/([^/]+)\/download$/.exec(route.request().url())?.[1];
    if (id) {
      started.push({ starter: id });
      Object.assign(textStarters.find((s) => s.id === id)!, { state: "downloading" });
      return route.fulfill(json({ downloads: [] }));
    }
    return route.fulfill(json({ starters: textStarters }));
  });
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/hub\/files\?/, (route) => {
    const repo = new URL(route.request().url()).searchParams.get("repo");
    return route.fulfill(json({
      source: "huggingface", repo, revision: "abc", gated: false, card: null, free: 96 * GB,
      files: [
        { path: "m-Q4_K_M.gguf", size: 4.7 * GB, sha256: null, allowed: true, reason: null, present: false, fits: true },
        { path: "m-Q8_0.gguf", size: 8.5 * GB, sha256: null, allowed: true, reason: null, present: true, fits: true },
        // A GGUF repository's vision projector.
        ...(repo?.endsWith("-GGUF") ? [{ path: "mmproj-F16.gguf", size: 0.9 * GB, sha256: null, allowed: true, reason: null, present: false, fits: true }] : []),
      ],
    }));
  });
  return started;
}

test("Downloads History: the queue shows progress with Cancel and how each ended, Accounts keeps a token showing only its last four, and Download text model starts one", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/downloads-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const started = await fakeHost(page, [
    { id: "d1", source: "huggingface", repo: "a/m-GGUF", url: null, path: "lyrica/huggingface/a/m-GGUF/m-Q4_K_M.gguf", size: 4.7 * GB, received: 1.2 * GB,
      state: "downloading", verified: null, error: null, startedAt: new Date().toISOString() },
    { id: "d2", source: "url", repo: null, url: null, path: "lyrica/url/example.org/vae.safetensors", size: 0.3 * GB, received: 0.3 * GB,
      state: "done", verified: false, error: null, startedAt: "2026-10-01T10:00:00Z" },
  ]);
  await page.goto(`/#/u/${userId}/models/downloads`);
  await expect(page.getByRole("heading", { level: 1, name: "Downloads" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("1 running · 1 finished");
  await expect(page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: /^Downloads/ }).locator(".count")).toHaveText("1");

  // In progress: the file, where from and to, a progress bar and Cancel.
  const running = page.locator("li.dl[data-download=d1]");
  await expect(running).toContainText("m-Q4_K_M.gguf");
  await expect(running).toContainText("from Hugging Face to box");
  const bar = running.getByRole("progressbar", { name: "m-Q4_K_M.gguf" });
  await expect(bar).toHaveAttribute("aria-valuenow", "25");
  await expect(bar).toHaveAttribute("aria-valuemax", "100");
  await expect(running).toContainText("Downloading · 1.2 GB of 4.7 GB");
  // Finished: unverified, with why, then its size and Ready.
  const done = page.locator("li.dl[data-download=d2]");
  await expect(done).toContainText("from example.org to box");
  await expect(done.locator(".dl-end")).toHaveText("Unverified no checksum given · 0.3 GB · Ready");
  await expect(page.locator("[aria-live=polite]").first()).toBeAttached();
  await noHorizontalScroll(page);
  // The row stacks full width: the file name stays on one line and the bar isn't squeezed into a narrow column.
  const row = (await running.boundingBox())!, name = (await running.locator(".dl-top b").boundingBox())!;
  expect((await running.locator(".dl-top").boundingBox())!.width).toBeGreaterThan(row.width - 40);
  expect(name.height).toBeLessThan(30);
  expect((await bar.boundingBox())!.width).toBeGreaterThan(Math.min(300, row.width - 40));
  expect((await done.locator(".dl-end").boundingBox())!.width).toBeGreaterThan(row.width - 40);
  if (phone(page)) for (const b of [running.getByRole("button", { name: "Cancel m-Q4_K_M.gguf" }), page.getByRole("button", { name: "Add a Hugging Face token" })]) {
    expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await shot("queue");

  // Cancel: the queue says Cancelled, with no note after it.
  await running.getByRole("button", { name: "Cancel m-Q4_K_M.gguf" }).click();
  await expect(running.locator(".dl-end")).toHaveText("Cancelled");
  await expect(page.locator(".head .cap")).toHaveText("Nothing running · 2 finished");
  // Both finished entries fit the 20-entry History preview, newest first: the cancelled one, then the done one.
  await expect(page.locator("section[aria-label=History] li.dl")).toHaveCount(2);
  await expect(page.locator("section[aria-label=History] li.dl").first()).toHaveAttribute("data-download", "d1");
  // Nothing more to open, so no Show all; the history page still holds both.
  await expect(page.getByRole("link", { name: "Show all", exact: true })).toHaveCount(0);
  await shot("history-2");
  await page.goto(`/#/u/${userId}/models/downloads/history`);
  await expect(page.getByRole("heading", { level: 1, name: "Download history" })).toBeVisible();
  await expect(page.locator("li.dl")).toHaveCount(2);
  await page.getByLabel("Search", { exact: true }).fill("vae.safetensors");
  await expect(page.locator("li.dl")).toHaveCount(1);
  await expect(page.locator("li.dl")).toContainText("vae.safetensors");
  await page.locator(".head").getByRole("link", { name: "Downloads", exact: true }).click();
  await page.getByRole("button", { name: "Clear finished" }).click();
  await expect(page.getByText("No downloads yet.")).toBeVisible();

  // Accounts: a token is a password field, and afterwards only its last four show.
  await expect(page.locator("li.acct[data-hub=civitai]")).toContainText("No token");
  await expect(page.locator("li.acct[data-hub=civitai]").getByRole("button", { name: "Add a Civitai token" })).toBeVisible();
  const hf = page.locator("li.acct[data-hub=huggingface]");
  await expect(hf).toContainText("No token");
  await hf.getByRole("button", { name: "Add a Hugging Face token" }).click();
  const field = hf.getByLabel("Access token");
  await expect(field).toHaveAttribute("type", "password");
  await field.fill("hf_madeUpToken1234abcd");
  await expect(hf.getByRole("group", { name: "Who can use it" })).toBeVisible();
  await shot("accounts");
  await hf.getByRole("button", { name: "Save" }).click();
  await expect(hf).toContainText("Token saved · ••••abcd · only you");
  await expect(page.getByText("hf_madeUpToken1234abcd")).toHaveCount(0);
  expect(await page.content()).not.toContain("madeUpToken");
  if (phone(page)) expect((await hf.getByRole("button", { name: "Remove the Hugging Face token" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await hf.getByRole("button", { name: "Remove the Hugging Face token" }).click();
  await expect(hf).toContainText("No token");

  // Download model on Text models leads to Download text model, and Cancel back to it.
  await page.goto(`/#/u/${userId}/models/text`);
  await page.getByRole("button", { name: "Download model" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/downloads/text$`));
  await expect(page.getByRole("heading", { level: 1, name: "Download text model" })).toBeVisible();
  await expect(page.getByLabel("Download to")).toHaveValue("ep-box");
  await expect(page.getByLabel("Download to")).toHaveAttribute("title", "/srv/models");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/text$`));
  await page.getByRole("button", { name: "Download model" }).click();

  // Starters come first: a group per kind, collapsed until opened, with what each needs and why one can't be picked.
  await expect(page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Starters" })).toHaveAttribute("aria-pressed", "true");
  const starterList = page.getByRole("radiogroup", { name: "Starters" });
  await expect(starterList.locator("summary")).toHaveText([/^Chat\s*4 starters · 1 existing$/, /^Memory\s*1 starter · 1 existing$/, /^Voice\s*1 starter$/]);
  await expect(starterList.getByRole("radio")).toHaveCount(0);
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "No starter chosen." })).toHaveText("No starter chosen.");
  await starterList.locator("summary").first().click();
  const chat = starterList.locator(".starter");
  await expect(chat).toHaveCount(3);
  await expect(chat.nth(0)).toContainText("chat · vision · llama.cpp · 17.0 GB to download · needs 22.0 GB of GPU memory");
  await expect(chat.nth(1).locator(".pill")).toHaveText("too big for these GPUs");
  await expect(chat.nth(1).getByRole("radio")).toBeDisabled();
  // A model's sizes are one row; picked, it offers a Variant switch with the one already here disabled.
  await expect(chat.nth(2)).toContainText("2 sizes");
  await expect(chat.nth(2).locator(".pill")).toHaveText("existing");
  await chat.nth(2).getByRole("radio").check();
  const variant = chat.nth(2).getByRole("group", { name: "Variant" });
  await expect(variant.getByRole("button", { name: "9B" })).toBeDisabled();
  await expect(variant.getByRole("button", { name: "4B" })).toHaveAttribute("aria-pressed", "true");
  // Not currently installed leaves out what is here.
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: /Not currently installed/ }).click();
  await expect(page.getByRole("group", { name: "Show" }).getByRole("button", { name: /Not currently installed/ })).toHaveText("Not currently installed 4");
  await expect(starterList.locator("summary")).toHaveText([/^Chat/, /^Voice/]);
  await expect(page.locator(".dl-foot .dl-picked")).toContainText("Small 4B3.4 GB to download");
  await noHorizontalScroll(page);
  await shot("starters");
  // Download starts it and stays, so another can be queued; the starter shows it is on its way.
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByText("Downloading Small 4B to box. Progress in Downloads.")).toBeVisible();
  await shot("starter-queued");
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/downloads/text$`));
  await expect(page.locator(".dl-foot .dl-picked")).toHaveText("No starter picked");
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: "All", exact: false }).first().click();
  await expect(starterList.locator(".starter").nth(2).locator(".pill")).toHaveText("existing");
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Hugging Face" }).click();
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Repository not looked up yet." })).toHaveText("Repository not looked up yet.");
  await page.getByLabel("Repository").fill("not a repository");
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not a repository. Takes owner/name or the page's link." })).toHaveText("Not a repository. Takes owner/name or the page's link.");
  await page.getByLabel("Repository").fill("https://huggingface.co/a/m-GGUF/tree/main");
  await page.getByRole("button", { name: "Look up" }).click();
  const files = page.getByRole("group", { name: "Files to download" });
  await expect(files.getByRole("checkbox")).toHaveCount(3);
  await expect(files.locator(".choice").nth(2)).toContainText("Vision");
  await expect(files.locator(".choice").nth(1)).toContainText("already on this host");
  await expect(files.getByRole("checkbox").nth(1)).toBeDisabled();
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "No file chosen." })).toHaveText("No file chosen.");
  // Ticking a model ticks its vision projector; unticking the last model unticks it again.
  await files.getByRole("checkbox").first().check();
  await expect(files.getByRole("checkbox").nth(2)).toBeChecked();
  await files.getByRole("checkbox").first().uncheck();
  await expect(files.getByRole("checkbox").nth(2)).not.toBeChecked();
  await files.getByRole("checkbox").first().check();
  await noHorizontalScroll(page);
  await shot("text");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByText("Downloading a/m-GGUF to box. Progress in Downloads.")).toBeVisible();
  await expect(files.getByRole("checkbox").first()).not.toBeChecked();
  expect(started).toEqual([{ starter: "small-4b" }, { source: "huggingface", repo: "a/m-GGUF", files: ["m-Q4_K_M.gguf", "mmproj-F16.gguf"] }]);
  // The same .bin companion can be queued over HTTPS only.
  await page.goto(`/#/u/${userId}/models/downloads/text`);
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Link" }).click();
  const link = page.getByLabel("Link to the file");
  const download = page.getByRole("button", { name: "Download", exact: true });
  const before = started.length;
  await link.fill("http://example.org/m.bin");
  await download.click();
  await expect(page.locator(".dl-form").getByRole("alert")).toBeVisible();
  expect(started).toHaveLength(before);
  await link.fill("https://example.org/m.bin");
  await download.click();
  await expect.poll(() => started.slice(before)).toEqual([{ source: "url", url: "https://example.org/m.bin" }]);
});

test("Downloads ETA: a running download shows an estimate from its observed speed, labelled as one, and it shortens as progress arrives", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const downloads = [{ id: "eta-1", source: "huggingface", repo: "a/m-GGUF", url: null, path: "lyrica/huggingface/a/m-GGUF/m-Q4_K_M.gguf", size: 47 * GB, received: GB,
    state: "downloading", verified: null, error: null, startedAt: new Date().toISOString() }];
  await fakeHost(page, downloads);
  await page.goto(`/#/u/${userId}/models/downloads`);
  const running = page.locator("li.dl[data-download=eta-1]");
  await expect(running).toContainText("Downloading · 1.0 GB of 47.0 GB");
  // One look gives no speed or estimate.
  await expect(running).not.toContainText("left");
  // The next read observes progress: the estimate appears, labelled as an estimate with its explanation in the tooltip.
  downloads[0]!.received = GB + 100 * 2 ** 20;
  const eta = running.locator('.meta span[title^="Estimated"]');
  await expect(eta).toContainText(/^about \d+ min left$/);
  await expect(eta).toHaveAttribute("title", "Estimated from the current speed; it updates as the download progresses.");
  const first = await eta.textContent();
  // More bytes arrive at a higher rate: the estimate updates and shortens.
  downloads[0]!.received = 12 * GB;
  await expect(eta).not.toHaveText(first!);
  await expect(eta).toContainText(/^about \d+ s left$/);
  await expect(running).toContainText("Downloading · 12.0 GB of 47.0 GB");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/downloads-eta-${page.viewportSize()!.width}-light.png`, fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(100);
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/downloads-eta-${page.viewportSize()!.width}-dark.png`, fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
  }
});

test("Downloads History previews the 20 newest finished entries, newest first, and Show all reaches the older ones", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/downloads-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  // One running and 25 finished: old-00 is the newest finished, old-24 the oldest, so the preview keeps old-00 to old-19.
  const downloads: Record<string, unknown>[] = [
    { id: "run-01", source: "url", repo: null, url: null, path: "lyrica/url/example.org/mixtral-8x7b-Q4_K_M.gguf", size: 4 * GB, received: GB,
      state: "downloading", verified: null, error: null, startedAt: "2026-12-01T09:00:00Z" },
    ...Array.from({ length: 25 }, (_, i) => ({ id: `old-${String(i).padStart(2, "0")}`, source: "url", repo: null, url: null,
      path: `lyrica/url/example.org/model-${String(25 - i).padStart(2, "0")}.gguf`, size: GB, received: GB,
      state: i % 4 === 3 ? "failed" : "done", verified: true, error: i % 4 === 3 ? "The checksum did not match." : null,
      startedAt: `2026-11-${String(25 - i).padStart(2, "0")}T08:00:00Z` })),
  ];
  await fakeHost(page, downloads);
  await page.goto(`/#/u/${userId}/models/downloads`);
  await expect(page.locator(".head .cap")).toHaveText("1 running · 25 finished");
  // The preview holds the 20 newest finished, newest first; the 5 oldest wait on the history page.
  const history = page.locator("section[aria-label=History]");
  await expect(history.locator("li.dl")).toHaveCount(20);
  await expect(history.locator("li.dl").first()).toHaveAttribute("data-download", "old-00");
  await expect(history.locator("li.dl").nth(19)).toHaveAttribute("data-download", "old-19");
  await expect(history.locator("li.dl[data-download=old-20]")).toHaveCount(0);
  await noHorizontalScroll(page);
  await shot("history-20");
  // Show all opens the history page, which holds every finished entry: page 2 carries the oldest five.
  await page.getByRole("link", { name: "Show all", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Download history" })).toBeVisible();
  const pager = page.locator("main").getByRole("navigation", { name: "Pages", exact: true });
  await expect(pager).toContainText("Page 1 of 2");
  await expect(page.locator("li.dl[data-download=old-24]")).toHaveCount(0);
  await pager.getByRole("button", { name: "Page 2" }).click();
  await expect(page.locator("li.dl")).toHaveCount(5);
  await expect(page.locator("li.dl[data-download=old-20]")).toBeVisible();
  await expect(page.locator("li.dl[data-download=old-24]")).toBeVisible();
  await noHorizontalScroll(page);
});

test("Upload sends a model file from this computer in pieces, and Downloads shows it, or Paused when no tab sends it", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/upload-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const downloads: Record<string, unknown>[] = [
    { id: "00000000-0000-4000-8000-0000000000aa", source: "upload", repo: null, url: null, path: "lyrica/upload/old-lora.safetensors", size: 2 * GB, received: 0.5 * GB,
      state: "uploading", verified: null, error: null, startedAt: "2026-11-01T10:00:00Z" },
  ];
  await fakeHost(page, downloads);
  const pieces: { offset: string; bytes: number }[] = [];
  const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
  let listed: Promise<unknown> = Promise.resolve();
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/uploads(\/[^/?]+)?(\?.*)?$/, async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const { name, size } = req.postDataJSON() as { name: string; size: number };
      // The same name and size while it waits carries that upload on, as the host does.
      const going = downloads.find((x) => x.path === `lyrica/upload/${name}` && x.size === size && x.state === "uploading");
      if (going) return route.fulfill(json(going));
      const d = { id: "00000000-0000-4000-8000-0000000000bb", source: "upload", repo: null, url: null, path: `lyrica/upload/${name}`, size, received: 0,
        state: "uploading", verified: null, error: null, startedAt: new Date().toISOString() };
      downloads.unshift(d);
      listed = page.waitForResponse((r) => /\/hosts\/ep-box\/downloads(\?|$)/.test(r.url()) && r.request().method() === "GET");
      return route.fulfill(json(d, 201));
    }
    // The piece lands only after Downloads has listed the upload as still uploading: the page must read the
    // list again when this tab stops sending, not keep that answer and show Paused.
    await listed;
    const d = downloads.find((x) => x.id === new URL(req.url()).pathname.split("/").pop())!;
    const bytes = req.postDataBuffer()?.length ?? 0;
    pieces.push({ offset: new URL(req.url()).searchParams.get("offset")!, bytes });
    Object.assign(d, { received: Number(d.received) + bytes, state: Number(d.received) + bytes === d.size ? "done" : "uploading", verified: false });
    return route.fulfill(json(d));
  });

  await page.goto(`/#/u/${userId}/models/downloads/text`);
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Upload" }).click();
  await page.getByRole("button", { name: "Upload", exact: true }).last().click();
  await expect(page.getByRole("alert").filter({ hasText: "No file chosen." })).toHaveText("No file chosen.");
  const file = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(5000)]);
  await page.locator("input[type=file]").setInputFiles([{ name: "mine-Q4_K_M.gguf", mimeType: "application/octet-stream", buffer: file }]);
  await expect(page.locator(".choice.plain")).toContainText("mine-Q4_K_M.gguf");
  if (phone(page)) expect((await page.getByRole("button", { name: "Choose files…" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noHorizontalScroll(page);
  await shot("text");
  await page.getByRole("button", { name: "Upload", exact: true }).last().click();
  await expect(page.getByText("Uploading mine-Q4_K_M.gguf to box. Progress in Downloads.")).toBeVisible();
  // The page stays; Downloads lists the upload while this tab sends it.
  await page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: /^Downloads/ }).click();
  await expect.poll(() => pieces).toEqual([{ offset: "0", bytes: file.length }]);

  // The one this tab sent finished; the older one no tab is sending is Paused, with how to carry on.
  const mine = page.locator("li.dl[data-download='00000000-0000-4000-8000-0000000000bb']");
  await expect(mine).toContainText("from your computer to box");
  await expect(mine.locator(".dl-end")).toContainText("Uploaded");
  const old = page.locator("li.dl[data-download='00000000-0000-4000-8000-0000000000aa']");
  await expect(old).toContainText("Paused · 0.5 GB of 2.0 GB");
  await expect(old.getByRole("button", { name: "Resume old-lora.safetensors" })).toHaveAttribute("title", "Resumes with the same file.");
  await expect(mine.getByRole("button", { name: /^Resume/ })).toHaveCount(0);
  if (phone(page)) expect((await old.getByRole("button", { name: "Resume old-lora.safetensors" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noHorizontalScroll(page);
  await shot("queue");

  // Resume… asks for the file again: another one is refused in words, the same one carries on from what arrived.
  Object.assign(downloads.find((x) => String(x.id).endsWith("aa"))!, { size: 6000, received: 2000 });
  await page.reload();
  await old.locator("input[type=file]").setInputFiles([{ name: "other.safetensors", mimeType: "application/octet-stream", buffer: Buffer.alloc(6000) }]);
  await expect(page.getByRole("alert").filter({ hasText: "Not old-lora.safetensors" })).toHaveText("Not old-lora.safetensors (1 MB). Resumes with the same file.");
  await old.locator("input[type=file]").setInputFiles([{ name: "old-lora.safetensors", mimeType: "application/octet-stream", buffer: Buffer.alloc(6000) }]);
  await expect.poll(() => pieces.at(-1)).toEqual({ offset: "2000", bytes: 4000 });
  await expect(old.getByRole("button", { name: /^Resume/ })).toHaveCount(0);

  // The image page has Upload too, before Workflow.
  await page.goto(`/#/u/${userId}/models/images/download`);
  const sources = page.getByRole("group", { name: "Source" }).getByRole("button");
  await expect(sources).toHaveText(["Starter recipes", "Hugging Face", "Civitai", "Link", "Scan folder", "Upload", "Workflow"]);
  await sources.getByText("Upload", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Choose files…" })).toBeVisible();
  await noHorizontalScroll(page);
  await shot("image");
});

/** The made-up host's image library: one recipe, one proposal missing its VAE, and the parts; what the page asks of it is kept. */
async function fakeImages(page: Page) {
  const GB = 2 ** 30;
  const asked: { path: string; body: unknown }[] = [];
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const Z = "lyrica/huggingface/Comfy-Org/z_image_turbo/split_files";
  const zi = "00000000-0000-4000-8000-000000000001", qi = "00000000-0000-4000-8000-000000000002";
  const part = (file: string, role: string, arch: string, size: number, more: Record<string, unknown> = {}) =>
    ({ file, size: size * GB, format: "safetensors", role, slot: null, arch, precision: "bf16", downloaded: file.startsWith("lyrica/"), usedBy: [], vram: null, ...more });
  const parts = [
    part(`${Z}/diffusion_models/z_image_turbo_bf16.safetensors`, "diffusion", "z-image", 12.3, { usedBy: [zi] }),
    part(`${Z}/text_encoders/qwen_3_4b.safetensors`, "text_encoder", "z-image", 8, { slot: "qwen3", usedBy: [zi] }),
    part(`${Z}/vae/ae.safetensors`, "vae", "z-image", 0.3, { usedBy: [zi] }),
    part("comfy/vae/ae_fp32.safetensors", "vae", "z-image", 0.3, { precision: "fp32" }),
    part("comfy/loras/pixel-art.safetensors", "lora", "z-image", 0.2),
    part("comfy/diffusion_models/qwen_image_fp8.safetensors", "diffusion", "qwen-image", 20.4, { precision: "fp8", usedBy: [qi] }),
  ];
  const recipes = [
    { id: zi, name: "Z-Image Turbo", useFor: "both", state: "confirmed", ready: true, arch: "z-image", template: "z-image", does: ["create"], loras: [], takesLoras: ["comfy/loras/pixel-art.safetensors"], base: null, starter: "z-image-turbo",
      parts: [{ role: "diffusion", slot: null, file: parts[0]!.file, added: false }, { role: "text_encoder", slot: "qwen3", file: parts[1]!.file, added: false }, { role: "vae", slot: null, file: parts[2]!.file, added: false }],
      defaults: { steps: 8, cfg: 1, width: 1024, height: 1024 } },
    { id: qi, name: "Qwen-Image", useFor: "both", takesLoras: [], state: "proposed", ready: false, arch: "qwen-image", template: "qwen-image", does: ["create"], loras: [], base: null, starter: null, defaults: { steps: 30, cfg: 4 },
      parts: [{ role: "diffusion", slot: null, file: parts[5]!.file, added: false },
        { role: "vae", slot: null, file: null, added: false, missing: { source: "huggingface", repo: "Comfy-Org/Qwen-Image_ComfyUI", path: "split_files/vae/qwen_image_vae.safetensors", size: 0.25 * GB } }] },
  ];
  // `hold()` keeps the next reads of the library waiting until its release, as a slow host would.
  let gate: Promise<void> | undefined;
  const read = { count: 0 };
  const hold = () => { let release!: () => void; gate = new Promise((r) => { release = () => { gate = undefined; r(); }; }); return release; };
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/images$/, async (route) => {
    if (gate) await gate;
    const byRole: Record<string, unknown[]> = {};
    for (const p of parts) (byRole[p.role as string] ??= []).push(p);
    await route.fulfill(json({ recipes, parts: byRole }));
    read.count++;
  });
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/(recipes\/[^/]+|manage)$/, (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^.*\/ep-box\//, "");
    const body = route.request().postDataJSON() as { do?: string; name?: string; change?: { op?: string; useFor?: string; defaults?: { steps?: number }; file?: string; strength?: number } };
    asked.push({ path, body });
    if (body.do === "change" && body.change?.op === "useFor") recipes.find((r) => path === `recipes/${r.id}`)!.useFor = body.change.useFor!;
    if (body.do === "change" && body.change?.op === "defaults") {
      const d = recipes.find((r) => path === `recipes/${r.id}`)!.defaults as Record<string, unknown>;
      for (const [k, v] of Object.entries(body.change.defaults!)) if (v === null) delete d[k]; else d[k] = v;
    }
    const own = recipes.find((r) => path === `recipes/${r.id}`) as { loras: { file: string; strength: number }[] } | undefined;
    if (own && body.do === "change" && (body.change?.op === "addLora" || body.change?.op === "setLora")) {
      own.loras = [...own.loras.filter((l) => l.file !== body.change!.file), { file: body.change.file!, strength: body.change.strength! }];
    }
    return route.fulfill(json(body.do === "copy" ? { ...recipes[0], id: "00000000-0000-4000-8000-000000000003", name: body.name } : body.do === "delete" ? { deleted: [], kept: [] } : { models: 0, parts: 6, proposals: 1 }));
  });
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-z\/delete-copy$/, (route) => route.fulfill(json({ usedIn: [] })));
  // Starter recipes: Z-Image Turbo's parts are all here; FLUX.1 schnell's model isn't.
  const sp = (path: string, size: number, present: boolean) => ({ role: "diffusion", source: "huggingface", repo: "Comfy-Org/x", path, sha256: "00", size: size * GB, present });
  const starters = [
    { id: "z-image-turbo", name: "Z-Image Turbo", family: "Z-Image", does: ["create"], template: "z-image", parts: [sp("split_files/z_image_turbo_bf16.safetensors", 12.3, true)], loras: [], defaults: {} },
    { id: "flux-schnell", name: "FLUX.1 schnell", family: "FLUX", does: ["create"], template: "flux", parts: [sp("flux1-schnell.safetensors", 11.9, false), { ...sp("ae.safetensors", 0.3, true), role: "vae" }], loras: [], defaults: {} },
    // Two variants of one model fold into one row; one is too big for the host's free space.
    { id: "wan-t2v", name: "Wan 2.2 T2V 14B", family: "Wan 2.2", variantOf: "Wan 2.2 T2V 14B", variant: "Full size", does: ["video"], template: "wan22-t2v-14b", parts: [sp("wan_t2v_14b.safetensors", 120, false)], loras: [], defaults: {} },
    { id: "wan-t2v-q5", name: "Wan 2.2 T2V 14B Q5", family: "Wan 2.2", variantOf: "Wan 2.2 T2V 14B", variant: "Q5", does: ["video"], template: "wan22-t2v-14b", parts: [sp("wan_t2v_14b_q5.gguf", 9.8, false)], loras: [], defaults: {} },
  ];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/starters(\/[^/]+\/install)?$/, (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^.*\/ep-box\//, "");
    if (route.request().method() === "GET") return route.fulfill(json({ starters }));
    asked.push({ path, body: route.request().postDataJSON() });
    return route.fulfill(json({ recipe: { ...recipes[0], id: "00000000-0000-4000-8000-000000000004", name: "FLUX.1 schnell" }, downloads: [] }));
  });
  return { asked, zi, qi, hold, read, recipes, offering: { id: "off-z", modelId: `recipe/${zi}`, label: `box/recipe/${zi}`, manual: false, status: "listed", recipe: "Z-Image Turbo", image: true } };
}

test("Copy to host… shows where each of a model's files would come from on the other host, copies it, and the copy waits for its files", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string, l: Locator | Page = page) => { if (process.env.SCREENSHOTS) await l.screenshot({ path: `${process.env.SCREENSHOTS}/copy-to-host-${name}-${page.viewportSize()!.width}.png` }); };
  const images = await fakeImages(page);
  const host = (id: string, name: string, models: unknown[], free: number) => ({ id, name, models, free });
  const hosts = [host("ep-box", "box", [images.offering], 96 * GB), host("ep-studio", "studio", [], 40 * GB)];
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    for (const h of hosts) {
      real.endpoints.push({ ...local, id: h.id, name: h.name, api: "host", addresses: [`${h.name}.lan:7236`], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: h.models });
      real.hosts.push({ endpointId: h.id, status: { name: h.name, version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: h.free } } });
    }
    await route.fulfill(json(real));
  });
  const Z = "lyrica/huggingface/Comfy-Org/z_image_turbo/split_files";
  const copied: unknown[] = [];
  let made = false;
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-studio\/images$/, (route) => route.fulfill(json(made ? {
    recipes: [{ id: "00000000-0000-4000-8000-000000000009", name: "Z-Image Turbo", useFor: "both", takesLoras: [], state: "confirmed", ready: false, arch: "z-image", template: "z-image", does: ["create"], loras: [], base: null, starter: null, copiedFrom: images.zi,
      parts: [{ role: "diffusion", slot: null, file: `${Z}/diffusion_models/z_image_turbo_bf16.safetensors`, added: false }, { role: "text_encoder", slot: "qwen3", file: "lyrica/upload/qwen_3_4b.safetensors", added: false }, { role: "vae", slot: null, file: "mine/ae.safetensors", added: false }],
      defaults: { steps: 8, cfg: 1, width: 1024, height: 1024 } }],
    parts: { vae: [{ file: "mine/ae.safetensors", size: 0.3 * GB, format: "safetensors", role: "vae", slot: null, arch: "z-image", precision: "bf16", downloaded: false, usedBy: [], vram: null }] },
  } : { recipes: [], parts: {} })));
  const placed = [
    { file: `${Z}/diffusion_models/z_image_turbo_bf16.safetensors`, to: `${Z}/diffusion_models/z_image_turbo_bf16.safetensors`, how: "download", size: 12.3 * GB, origin: { source: "huggingface", repo: "Comfy-Org/z_image_turbo", path: "split_files/diffusion_models/z_image_turbo_bf16.safetensors" } },
    { file: `${Z}/text_encoders/qwen_3_4b.safetensors`, to: "lyrica/upload/qwen_3_4b.safetensors", how: "copy", size: 8 * GB, origin: null },
    { file: `${Z}/vae/ae.safetensors`, to: "mine/ae.safetensors", how: "here", size: 0.3 * GB, origin: null },
  ];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/recipes\/[^/]+$/, (route) => {
    const body = route.request().postDataJSON() as { do?: string; check?: boolean };
    if (body.do !== "copy-to") return route.fallback();
    copied.push(body);
    if (!body.check) made = true;
    return route.fulfill(json({ placed, missingNodes: null, existing: null, problems: [], copies: [] }));
  });

  await page.goto(`/#/u/${userId}/models/images`);
  await openGroup(page, "Z-Image");
  await page.getByRole("list", { name: "Z-Image models" }).getByRole("button", { name: /^Z-Image Turbo/ }).click();
  const block = page.getByRole("region", { name: "Z-Image Turbo on box" });
  const copy = block.getByRole("button", { name: "Copy to host…" });
  // At the foot with the other actions, on their baseline.
  const middle = async (l: Locator) => { const b = (await l.boundingBox())!; return b.y + b.height / 2; };
  expect(Math.abs((await middle(copy)) - (await middle(block.getByRole("button", { name: "Add part" }))))).toBeLessThanOrEqual(2);
  if (phone(page)) expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noHorizontalScroll(page);
  await shot("foot", block);
  await copy.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Copy Z-Image Turbo to studio?" })).toBeVisible();
  await expect(dialog).toContainText("The model, its workflow, LoRAs and settings go to studio. It is ready there once its files arrive.");
  await expect(dialog).toContainText("On studio already");
  await expect(dialog).toContainText("Downloads from Hugging Face");
  await expect(dialog).toContainText("Copies from box");
  await expect(dialog.getByRole("button", { name: "Copy (20.3 GB)" })).toBeEnabled();
  expect(copied).toEqual([{ do: "copy-to", host: "ep-studio", check: true }]);
  await noHorizontalScroll(page);
  await shot("dialog");
  await dialog.getByRole("button", { name: "Copy (20.3 GB)" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copying Z-Image Turbo to studio. Progress in Downloads." })).toBeVisible();
  expect(copied.at(-1)).toEqual({ do: "copy-to", host: "ep-studio" });
  // The copy is there at once, its files not yet.
  const there = page.getByRole("region", { name: "Z-Image Turbo on studio" });
  await expect(there.locator(".partrow").nth(0)).toContainText("Not on this host yet");
  await expect(there.locator(".partrow").nth(2)).toContainText("shared folder");
  // Copy to host… lists only the hosts that aren't this one.
  await expect(there.getByRole("button", { name: "Copy to host…" })).toBeVisible();
  await noHorizontalScroll(page);
  await shot("copied", there);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a host with several models folders lists them, says which drive isn't mounted, and changes them after asking", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/models-folders-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const T = 2 ** 40;
  let nixos = false, updater = true;
  const status = () => ({
    name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, update: { available: updater, state: "idle" },
    modelsFolder: { path: "/srv/models", free: T / 2 },
    modelsFolders: [
      { name: "Main", path: "/srv/models", free: T / 2, size: T },
      { name: "nvme2", path: "/mnt/nvme2/models", free: 1.5 * T, size: 2 * T },
      { name: "nvme3", path: "/mnt/nvme3/models", free: null, size: null, unmounted: true },
    ],
    ...(nixos ? { modelsFoldersSetBy: "nixos" } : {}),
  });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    await route.fulfill(json(real));
  });
  const asked: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/models-folder$/, async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill(json(status()));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  // The main folder, the others as +2, and free space over the mounted ones.
  await expect(card.locator(".host-facts")).toContainText("models folders/srv/models+2");
  await expect(card.locator(".host-facts")).toContainText("nvme3  /mnt/nvme3/models  not mounted·2.00 TB free");
  await expect(card.getByRole("note")).toHaveText("Models folder nvme3 not mounted at /mnt/nvme3/models. Mount the drive, then restart the host.");
  await shot("card");

  await card.getByRole("button", { name: "Edit" }).click();
  const drawer = page.getByRole("complementary", { name: "Edit box" });
  const folders = drawer.getByRole("group", { name: "Models folders" });
  await expect(folders.getByLabel("Path of Main")).toHaveValue("/srv/models");
  await expect(folders).toContainText("not mounted");
  await shot("drawer");
  await page.keyboard.press("Escape");
  await expect(card.getByRole("button", { name: "Edit" })).toBeFocused();
  await card.getByRole("button", { name: "Edit" }).click();
  await folders.getByRole("button", { name: "Remove nvme3" }).click();
  await folders.getByLabel("Name of nvme2").fill("fast");
  await folders.getByRole("button", { name: "Add folder" }).click();
  await expect(folders.getByRole("note")).toHaveText("Each path starts with /.");
  await folders.getByLabel("Path of new folder").fill("/mnt/nvme4/models");
  await expect(folders.getByRole("note")).toHaveText("Each extra folder needs a name.");
  await folders.getByLabel("Name of new folder").fill("fast");
  await expect(folders.getByRole("note")).toHaveText("Two folders are named fast.");
  await expect(drawer.getByRole("button", { name: "Save" })).toBeDisabled();
  await folders.getByLabel("Name of fast").last().fill("nvme4");
  await drawer.getByRole("button", { name: "Save" }).click();
  const ask = page.getByRole("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Change the models folders of box?");
  await expect(ask).toContainText("This will add nvme4, remove nvme3 and rename nvme2 to fast. Models stored only in removed folders disappear from lists. The host will pause once running jobs finish, then restart. No files will move.");
  await shot("dialog");
  await page.keyboard.press("Escape");
  await expect(drawer.getByRole("button", { name: "Save" })).toBeFocused();
  await drawer.getByRole("button", { name: "Save" }).click();
  await ask.getByRole("button", { name: "Change" }).click();
  await expect.poll(() => asked).toEqual([{ path: "/srv/models", extra: [{ name: "fast", path: "/mnt/nvme2/models" }, { name: "nvme4", path: "/mnt/nvme4/models" }] }]);

  // Download pages pick a folder, or the one with the most free space.
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/text-starters$/, (route) => route.fulfill(json({ starters: [] })));
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/downloads(\?.*)?$/, (route) => route.fulfill(json({ downloads: [] })));
  await page.goto(`/#/u/${userId}/models/downloads/text`);
  const folder = page.getByLabel("Folder");
  await expect(folder.locator("option")).toHaveText(["Most free space", "Main · 512.0 GB free", "nvme2 · 1.50 TB free"]);
  await folder.selectOption({ label: "nvme2 · 1.50 TB free" });
  await expect(page.locator(".error, .warn-text, [role=alert]")).toHaveCount(0);
  await shot("download");
  await expect(page.locator(".dl-foot button")).toHaveText(["Cancel", "Download"]);
  await noHorizontalScroll(page);

  // On NixOS the module sets them: Edit shows them read-only.
  nixos = true;
  await page.goto(`/#/u/${userId}/models/hosts`);
  await card.getByRole("button", { name: "Edit" }).click();
  await expect(folders.getByLabel("Path of nvme2")).toBeDisabled();
  await expect(folders.getByRole("button", { name: "Add folder" })).toHaveCount(0);
  await expect(folders).toContainText("Set by services.lyrica-host.modelsDir and extraModelsDirs on the host.");
  await noHorizontalScroll(page);

  // A host with no updater: read-only, with how to change them in view.
  nixos = false;
  updater = false;
  await page.keyboard.press("Escape");
  await page.reload();
  await card.getByRole("button", { name: "Edit" }).click();
  await expect(folders.getByLabel("Path of nvme2")).toBeDisabled();
  await expect(folders).toContainText("Set on the host with host/install.sh --models <folder> --models-extra <name>=<folder>.");
  await shot("drawer-locked");
});

test("a host card has one facts line and Pause, Edit and ⋯; Edit opens a drawer that moves the models folder after asking, and Pair again… is a page", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/models-folder-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  let update: Record<string, unknown> = { available: true, state: "idle" };
  const status = () => ({ name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, update });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [
      { id: "off-q", modelId: "qwen.gguf", label: "box/qwen.gguf", manual: false, status: "listed" },
      { id: "off-r", modelId: "recipe/28b4fe9a", label: "box/recipe/28b4fe9a", manual: false, status: "listed", recipe: "Z-Image Turbo", image: true },
    ] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    await route.fulfill(json(real));
  });
  const asked: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/models-folder$/, async (route) => {
    asked.push(route.request().postDataJSON());
    update = { available: true, state: "requested", models: "/mnt/big/models" };
    await route.fulfill(json(status()));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  await expect(card.locator(".host-facts")).toContainText("box.lan:7236·version0.9.0·models folder/srv/models·");
  await expect(card.locator(".host-top").getByRole("button")).toHaveText(["Pause", "Edit", ""]);
  await expect(card.locator(".host-facts").getByRole("button", { name: "Dashboard" })).toBeVisible();
  await shot("card");
  // Its model list names a recipe by its name, its ID in the tooltip.
  await card.getByRole("button", { name: "2 models" }).click();
  const models = card.getByRole("list", { name: "box models" }).locator(".model-name");
  await expect(models).toHaveText(["qwen", "Z-Image Turbo"]);
  await expect(models.nth(0)).toHaveAttribute("title", "qwen.gguf");
  await expect(models.nth(1)).toHaveAttribute("title", "recipe/28b4fe9a");
  await card.getByRole("button", { name: "2 models" }).click();
  await card.getByRole("button", { name: "Edit" }).click();
  const drawer = page.getByRole("complementary", { name: "Edit box" });
  await drawer.getByLabel("Models folder").fill("/mnt/big/models");
  await shot("change");
  await drawer.getByRole("button", { name: "Save" }).click();
  const ask = page.getByRole("dialog");
  await shot("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Change the models folders of box?");
  await expect(ask).toContainText("This will move the main folder to /mnt/big/models. Models stored only in removed folders disappear from lists.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(asked).toEqual([]);
  await drawer.getByRole("button", { name: "Save" }).click();
  await ask.getByRole("button", { name: "Change" }).click();
  await expect(card.locator(".status-word")).toHaveText("Changing folders");
  await shot("moving");
  expect(asked).toEqual([{ path: "/mnt/big/models" }]);
  await expect(drawer).toHaveCount(0);
  await card.getByRole("button", { name: "Edit" }).click();
  await expect(drawer.getByLabel("Models folder")).toBeDisabled();
  await drawer.getByRole("button", { name: "Close" }).click();
  await noHorizontalScroll(page);

  // A failed move says why.
  update = { available: true, state: "failed", models: "/etc", error: "a system folder" };
  await page.reload();
  await expect(card.getByRole("note")).toHaveText("Folder change failed: a folder is one of the system's folders.");
  await shot("failed");

  // Pair again… is a page of its own for that host: only the code, then the fingerprint.
  await card.getByRole("button", { name: "Actions for box" }).click();
  await page.getByRole("menuitem", { name: "Pair again…" }).click();
  await expect(page).toHaveURL(/\/models\/hosts\/add-host\?host=ep-box$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pair box again");
  await expect(page.getByLabel("Name", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Pairing code")).toBeVisible();
  await shot("pair-again");
  await noHorizontalScroll(page);
});

test("Remove on a host says it unpairs, and says so when the host couldn't unpair this server", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/remove-host-${name}-${page.viewportSize()!.width}.png` }); };
  await fakeHost(page, []);
  let removed = false;
  await page.route(/\/api\/u\/[^/]+\/endpoints\/ep-box$/, async (route) => {
    removed = route.request().method() === "DELETE";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, stillPaired: true }) });
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  await card.getByRole("button", { name: "Actions for box" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  const ask = page.getByRole("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Remove box?");
  await expect(ask).toContainText("this server unpairs from the host unless another user still uses it.");
  await shot("confirm");
  await ask.getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".toast")).toHaveText("Removed box, but this server is still paired. Revoke it on the host's dashboard.");
  expect(removed).toBe(true);
  await shot("toast");
  // It asks the person to act, so it stays until they close it.
  await page.waitForTimeout(4500);
  await expect(page.locator(".toast")).toBeVisible();
  await page.locator(".toast").getByRole("button", { name: "Dismiss" }).click();
  await expect(page.locator(".toast")).toHaveCount(0);
});



test("Update… is always in a host's ⋯: greyed out with why until it can run, then a dialog, then the updater's steps as its state", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/host-update-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  let update: Record<string, unknown> = { available: false, reason: "This host has no systemd: update it with git pull and install.sh.", state: "idle" };
  let release: Record<string, unknown> | undefined = { tag: "update/2026-11-06", commit: "bbbb" };
  const status = () => ({ name: "box", version: "update/2026-10-01-0-gaaaa", commit: "aaaa", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, update });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[]; release?: unknown };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    if (release) real.release = release; else delete real.release;
    await route.fulfill(json(real));
  });
  const asked: string[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/update$/, async (route) => {
    asked.push(route.request().method());
    update = { available: true, state: "draining", tag: "update/2026-11-06" };
    await route.fulfill(json(status()));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  const item = page.getByRole("menuitem", { name: "Update…" });
  const why = async (text: string, name?: string) => {
    await card.getByRole("button", { name: "Actions for box" }).click();
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(item).toHaveAttribute("title", text);
    await item.click({ force: true });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    if (name) await shot(name);
    await page.keyboard.press("Escape");
  };
  // A host with no updater says its own reason; no pill.
  await why("This host has no systemd: update it with git pull and install.sh.", "no-updater");
  await expect(card.locator(".pill", { hasText: "update available" })).toHaveCount(0);
  // Lyrica on no release, then the host already on Lyrica's.
  update = { available: true, state: "idle" };
  release = undefined;
  await page.reload();
  await why("This server isn't running a release from its updater. Update it first, in Administration → Updates.");
  // The latest merge.
  release = { commit: "c".repeat(40) };
  await page.reload();
  await card.getByRole("button", { name: "Actions for box" }).click();
  await item.click();
  const latest = page.getByRole("dialog");
  await expect(latest.getByRole("heading")).toHaveText("Update box to the latest merge? cccccccccccc");
  await expect(latest).toContainText("Not tagged as a release yet, so less tested.");
  await shot("latest-merge");
  await latest.getByRole("button", { name: "Cancel" }).click();
  update = { available: true, state: "fetching", tag: "main" };
  await page.reload();
  await expect(card.locator(".status-word")).toHaveText("Fetching");
  await expect(card.locator(".status-word")).toHaveAttribute("title", "Updating to the latest merge");
  update = { available: true, state: "idle" };
  release = { tag: "update/2026-11-06", commit: "aaaa" };
  await page.reload();
  await why("This host already runs update/2026-11-06.");

  // Another commit: the pill, then Update… asks first.
  release = { tag: "update/2026-11-06", commit: "bbbb" };
  await page.reload();
  await expect(card.locator(".pill", { hasText: "update available" })).toBeVisible();
  await card.getByRole("button", { name: "Actions for box" }).click();
  await expect(item).not.toHaveAttribute("aria-disabled", "true");
  await item.click();
  const ask = page.getByRole("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Update box?");
  await expect(ask).toContainText("It goes to update/2026-11-06, the release this server runs.");
  await expect(ask).toContainText("goes back to update/2026-10-01-0-gaaaa");
  await shot("dialog");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(asked).toEqual([]);
  await card.getByRole("button", { name: "Actions for box" }).click();
  await item.click();
  await ask.getByRole("button", { name: "Update" }).click();
  expect(asked).toEqual(["POST"]);
  await expect(card.locator(".status-word")).toHaveText("Draining");
  await expect(card.locator(".status-word")).toHaveAttribute("title", "Updating to update/2026-11-06");
  await shot("draining");
  update = { available: true, state: "rolling-back", tag: "update/2026-11-06" };
  await page.reload();
  await expect(card.locator(".status-word")).toHaveText("Rolling back");
  await card.getByRole("button", { name: "Actions for box" }).click();
  await expect(item).toHaveAttribute("title", "An update is running.");
  await page.keyboard.press("Escape");
  await noHorizontalScroll(page);
});

test("a host's System RAM: off until set in its drawer, then a block on its card with what spilled models keep there", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/system-ram-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const big = "lyrica/huggingface/ada/Big-MoE-GGUF/Big-MoE-Q6_K.gguf";
  let localOffering = "";
  let systemRam = { total: 96 * GB, most: 76 * GB, allowance: 0, used: 0, models: [] as { id: string; ram: number }[] };
  const status = () => ({
    name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, systemRam,
    machine: { cpu: "AMD Ryzen 7 7800X3D", cores: 8, threads: 16, memory: 96 * GB },
    gpus: [{ index: 0, name: "RTX 6000 Pro", vendor: "nvidia", role: "shared", vram: { total: 96 * GB, used: 93 * GB }, queue: { chat: 0, image: 0, background: 0 },
      models: systemRam.models.length ? [{ id: big, kind: "chat", state: "loaded", pinned: false, busy: false, vram: 93 * GB, ram: systemRam.used, lastUsed: null }] : [] }],
  });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    const model = (local.models as Record<string, unknown>[])[0]!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false,
      models: [{ ...model, id: "off-big", endpointId: "ep-box", rawName: big, name: "Big-MoE-Q6_K" }] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    localOffering = String(model.id);
    await route.fulfill(json(real));
  });
  const asked: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/manage$/, async (route) => {
    const body = route.request().postDataJSON() as { method: string; path: string; body: { systemRam: number } };
    asked.push(body);
    systemRam = { ...systemRam, allowance: body.body.systemRam, used: 18 * GB, models: [{ id: big, ram: 18 * GB }] };
    await route.fulfill(json(systemRam));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  await expect(card.locator("[data-ram]")).toHaveCount(0);
  // The CPU, under the GPUs whatever the allowance.
  await expect(card.locator("[data-cpu]")).toHaveText("CPU · AMD Ryzen 7 7800X3D8 cores · 16 threads · 96 GB RAM");
  await card.getByRole("button", { name: "Edit" }).click();
  const drawer = page.getByRole("complementary", { name: "Edit box" });
  const field = drawer.getByLabel("System RAM");
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("placeholder", "Off");
  await expect(drawer).toContainText("of 76 GB");
  // Typed past the most, it clamps.
  await field.fill("200");
  await field.blur();
  await expect(field).toHaveValue("76");
  await field.fill("48");
  await shot("drawer");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer).toHaveCount(0);
  expect(asked).toEqual([{ method: "PUT", path: "/host/v1/memory", body: { systemRam: 48 * GB } }]);
  const ram = card.locator("[data-ram]");
  await expect(ram.locator(".gpu-line")).toHaveText("System RAM18.0 / 48 GB");
  await expect(ram).toContainText("Big MoE · Q6_K (18.0 GB)");
  await expect(ram).toContainText("llama.cpp · Edit");
  await expect(page.locator(".legend")).toContainText("In system RAM");
  await shot("card");
  await noHorizontalScroll(page);

  // A model's Serving: System RAM is a checkbox with a limit in GB, of the host's allowance, and the estimate says what stays there.
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-big\/settings$/, (route) => route.continue({ url: route.request().url().replace("off-big", encodeURIComponent(localOffering)) }));
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-big\/serving$/, (route) => route.fulfill(json({
    model: big, settings: { systemRam: 24 * GB, loras: [{ file: "loras/abliterated-r2.gguf", strength: 0.6 }, { file: "loras/old-style.gguf", strength: 1 }] }, contextLength: 32768,
    maxContextLength: 131072, trainedContextLength: 131072, kvBytes: 3 * GB, ramBytes: 18 * GB, layerTableBytes: 23 * GB, recommended: null, stretchUntested: false,
    architecture: "qwen4exp", adapters: [{ path: "loras/abliterated-r2.gguf", size: 66e6, architecture: "qwen4exp", alpha: 32 }, { path: "loras/uncensored-r8.gguf", size: 132e6, architecture: "qwen4exp", alpha: null }],
  })));
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { total: number; entries: { copies: Record<string, unknown>[] }[] };
    const copy = real.entries.flatMap((e) => e.copies).find((c) => c.offeringId === localOffering)!;
    real.entries.unshift({ key: "big-moe", name: "Big-MoE-Q6_K", starred: false,
      copies: [{ ...copy, offeringId: "off-big", label: "box", rawName: big, endpointId: "ep-box", endpointName: "box" }] } as never);
    real.total += 1;
    await route.fulfill(json(real));
  });
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator("li.lrow").filter({ hasText: "Big-MoE-Q6_K" });
  await row.locator(".lrow-main").click();
  await row.locator(".ldetail").getByRole("button", { name: /^Settings for .*Big-MoE-Q6_K/ }).click();
  const settings = page.getByRole("complementary", { name: /^Settings for Big-MoE-Q6_K/ });
  await settings.getByRole("button", { name: "Serving" }).click();
  const flash = settings.getByRole("checkbox", { name: "Flash attention" });
  await expect(flash).toBeChecked();
  await flash.uncheck();
  await settings.getByLabel("KV cache", { exact: true }).selectOption("q8_0");
  await expect(flash).toBeChecked();
  await expect(flash).toBeDisabled();
  await settings.getByLabel("KV cache", { exact: true }).selectOption("f16");
  await expect(flash).toBeEnabled();
  const ramOn = settings.getByRole("checkbox", { name: /^System RAM/ });
  const limit = settings.getByLabel("System RAM limit");
  await expect(ramOn).toBeChecked();
  await expect(limit).toHaveValue("24");
  await expect(settings.locator(".srow").filter({ has: page.getByLabel("System RAM limit") })).toContainText(/up to\s*of 48 GB/);
  // Unticked, it stays on its GPUs; ticked again, the limit starts at the whole allowance.
  await ramOn.uncheck();
  await expect(limit).toHaveCount(0);
  await ramOn.check();
  await expect(limit).toHaveValue("48");
  await limit.fill("30");
  await limit.blur();
  await expect(limit).toHaveValue("30");
  await expect(settings.getByRole("status").filter({ hasText: "system RAM" })).toHaveText("18.0 GB stays in system RAM, so it runs slower.");
  // A per-layer embedding table over 4 GiB: read from Disk unless RAM is chosen.
  const table = settings.getByLabel("Embedding table");
  await expect(table).toHaveValue("disk");
  await expect(settings.locator(".srow").filter({ has: page.getByLabel("Embedding table") }).locator("[title]").first()).toHaveAttribute("title", /RAM loads it whole, 23\.0 GB of the host's allowance\. GPU loads it whole onto the model's first GPU, taking that room from its context and other models\.$/);
  await expect(table.locator("option")).toHaveText(["Disk", "RAM", "GPU"]);
  await table.selectOption("gpu");
  await expect(table).toHaveValue("gpu");
  await table.scrollIntoViewIfNeeded();
  await shot("serving-gpu");
  await table.selectOption("ram");
  await expect(table).toHaveValue("ram");
  await limit.scrollIntoViewIfNeeded();
  await shot("serving");
  // LoRAs: each with its strength and Remove, one gone from the host marked, and Add… with the others for its architecture.
  const loras = settings.locator(".loras");
  await expect(loras.getByLabel("Strength of abliterated-r2")).toHaveValue("0.6");
  await expect(loras.locator("li").nth(1)).toContainText("Missing on this host");
  await expect(loras.getByLabel("Add LoRA").locator("option")).toHaveText(["Add…", /^uncensored-r8\.gguf · /]);
  await loras.getByLabel("Add LoRA").selectOption("loras/uncensored-r8.gguf");
  await expect(loras.getByLabel("Strength of uncensored-r8")).toHaveValue("1");
  await expect(loras.getByLabel("Add LoRA")).toHaveCount(0);
  await loras.getByLabel("Strength of uncensored-r8").fill("5");
  await loras.getByLabel("Strength of uncensored-r8").blur();
  await expect(loras.getByLabel("Strength of uncensored-r8")).toHaveValue("2");
  await loras.scrollIntoViewIfNeeded();
  await shot("serving-loras");
  await noHorizontalScroll(page);
});

test("a host's API access: its card names the served model, and that model's Pinned is ticked and fixed", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/api-access-${name}-${page.viewportSize()!.width}.png` }); };
  const big = "lyrica/huggingface/ada/Big-MoE-GGUF/Big-MoE-Q6_K.gguf";
  let localOffering = "";
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    const model = (local.models as Record<string, unknown>[])[0]!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false,
      models: [{ ...model, id: "off-big", endpointId: "ep-box", rawName: big, name: "Big-MoE-Q6_K" }] });
    real.hosts.push({ endpointId: "ep-box", status: {
      name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, apiAccess: { model: big },
      gpus: [{ index: 0, name: "RTX 6000 Pro", vendor: "nvidia", role: "shared", vram: { total: 96 * GB, used: 40 * GB }, queue: { chat: 0, image: 0, background: 0 },
        models: [{ id: big, kind: "chat", state: "loaded", pinned: true, busy: false, vram: 40 * GB, lastUsed: null }] }],
    } });
    localOffering = String(model.id);
    await route.fulfill(json(real));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  await expect(card).toContainText("API accessBig MoE · Q6_K");
  await card.scrollIntoViewIfNeeded();
  await shot("card");

  await page.route(/\/api\/u\/[^/]+\/offerings\/off-big\/settings$/, (route) => route.continue({ url: route.request().url().replace("off-big", encodeURIComponent(localOffering)) }));
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-big\/serving$/, (route) => route.fulfill(json({
    model: big, settings: {}, contextLength: 32768, maxContextLength: 131072, trainedContextLength: 131072, kvBytes: 3 * GB, ramBytes: 0, layerTableBytes: 0,
    recommended: null, stretchUntested: false, architecture: "qwen4exp", adapters: [],
  })));
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { total: number; entries: { copies: Record<string, unknown>[] }[] };
    const copy = real.entries.flatMap((e) => e.copies).find((c) => c.offeringId === localOffering)!;
    real.entries.unshift({ key: "big-moe", name: "Big-MoE-Q6_K", starred: false,
      copies: [{ ...copy, offeringId: "off-big", label: "box", rawName: big, endpointId: "ep-box", endpointName: "box" }] } as never);
    real.total += 1;
    await route.fulfill(json(real));
  });
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator("li.lrow").filter({ hasText: "Big-MoE-Q6_K" });
  await row.locator(".lrow-main").click();
  await row.locator(".ldetail").getByRole("button", { name: /^Settings for .*Big-MoE-Q6_K/ }).click();
  const settings = page.getByRole("complementary", { name: /^Settings for Big-MoE-Q6_K/ });
  await settings.getByRole("button", { name: "Serving" }).click();
  const pinned = settings.getByRole("checkbox", { name: "Pinned" });
  await expect(pinned).toBeChecked();
  await expect(pinned).toHaveAttribute("aria-disabled", "true");
  await pinned.click({ force: true });
  await expect(pinned).toBeChecked();
  await expect(settings).toContainText("API access serves this model.");
  await pinned.scrollIntoViewIfNeeded();
  await shot("pinned");
  await noHorizontalScroll(page);
});

test("a thread's LoRA strengths: a row after Thinking for a host model with LoRAs, empty for the model's own, and a note while one differs", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/loras-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const json = (body: unknown) => ({ json: body });
  const loras = [{ file: "loras/abliterated-r2.gguf", strength: null as number | null, modelStrength: 1 }, { file: "loras/uncensored-r8.gguf", strength: null as number | null, modelStrength: 0.6 }];
  const sent: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/threads\/general\/[^/]+\/settings$/, async (route) => {
    const body = route.request().method() === "PATCH" ? route.request().postDataJSON() as { loras?: { file: string; strength: number }[] } : {};
    if (body.loras) {
      sent.push(body.loras);
      for (const l of loras) l.strength = body.loras.find((x) => x.file === l.file)?.strength ?? null;
      return route.fulfill(json({ ...(await (await route.fetch({ postData: "{}" })).json()), loras }));
    }
    await route.fulfill(json({ ...(await (await fetchReal(route)).json()), loras }));
  });
  await page.goto(`/#/u/${userId}`);
  await newThread(page, "General");
  await send(page, "Hello there");
  await expect(page.getByText("You said: Hello there")).toBeVisible();
  const settings = await openSettings(page);
  const first = settings.getByLabel("Strength of abliterated-r2");
  await expect(first).toHaveValue("");
  await expect(first).toHaveAttribute("placeholder", "1");
  await expect(settings.getByText("Chats with other strengths on this model take turns, and each reads its prompt again.")).toHaveCount(0);
  await first.fill("5");
  await first.blur();
  await expect.poll(() => sent.at(-1)).toEqual([{ file: "loras/abliterated-r2.gguf", strength: 2 }]);
  await expect(first).toHaveValue("2");
  await expect(settings.getByText("Chats with other strengths on this model take turns, and each reads its prompt again.")).toBeVisible();
  await first.scrollIntoViewIfNeeded();
  await shot("thread");
  await first.fill("");
  await first.blur();
  await expect.poll(() => sent.at(-1)).toEqual([]);
  await noHorizontalScroll(page);
});

test("Image models: groups by architecture with Role and Where; a recipe opens to its parts with Change, Add part and Delete model…; Parts lists the files; To review selects and ignores; Download image model makes a starter after asking, scans and downloads", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  const started = await fakeHost(page, [], [images.offering]);
  const post = (path: string) => images.asked.filter((a) => a.path === path).map((a) => a.body);
  await page.goto(`/#/u/${userId}/models/images`);
  await expect(page.getByRole("heading", { level: 1, name: "Image models" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("1 model (recipe) · 6 parts on 1 host · 1 to review");
  await expect(page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: "Image models" })).toHaveAttribute("aria-current", "page");
  // Scan in the header has each host read its models folder again.
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await expect.poll(() => post("manage")).toEqual([{ method: "POST", path: "/host/v1/scan" }]);

  // A recipe: its facts, then its copy on the host as a block of parts. A group starts collapsed, with what its models do and how many.
  const list = page.getByRole("list", { name: "Z-Image models" });
  const head = page.getByRole("region", { name: "Z-Image", exact: true }).locator(".arch-head button");
  await expect(head).toHaveText("Z-Imagegenerate1 model");
  await expect(head).toHaveAttribute("aria-expanded", "false");
  await expect(list).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-groups-${page.viewportSize()!.width}.png` });
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  // Opened, it stays open in this browser.
  await page.reload();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  await expect(list.getByRole("button", { name: /^Z-Image Turbo/ })).toContainText("Z-Image · generate · fast and quality · 1 copy · box");
  await expect(page.locator(".arch-groups").getByText("Qwen-Image")).toHaveCount(0);
  // The parts that fit Z-Image, collapsed under its models.
  await expect(page.getByRole("region", { name: "Z-Image", exact: true }).locator("summary")).toContainText("Parts for Z-Image");
  // Role and Where narrow the list.
  await page.getByRole("group", { name: "Role" }).getByRole("button", { name: "Upscale" }).click();
  await expect(page.locator(".arch-groups")).toContainText("No image models match.");
  await page.getByRole("group", { name: "Role" }).getByRole("button", { name: "Generate" }).click();
  await expect(list.getByRole("button", { name: /^Z-Image Turbo/ })).toBeVisible();
  await page.getByRole("group", { name: "Where" }).getByRole("button", { name: "Cloud" }).click();
  await expect(list).toHaveCount(0);
  await page.getByRole("group", { name: "Where" }).getByRole("button", { name: "All" }).click();
  await page.getByRole("group", { name: "Role" }).getByRole("button", { name: "All" }).click();
  await list.getByRole("button", { name: /^Z-Image Turbo/ }).click();
  const block = page.getByRole("region", { name: "Z-Image Turbo on box" });
  await expect(block.locator(".copyhead")).toContainText("template z-image · 8 steps · CFG 1 · 1024×1024");
  await expect(block.locator(".partrow").nth(1)).toContainText("Text encoderQwen3");
  await expect(block.locator(".partrow").nth(0)).toContainText("BF16 · downloaded by Lyrica");
  await noHorizontalScroll(page);
  if (phone(page)) for (const b of [block.getByRole("button", { name: "Change the VAE" }), block.getByRole("button", { name: "Add part" })]) {
    expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }

  // Use for saves at once and the facts line reflects the tag after reload.
  const useFor = block.getByRole("group", { name: "Use for" });
  await expect(useFor.getByRole("button", { name: "Both", exact: true })).toHaveAttribute("aria-pressed", "true");
  for (const [label, tag, facts] of [["Fast", "fast", "fast"], ["Quality", "quality", "quality"], ["Both", "both", "fast and quality"]]) {
    await useFor.getByRole("button", { name: label!, exact: true }).click();
    await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "useFor", useFor: tag } });
    await expect(useFor.getByRole("button", { name: label!, exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(list.locator(".lrow-main .meta")).toContainText(`generate · ${facts} ·`);
  }
  await page.reload();
  await list.getByRole("button", { name: /^Z-Image Turbo/ }).click();
  await expect(useFor.getByRole("button", { name: "Both", exact: true })).toHaveAttribute("aria-pressed", "true");
  await noHorizontalScroll(page);
  if (phone(page)) expect((await useFor.getByRole("button", { name: "Fast", exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // Steps is typed, clamped to 1 to 150 when left, and saved to the host's recipe when it changed.
  const steps = block.getByRole("spinbutton", { name: "Steps" });
  await expect(steps).toHaveValue("8");
  await expect(block.locator(".field.steps").first()).toContainText("of 150");
  await steps.fill("400");
  await steps.press("Enter");
  await expect(steps).toHaveValue("150");
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { steps: 150 } } });
  await steps.fill("20");
  await steps.blur();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { steps: 20 } } });
  await expect(block.locator(".copyhead")).toContainText("20 steps");
  // CFG beside it: a number to 30, kept to two decimals, clamped when left and saved likewise.
  const cfg = block.getByRole("spinbutton", { name: "CFG" });
  await expect(cfg).toHaveValue("1");
  await expect(block.locator(".field.steps").nth(1)).toContainText("of 30");
  await cfg.fill("45");
  await cfg.press("Enter");
  await expect(cfg).toHaveValue("30");
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { cfg: 30 } } });
  await cfg.fill("3.5");
  await cfg.blur();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { cfg: 3.5 } } });
  await expect(block.locator(".copyhead")).toContainText("CFG 3.5");
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/image-models-steps-${page.viewportSize()!.width}.png` });
  // The foot's controls share a baseline: each label beside its control, Use for level with Steps and "of 150", and the
  // actions level with each other (on one line with the settings when the block is wide enough, else on the next).
  const middle = async (l: Locator) => { const b = (await l.boundingBox())!; return b.y + b.height / 2; };
  const mid = await middle(steps);
  for (const l of [block.locator(".field.steps > span").first(), block.locator(".field.steps .muted").first(), cfg]) expect(Math.abs((await middle(l)) - mid)).toBeLessThanOrEqual(2);
  expect(Math.abs((await middle(block.locator(".copyfoot-settings .field > span").first())) - (await middle(useFor)))).toBeLessThanOrEqual(2);
  const addPart = await middle(block.getByRole("button", { name: "Add part" }));
  // On a phone the actions wrap: Reset to starter settings… and Delete model… take a second line, level with each other.
  expect(Math.abs((await middle(block.getByRole("link", { name: "Edit workflow" }))) - addPart)).toBeLessThanOrEqual(2);
  const reset = await middle(block.getByRole("button", { name: "Reset to starter settings…" }));
  expect(Math.abs(reset - (phone(page) ? await middle(block.getByRole("button", { name: "Delete model…" })) : addPart))).toBeLessThanOrEqual(2);
  if (!phone(page)) expect(Math.abs((await middle(block.getByRole("button", { name: "Delete model…" }))) - addPart)).toBeLessThanOrEqual(2);
  if (!phone(page)) expect(Math.abs((await middle(useFor)) - mid)).toBeLessThanOrEqual(2);
  if (phone(page)) expect((await steps.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noHorizontalScroll(page);
  // Reset to starter settings… asks, then puts the starter's settings back on this host's copy.
  await block.getByRole("button", { name: "Reset to starter settings…" }).click();
  const resetDialog = page.getByRole("dialog", { name: "Reset Z-Image Turbo to its starter's settings?" });
  await expect(resetDialog).toContainText("Its steps, CFG, sampler, size and other settings on box go back to the starter's. Its files and LoRAs stay as they are.");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-models-reset-${page.viewportSize()!.width}.png` });
  await resetDialog.getByRole("button", { name: "Reset" }).click();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "starterDefaults" } });
  await expect(resetDialog).toHaveCount(0);

  // Change: the host's other VAEs for the architecture, or Download another….
  await block.getByRole("button", { name: "Change the VAE" }).click();
  const vae = block.getByLabel("Choose the VAE");
  await expect(vae.locator("option")).toHaveText(["ae.safetensors · BF16", "ae_fp32.safetensors · FP32 · shared folder", "Download another…"]);
  await vae.selectOption("comfy/vae/ae_fp32.safetensors");
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "swap", role: "vae", slot: null, file: "comfy/vae/ae_fp32.safetensors" } });

  // Add part, a drawer: a LoRA goes into a copy named after it, unless the box is unticked.
  await block.getByRole("button", { name: "Add part" }).click();
  const drawer = page.getByRole("complementary", { name: "Add part to Z-Image Turbo" });
  await expect(drawer.getByRole("group", { name: "Part" }).getByRole("button")).toHaveText(["LoRA"]);
  await expect(drawer.getByRole("radio", { name: /pixel-art\.safetensors/ })).toBeChecked();
  await expect(drawer.getByRole("radio", { name: /pixel-art\.safetensors/ })).toHaveAccessibleName(/Not used by any model/);
  await expect(drawer.getByLabel("Add to a new model")).toBeChecked();
  // Strength clamps to -4 to 4 when the field is left, as the host takes.
  await drawer.getByLabel("Strength").fill("9");
  await drawer.getByLabel("Strength").blur();
  await expect(drawer.getByLabel("Strength")).toHaveValue("4");
  await expect(drawer.locator(".field.strength")).toContainText("of 4");
  await drawer.getByLabel("Strength").fill("1");
  await noHorizontalScroll(page);
  await drawer.getByRole("button", { name: "Add" }).click();
  await expect.poll(() => post("recipes/00000000-0000-4000-8000-000000000003")).toEqual([{ do: "change", change: { op: "addLora", file: "comfy/loras/pixel-art.safetensors", strength: 1 } }]);
  expect(post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "copy", name: "Z-Image Turbo + pixel art" });
  // The page opens the new model's row; this made-up host never makes it, so open Z-Image Turbo again.
  await list.getByRole("button", { name: /^Z-Image Turbo/ }).click();

  // Into the model itself, with the box unticked; then its strength is typed in its row, clamped and saved.
  await block.getByRole("button", { name: "Add part" }).click();
  await drawer.getByLabel("Add to a new model").uncheck();
  await drawer.getByLabel("Strength").fill("0.6");
  await drawer.getByRole("button", { name: "Add" }).click();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "addLora", file: "comfy/loras/pixel-art.safetensors", strength: 0.6 } });
  const strength = block.getByRole("spinbutton", { name: "Strength of pixel-art.safetensors" });
  await expect(strength).toHaveValue("0.6");
  await expect(block.locator(".partrow").filter({ has: page.getByRole("spinbutton", { name: "Strength of pixel-art.safetensors" }) })).toContainText("of 4");
  // The recipe read back after a save can land while the next number is being typed: it never overwrites it.
  const release = images.hold();
  await strength.fill("9");
  await strength.press("Enter");
  await expect(strength).toHaveValue("4");
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "setLora", file: "comfy/loras/pixel-art.safetensors", strength: 4 } });
  await expect(strength).toBeEnabled();
  await strength.fill("0.75");
  const reads = images.read.count;
  release();
  await expect.poll(() => images.read.count).toBeGreaterThan(reads);
  await expect(strength).toHaveValue("0.75");
  await strength.blur();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "setLora", file: "comfy/loras/pixel-art.safetensors", strength: 0.75 } });
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/image-models-lora-strength-${page.viewportSize()!.width}.png` });
  // The saved recipe comes back and the row is drawn again, so measure once it is there.
  if (phone(page)) await expect(async () => expect((await strength.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)).toPass();
  await noHorizontalScroll(page);

  // Delete model…: what goes (downloaded or not) and what it frees, the part that can't come back, and that no list uses it.
  await block.getByRole("button", { name: "Delete model…" }).click();
  const del = page.getByRole("dialog", { name: "Delete Z-Image Turbo from box?" });
  await expect(del).toContainText("Deletes z_image_turbo_bf16.safetensors, qwen_3_4b.safetensors, ae.safetensors, pixel-art.safetensors, which frees 20.8 GB.");
  await expect(del).toContainText("Not downloaded by Lyrica, can't be downloaded again from here: pixel-art.safetensors.");
  await expect(del).toContainText("No own list uses it.");
  await del.getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "delete" });

  // Parts: a type at a time, each file with what uses it.
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: "Parts" }).click();
  await expect(page.getByRole("group", { name: "Type" }).getByRole("button", { pressed: true })).toHaveText("Diffusion models 2");
  const parts = page.getByRole("list", { name: "Parts" });
  await expect(parts.locator("li").first()).toContainText("qwen_image_fp8.safetensorsbox · Qwen-Image · FP8 · 20.4 GB · shared folderUsed by Qwen-Image (to confirm)");
  await page.getByRole("group", { name: "Type" }).getByRole("button", { name: /^Unused files/ }).click();
  await expect(parts.locator("li")).toHaveCount(2);
  await expect(parts.locator("li").first()).toContainText("Not used by any recipe");
  await page.getByRole("group", { name: "Type" }).getByRole("button", { name: /^VAEs/ }).click();
  await parts.getByRole("button", { name: "Z-Image Turbo" }).click();
  await expect(list.getByRole("button", { name: /^Z-Image Turbo/ })).toHaveAttribute("aria-expanded", "true");

  // To review: Ctrl-click or Select picks a row; the bar acts on the selection; Escape clears it.
  await page.getByRole("link", { name: "1 to review" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/images/review$`));
  await expect(page.locator(".head .cap")).toHaveText("Image models · 1 found on your hosts");
  const row = page.locator("li.rvrow");
  await expect(row).toContainText("Qwen-Image1 part missing · 0.3 GB");
  await expect(row).toContainText("Qwen-Image · generate · qwen_image_fp8.safetensors with qwen_image_vae.safetensors");
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  if (phone(page)) expect((await row.getByRole("button", { name: "Actions for Qwen-Image on box" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await noHorizontalScroll(page);
  await row.locator(".meta").click({ modifiers: ["Control"] });
  const bar = page.getByRole("toolbar", { name: "Selection" });
  await expect(bar).toContainText("1 selected");
  await expect(bar.getByRole("button", { name: "Use 0 ready" })).toBeDisabled();
  await expect(bar.getByRole("button", { name: "Download parts (0.3 GB)" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
  await row.getByRole("button", { name: "Actions for Qwen-Image on box" }).click();
  await page.getByRole("menuitem", { name: "Select" }).click();
  await expect(bar).toContainText("1 selected");
  await noHorizontalScroll(page);
  await bar.getByRole("button", { name: "Ignore" }).click();
  await expect.poll(() => post(`recipes/${images.qi}`)).toEqual([{ do: "ignore" }]);
  await expect(bar).toHaveCount(0);

  // Download image model: a scan of the models folder shows what it proposes; Hugging Face downloads the files picked.
  await page.goto(`/#/u/${userId}/models/images`);
  await page.getByRole("button", { name: "Download model" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/images/download$`));
  await expect(page.getByRole("heading", { level: 1, name: "Download image model" })).toBeVisible();
  // Starter recipes come first: what each needs, and a dialog before anything missing downloads.
  // A collapsed group per family, searched, filtered by what it does and what the host has; a model's variants are one row.
  const startersList = page.getByRole("radiogroup", { name: "Starter recipes" });
  await expect(page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Starter recipes" })).toHaveAttribute("aria-pressed", "true");
  await expect(startersList.locator("summary")).toHaveText([/^FLUX.*1 starter$/, /^Wan 2\.2.*2 starters$/, /^Z-Image.*1 starter · 1 added$/]);
  await expect(page.locator(".dl-foot button")).toHaveText(["Cancel", "Add model"]);
  await expect(startersList.getByRole("radio")).toHaveCount(0);
  // Not currently installed leaves out the starters the host has made a recipe from.
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: /Not currently installed/ }).click();
  await expect(page.getByRole("group", { name: "Show" }).getByRole("button", { name: /Not currently installed/ })).toHaveText("Not currently installed 3");
  await expect(startersList.locator("summary")).toHaveText([/^FLUX/, /^Wan 2\.2/]);
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: /^All/ }).click();
  await page.getByRole("group", { name: "Does" }).getByRole("button", { name: "Video" }).click();
  await expect(startersList.locator("summary")).toHaveText([/^Wan 2\.2/]);
  await startersList.locator("summary").click();
  await expect(startersList.getByRole("radio", { name: /Wan 2\.2 T2V 14B/ })).toHaveAccessibleName(/video · 2 variants · 9\.8 GB to 120\.0 GB to download/);
  await startersList.getByRole("radio", { name: /Wan 2\.2 T2V 14B/ }).check();
  const variant = startersList.getByRole("group", { name: "Variant" });
  await expect(variant.getByRole("button", { name: "Q5" })).toHaveAttribute("aria-pressed", "true");
  await expect(variant.getByRole("button", { name: "Full size" })).toBeDisabled();
  await expect(page.locator(".dl-foot")).toContainText("Wan 2.2 T2V 14B Q5");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/starters-${page.viewportSize()!.width}.png`, fullPage: true });
  await page.getByRole("group", { name: "Does" }).getByRole("button", { name: "All" }).click();
  await page.getByRole("searchbox", { name: "Search starters" }).fill("flux");
  await expect(startersList.locator("summary")).toHaveText([/^FLUX/]);
  await expect(startersList.getByRole("radio", { name: /FLUX\.1 schnell/ })).toHaveAccessibleName(/generate · 2 parts · 11\.9 GB to download/);
  await page.getByRole("searchbox", { name: "Search starters" }).fill("nothing like this");
  await expect(page.getByText("No starters match.")).toBeVisible();
  await page.getByRole("button", { name: "Clear" }).click();
  await expect(page.getByRole("searchbox", { name: "Search starters" })).toHaveValue("");
  await page.getByRole("searchbox", { name: "Search starters" }).fill("schnell");
  await startersList.getByRole("radio", { name: /FLUX\.1 schnell/ }).check();
  await noHorizontalScroll(page);
  await page.getByRole("button", { name: "Add model" }).click();
  const ask = page.getByRole("dialog", { name: "Download the missing parts?" });
  await expect(ask).toContainText("FLUX.1 schnell needs this part, which isn't on box yet.");
  await expect(ask).toContainText("flux1-schnell.safetensors");
  await expect(ask).not.toContainText("ae.safetensors");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(post("starters/flux-schnell/install")).toEqual([]);
  await page.getByRole("button", { name: "Add model" }).click();
  await ask.getByRole("button", { name: /^Download/ }).click();
  // The page stays, so another can be queued.
  await expect(page.getByText("Downloading FLUX.1 schnell to box. Progress in Downloads.")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/images/download$`));
  expect(post("starters/flux-schnell/install")).toHaveLength(1);
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Scan folder" }).click();
  await page.getByRole("button", { name: "Scan now" }).click();
  await expect(page.getByRole("list", { name: "Found" }).locator("li.rvrow")).toContainText("Qwen-Image");
  expect(post("manage")).toEqual([{ method: "POST", path: "/host/v1/scan" }, { method: "POST", path: "/host/v1/scan" }]);
  // Civitai names a model by its number or its page's link.
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Civitai" }).click();
  await page.getByLabel("Model", { exact: true }).fill("a/b");
  await page.getByRole("button", { name: "Look up" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Not a Civitai model." })).toHaveText("Not a Civitai model. Takes a model number or its page's link.");
  await page.getByLabel("Model", { exact: true }).fill("https://civitai.com/models/2731465/krea2-uncensored");
  const asked = page.waitForRequest(/\/hub\/files\?/);
  await page.getByRole("button", { name: "Look up" }).click();
  expect(Object.fromEntries(new URL((await asked).url()).searchParams)).toEqual({ source: "civitai", repo: "2731465" });
  await expect(page.getByRole("group", { name: "Files to download" }).getByRole("checkbox")).toHaveCount(2);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-civitai-${page.viewportSize()!.width}.png`, fullPage: true });
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Hugging Face" }).click();
  await page.getByLabel("Repository").fill("Comfy-Org/Qwen-Image_ComfyUI");
  await page.getByRole("button", { name: "Look up" }).click();
  const files = page.getByRole("group", { name: "Files to download" });
  await expect(files.getByRole("checkbox")).toHaveCount(2);
  await expect(files.getByRole("checkbox").nth(1)).toBeDisabled();
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "No file chosen." })).toHaveText("No file chosen.");
  await files.getByRole("checkbox").first().check();
  await noHorizontalScroll(page);
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.getByText("Downloading Comfy-Org/Qwen-Image_ComfyUI to box. Progress in Downloads.")).toBeVisible();
  await expect(files.getByRole("checkbox").first()).not.toBeChecked();
  expect(started).toEqual([{ source: "huggingface", repo: "Comfy-Org/Qwen-Image_ComfyUI", files: ["m-Q4_K_M.gguf"] }]);
  // Downloads reads the page again as it opens; let that answer go unanswered.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
test("Image models: Translation lists Headless Koharu with its parts per host, downloads the missing ones and deletes it after asking", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  await fakeHost(page, [], [images.offering]);
  const GB = 2 ** 30;
  const part = (role: string, repo: string, path: string, gb: number, present: boolean) => ({ role, source: "huggingface", repo, path, sha256: "0".repeat(64), size: gb * GB, present });
  const koharu = { id: "headless-koharu", name: "Headless Koharu", template: "", family: "Translation", does: ["translate"], loras: [], defaults: {}, parts: [
    part("detector", "mayocream/koharu-layout-highres", "model.safetensors", 0.2, true),
    part("reader", "JustANormalTinkerer/hayai-ocr-v2.7-supernova", "model.safetensors", 0.4, true),
    part("clean-up", "mayocream/lama-manga", "model.safetensors", 0.2, false),
    part("font detection", "mayocream/yuzumarker-fontdetection", "model.safetensors", 0.1, true),
    part("picture detector", "PaddlePaddle/PP-OCRv5_server_det_onnx", "inference.onnx", 0.1, true),
    part("picture clean-up", "AEmotionStudio/lama-inpainting", "big-lama.safetensors", 0.2, false),
  ] };
  const asked: { path: string; body: unknown }[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/starters(\/[^/]+\/install)?$/, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ starters: [koharu] }) });
    asked.push({ path: new URL(route.request().url()).pathname.replace(/^.*\/ep-box\//, ""), body: route.request().postDataJSON() });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ downloads: [] }) });
  });
  await page.goto(`/#/u/${userId}/models/images`);
  const head = page.getByRole("region", { name: "Translation" }).locator(".arch-head button");
  await expect(head).toContainText("Translation");
  await head.click();
  await page.getByRole("list", { name: "Translation models" }).getByRole("button", { name: /^Headless Koharu/ }).click();
  const block = page.getByRole("region", { name: "Headless Koharu on box" });
  await expect(block.locator(".partrow")).toHaveCount(6);
  await expect(block.locator(".partrow").filter({ hasText: "Picture detector" })).toContainText("inference.onnx");
  await expect(block.locator(".partrow.missing").filter({ hasText: "Picture clean-up" })).toContainText("Missing on this host");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/translation-${page.viewportSize()!.width}.png`, fullPage: true });
  // Role Translate shows the Translation group alone, open.
  await page.getByRole("group", { name: "Role" }).getByRole("button", { name: "Translate" }).click();
  await expect(page.getByRole("list", { name: "Z-Image models" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Z-Image", exact: true })).toHaveCount(0);
  await expect(head).toHaveAttribute("aria-expanded", "true");
  // A search that misses it says so, as on every other Role.
  await page.getByRole("searchbox").first().fill("flux");
  await expect(page.locator(".arch-groups")).toContainText("No image models match.");
  await page.getByRole("searchbox").first().fill("");
  await page.getByRole("list", { name: "Translation models" }).getByRole("button", { name: /^Headless Koharu/ }).click();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/translate-role-${page.viewportSize()!.width}.png` });
  await block.getByRole("button", { name: /^Download the missing parts/ }).click();
  await expect.poll(() => asked.map((a) => a.path)).toEqual(["starters/headless-koharu/install"]);
  let release!: () => void;
  const deleting = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/hosts/ep-box/manage", async (route) => {
    const { method, path } = route.request().postDataJSON();
    if (method !== "DELETE" || path !== "/host/v1/starters/headless-koharu") return route.fallback();
    await deleting;
    for (const p of koharu.parts) p.present = false;
    return route.fulfill({ json: { deleted: ["model.safetensors"], kept: [] } });
  });
  await block.getByRole("button", { name: "Delete model…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  const working = page.getByRole("dialog", { name: "Deleting Headless Koharu from box" });
  try {
    await expect(working.locator("li[aria-current=step]")).toHaveText("Removing files");
  } finally { release(); }
  await expect(working).toHaveCount(0);
  await expect(block).toHaveCount(0);
});

test("Image models: Headless Koharu's Style detection is unchecked by default and saves the host's setting with its placement", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  const translator = { id: "off-koharu", modelId: "koharu", label: "box/koharu", manual: false, status: "listed", translates: true };
  await fakeHost(page, [], [images.offering, translator]);
  const GB = 2 ** 30;
  const part = (role: string, repo: string, path: string) => ({ role, source: "huggingface", repo, path, sha256: "0".repeat(64), size: 0.2 * GB, present: true });
  const koharu = { id: "headless-koharu", name: "Headless Koharu", template: "", family: "Translation", does: ["translate"], loras: [], defaults: {}, parts: [
    part("detector", "mayocream/koharu-layout-highres", "model.safetensors"), part("reader", "JustANormalTinkerer/hayai-ocr-v2.7-supernova", "model.safetensors"),
    part("clean-up", "mayocream/lama-manga", "lama-manga.safetensors"), part("font detection", "mayocream/yuzumarker-fontdetection", "model.safetensors"),
    part("fonts", "datasets/mayocream/fonts", "index.json"),
  ] };
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/starters$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ starters: [koharu] }) }));
  let settings: Record<string, unknown> = { placement: { mode: "gpus", gpus: [0] } };
  const saved: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-koharu\/serving$/, (route) => {
    if (route.request().method() === "PUT") { const body = route.request().postDataJSON(); saved.push(body); settings = body.settings; }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ model: "koharu", settings, contextLength: 0, maxContextLength: null, trainedContextLength: null, kvBytes: null, ramBytes: 0, recommended: null, stretchUntested: false }) });
  });
  await page.goto(`/#/u/${userId}/models/images`);
  await page.getByRole("group", { name: "Role" }).getByRole("button", { name: "Translate" }).click();
  await page.getByRole("list", { name: "Translation models" }).getByRole("button", { name: /^Headless Koharu/ }).click();
  const block = page.getByRole("region", { name: "Headless Koharu on box" });
  const styles = block.getByRole("checkbox", { name: "Style detection" });
  await expect(styles).not.toBeChecked();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/translation-styles-${page.viewportSize()!.width}.png` });
  await styles.click();
  await expect.poll(() => saved).toEqual([{ settings: { placement: { mode: "gpus", gpus: [0] }, styles: true } }]);
  await expect(styles).toBeChecked();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Image models: a setting the model's own workflow gives a fixed value, or its template has no input for, is left out of the caption and the foot", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  await fakeHost(page, [], [images.offering]);
  // A built-in template with no input for a default (P-H3-Image's CFG, SDXL's shift): the host lists it as unbound too.
  Object.assign(images.recipes[0]!, { unbound: ["cfg"] });
  await page.goto(`/#/u/${userId}/models/images`);
  await openGroup(page, "Z-Image");
  await page.getByRole("list", { name: "Z-Image models" }).getByRole("button", { name: /^Z-Image Turbo/ }).click();
  const block = page.getByRole("region", { name: "Z-Image Turbo on box" });
  await expect(block.locator(".copyhead")).toContainText("template z-image · 8 steps · 1024×1024");
  await expect(block.getByRole("spinbutton", { name: "CFG" })).toHaveCount(0);
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/image-models-unbound-built-in-${page.viewportSize()!.width}.png` });
  // The model's workflow was edited so its cfg input is Fixed: the host lists CFG as unbound.
  Object.assign(images.recipes[0]!, { template: "custom-0e0e0e0e", custom: true, workflowBase: "z-image", unbound: ["cfg"] });
  await page.reload();
  await openGroup(page, "Z-Image");
  await page.getByRole("list", { name: "Z-Image models" }).getByRole("button", { name: /^Z-Image Turbo/ }).click();
  await expect(block.locator(".copyhead")).toContainText("template z-image · edited · 8 steps · 1024×1024");
  await expect(block.locator(".copyhead")).not.toContainText("CFG");
  await expect(block.getByRole("spinbutton", { name: "Steps" })).toHaveValue("8");
  await expect(block.getByRole("spinbutton", { name: "CFG" })).toHaveCount(0);
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/image-models-unbound-${page.viewportSize()!.width}.png` });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Custom workflows: Workflow imports an export into a draft, Edit workflow saves it as a form or JSON, keeps revisions and restores one; a built-in's workflow is edited in place, reset to its template or saved as a new workflow", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  await fakeHost(page, [], [images.offering]);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/workflow-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const graph = (denoise: number) => ({
    "3": { class_type: "KSampler", inputs: { model: "$model", positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0], seed: "$seed", steps: "$steps", cfg: "$cfg", sampler_name: "$sampler", scheduler: "$scheduler", denoise } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: "$width", height: "$height", batch_size: "$count" } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "$prompt", clip: "$clip" } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "$negativePrompt", clip: "$clip" } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: "$vae" } },
    "9": { class_type: "SaveImageWebsocket", inputs: { images: ["8", 0] } },
  });
  const draft = { label: "Z styled", does: "create", arch: "z-image", workflow: graph(1), loaders: null, clipType: "lumina2", video: null, parts: [], loras: [], defaults: { steps: 6 }, unmatched: ["my-style.safetensors"], dropped: ["11 (PreviewImage)"] };
  const sent: { method: string; path: string; body?: unknown }[] = [];
  let current = { name: "custom-0a1b2c3d", label: "Z styled", from: "import", base: null, revision: 1, saved: "2026-11-07T14:00:00Z", by: "app", does: ["create"], video: null,
    recipes: [{ id: "r1", name: "Z styled" }], nodesChecked: true, workflow: graph(1), problems: [], missingNodes: ["FancyNode"], nodes: { KSampler: { sampler_name: ["euler", "res_2s"] } }, builtIn: false };
  // Z-Image Turbo's workflow: the built-in as it ships, until a save gives the model its own revision of it.
  const shipped = { ...current, name: "z-image", label: "Z-Image Turbo", from: "template", base: "z-image", revision: 0, saved: null as string | null, recipes: [{ id: images.zi, name: "Z-Image Turbo" }], workflow: graph(1), missingNodes: [], builtIn: true };
  let turbo: typeof shipped = shipped;
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/manage$/, (route) => {
    const m = route.request().postDataJSON() as { method: string; path: string; body?: { workflow?: ReturnType<typeof graph>; name?: string } };
    if (!m.path.startsWith("/host/v1/workflows") && !m.path.endsWith("/workflow")) return route.fallback();
    sent.push(m);
    if (m.path === "/host/v1/workflows/import") return route.fulfill(json({ draft, problems: [], missingNodes: [] }));
    if (m.path === "/host/v1/workflows" && m.method === "POST") return route.fulfill(json({ workflow: current, recipe: { id: "r1" } }));
    if (m.path === "/host/v1/workflows/copy") return route.fulfill(json({ workflow: { ...current, name: "custom-0e0e0e0e", from: "copy", base: "z-image", label: m.body!.name }, recipe: { id: "r2" } }));
    if (m.path === `/host/v1/recipes/${images.zi}/workflow`) {
      if (m.method === "PUT" && !m.body!.workflow) turbo = { ...turbo, label: m.body!.name!, recipes: [{ id: images.zi, name: m.body!.name! }] };
      else if (m.method === "PUT") turbo = { ...turbo, name: "custom-0e0e0e0e", from: "copy", revision: turbo.revision + 1, saved: "2026-11-08T14:00:00Z", workflow: m.body!.workflow!, builtIn: false, ...(m.body!.name ? { label: m.body!.name } : {}) };
      if (m.method === "DELETE") turbo = shipped;
      return route.fulfill(json(turbo));
    }
    if (m.path.endsWith("/revisions")) return route.fulfill(json({ current: current.revision, revisions: Array.from({ length: current.revision }, (_, i) => ({ revision: current.revision - i, saved: "2026-11-07T14:00:00Z", by: i === 0 && current.revision === 2 ? "lyrica" : "app", name: "Z styled" })) }));
    if (m.path.endsWith("/restore")) { current = { ...current, revision: current.revision + 1, workflow: graph(1) }; return route.fulfill(json(current)); }
    if (m.method === "PUT") { current = { ...current, revision: current.revision + 1, workflow: m.body!.workflow! }; return route.fulfill(json(current)); }
    return route.fulfill(json(current));
  });

  // Workflow: a name, what it does, and the export.
  await page.goto(`/#/u/${userId}/models/images/download`);
  await page.getByRole("group", { name: "Source" }).getByRole("button", { name: "Workflow" }).click();
  await page.getByRole("button", { name: "Import" }).click();
  await expect(page.getByRole("alert")).toHaveText("No workflow pasted or chosen.");
  await page.getByLabel("Workflow", { exact: true }).fill("{ not json");
  await page.getByRole("button", { name: "Import" }).click();
  await expect(page.getByRole("alert")).toHaveText("Not JSON. ComfyUI's Export (API) makes the file.");
  await page.getByLabel("Name").fill("Z styled");
  await page.getByLabel("Workflow", { exact: true }).fill(JSON.stringify({ "6": { class_type: "CLIPTextEncode", inputs: { text: "a cat" } } }));
  await shot("import");
  await page.getByRole("button", { name: "Import" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/models/images/workflow\\?host=ep-box$`));
  expect(sent[0]).toEqual({ method: "POST", path: "/host/v1/workflows/import", body: { workflow: { "6": { class_type: "CLIPTextEncode", inputs: { text: "a cat" } } }, name: "Z styled", does: "create" } });
  // The draft: what it found, a block per node, a setting Fixed or a blank.
  await expect(page.getByRole("heading", { level: 1, name: "Z styled" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · not saved yet");
  await expect(page.getByText("Not on box: my-style.safetensors")).toBeVisible();
  await expect(page.getByText("Left out: 11 (PreviewImage)")).toBeVisible();
  const sampler = page.getByRole("region", { name: "Node 3, KSampler" });
  await expect(sampler.getByLabel("How steps of node 3 is set")).toHaveValue("steps");
  await expect(sampler.getByLabel("How steps of node 3 is set")).toHaveAttribute("title", /Where this input's value comes from on each job/);
  // The dropdown offers only the blanks of the input's kind: steps (a number) never Prompt or Sampler; sampler_name (text) never CFG.
  const stepsBlanks = await sampler.getByLabel("How steps of node 3 is set").locator("option").allTextContents();
  expect(stepsBlanks).toContain("CFG"); expect(stepsBlanks).not.toContain("Prompt"); expect(stepsBlanks).not.toContain("Sampler");
  const samplerBlanks = await sampler.getByLabel("How sampler_name of node 3 is set").locator("option").allTextContents();
  expect(samplerBlanks).toContain("Sampler"); expect(samplerBlanks).not.toContain("CFG");
  await expect(sampler.getByText("from node 6")).toBeVisible();
  await sampler.getByLabel("denoise of node 3", { exact: true }).fill("0.8");
  // A model setting beside its blank is edited in place: on a draft it goes with the draft when it is saved.
  await expect(sampler.getByLabel("Steps setting")).toHaveValue("6");
  await expect(sampler.getByLabel("CFG setting")).toHaveValue("");
  await expect(sampler.getByLabel("CFG setting")).toHaveAttribute("placeholder", "not set");
  await sampler.getByLabel("Steps setting").fill("12");
  await sampler.getByLabel("Steps setting").press("Enter");
  await sampler.getByLabel("CFG setting").fill("2");
  await sampler.getByLabel("CFG setting").blur();
  await noHorizontalScroll(page);
  await shot("draft");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`workflow\\?host=ep-box&recipe=r1$`));
  expect(sent.find((m) => m.path === "/host/v1/workflows" && m.method === "POST")!.body).toMatchObject({ name: "Z styled", does: "create", arch: "z-image", clipType: "lumina2", workflow: graph(0.8), defaults: { steps: 12, cfg: 2 } });

  // Saved: a node ComfyUI lacks has Copy request; a setting made a blank, then JSON.
  await expect(page.locator(".head .cap")).toHaveText("generate · box · revision 1");
  await expect(page.getByText("box's ComfyUI doesn't have this node: FancyNode")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy request" })).toBeVisible();
  await page.getByRole("region", { name: "Node 3, KSampler" }).getByLabel("How sampler_name of node 3 is set").selectOption("");
  await expect(page.getByRole("region", { name: "Node 3, KSampler" }).getByLabel("sampler_name of node 3", { exact: true })).toBeVisible();
  await page.getByRole("region", { name: "Node 3, KSampler" }).getByLabel("sampler_name of node 3", { exact: true }).selectOption("res_2s");
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "JSON" }).click();
  await expect(page.getByLabel("Workflow JSON")).toHaveValue(/"sampler_name": "res_2s"/);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · revision 2");
  expect(sent.at(-1)!.path).toBe("/host/v1/recipes/r1/workflow");
  expect((sent.at(-1)!.body as { workflow: ReturnType<typeof graph> }).workflow["3"]!.inputs.sampler_name).toBe("res_2s");

  // Revisions: restore one, after asking.
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "Revisions" }).click();
  const revs = page.getByRole("list", { name: "Revisions" });
  await expect(revs.getByRole("listitem")).toHaveCount(2);
  await expect(revs.getByRole("listitem").first()).toContainText("current");
  await shot("revisions");
  await revs.getByRole("listitem").nth(1).getByRole("button", { name: "Restore…" }).click();
  const ask = page.getByRole("dialog", { name: "Restore revision 1?" });
  await expect(ask).toContainText("Z styled goes back to revision 1, saved as a new revision. Nothing is lost.");
  await ask.getByRole("button", { name: "Restore" }).click();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · revision 3");
  expect(sent.filter((m) => m.path.endsWith("/restore"))).toEqual([{ method: "POST", path: "/host/v1/workflows/custom-0a1b2c3d/revisions/1/restore", body: {} }]);
  // The list reads again, newest first.
  await expect(revs.getByRole("listitem")).toHaveCount(3);

  // A built-in recipe's Edit workflow opens the template as it ships; Save gives the model its own revision of it, with no copy.
  (images.recipes[0] as { loras: { file: string; strength: number }[] }).loras = [{ file: "comfy/loras/pixel-art.safetensors", strength: 0.6 }];
  await page.goto(`/#/u/${userId}/models/images`);
  await openGroup(page, "Z-Image");
  await page.getByRole("list", { name: "Z-Image models" }).getByRole("button", { name: /^Z-Image Turbo/ }).click();
  const block = page.getByRole("region", { name: "Z-Image Turbo on box" });
  await expect(block.locator(".copyhead")).toContainText("template z-image · 8 steps");
  await block.getByRole("link", { name: "Edit workflow" }).click();
  await expect(page).toHaveURL(new RegExp(`workflow\\?host=ep-box&recipe=${images.zi}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Z-Image Turbo" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · template z-image");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Z-Image Turbo");
  await expect(page.getByRole("group", { name: "View" }).getByRole("button", { name: "Revisions" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reset to template…" })).toHaveCount(0);
  // The Model blank's tooltip: the model file and the LoRA the host chains onto it on each job; Text encoder's and VAE's their files.
  await expect(page.getByRole("region", { name: "Node 3, KSampler" }).getByLabel("How model of node 3 is set")).toHaveAttribute("title", "z_image_turbo_bf16 + LoRA pixel-art (0.6)");
  await expect(page.getByRole("region", { name: "Node 6, CLIPTextEncode" }).getByLabel("How clip of node 6 is set")).toHaveAttribute("title", "qwen_3_4b");
  await expect(page.getByRole("region", { name: "Node 8, VAEDecode" }).getByLabel("How vae of node 8 is set")).toHaveAttribute("title", "ae");
  // A blank the model's settings fill has the setting beside it, edited in place and saved to the model at once: a
  // number, or a select of the node's options; emptied, the setting goes. Seed has none: a job picks it.
  const ks = page.getByRole("region", { name: "Node 3, KSampler" });
  const asked = (path: string) => images.asked.filter((a) => a.path === path).map((a) => a.body);
  await expect(ks.locator(".wf-set")).toHaveCount(4);
  await expect(ks.getByLabel("Steps setting")).toHaveValue("8");
  await expect(ks.getByLabel("CFG setting")).toHaveValue("1");
  await expect(ks.getByLabel("CFG setting")).toHaveAttribute("title", "The model's CFG, set on its card in Image models too: every job takes it from here.");
  await expect(ks.getByLabel("Sampler setting")).toHaveValue("");
  await expect(ks.getByLabel("Sampler setting").getByRole("option")).toHaveText(["not set", "euler", "res_2s"]);
  await ks.getByLabel("CFG setting").fill("2.5");
  await ks.getByLabel("CFG setting").press("Enter");
  await expect.poll(() => asked(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { cfg: 2.5 } } });
  await ks.getByLabel("Sampler setting").selectOption("res_2s");
  await expect.poll(() => asked(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { sampler: "res_2s" } } });
  await expect(ks.getByLabel("Sampler setting")).toHaveValue("res_2s");
  await ks.getByLabel("Steps setting").fill("");
  await ks.getByLabel("Steps setting").blur();
  await expect.poll(() => asked(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { steps: null } } });
  await expect(ks.getByLabel("Steps setting")).toHaveValue("");
  await noHorizontalScroll(page);
  await page.getByRole("region", { name: "Node 3, KSampler" }).getByLabel("denoise of node 3", { exact: true }).fill("0.7");
  await shot("built-in");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · built on template z-image · revision 1");
  await expect(page).toHaveURL(new RegExp(`workflow\\?host=ep-box&recipe=${images.zi}$`));
  expect(sent.at(-1)).toMatchObject({ method: "PUT", path: `/host/v1/recipes/${images.zi}/workflow`, body: { workflow: graph(0.7) } });
  expect((sent.at(-1)!.body as { name?: string }).name).toBeUndefined();
  await expect(page.getByRole("group", { name: "View" }).getByRole("button", { name: "Revisions" })).toBeVisible();
  await shot("edited");
  // Reset to template asks, then puts the model back on the built-in.
  await page.getByRole("button", { name: "Reset to template…" }).click();
  const resetAsk = page.getByRole("dialog", { name: "Reset to template?" });
  await expect(resetAsk).toContainText("Z-Image Turbo goes back to the z-image template as shipped. Its revision is deleted.");
  await shot("reset");
  await resetAsk.getByRole("button", { name: "Reset" }).click();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · template z-image");
  expect(sent.at(-1)).toMatchObject({ method: "DELETE", path: `/host/v1/recipes/${images.zi}/workflow` });
  // Name alone: Save renames the model and sends nothing else, so the built-in stays as it is.
  await page.getByLabel("Name", { exact: true }).fill("Z-Image Turbo, fast");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Z-Image Turbo, fast" })).toBeVisible();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · template z-image");
  expect(sent.at(-1)).toEqual({ method: "PUT", path: `/host/v1/recipes/${images.zi}/workflow`, body: { name: "Z-Image Turbo, fast" } });
  // Save as new workflow: a copy of the model on this workflow, named in the dialog, which opens.
  await page.getByRole("button", { name: "Save as new workflow…" }).click();
  const asNew = page.getByRole("dialog", { name: "Save as new workflow" });
  await expect(asNew.getByLabel("Name", { exact: true })).toHaveValue("Z-Image Turbo, fast copy");
  await asNew.getByLabel("Name", { exact: true }).fill("Z-Image Turbo, my way");
  await asNew.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(new RegExp(`workflow\\?host=ep-box&recipe=r2$`));
  expect(sent.find((m) => m.path === "/host/v1/workflows/copy")!.body).toMatchObject({ recipe: images.zi, name: "Z-Image Turbo, my way", workflow: graph(1) });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Custom workflows: Graph draws the nodes and links; on a wide screen nodes are added, set on the node, linked, unlinked and deleted, and the layout saves; on a phone it only shows", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  await fakeHost(page, [], [images.offering]);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/workflow-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const graph = {
    "3": { class_type: "KSampler", inputs: { model: "$model", positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0], seed: "$seed", steps: "$steps", cfg: "$cfg", sampler_name: "$sampler", scheduler: "$scheduler", denoise: 1 } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: "$width", height: "$height", batch_size: "$count" } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "$prompt", clip: "$clip" } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "$negativePrompt", clip: "$clip" } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: "$vae" } },
    "9": { class_type: "SaveImageWebsocket", inputs: { images: ["8", 0] } },
  };
  const types = {
    KSampler: { inputs: { model: "MODEL", positive: "CONDITIONING", negative: "CONDITIONING", latent_image: "LATENT", seed: "INT", steps: "INT", cfg: "FLOAT", sampler_name: ["euler"], scheduler: ["simple"], denoise: "FLOAT" }, output: false, outputs: ["LATENT"], outputNames: ["LATENT"], category: "sampling" },
    EmptyLatentImage: { inputs: { width: "INT", height: "INT", batch_size: "INT" }, output: false, outputs: ["LATENT"], outputNames: ["LATENT"], category: "latent" },
    CLIPTextEncode: { inputs: { text: "STRING", clip: "CLIP" }, output: false, outputs: ["CONDITIONING"], outputNames: ["CONDITIONING"], category: "conditioning" },
    VAEDecode: { inputs: { samples: "LATENT", vae: "VAE" }, output: false, outputs: ["IMAGE"], outputNames: ["IMAGE"], category: "latent" },
    SaveImageWebsocket: { inputs: { images: "IMAGE" }, output: true, outputs: [], outputNames: [], category: "image" },
    ImageSharpen: { inputs: { image: "IMAGE", sharpen_radius: "INT", sigma: "FLOAT", alpha: "FLOAT" }, output: false, outputs: ["IMAGE"], outputNames: ["IMAGE"], category: "image/postprocessing", defaults: { sharpen_radius: 1, sigma: 1, alpha: 1 } },
  };
  const sent: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const current = { name: "custom-0a1b2c3d", label: "Z styled", from: "import", base: null, revision: 1, saved: "2026-11-07T14:00:00Z", by: "app", does: ["create"], video: null,
    recipes: [{ id: "r1", name: "Z styled" }], nodesChecked: true, workflow: graph, problems: [], missingNodes: [], nodes: { KSampler: { sampler_name: ["euler"] } }, layout: null };
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/manage$/, (route) => {
    const m = route.request().postDataJSON() as { method: string; path: string; body?: Record<string, unknown> };
    if (!m.path.startsWith("/host/v1/workflows") && !m.path.endsWith("/workflow")) return route.fallback();
    sent.push(m);
    if (m.path === "/host/v1/workflows/nodes") return route.fulfill(json({ nodes: types }));
    if (m.method === "PUT") return route.fulfill(json({ ...current, revision: 2, workflow: m.body!.workflow, layout: m.body!.layout }));
    return route.fulfill(json(current));
  });
  await page.goto(`/#/u/${userId}/models/images/workflow?host=ep-box&recipe=r1`);
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: "Graph" }).click();
  const canvas = page.getByRole("group", { name: "Graph" });
  await expect(canvas.locator(".react-flow__node")).toHaveCount(6);
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(5);
  await expect(canvas.getByLabel("Node 3, KSampler")).toContainText("Seed");
  // Fitted once the nodes are drawn: inset from the canvas's edge, and never below zoom 0.85.
  const viewport = canvas.locator(".react-flow__viewport");
  await expect(viewport).not.toHaveAttribute("style", /translate\(0px, 0px\)/);
  expect(Number((await viewport.getAttribute("style"))!.match(/scale\(([\d.]+)\)/)![1])).toBeGreaterThanOrEqual(0.85);
  await noHorizontalScroll(page);
  await shot("graph");
  if (page.viewportSize()!.width <= 640) {
    // On a phone: the graph only shows; Form edits.
    await expect(page.getByLabel("Add node")).toHaveCount(0);
    await expect(canvas.locator(".react-flow__node.draggable")).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    return;
  }
  // A node from this host's list, its settings set on the node itself.
  await page.getByLabel("Add node").fill("sharp");
  await page.getByRole("list", { name: "Nodes" }).getByRole("button", { name: /ImageSharpen/ }).click();
  await expect(canvas.locator(".react-flow__node")).toHaveCount(7);
  const sharpen = canvas.locator('.react-flow__node[data-id="10"]');
  const at = async () => (await sharpen.getAttribute("style"))!.match(/translate\([^)]*\)/)![0];
  const before = await at();
  await canvas.getByLabel("sigma of node 10", { exact: true }).fill("0.5");
  // A blank made a fixed value, and a fixed value made a blank, on the sampler.
  await canvas.getByLabel("How steps of node 3 is set").selectOption({ label: "Fixed" });
  await canvas.getByLabel("steps of node 3", { exact: true }).fill("30");
  await canvas.getByLabel("How denoise of node 3 is set").selectOption({ label: "Shift" });
  // Editing on a node doesn't move it, and the panel below doesn't repeat the settings.
  expect(await at()).toBe(before);
  await expect(sharpen).toBeVisible();
  await expect(page.getByRole("region", { name: "Node 10, ImageSharpen" }).getByLabel("sigma of node 10")).toHaveCount(0);
  await shot("graph-edit");
  // Linked between the decoder and the output: drag from an output to an input.
  const drag = async (from: string, to: string) => {
    const a = (await canvas.locator(from).boundingBox())!;
    const b = (await canvas.locator(to).boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
  };
  await canvas.locator('.react-flow__edge[data-id="8:0>9:images"]').click({ force: true });
  await page.keyboard.press("Delete");
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(4);
  await drag('[data-id="8"] [data-handleid="o0"]', '[data-id="10"] [data-handleid="i:image"]');
  await drag('[data-id="10"] [data-handleid="o0"]', '[data-id="9"] [data-handleid="i:images"]');
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(6);
  // A link of the wrong type isn't drawn.
  await drag('[data-id="6"] [data-handleid="o0"]', '[data-id="8"] [data-handleid="i:samples"]');
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(6);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const put = sent.find((m) => m.method === "PUT")!.body!;
  expect((put.workflow as Record<string, unknown>)["10"]).toEqual({ class_type: "ImageSharpen", inputs: { sharpen_radius: 1, sigma: 0.5, alpha: 1, image: ["8", 0] } });
  expect((put.workflow as Record<string, { inputs: unknown }>)["9"]!.inputs).toEqual({ images: ["10", 0] });
  expect(Object.keys(put.layout as object).sort()).toEqual(["10", "3", "5", "6", "7", "8", "9"]);
  expect((put.workflow as Record<string, { inputs: Record<string, unknown> }>)["3"]!.inputs).toMatchObject({ steps: 30, denoise: "$shift" });
  // Deleting a node takes its links with it.
  await canvas.getByLabel("Node 10, ImageSharpen").click();
  await page.getByRole("region", { name: "Node 10, ImageSharpen" }).getByRole("button", { name: "Delete node" }).click();
  await expect(canvas.locator(".react-flow__node")).toHaveCount(6);
  await expect(canvas.locator(".react-flow__edge")).toHaveCount(4);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Web search: the administrator sets the SearXNG and Kiwix addresses and sees whether they answer; without one the switch says why", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  await page.goto(`/#/u/${userId}/admin/search`);
  const section = page.getByRole("region", { name: "Web search" });
  const address = section.getByLabel("SearXNG address");
  const state = section.locator(".state-word[data-for=searxng]");
  const save = section.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await address.fill(`${fake}/searxng`);
  await save.click();
  await expect(state).toHaveText("Reachable");
  await noHorizontalScroll(page);
  await shot("web-search-reachable");
  await address.fill(`${fake}/nothing-here`);
  await save.click();
  await expect(state).toHaveText("Unreachable");
  await expect(state).toHaveAttribute("title", /answered 404/);
  await shot("web-search-unreachable");
  await address.fill("");
  await save.click();
  await expect(state).toHaveCount(0);

  // The offline copy of Wikipedia, saved by the same Save: its state names the books kiwix-serve has.
  const kiwix = section.getByLabel("Kiwix address");
  const kiwixState = section.locator(".state-word[data-for=kiwix]");
  await kiwix.fill(`${fake}/kiwix`);
  await save.click();
  await expect(kiwixState).toHaveText("Reachable");
  await expect(kiwixState).toHaveAttribute("title", "Wikipedia 2026-06 (eng)");
  await expect(state).toHaveCount(0);
  await shot("web-search-kiwix");
  await kiwix.fill(`${fake}/nothing-here`);
  await save.click();
  await expect(kiwixState).toHaveText("Unreachable");
  await kiwix.fill("");
  await save.click();
  await expect(kiwixState).toHaveCount(0);

  // Tick bot checks: off by default, saved when toggled, and kept on a reload.
  const checks = section.getByLabel("Tick bot checks");
  await expect(checks).not.toBeChecked();
  // It saves on the click and shows the saved state, so the box changes once the server has it.
  await checks.click();
  await expect(checks).toBeChecked();
  await shot("web-search-bot-checks");
  await page.reload();
  await expect(section.getByLabel("Tick bot checks")).toBeChecked();
  await section.getByLabel("Tick bot checks").click();
  await expect(section.getByLabel("Tick bot checks")).not.toBeChecked();

  // Mullvad: a WireGuard configuration pasted in a drawer, never shown again, its tunnel's state, and SearXNG's switch only once it's set.
  const viaMullvad = section.getByLabel("SearXNG through Mullvad");
  await expect(viaMullvad).toBeDisabled();
  await expect(section.getByText("Not set up")).toBeVisible();
  await shot("mullvad-empty");
  await section.getByRole("button", { name: "Set up…" }).click();
  const drawer = page.getByRole("complementary", { name: "Mullvad" });
  const conf = drawer.getByLabel("WireGuard configuration");
  await conf.fill("hello");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer.getByRole("alert")).toContainText("isn't a WireGuard configuration");
  // The reason is the drawer's alone, not the card's too.
  await expect(page.getByRole("alert")).toHaveCount(1);
  await conf.fill("hello again");
  await expect(drawer.getByRole("alert")).toHaveCount(0);
  await conf.fill(`[Interface]\nPrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=\nAddress = 10.66.12.34/32\nDNS = 10.64.0.1\n\n[Peer]\nPublicKey = xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 185.213.154.68:51820\n`);
  await shot("mullvad-drawer");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(section.getByText("185.213.154.68:51820")).toBeVisible();
  await expect(section.locator(".state-word[data-for=mullvad]")).toHaveText(/Connecting|Not connected/);
  await expect(viaMullvad).toBeEnabled();
  await viaMullvad.click();
  await expect(viaMullvad).toBeChecked();
  await noHorizontalScroll(page);
  await shot("mullvad-set");
  await section.getByRole("button", { name: "Remove…" }).click();
  const remove = page.getByRole("dialog", { name: "Remove Mullvad?" });
  await shot("mullvad-remove");
  await remove.getByRole("button", { name: "Remove" }).click();
  await expect(section.getByText("Not set up")).toBeVisible();
  await expect(viaMullvad).not.toBeChecked();
  await expect(viaMullvad).toBeDisabled();

  await newThread(page, "General");
  await send(page, "hello there");
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  const menu = page.getByRole("menu", { name: "Attach and tools" });
  const web = menu.locator("label.switch", { hasText: "Web search" });
  await expect(web).toHaveAttribute("title", "Search needs a SearXNG or Kiwix address in Administration");
  await expect(menu.getByLabel("Web search")).toBeEnabled();
  await web.hover();
  await shot("web-search-switch-unset");
  await page.keyboard.press("Escape");
});

test("the sidebar brand links home and closes the phone drawer", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/admin/status`);
  await expect(page.getByRole("heading", { name: "Status", exact: true })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const brand = page.locator("a.brand");
  await expect(brand).toHaveAttribute("href", `#/u/${userId}`);
  await expect(brand).not.toHaveAttribute("aria-current", "page");
  await brand.click();
  await expect(brand).toHaveAttribute("aria-current", "page");
  if (phone(page)) {
    await expect(page.locator(".app")).toHaveAttribute("data-side-open", "false");
    await page.getByRole("button", { name: "Show threads" }).click();
    await brand.click();
    await expect(page.locator(".app")).toHaveAttribute("data-side-open", "false");
  }
  await noHorizontalScroll(page);
});

test("the phone sidebar scrolls as a whole, links to user row", async ({ page, baseURL }) => {
  test.skip(!phone(page), "phone layout only");
  const userId = await enter(page, baseURL!);
  await page.setViewportSize({ width: 390, height: 480 });
  await page.goto(`/#/u/${userId}/admin/status`);
  await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.locator("aside.side");
  const sizes = await side.evaluate((el) => ({ side: el.scrollHeight - el.clientHeight, threads: (() => { const t = el.querySelector(".threads")!; return t.scrollHeight - t.clientHeight; })() }));
  expect(sizes.side).toBeGreaterThan(0);
  expect(sizes.threads).toBe(0);
  await side.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator(".side-foot")).toBeInViewport();
  await expect(page.locator(".side-top")).not.toBeInViewport();
  await noHorizontalScroll(page);
});

test("Administration has Agent name after Status and saves the name throughout the app", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/admin/name`);
  const nav = page.getByRole("navigation", { name: "Administration sections" });
  await expect(nav.getByRole("link").nth(0)).toHaveText("Status");
  await expect(nav.getByRole("link").nth(1)).toHaveText("Agent name");
  const name = page.getByLabel("Name", { exact: true });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(name).toHaveValue("Lyrica");
  await expect(name).toHaveAttribute("maxlength", "40");
  await expect(save).toBeDisabled();
  await name.fill("   ");
  await expect(save).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Agent name is 1 to 40 characters." })).toHaveText("Agent name is 1 to 40 characters.");
  await name.fill("Ly\u2028rica");
  await expect(save).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Agent name is one line of text." })).toHaveText("Agent name is one line of text.");
  await name.fill("  Lyrica  ");
  await expect(save).toBeDisabled();
  await name.fill("Moonlight");
  await save.click();
  await expect(name).toHaveValue("Moonlight");
  await expect(page.locator("a.brand")).toHaveText("Moonlight");
  await expect(page).toHaveTitle("Moonlight");
  await expect(save).toBeDisabled();
  await noHorizontalScroll(page);
  // The saved name comes back as a live update and can re-render the field mid-fill: fill until it holds.
  await expect(async () => {
    await name.fill("Lyrica");
    await expect(name).toHaveValue("Lyrica", { timeout: 1000 });
  }).toPass();
  await save.click();
  await expect(name).toHaveValue("Lyrica");
  await expect(page).toHaveTitle("Lyrica");
});

test("Custom… pronouns opens the five fields, starting from the current words", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/profile`);
  const section = page.getByRole("region", { name: "Profile" });
  await section.getByLabel("Pronouns").selectOption("custom");
  await expect(section.getByLabel("herself")).toBeVisible();
  await expect(section.getByLabel("herself")).not.toHaveValue("");
  await section.getByLabel("Pronouns").selectOption("they/them");
  await expect(section.getByLabel("herself")).toHaveCount(0);
});

test("Time zone: the browser's is given at first, an unknown name is refused, and every time follows the saved one", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const me = () => page.evaluate(async (id) => (await (await fetch(`/api/u/${id}/me`)).json()) as { timeZone?: string }, userId);
  const browserZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await expect.poll(async () => (await me()).timeZone).toBe(browserZone);
  await page.goto(`/#/u/${userId}/settings/profile`);
  const section = page.getByRole("region", { name: "Profile" });
  const field = section.getByLabel("Time zone");
  await expect(field).toHaveAttribute("placeholder", browserZone);
  await field.fill("Mars/Olympus");
  await section.getByRole("button", { name: "Save" }).click();
  await expect(section.getByText(/isn't a time zone/)).toBeVisible();
  // Saved in a zone far from the browser's, the welcome page's clock moves with it.
  const zone = browserZone === "Pacific/Kiritimati" ? "Etc/GMT+10" : "Pacific/Kiritimati";
  await field.fill(zone);
  await section.getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await me()).timeZone).toBe(zone);
  const there = () => page.evaluate((z) => new Intl.DateTimeFormat("en-GB", { timeZone: z, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()), zone);
  // A second before a minute turns: the clock moves on with it, not up to 15 s later at its next tick (seen in CI).
  // The page's clock is paused there, so only runFor moves it: left running, a loaded runner once let a minute turn
  // with no timer firing for the whole poll.
  const turn = Math.ceil(Date.now() / 60_000) * 60_000 + 60_000;
  await page.clock.install({ time: turn - 30_000 });
  await page.goto(`/#/u/${userId}`);
  await page.reload();
  await page.clock.pauseAt(turn - 1000);
  const shown = page.locator(".head .cap .num").first();
  await expect.poll(async () => (await shown.textContent()) === (await there())).toBe(true);
  await page.clock.runFor(1500);
  await expect.poll(async () => (await shown.textContent()) === (await there()), { timeout: 3000 }).toBe(true);
  await page.evaluate(async ([id, z]) => { await fetch(`/api/u/${id}/me/profile`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeZone: z }) }); }, [userId, browserZone] as const);
});

test("image providers run 2: cloud switches and refusal links", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = async (method: string, path: string, data?: unknown) => page.evaluate(async ([method, path, data]) => {
    const response = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    return response.json();
  }, [method, `/api/u/${userId}${path}`, data] as const);
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  const ep = await api("POST", "/endpoints", { name: "image-switches", kind: "cloud", baseUrl: `${fake}/cloud/v1`, apiKey: "fake-key" }) as { id: string };
  const model = await api("POST", `/endpoints/${ep.id}/models`, { modelId: "art-model", tools: true }) as { id: string };
  // Hosts and endpoints has no image switches: they are on Image models, where the keyed endpoint's other models wait under Cloud.
  await page.goto(`/#/u/${userId}/models/hosts`);
  const row = page.locator(`[data-endpoint="${ep.id}"]`);
  await row.getByRole("button", { name: /^\d+ models?$/ }).click();
  await expect(row.getByRole("checkbox", { name: /^(Generate|Edit)$/ })).toHaveCount(0);
  await expect(row.getByRole("checkbox", { name: "Enabled: art-model" })).toBeChecked();
  await page.goto(`/#/u/${userId}/models/images`);
  const cloud = page.getByRole("region", { name: "Cloud", exact: true });
  await openGroup(page, "Cloud");
  await cloud.getByText("Other cloud models").click();
  const controls = cloud.locator(`[data-entry="${model.id}"]`);
  await expect(controls.getByRole("checkbox", { name: "Generate" })).not.toBeChecked();
  await controls.getByRole("checkbox", { name: "Generate" }).click();
  // Switched on, it is one of the group's models, closed; it opens to the same switches.
  const imageRow = cloud.locator(`li.img-row[data-entry="${model.id}"]`);
  await imageRow.locator(".lrow-main").click();
  await expect(imageRow.getByRole("checkbox", { name: "Generate" })).toBeChecked();
  await imageRow.getByRole("checkbox", { name: "Edit" }).click();
  await expect(imageRow.getByRole("checkbox", { name: "Edit" })).toBeChecked();
  await imageRow.getByRole("button", { name: "Fast", exact: true }).click();
  await expect(imageRow.getByRole("button", { name: "Fast", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(imageRow.locator(".lrow-main .meta")).toHaveText("generate · edit");
  // Its star is a text model's: pressed, it stays pressed after a reload.
  await imageRow.getByRole("button", { name: /^Star / }).click();
  await expect(imageRow.getByRole("button", { name: /^Unstar / })).toHaveAttribute("aria-pressed", "true");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-switches-${page.viewportSize()!.width}.png` });
  await page.reload();
  await expect(imageRow.getByRole("button", { name: /^Unstar / })).toHaveAttribute("aria-pressed", "true");
  await imageRow.locator(".lrow-main").click();
  await expect(imageRow.getByRole("button", { name: "Fast", exact: true })).toHaveAttribute("aria-pressed", "true");
  await imageRow.getByRole("button", { name: "Quality", exact: true }).click();
  await expect(imageRow.getByRole("button", { name: "Quality", exact: true })).toHaveAttribute("aria-pressed", "true");
  await noHorizontalScroll(page);
  // A thread picks its own image models in Thread settings, from the models that do each.
  await page.goto(`/#/u/${userId}`);
  await newThread(page, "General");
  await send(page, "A quiet pond");
  await expect(page.getByText("You said: A quiet pond")).toBeVisible();
  const settings = await openSettings(page);
  await settings.getByRole("group", { name: "Images and speech" }).locator("summary").click();
  // Tagged Quality above: Quality images lists it, Fast images doesn't.
  await expect(settings.getByRole("combobox", { name: /^Fast images/ }).locator("option", { hasText: "art-model" })).toHaveCount(0);
  const imagesSelect = settings.getByRole("combobox", { name: /^Quality images/ });
  await expect(imagesSelect.locator("option", { hasText: "cloud · art-model · image-switches" })).toHaveCount(1);
  await expect(settings.getByRole("combobox", { name: /^Image upscaling/ }).locator("option", { hasText: "art-model" })).toHaveCount(0);
  // Image translation lists only model hosts' edit recipes: a cloud edit model isn't one.
  const translation = settings.getByRole("combobox", { name: /^Image translation/ });
  await expect(translation.locator("option", { hasText: "art-model" })).toHaveCount(0);
  if (process.env.SCREENSHOTS) { await translation.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SCREENSHOTS}/thread-translation-${page.viewportSize()!.width}.png` }); }
  // Videos sits beside them, listing only host recipes that make clips: a cloud image model isn't one.
  await expect(settings.getByRole("combobox", { name: /^Videos/ }).locator("option", { hasText: "art-model" })).toHaveCount(0);
  await imagesSelect.selectOption({ label: "cloud · art-model · image-switches" });
  await expect(imagesSelect).toHaveValue(model.id);
  await api("DELETE", `/endpoints/${ep.id}`);

  await page.goto(`/#/u/${userId}`);
  await newThread(page, "General");
  await send(page, "An imaginary garden");
  await expect(page.getByText("You said: An imaginary garden")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  let canEdit = true, next = true;
  const asked: unknown[] = [];
  await page.route(`**${base}/messages`, route => route.fulfill({ json: { hasMore: false, messages: [
    { id: `e:${threadId}#1`, n: 1, role: "user", createdAt: "2026-10-12T12:00:00Z", parts: [{ type: "text", text: "An imaginary garden" }] },
    { id: `e:${threadId}#2`, n: 2, role: "assistant", createdAt: "2026-10-12T12:00:01Z", parts: [
      { type: "tool", toolCallId: "refused", name: "image", args: { action: "create", tier: "quality", prompt: "A garden" },
        result: "Image generation was refused (image_refusal).", isError: true,
        imageRefusal: { code: "image_refusal", offeringId: "art", endpointId: "ep" } },
    ] },
  ] } }));
  await page.route(`**${base}/image-calls/refused`, route => {
    if (route.request().method() === "POST") { asked.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ json: { canEdit, userMessage: { n: 1, text: "An imaginary garden" }, ...(next ? { next: { offeringId: "next-art", label: "spare/art" } } : {}) } });
  });
  await page.reload();
  const marker = page.locator('.marker[data-type="tool"]');
  await expect(marker.getByRole("button", { name: "Edit message", exact: true })).toBeVisible();
  await expect(marker).toContainText("The model declined this image.");
  await expect(marker).not.toContainText("image_refusal");
  await expect(marker.getByRole("button", { name: "Try spare/art", exact: true })).toBeVisible();
  await noHorizontalScroll(page);
  if (phone(page)) expect((await marker.getByRole("button", { name: "Resend", exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-refusal-${page.viewportSize()!.width}.png` });
  await marker.getByRole("button", { name: "Edit message", exact: true }).click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("An imaginary garden");
  await marker.getByRole("button", { name: "Resend", exact: true }).click();
  await expect.poll(() => asked).toEqual([{ next: false }]);
  await marker.getByRole("button", { name: "Try spare/art", exact: true }).click();
  await expect.poll(() => asked).toEqual([{ next: false }, { next: true }]);
  canEdit = false; next = false;
  await page.reload();
  await expect(marker.getByRole("button", { name: "Resend", exact: true })).toBeVisible();
  await expect(marker.getByRole("button", { name: "Edit message", exact: true })).toHaveCount(0);
  await expect(marker.getByRole("button", { name: /^Try / })).toHaveCount(0);
});

test("image providers run 3: endpoint facts, five pills and default names", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const base = `/api/u/${userId}`;
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  const ep = await page.evaluate(async ({ base, fake }) => {
    const add = await fetch(`${base}/endpoints`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "keyed-images", kind: "cloud", baseUrl: `${fake}/cloud/v1`, apiKey: "fake-secret-1234" }) });
    if (!add.ok) throw new Error(`add endpoint: ${add.status}`);
    const ep = await add.json();
    await fetch(`${base}/endpoints/${ep.id}/models`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: "art-chat", tools: true, vision: true, image: true, edit: true }) });
    return ep as { id: string };
  }, { base, fake });
  // Only a page fixture for the plan: no sign-in, token refresh, probe or plan call.
  await page.route(`**${base}/models/page`, async route => {
    const response = await fetchReal(route);
    const data = await response.json();
    data.endpoints.push({ id: "fake-plan", name: "ChatGPT", kind: "cloud", api: "chatgpt", baseUrl: "https://api.openai.com/v1", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", planAccount: "ada@example.test", cloudCapabilities: ["Text", "Vision", "Image"], models: [] });
    data.endpoints.push({ id: "fake-codex", name: "Codex", kind: "cloud", api: "codex", baseUrl: "https://chatgpt.com/backend-api", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", cloudCapabilities: ["Text", "Vision"], models: [] });
    data.endpoints.push({ id: "fake-grok", name: "Grok", kind: "cloud", api: "grok", baseUrl: "https://api.x.ai/v1", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", cloudCapabilities: ["Text"], models: [] });
    await route.fulfill({ json: data });
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const row = page.locator(`[data-endpoint="${ep.id}"]`);
  for (const pill of ["cloud", "API key", "Text", "Vision", "Image"]) await expect(row.locator(".pill, .kind").filter({ hasText: new RegExp(`^${pill}$`) })).toBeVisible();
  await expect(row).toContainText("key ••••1234");
  await expect(row).not.toContainText("fake-secret");
  const plan = page.locator('[data-endpoint="fake-plan"]');
  await expect(plan).toContainText("ChatGPT plan · only you · ada@example.test");
  await expect(plan).not.toContainText("https://");
  await expect(plan).not.toContainText("API key");
  await expect(page.locator('[data-endpoint="fake-grok"] .pill').filter({ hasText: /^Image$/ })).toHaveCount(0);
  await expect(page.locator('[data-endpoint="fake-codex"]')).toContainText("Codex plan · only you");
  await expect(page.locator('[data-endpoint="fake-codex"]')).not.toContainText("https://");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-endpoints-${page.viewportSize()!.width}.png`, fullPage: true });
  await page.getByRole("button", { name: "Add endpoint", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: "Add endpoint" });
  await drawer.getByRole("combobox", { name: "Kind", exact: true }).selectOption("chatgpt");
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("ChatGPT");
  await drawer.getByRole("combobox", { name: "Kind", exact: true }).selectOption("codex");
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("Codex");
  await expect(drawer.getByRole("button", { name: "Sign in with Codex", exact: true })).toBeVisible();
  await drawer.getByRole("combobox", { name: "Kind", exact: true }).selectOption("custom");
  await drawer.getByLabel("OpenAI-compatible URL", { exact: true }).fill("https://api.openai.com/v1");
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("OpenAI");
  await drawer.getByLabel("Name", { exact: true }).fill("my-images");
  await drawer.getByRole("combobox", { name: "Kind", exact: true }).selectOption("chatgpt");
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("my-images");
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await page.unroute(`**${base}/models/page`);
  await page.evaluate(async path => { await fetch(path, { method: "DELETE" }); }, `${base}/endpoints/${ep.id}`);
});

test("a plan's limit is cleared from its ⋯", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const base = `/api/u/${userId}`;
  // Only a page fixture for the plan: no sign-in or plan call. Clearing answers as the server would, and the next page read has no limit.
  let limitedUntil: string | undefined = new Date(Date.now() + 45 * 60_000).toISOString();
  await page.route(`**${base}/models/page`, async route => {
    const response = await fetchReal(route);
    const data = await response.json();
    data.endpoints.push({ id: "fake-plan", name: "AdaGPT", kind: "cloud", api: "chatgpt", baseUrl: "https://api.openai.com/v1", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", cloudCapabilities: ["Text", "Vision", "Image"], models: [], ...(limitedUntil ? { limitedUntil } : {}) });
    await route.fulfill({ json: data });
  });
  let cleared = 0;
  await page.route(`**${base}/endpoints/fake-plan/clear-limit`, async route => { cleared++; limitedUntil = undefined; await route.fulfill({ json: {} }); });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const plan = page.locator('[data-endpoint="fake-plan"]');
  await expect(plan).toContainText("Limit reached until");
  await plan.getByRole("button", { name: "Actions for AdaGPT" }).click();
  const items = page.getByRole("menuitem");
  await expect(items.first()).toHaveText("Clear limit");
  // A ⋯ that wrapped to the row's start on a phone opens rightward: the menu stays on screen.
  await items.last().scrollIntoViewIfNeeded();
  const box = (await page.getByRole("menu").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/clear-limit-menu-${page.viewportSize()!.width}.png` });
  await page.getByRole("menuitem", { name: "Clear limit" }).click();
  await expect(plan).not.toContainText("Limit reached");
  expect(cleared).toBe(1);
  await plan.getByRole("button", { name: "Actions for AdaGPT" }).click();
  await expect(page.getByRole("menuitem", { name: "Clear limit" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/clear-limit-done-${page.viewportSize()!.width}.png` });
  await page.unroute(`**${base}/models/page`);
});

test("Claude Console takes a workspace key, reports a refusal and opens its discovered models", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = `/api/u/${userId}`;
  const ep = { id: "fake-console", name: "Claude-Console", api: "claude-console", kind: "cloud", baseUrl: "https://api.anthropic.com/v1",
    hasApiKey: true, keyLast4: "4321", shared: false, unencrypted: false, stale: false, state: "up", cloudCapabilities: ["Text", "Vision"],
    models: [{ id: "fake-console-model", modelId: "claude-example", label: "Claude-Console/claude-example", tools: true, vision: true, status: "listed" }] };
  let saved = false;
  await page.route(`**${api}/models/page`, async route => {
    const response = await fetchReal(route);
    const data = await response.json();
    if (saved) data.endpoints.push(ep);
    await route.fulfill({ json: data });
  });
  const posted: unknown[] = [];
  await page.route(`**${api}/endpoints`, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const input = route.request().postDataJSON();
    posted.push(input);
    if (input.apiKey === "synthetic-4321") { saved = true; await route.fulfill({ json: ep }); }
    else await route.fulfill({ status: 400, json: { error: "Claude Console rejected the API key. Replace it with a valid workspace API key in Models." } });
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  await page.getByRole("button", { name: "Add endpoint", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: "Add endpoint" });
  const kind = drawer.getByRole("combobox", { name: "Kind", exact: true });
  await drawer.getByLabel("API key", { exact: true }).fill("synthetic-custom-key");
  await kind.selectOption({ label: "Claude Console" });
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("Claude-Console");
  await expect(drawer.getByLabel("OpenAI-compatible URL", { exact: true })).toHaveCount(0);
  const key = drawer.getByLabel("API key", { exact: true });
  const save = drawer.getByRole("button", { name: "Save", exact: true });
  await expect(key).toHaveValue("");
  await expect(key).toHaveAttribute("type", "password");
  await expect(save).toBeDisabled();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/claude-console-${page.viewportSize()!.width < 600 ? "phone" : "desktop"}.png` });
  await key.fill("synthetic-rejected");
  await save.click();
  await expect(drawer.getByRole("alert")).toContainText("valid workspace API key");
  await key.fill("synthetic-4321");
  await save.click();
  await expect(drawer).toHaveCount(0);
  expect(posted).toEqual(["synthetic-rejected", "synthetic-4321"].map(apiKey => ({ name: "Claude-Console", api: "claude-console", apiKey })));
  const row = page.locator(`[data-endpoint="${ep.id}"]`);
  await expect(row).toContainText("Claude Console");
  await expect(row).toContainText("key ••••4321");
  await row.getByRole("button", { name: "1 model", exact: true }).click();
  await expect(row.getByText("claude-example", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("complementary", { name: "Edit Claude-Console" });
  await expect(edit.getByLabel("API key", { exact: true })).toHaveValue("");
  await expect(edit.getByLabel("OpenAI-compatible URL", { exact: true })).toHaveCount(0);
  await expect(edit.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});

test("a Claude plan signs in with Claude Code's code, signs out and sets Plain prompt", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const base = `/api/u/${userId}`;
  // Only page fixtures: no Claude Code runs and no plan is called. Each route answers as lyricad would.
  const claude: Record<string, unknown> = { id: "fake-claude", name: "Claude", kind: "cloud", api: "claude", baseUrl: "", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", planAccount: "ada@example.test", cloudCapabilities: ["Text", "Vision"], models: [] };
  let added = false;
  await page.route(`**${base}/models/page`, async route => {
    const response = await fetchReal(route);
    const data = await response.json();
    data.endpoints.push({ id: "fake-plan", name: "AdaGPT", kind: "cloud", api: "chatgpt", baseUrl: "https://api.openai.com/v1", hasApiKey: false, shared: false, unencrypted: false, stale: false, state: "up", models: [] });
    if (added) data.endpoints.push(claude);
    await route.fulfill({ json: data });
  });
  let installed = false;
  await page.route(`**${base}/plans/claude`, route => route.fulfill({ json: { installed } }));
  const starts: unknown[] = [];
  let startAnswer: { status: number; json: unknown } = { status: 409, json: { error: "the home workspace is not mounted" } };
  await page.route(`**${base}/plans/sign-in`, async route => { starts.push(route.request().postDataJSON()); await route.fulfill(startAnswer); });
  const codes: string[] = [];
  await page.route(`**${base}/plans/sign-in/*`, async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { ok: true } });
    const { code } = route.request().postDataJSON() as { code: string };
    codes.push(code);
    if (code === "late") return route.fulfill({ status: 404, json: { error: "this sign-in has ended; start again" } });
    if (code !== "right#code") return route.fulfill({ status: 400, json: { error: "Claude Code refused the sign-in: Invalid code. Please make sure the full code was copied" } });
    added = true; delete claude.signedOut;
    // Long enough to see Waiting for Claude Code.
    await new Promise(r => setTimeout(r, 400));
    await route.fulfill({ json: claude });
  });
  let signOuts = 0;
  await page.route(`**${base}/endpoints/fake-claude/sign-out`, async route => {
    if (++signOuts === 1) return route.fulfill({ status: 409, json: { error: "the home workspace is not mounted" } });
    claude.signedOut = true;
    await route.fulfill({ json: claude });
  });
  const patches: unknown[] = [];
  await page.route(`**${base}/endpoints/fake-claude`, async route => {
    const change = route.request().postDataJSON() as { plainPrompt?: boolean };
    patches.push(change);
    if (change.plainPrompt) claude.plainPrompt = true;
    await route.fulfill({ json: claude });
  });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/built-${name}-${page.viewportSize()!.width < 600 ? "phone" : "desktop"}.png` }); };
  await page.goto(`/#/u/${userId}/models/hosts`);

  // Add endpoint: Claude plan follows Grok plan. Without Claude Code on the server, Not installed stands in for the button.
  await page.getByRole("button", { name: "Add endpoint", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: "Add endpoint" });
  const kind = drawer.getByRole("combobox", { name: "Kind", exact: true });
  await expect(kind.locator("option")).toHaveText(["Custom", "ChatGPT plan", "Codex plan", "Grok plan", "Claude plan", "Claude Console", "OpenRouter"]);
  await kind.selectOption("claude");
  await expect(drawer.getByLabel("Name", { exact: true })).toHaveValue("Claude");
  await expect(drawer.locator(".status-word")).toContainText("Not installed");
  await expect(drawer.getByRole("button", { name: "Sign in with Claude" })).toHaveCount(0);
  installed = true;
  await kind.selectOption("grok");
  await kind.selectOption("claude");
  await drawer.getByLabel("Name", { exact: true }).fill("Claude");
  const signIn = drawer.getByRole("button", { name: "Sign in with Claude", exact: true });

  // A locked home workspace refuses the sign-in in one red line.
  await signIn.click();
  await expect(drawer.getByRole("alert")).toHaveText("The home workspace is not mounted.");
  expect(starts).toEqual([{ plan: "claude", name: "Claude" }]);

  // Started: the page's link, Code, and Finish once Code has text.
  startAnswer = { status: 200, json: { id: "s1", url: "about:blank#claude-sign-in" } };
  await signIn.click();
  await expect(drawer.getByRole("alert")).toHaveCount(0);
  const link = drawer.getByRole("link", { name: "about:blank#claude-sign-in" });
  await expect(link).toHaveAttribute("target", "_blank");
  const code = drawer.getByLabel("Code", { exact: true });
  const finish = drawer.getByRole("button", { name: "Finish", exact: true });
  await expect(finish).toBeDisabled();

  // A refused code: Claude Code's own line, the code kept but disabled, no link, and the sign-in starts again.
  await code.fill("wrong");
  await finish.click();
  await expect(drawer.getByRole("alert")).toHaveText("Invalid code. Please make sure the full code was copied.");
  await expect(code).toBeDisabled();
  await expect(code).toHaveValue("wrong");
  await expect(code).toHaveAttribute("aria-invalid", "true");
  await expect(link).toHaveCount(0);
  await expect(finish).toHaveCount(0);
  await expect(signIn).toBeFocused();

  // A sign-in the server has ended says so under the button.
  await signIn.click();
  await expect(code).toHaveValue("");
  await code.fill("late");
  await finish.click();
  await expect(drawer.getByRole("alert")).toHaveText("Sign-in ended. Start again.");
  await expect(code).toHaveCount(0);

  await signIn.click();
  await code.fill("right#code");
  await noHorizontalScroll(page);
  await shot("sign-in");
  await finish.click();
  await expect(drawer.getByRole("status")).toHaveText("Waiting for Claude Code");
  await expect(drawer).toHaveCount(0);
  expect(codes).toEqual(["wrong", "late", "right#code"]);

  // Its row: the pill, the facts with the account, and Up.
  const row = page.locator('[data-endpoint="fake-claude"]');
  await expect(row.locator(".pill").filter({ hasText: /^Claude plan$/ })).toBeVisible();
  await expect(row).toContainText("Claude plan · only you · ada@example.test");
  await expect(row.locator(".status-word")).toHaveText("Up");

  // Every signed-in plan's ⋯ starts with Sign out, and none offers Sign in again.
  await page.locator('[data-endpoint="fake-plan"]').getByRole("button", { name: "Actions for AdaGPT" }).click();
  await expect(page.getByRole("menuitem").first()).toHaveText("Sign out");
  await expect(page.getByRole("menuitem", { name: "Sign in again" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "Actions for Claude" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  const confirm = row.getByRole("group", { name: "Sign out of Claude" });
  await expect(confirm).toContainText("Sign out of Claude? Its models stop answering until the next sign-in.");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await row.scrollIntoViewIfNeeded();
  await noHorizontalScroll(page);
  await shot("row");
  // Locked, it stays as it was and says why; then it signs out.
  await confirm.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(row.getByRole("alert")).toHaveText("The home workspace is not mounted.");
  await expect(row.locator(".status-word")).toHaveText("Up");
  await confirm.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(row.locator(".status-word")).toHaveText("Signed out");
  await expect(confirm).toHaveCount(0);
  await row.getByRole("button", { name: "Actions for Claude" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);

  // Sign in again is the same sign-in, in its drawer, for that endpoint.
  await page.getByRole("menuitem", { name: "Sign in again" }).click();
  const edit = page.getByRole("complementary", { name: "Edit Claude" });
  await edit.getByRole("button", { name: "Sign in with Claude", exact: true }).click();
  expect(starts.at(-1)).toEqual({ endpointId: "fake-claude" });
  await edit.getByLabel("Code", { exact: true }).fill("right#code");
  await edit.getByRole("button", { name: "Finish", exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(row.locator(".status-word")).toHaveText("Up");

  // Edit: Name and Plain prompt, off by default, under one Save.
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const plain = edit.getByRole("checkbox", { name: "Plain prompt" });
  await expect(plain).not.toBeChecked();
  await expect(edit.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await plain.check();
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit).toHaveCount(0);
  expect(patches).toEqual([{ plainPrompt: true }]);

  // Remove says Claude Code is signed out too.
  await row.getByRole("button", { name: "Actions for Claude" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(page.getByRole("dialog")).toContainText("Its models leave every list that names them, and Claude Code on this server is signed out.");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

  // On a server without Claude Code, the row says Not installed.
  claude.notInstalled = true;
  await page.reload();
  await expect(row.locator(".status-word")).toContainText("Not installed");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("spend share popovers and Call history project filter", async ({ page, baseURL }, testInfo) => {
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async userId => {
    const api = async (path: string, data?: unknown) => {
      const res = await fetch(`/api/u/${userId}${path}`, { method: data ? "POST" : "GET", headers: { "content-type": "application/json" }, body: data ? JSON.stringify(data) : undefined });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return res.json();
    };
    const t = await api("/threads", { pool: "general", project: true, title: "Usage project" });
    await fetch(`/api/u/${userId}/threads/general/${encodeURIComponent(t.id)}/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ localOnly: true }) });
    await api(`/threads/general/${encodeURIComponent(t.id)}/messages`, { text: "steps: done Read; doing Write; todo Check" });
    return t;
  }, userId);
  await expect.poll(() => page.evaluate(async ({ userId, id }) => (await (await fetch(`/api/u/${userId}/threads/general/${encodeURIComponent(id)}/usage`)).json()).tokens, { userId, id: project.id })).toBeGreaterThan(0);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);
  if (phone(page)) await page.getByRole("button", { name: /^Threads/ }).click();
  await page.getByRole("button", { name: /^[\d.,]+[kM]? tokens$/ }).click();
  await expect(page.getByTitle("Counts every request, cached reads included.").first()).toBeVisible();
  // Input, output and total tokens, then GPU time.
  await expect(page.locator(".usage-head").first()).toHaveText(/^ModelInputOutputTotalCachedGPU time$/);
  await expect(page.getByText("By thread", { exact: true })).toBeVisible();
  await expect(page.getByText("This chat", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `/tmp/spend-share-${testInfo.project.name}.png` });
  await page.getByRole("link", { name: "Recent calls", exact: true }).last().click();
  // The select, not the thread header's Project button, which can still be on screen while Recent calls opens.
  const filter = page.getByRole("combobox", { name: "Project", exact: true });
  await expect(filter).toHaveValue(`general/${project.id}`);
  await page.reload();
  await expect(filter).toHaveValue(`general/${project.id}`);
  // Recent calls keeps its own project list when the sidebar hides projects.
  await page.evaluate(async userId => {
    await fetch(`/api/u/${userId}/me/display`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ projects: "none" }) });
  }, userId);
  await page.reload();
  await expect(filter).toHaveValue(`general/${project.id}`);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(async userId => {
    await fetch(`/api/u/${userId}/me/display`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ projects: "all" }) });
  }, userId);
});


test("project welcome and fold in", async ({ page, baseURL }) => {
  const user = { id: await enter(page, baseURL!) };
  const origin = baseURL!;
  const api = async (method: string, path: string, data?: unknown) => {
    return page.evaluate(async ({ method, path, data }) => {
      const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
      return r.json();
    }, { method, path, data });
  };
  const u = `/api/u/${user.id}`;
  const ep = await api("POST", `${u}/endpoints`, { name: "fake", kind: "local", baseUrl: `http://127.0.0.1:${Number(new URL(origin).port) + 10}/local/v1` });
  const found = await api("POST", `${u}/endpoints/${ep.id}/discover`);
  await api("PUT", `${u}/columns/general/chat`, { model: { offeringId: found.models[0].id } });
  const a = await api("POST", `${u}/threads`, { pool: "general", title: "Garden notes" });
  const b = await api("POST", `${u}/threads`, { pool: "general", title: "Seed catalogue" });
  await api("PATCH", `${u}/threads/general/${encodeURIComponent(a.id)}/settings`, { hosts: ["garden.example"], internet: true });
  const p = await api("POST", `${u}/threads`, { pool: "general", project: true, title: "Garden" });
  await api("PATCH", `${u}/threads/general/${encodeURIComponent(p.id)}/settings`, { hosts: [], internet: false });
  await page.goto(`/#/u/${user.id}/t/general/${encodeURIComponent(p.id)}`);
  const width = page.viewportSize()!.width;
  await expect(page.getByRole("button", { name: "Set up from recent work" })).toBeVisible();
  await expect(page.getByText("First steps", { exact: true })).toBeVisible();
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/welcome-${width}.png` });
  await page.getByRole("button", { name: "Set up from recent work" }).click();
  await expect(page.getByRole("dialog").getByLabel("Garden notes")).toBeChecked();
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/dialog-${width}.png` });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Set up from recent work" })).toBeFocused();
  await page.getByRole("button", { name: "Set up from recent work" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Set up from recent work" })).toBeFocused();
  await api("POST", `${u}/threads/general/${encodeURIComponent(p.id)}/messages`, { text: `fold: ${a.id}, ${b.id}` });
  await expect(page.getByRole("group", { name: "Fold in", exact: true })).toBeVisible();
  await expect(page.getByText("Loses", { exact: false }).first()).toBeVisible();
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/fold-in-${width}.png` });
  const card = page.getByRole("group", { name: "Fold in", exact: true });
  const overview = async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}/overview`)).threads;
  const dialog = page.getByRole("dialog");
  // Nothing folds before the dialog confirms it; Cancel leaves the thread where it was.
  await card.getByRole("button", { name: "Fold in", exact: true }).first().click();
  await expect(dialog.getByRole("heading", { name: /^Fold Garden notes into Garden\?$/ })).toBeVisible();
  await expect(dialog.getByText("A thread can't be taken out of a project once it's in.")).toBeVisible();
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/fold-dialog-${width}.png` });
  // The agent's reply ends while the dialog is open: the stored copy replaces the live one, and the dialog stays.
  await expect(page.getByText("Suggested.", { exact: true })).toBeVisible();
  await expect.poll(async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).busy).toBe(false);
  await expect(dialog.getByRole("heading", { name: /^Fold Garden notes into Garden\?$/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await overview()).toHaveLength(0);
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(a.id)}`)).parent).toBeUndefined();
  // Confirming with the access box ticked grants the losses, then folds.
  await card.getByRole("button", { name: "Fold in", exact: true }).first().click();
  await dialog.getByRole("checkbox", { name: /^Give Garden access to these/ }).check();
  await dialog.getByRole("button", { name: "Fold in", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await overview()).length).toBe(1);
  await expect(page.getByText("Loses", { exact: false })).toHaveCount(0);
  await card.getByRole("button", { name: /^Fold in all/ }).click();
  await expect(dialog.getByRole("heading", { name: /^Fold 1 thread/ }).or(dialog.getByRole("heading", { name: /^Fold Seed catalogue into/ }))).toBeVisible();
  await dialog.getByRole("button", { name: "Fold in", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await overview()).toHaveLength(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  // A suggested thread deleted since: the count is the rows the card can fold, and Cancel stays after a reload.
  const c = await api("POST", `${u}/threads`, { pool: "general", title: "Compost log" });
  const gone = await api("POST", `${u}/threads`, { pool: "general", title: "Old beds" });
  await api("POST", `${u}/threads/general/${encodeURIComponent(p.id)}/messages`, { text: `fold: ${c.id}, ${gone.id}` });
  await expect(card.getByText("Old beds", { exact: true })).toBeVisible();
  // The agent's reply ends two seconds after the card: wait for it, as the stored copy then replaces the card's buttons, and a
  // Cancel clicked on the old one does nothing.
  await expect.poll(async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).busy).toBe(false);
  await api("DELETE", `${u}/threads/general/${encodeURIComponent(gone.id)}`);
  await page.reload();
  const left = card.filter({ hasText: "Compost log" });
  await expect(left.locator(".plan-head .num")).toHaveText("1");
  await expect(left.getByRole("button", { name: /^Fold in all/ })).toHaveText("Fold in all 1");
  // Cancel takes the bar with the card, and the card stays gone after a reload.
  await page.locator(".scroll").evaluate(e => e.scrollTo(0, 0));
  await expect(page.locator(".pending-bar")).toHaveText("Suggestions waiting for your answer");
  // Clicked where it is, out of view, as the bar stays only while the card is off screen.
  await left.getByRole("button", { name: "Cancel", exact: true }).evaluate((b: HTMLElement) => b.click());
  await expect(card).toHaveCount(0);
  await expect(page.locator(".pending-bar")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Suggested.", { exact: true }).last()).toBeVisible();
  await expect(card).toHaveCount(0);
  await api("POST", `${u}/threads/general/${encodeURIComponent(p.id)}/messages`, { text: "draft: Keep a planting journal" });
  // The draft card's own link (the header has none since the overview took it).
  await expect(page.getByRole("link", { name: "Project settings", exact: true }).last()).toBeVisible();
  await page.getByRole("link", { name: "Project settings", exact: true }).last().click();
  // A draft fills Instructions only: the project has no Goal box.
  await expect(page.getByRole("textbox", { name: "Goal", exact: true })).toHaveCount(0);
  const instructions = page.getByRole("textbox", { name: /^Instructions/ });
  await expect(instructions).toHaveValue("Keep a planting journal");
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).instructions).toBeUndefined();
  await instructions.fill("Keep a planting journal for the herbs");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  // Save applies the draft as edited, and the draft is gone.
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).instructions).toBe("Keep a planting journal for the herbs");
  await expect(page.getByRole("button", { name: "Discard draft" })).toHaveCount(0);
  // Discard draft puts Instructions back to what is saved. The next draft comes once the agent's reply has ended and the page is idle.
  await expect.poll(async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).busy).toBe(false);
  await page.waitForTimeout(1500);
  await api("POST", `${u}/threads/general/${encodeURIComponent(p.id)}/messages`, { text: "draft: Keep a pruning journal" });
  await expect(instructions).toHaveValue("Keep a pruning journal");
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(instructions).toHaveValue("Keep a planting journal for the herbs");
  const askFirst = page.getByRole("checkbox", { name: "Ask first", exact: true });
  await expect(askFirst).not.toBeChecked();
  // Ask first saves with the section's Save, as the fields beside it do.
  await askFirst.click();
  await expect(askFirst).toBeChecked();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).projectSettings.askFirstInstructions).toBe(true);
  // Untitled, as a new project is: the Plan thread names it as the project chat, not "an untitled thread".
  const empty = await api("POST", `${u}/threads`, { pool: "general", project: true });
  await page.goto(`/#/u/${user.id}/t/general/${encodeURIComponent(empty.id)}`);
  await page.getByRole("button", { name: "Make a plan", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Plan", exact: true })).toBeVisible();
  await expect(page.getByText("Child thread of the project chat")).toBeVisible();
  await expect(page.getByText("Message received from the project chat")).toBeVisible();
  const planned = await api("GET", `${u}/threads/general/${encodeURIComponent(empty.id)}/overview`);
  expect(planned.threads.map((t: { title: string }) => t.title)).toEqual(["Plan"]);
  // The Plan thread suggests the threads its plan needs on a card of its own; Start makes them in the project.
  await send(page, "suggest: Seed trays");
  const suggested = page.getByRole("group", { name: "Suggested threads" });
  await expect(suggested.getByRole("listitem")).toHaveCount(1);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/plan-suggested-${page.viewportSize()!.width}.png` });
  await suggested.getByRole("button", { name: "Start", exact: true }).click();
  await expect(suggested.getByRole("link", { name: "Open" })).toBeVisible();
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(empty.id)}/overview`)).threads.map((t: { title: string }) => t.title).sort()).toEqual(["Plan", "Seed trays"]);
  await page.goto(`/#/u/${user.id}/t/general/${encodeURIComponent(empty.id)}`);
  await expect(page.locator(".tcard").getByRole("link", { name: "Plan", exact: true })).toBeVisible();
  const source = await api("POST", `${u}/threads`, { pool: "general", title: "Recent planting" });
  const setup = await api("POST", `${u}/threads`, { pool: "general", project: true, title: "Seedlings" });
  await page.goto(`/#/u/${user.id}/t/general/${encodeURIComponent(setup.id)}`);
  await page.getByRole("button", { name: "Set up from recent work" }).click();
  const options = page.getByRole("dialog").getByRole("checkbox");
  // The list loads after the dialog opens, and earlier tests leave threads: wait for the rows, then untick them all.
  await expect(page.getByRole("dialog").getByRole("checkbox", { name: "Recent planting" })).toBeVisible();
  for (const option of await options.all()) await option.uncheck();
  await page.getByRole("dialog").getByRole("checkbox", { name: "Recent planting" }).check();
  const sent = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/messages"));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  expect((await sent).postDataJSON().recentThreadIds).toEqual([source.id]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto(`/#/u/${user.id}/t/general/${encodeURIComponent(source.id)}`);
  await page.getByRole("button", { name: "Thread actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Make project…" })).toHaveAttribute("title", "Turns this thread into a project.");
  const continuation = page.getByRole("menuitem", { name: "Continue as project" });
  await expect(continuation).toHaveAttribute("title", "Starts a new project from this thread; the thread stays.");
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Start a project from Recent planting?" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Continue as project", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Project settings", exact: true })).toBeVisible();
  expect((await api("GET", `${u}/threads/general/${encodeURIComponent(source.id)}`)).project).toBeFalsy();
});

test("move to project confirms children and losses, filters pools and local-only destinations", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = async (method: string, path: string, data?: unknown) => page.evaluate(async ({ method, path, data }) => {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  }, { method, path, data });
  const u = `/api/u/${userId}`;
  const create = (pool: string, title: string, project = false) => api("POST", `${u}/threads`, { pool, title, project });
  const source = await create("general", "Seed notes");
  await api("POST", `${u}/threads/general/${encodeURIComponent(source.id)}/messages`, { text: "Seed notes for spring." });
  await expect.poll(async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(source.id)}`)).busy).toBe(false);
  const child = await api("POST", `${u}/threads/general/${encodeURIComponent(source.id)}/messages/1/branch`, { title: "Watering" });
  const garden = await create("general", "Orchard", true);
  const cloud = await create("general", "Cloud orchard", true);
  const secret = await create("private", "Private orchard", true);
  const privateSource = await create("private", "Private notes");
  const path = (pool: string, id: string) => `${u}/threads/${pool}/${encodeURIComponent(id)}`;
  await api("PATCH", `${path("general", garden.id)}/settings`, { localOnly: true, hosts: [], internet: false });
  await api("PATCH", `${path("general", source.id)}/settings`, { hosts: ["garden.example"], internet: true });
  const open = async (pool: string, id: string) => {
    await page.goto(`/#/u/${userId}/t/${pool}/${encodeURIComponent(id)}`);
    await page.getByRole("button", { name: "Thread actions", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /^Move to project/ })).toBeVisible();
    await page.getByRole("menuitem", { name: /^Move to project/ }).click();
  };
  await open("general", source.id);
  await expect(page.getByRole("menuitem", { name: "Orchard", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Cloud orchard", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Private orchard", exact: true })).toHaveCount(0);
  const width = page.viewportSize()!.width;
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/move-flyout-${width}.png` });
  await page.getByRole("menuitem", { name: "Orchard", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Move Seed notes to Orchard?" })).toBeVisible();
  await expect(dialog).toContainText("Watering");
  await expect(dialog).toContainText("Cloud models");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  expect((await api("GET", path("general", source.id))).parent).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/move-confirm-${width}.png` });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await api("GET", path("general", source.id))).parent).toBeUndefined();
  await open("general", source.id);
  await page.getByRole("menuitem", { name: "Orchard", exact: true }).click();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(garden.id)));
  expect((await api("GET", path("general", source.id))).parent).toBe(garden.id);
  expect((await api("GET", path("general", child.id))).parent).toBe(garden.id);
  expect((await api("GET", `${path("general", source.id)}/settings`)).localOnly).toBe(true);
  expect((await api("GET", `${path("general", garden.id)}/settings`)).network.hosts).toContain("garden.example");
  await open("private", privateSource.id);
  await expect(page.getByRole("menuitem", { name: "Private orchard", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Orchard", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Cloud orchard", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const local = await create("general", "Local notes");
  await api("PATCH", `${path("general", local.id)}/settings`, { localOnly: true });
  await open("general", local.id);
  await expect(page.getByRole("menuitem", { name: "Orchard", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Cloud orchard", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await api("PATCH", path("general", garden.id), { hidden: true });
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(local.id)}`);
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /^Move to project/ })).toHaveCount(0);
});

test("question cards answer in chat and Notifications and close on words", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "ask: How much should we plant?");
  const card = page.locator(".question-card").filter({ hasText: "How much should we plant?" });
  await expect(card.getByRole("button", { name: /^Small/ })).toBeEnabled();
  // The card answers while the agent writes; its stored copy takes the live one's place after the turn ends, a moment
  // after Stop goes, so a measurement that lands on the live copy as it leaves is taken again.
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: /^Small/ })).toHaveClass("primary");
  await expect(card).toContainText("Plant a small bed first.");
  await noHorizontalScroll(page);
  if (phone(page)) await expect(async () => {
    const options = (await card.locator(".question-options").boundingBox())!;
    for (const button of await card.getByRole("button").all()) {
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(Math.round(box.width)).toBe(Math.round(options.width));
    }
  }).toPass();
  const width = page.viewportSize()!.width;
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/question-open-${width}.png` });
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const answered = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/questions/"));
  await card.getByRole("button", { name: /^Small/ }).click();
  const answer = await answered;
  expect(answer.status()).toBe(204);
  await expect(card.locator(".question-result")).toHaveText("Small");
  await expect(card.getByRole("button")).toHaveCount(0);
  expect(await page.evaluate(async url => (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ option: 0 }) })).status, answer.url())).toBe(409);
  await page.reload();
  await expect(card.locator(".question-result")).toHaveText("Small");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/question-answered-${width}.png` });
  await send(page, "ask: Which bed comes next?");
  const next = page.locator(".question-card").filter({ hasText: "Which bed comes next?" });
  await expect(next.getByRole("button").first()).toBeEnabled();
  await page.goto(`/#/u/${userId}/notifications`);
  const row = page.locator(".nquestion").filter({ hasText: "Which bed comes next?" });
  await expect(row).toContainText("Choose the scope for the garden.");
  // Each button's tooltip carries its consequence.
  await expect(row.getByRole("button").first()).toHaveText("Small");
  await expect(row.getByRole("button").first()).toHaveAttribute("title", "Plant a small bed first.");
  await expect(row.getByRole("button", { name: /^Large/ })).toHaveAttribute("title", "Plant the whole garden.");
  await expect(row.locator(".nkind").getByRole("link", { name: "Open thread" })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/question-notifications-${width}.png` });
  await row.getByRole("button", { name: /^Large/ }).click();
  await expect(row).toHaveCount(0);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(threadId)}`);
  await expect(next.locator(".question-result")).toHaveText("Large");
  await send(page, "ask: What about the herbs?");
  const herbs = page.locator(".question-card").filter({ hasText: "What about the herbs?" });
  await expect(herbs.getByRole("button").first()).toBeEnabled();
  await send(page, "Use pots for the herbs.");
  // The streamed turn and its stored copy can both show for a moment after a send.
  await expect(herbs).toHaveCount(1);
  await expect(herbs).toContainText("Answered in words.");
  expect(await page.evaluate(async base => (await fetch(`${base}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "[Answer to q:1]" }) })).status, base)).toBe(400);
});

test("a question card answers while the agent's reply is still being written", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // "slowly" streams the agent's reply after the card in pieces, so the card shows while the agent still writes.
  await send(page, "ask: Is the soil ready, slowly?");
  const card = page.locator(".question-card").filter({ hasText: "Is the soil ready, slowly?" });
  await expect(card.getByRole("button", { name: /^Small/ })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/question-while-writing-${page.viewportSize()!.width}.png` });
  await card.getByRole("button", { name: /^Small/ }).click();
  await expect(card.locator(".question-result")).toHaveText("Small");
  // The answer joins the running turn as the person's own words, its mark never shown.
  await expect(page.locator(".msg.user .body").filter({ hasText: /^Small$/ }).first()).toBeVisible();
  await expect(page.locator(".msg.user").filter({ hasText: "[Answer to q:" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(card.locator(".question-result")).toHaveText("Small");
});

test("a run card's Notifications row opens the card in place and takes the password there", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  // run_as_root is offered only to a thread with a machine: grant the fixture's "box" once the thread exists.
  await send(page, "hello");
  await expect(page.getByText("You said: hello")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  expect((await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/machine-fixture`, { data: { userId } })).status()).toBe(204);
  const settings = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}/settings`;
  expect(await page.evaluate(async url => (await fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ machines: ["box"] }) })).status, settings)).toBe(200);
  await send(page, "root: Installs the print service.");
  await expect(page.locator(".question-card").filter({ hasText: "Run as root on box?" })).toContainText("Installs the print service.");
  await page.goto(`/#/u/${userId}/notifications`);
  const row = page.locator(".nquestion").filter({ hasText: "Run as root on box?" });
  // The row says what the card says (the agent's reason), and doesn't answer it: Done and Not now live on the card.
  await expect(row).toContainText("Installs the print service.");
  await expect(row.getByRole("button", { name: "Show card", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(row.getByRole("button", { name: "Show card", exact: true })).toHaveAttribute("title", "Asks for: Password");
  await expect(row.getByRole("button", { name: /^Done/ })).toHaveCount(0);
  await expect(row.locator(".nkind").getByRole("link", { name: "Open thread" })).toBeVisible();
  const width = page.viewportSize()!.width;
  await row.getByRole("button", { name: "Show card", exact: true }).click();
  const shown = row.locator(".question-card");
  await expect(shown).toBeVisible();
  await expect(row.getByRole("button", { name: "Hide card", exact: true })).toHaveAttribute("aria-expanded", "true");
  // The card itself: Run with the password field, Done with its own meaning only, each consequence in the open.
  await expect(shown.getByRole("button", { name: /^Done/ })).toBeVisible();
  await expect(shown).toContainText("Already run by hand. The agent checks the result and carries on.");
  await expect(shown).toContainText("Nothing runs. The agent reports what is blocked.");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/run-card-notifications-${width}.png` });
  await shown.locator("input[type=password]").fill("pw-for-the-fixture-run");
  const ran = page.waitForResponse(r => r.request().method() === "POST" && r.url().includes("/run"));
  await shown.getByRole("button", { name: /^Run/ }).click();
  const res = await ran;
  expect(res.status()).toBe(200);
  expect((await res.json() as { job: string }).job).toBe("j-fixture");
  // The run's answer closes the card in place, as in the thread; the row stays until the question closes.
  await expect(shown).toContainText("Run");
  await expect(row).toBeVisible();
});


/**
 * What the project page saw while the card should turn "Waiting on you": each /overview answer (the card's state and
 * whether it carries the question), each failed /overview request, and every stream event with the stream's opens and
 * errors. The card stuck on "Working" on a phone in CI three times (#692, run 42168922052): the overview answers that
 * carried the question were dropped because a newer reload had started, which never came back. useLoad now shows any
 * answer newer than the one shown, and the test below forces that race; a failure still prints these.
 */
async function watchProjectCard(page: Page, title: string) {
  const start = Date.now();
  const log: string[] = [];
  const at = () => `${Date.now() - start}ms`;
  page.on("response", async (r) => {
    if (!r.url().includes("/overview")) return;
    const body = await r.json().catch(() => undefined) as { threads?: { title?: string; state?: string; question?: unknown; needsYou?: boolean }[] } | undefined;
    const t = body?.threads?.find((x) => x.title === title);
    log.push(`${at()} overview ${r.status()} ${t ? `state=${t.state} question=${!!t.question} needsYou=${!!t.needsYou}` : "no card"}`);
  });
  page.on("requestfailed", (r) => { if (r.url().includes("/overview")) log.push(`${at()} overview failed: ${r.failure()?.errorText}`); });
  await page.addInitScript(() => {
    const w = window as unknown as { __streamLog: string[] };
    w.__streamLog = [];
    const t0 = Date.now();
    const proto = EventSource.prototype as unknown as { addEventListener: (this: EventSource, type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => void };
    const add = proto.addEventListener;
    proto.addEventListener = function (this: EventSource, type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) {
      if (type === "hello") {
        this.addEventListener("open", () => w.__streamLog.push(`${Date.now() - t0}ms open ${this.url.split("/").slice(-2).join("/")}`));
        this.addEventListener("error", (e) => { if (!(e instanceof MessageEvent)) w.__streamLog.push(`${Date.now() - t0}ms stream error, readyState ${this.readyState}`); });
      }
      return add.call(this, type, (e: Event) => {
        const data = (e as MessageEvent<string>).data;
        if (typeof data === "string") {
          let note = "";
          try { const d = JSON.parse(data) as { status?: string; threadId?: string }; note = [d.status, d.threadId].filter(Boolean).join(" "); } catch { /* not JSON */ }
          w.__streamLog.push(`${Date.now() - t0}ms ${type}${note ? ` ${note}` : ""}`);
        }
        if (typeof fn === "function") fn.call(this, e); else fn.handleEvent(e);
      }, opts);
    };
  });
  return {
    /** Runs `check`; if it fails, adds the overview answers and stream events to its error. */
    async explain(check: () => Promise<void>) {
      try { await check(); } catch (err) {
        const stream = await page.evaluate(() => (window as unknown as { __streamLog?: string[] }).__streamLog ?? []).catch(() => [] as string[]);
        (err as Error).message += `\n\nOverview answers:\n${log.join("\n") || "(none)"}\n\nStream events:\n${stream.join("\n") || "(none)"}`;
        throw err;
      }
    },
  };
}

test("project question cards answer in place and withdraw on Resolve", async ({ page, baseURL }) => {
  const watch = await watchProjectCard(page, "Planting scope");
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async userId => {
    const r = await fetch(`/api/u/${userId}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "Question garden" }) });
    if (!r.ok) throw new Error(`Create project: ${r.status}`);
    return r.json();
  }, userId);
  // CI's race (run 42168922052): the overview that first carries the question comes back after the next one was sent,
  // and that next one never comes back. Here the first answer with the question waits a second and a half, while
  // the turn's later events send more; those are held until the card has turned. It must still show.
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let asked = false;
  await page.route("**/overview", async (route) => {
    if (asked) { await released; return route.continue(); }
    const response = await fetchReal(route);
    const body = await response.text();
    if (!body.includes("\"question\"")) return route.fulfill({ response, body });
    asked = true;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return route.fulfill({ response, body });
  });
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);
  await send(page, "start ask: Planting scope");
  const card = page.locator(".tcard").filter({ has: page.locator(".tcard-title", { hasText: "Planting scope" }) });
  await watch.explain(() => expect(card).toContainText("Waiting on you"));
  release();
  await expect(card.getByRole("button", { name: /^Small/ })).toBeEnabled();
  const childId = threadIdOf((await card.locator(".tcard-title").getAttribute("href"))!);
  const projectBase = `/api/u/${userId}/threads/general/${encodeURIComponent(project.id)}`;
  await expect.poll(() => page.evaluate(async path => (await (await fetch(path)).json()).busy, projectBase)).toBe(false);
  const wakes = await page.evaluate(async path => {
    const { messages } = await (await fetch(`${path}/messages`)).json();
    return messages.filter((m: { role: string; parts: { type: string; text?: string }[] }) => m.role === "assistant" && m.parts.some(p => p.type === "text" && p.text?.includes("You said: Read the child thread notices"))).length;
  }, projectBase);
  expect(wakes).toBe(1);

  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/question-project-${page.viewportSize()!.width}.png` });
  await card.getByRole("button", { name: /^Small/ }).click();
  await expect(card.locator(".question-card")).toHaveCount(0);
  await expect(card).not.toContainText("Waiting on you");
  expect(page.url()).toContain(encodeURIComponent(project.id));
  await sendTo(page, userId, childId, "ask twice: Which herbs?");
  const childBase = `/api/u/${userId}/threads/general/${encodeURIComponent(childId)}`;
  await expect.poll(() => page.evaluate(async path => (await (await fetch(path)).json()).busy, childBase)).toBe(false);
  await expect.poll(() => page.evaluate(async path => (await (await fetch(`${path}/messages`)).json()).questions.length, childBase)).toBe(3);
  await expect(card.getByRole("button", { name: /^Small/ })).toBeEnabled();
  await card.getByRole("button", { name: "Actions for Planting scope" }).click();
  await card.getByRole("menuitem", { name: "Resolve", exact: true }).click();
  await expect(card).toContainText("Resolved");
  await expect(card).not.toContainText("Waiting on you");
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(childId)}`);
  await expect(page.locator(".question-result").filter({ hasText: "Withdrawn." })).toHaveCount(2);
});


// #988: the two waits a project card shows look the same and are not. A bare `needsYou` status answers to the
// project chat; a card waits for the person alone. Both are watched live, with no reload, on one thread card.
test("a project thread's bare waiting status answers to its chat, while its card waits for the person", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async (userId) => {
    const r = await fetch(`/api/u/${userId}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "Coordination garden" }) });
    if (!r.ok) throw new Error(`Create project: ${r.status}`);
    return r.json();
  }, userId);
  // A look's line is sent as the project chat's message, so it would settle the status too: off, so only the
  // chat's own reply is under test here.
  await page.evaluate(async (path) => {
    const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ watchThreads: false }) });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(project.id)}`);
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(project.id)}`;
  const busy = (path: string) => page.evaluate(async (p) => (await (await fetch(p)).json()).busy, path);
  const turns = (path: string) => page.evaluate(async (p) => ((await (await fetch(`${p}/messages`)).json()).messages as { role: string }[]).filter((m) => m.role === "assistant").length, path);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);

  // Status: the thread says it waits on the person, and the project chat's reply reaches it and settles that, so
  // the card stops saying Waiting on you without the person visiting.
  await send(page, "start need: Router choice");
  await expect(page.getByText("Started it.")).toBeVisible();
  const card = page.locator(".tcard").filter({ has: page.locator(".tcard-title", { hasText: "Router choice" }) });
  await expect(card).toHaveAttribute("data-pending", "Thread");
  await expect(card.locator(".tstate")).toHaveText("Waiting on you");
  await expect(card.getByText(/^Waits on you: Blocked on the router choice/)).toBeVisible();
  const width = page.viewportSize()!.width;
  // The card is the surface under test: put it in view, so a capture shows its state word and line. The chat's wake
  // turn may still be drawing it again, which detaches the element mid-scroll: scroll again until it holds.
  await expect(async () => { await card.scrollIntoViewIfNeeded({ timeout: 1000 }); }).toPass();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/attention-waiting-${width}.png` });
  const childId = threadIdOf((await card.locator(".tcard-title").getAttribute("href"))!);
  const childBase = `/api/u/${userId}/threads/general/${encodeURIComponent(childId)}`;
  await expect.poll(() => busy(base)).toBe(false);
  const statusTurns = await turns(childBase);
  await send(page, `tell ${childId}: Ask her which router, then.`);
  await expect(page.getByText("Sent it.")).toBeVisible();
  await expect(card.locator(".tstate")).not.toHaveText("Waiting on you");
  await expect(card).not.toHaveAttribute("data-pending", "Thread");
  await expect.poll(() => turns(childBase), { timeout: 20_000 }).toBeGreaterThan(statusTurns);
  await card.scrollIntoViewIfNeeded();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/attention-settled-${width}.png` });

  // A card: the one question stays pending through the chat's prose, which is kept in the thread instead of
  // starting a turn, and only the person's answer on the card releases it.
  await expect.poll(() => busy(childBase)).toBe(false);
  await sendTo(page, userId, childId, "ask: Which router?");
  const question = card.locator(".question-card").filter({ hasText: "Which router?" });
  await expect(question.getByRole("button", { name: /^Small/ })).toBeEnabled();
  await expect(card.locator(".tstate")).toHaveText("Waiting on you");
  await card.scrollIntoViewIfNeeded();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/card-open-${width}.png` });
  // Both turns are done before the count: a message that reaches a running turn is steered into it, not held.
  await expect.poll(() => busy(base)).toBe(false);
  await expect.poll(() => busy(childBase)).toBe(false);
  const before = await turns(childBase);
  await send(page, `tell ${childId}: Edge, that's a yes from me.`);
  await expect(page.getByText("Sent it.")).toBeVisible();
  await expect(card.locator(".question-card")).toHaveCount(1);
  await expect(question.getByRole("button", { name: /^Small/ })).toBeEnabled();
  await expect(card.locator(".tstate")).toHaveText("Waiting on you");
  await expect.poll(() => busy(childBase)).toBe(false);
  expect(await turns(childBase)).toBe(before);
  // The person answers on the card, here in the project chat: the thread wakes and reads what waited in it.
  await question.getByRole("button", { name: /^Small/ }).click();
  await expect(card.locator(".question-card")).toHaveCount(0);
  await expect(card.locator(".tstate")).not.toHaveText("Waiting on you");
  await expect.poll(() => turns(childBase), { timeout: 20_000 }).toBeGreaterThan(before);
  await card.scrollIntoViewIfNeeded();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/card-answered-${width}.png` });
  await noHorizontalScroll(page);
});

test("private question Notifications keep their pool and answer the card", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "Private");
  await send(page, "ask: Which private garden?");
  await expect(page.locator(".question-card").getByRole("button").first()).toBeEnabled();
  const threadURL = page.url();
  await page.goto(`/#/u/${userId}/notifications`);
  await page.getByRole("combobox", { name: /^Where/ }).selectOption("private");
  const row = page.locator(".nquestion").filter({ hasText: "Which private garden?" });
  await expect(row).toContainText("private");
  await row.getByRole("checkbox").check();
  await expect(page.locator(".bulk").getByRole("button", { name: /^Small|^Large/ })).toHaveCount(0);
  await row.getByRole("button", { name: /^Small/ }).click();
  await expect(row).toHaveCount(0);
  await page.goto(threadURL);
  await expect(page.locator(".question-result")).toHaveText("Small");
});


// Principles 6 and 2: exercise the browser contract with a local receiver only.
// Sender, validation and encrypted persistence are covered by daemon/test/push.test.ts.
test("Push settings: save, test, failure and turn off", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  let status = 204;
  const bodies: string[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    res.writeHead(status); res.end();
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address() as { port: number };
  const destination = `http://127.0.0.1:${address.port}/fake-topic`;
  let info: import("../src/api.ts").PushInfo = { host: "", path: "", set: false, token: false, link: false };
  let saved: unknown;
  await page.route(`**/api/u/${userId}/push{,/test}`, async route => {
    const request = route.request();
    if (request.url().endsWith("/test")) {
      const response = await fetch(destination, { method: "POST", body: "Test from Lyrica." });
      if (response.ok) {
        delete info.lastFailure;
        return route.fulfill({ status: 204 });
      }
      info.lastFailure = { at: "2026-10-18T14:02:00Z", status: response.status };
      return route.fulfill({ status: 502, json: { status: response.status, reason: "Receiver refused the push." } });
    }
    if (request.method() === "PUT") {
      saved = request.postDataJSON();
      const data = saved as { url: string; token: string; link: boolean };
      expect(data.url).toBe(destination);
      info = { host: new URL(destination).host, path: "/•••", set: true, token: !!data.token, link: data.link };
    }
    if (request.method() === "DELETE") {
      info = { host: "", path: "", set: false, token: false, link: false };
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: info });
  });
  try {
    await page.goto(`/#/u/${userId}/settings/push`);
    const section = page.getByRole("region", { name: "Push", exact: true });
    const url = section.getByLabel("URL", { exact: true });
    const token = section.getByLabel("Token");
    await expect(section.getByLabel("Include a link")).not.toBeChecked();
    await expect(token).toHaveAttribute("type", "password");
    await url.fill(destination);
    await token.fill("fake-push-token");
    await section.getByLabel("Include a link").check();
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await expect(url).toHaveValue("");
    expect(saved).toEqual({ url: destination, token: "fake-push-token", link: true, origin: baseURL });
    await expect(url).toHaveAttribute("placeholder", `${new URL(destination).host}/•••`);
    await expect(token).toHaveValue("");
    await expect(token).toHaveAttribute("placeholder", "Set");
    await page.reload();
    await section.getByRole("button", { name: "Send a test" }).click();
    await expect(section.getByRole("status")).toHaveText("Sent");
    expect(bodies).toEqual(["Test from Lyrica."]);
    status = 403;
    await section.getByRole("button", { name: "Send a test" }).click();
    await expect(section.getByText("403: Receiver refused the push.", { exact: true })).toBeVisible();
    const failure = section.getByRole("status").filter({ hasText: "Last push failed" });
    await expect(failure).toContainText("403");
    await expect(failure.locator("time.num")).toHaveAttribute("datetime", "2026-10-18T14:02:00Z");
    await noHorizontalScroll(page);
    if (phone(page)) for (const name of ["Send a test", "Turn off"]) {
      expect(await hitHeight(section.getByRole("button", { name }))).toBeGreaterThanOrEqual(44);
    }
    await section.scrollIntoViewIfNeeded();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/push-settings-${page.viewportSize()!.width}.png` });
    status = 204;
    await section.getByRole("button", { name: "Send a test" }).click();
    await expect(failure).toHaveCount(0);
    await expect(section.getByRole("status")).toHaveText("Sent");
    await section.getByRole("button", { name: "Turn off" }).click();
    await expect(section.getByRole("button", { name: "Send a test" })).toHaveCount(0);
    await page.reload();
    await expect(url).toHaveAttribute("placeholder", "https://ntfy.sh/<topic>");
    await expect(section.getByLabel("Include a link")).not.toBeChecked();
    await noHorizontalScroll(page);
  } finally {
    await new Promise<void>(resolve => receiver.close(() => resolve()));
  }
});

test("Conversation model: thread drawer, project defaults and the Tasks row, with no Code mode", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = (method: string, path: string, data?: unknown) => page.evaluate(async ({ method, path, data }) => {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status}`);
    return r.json();
  }, { method, path: `/api/u/${userId}${path}`, data });
  const thread = await api("POST", "/threads", { pool: "general", title: "Conversation fixture", project: true });
  const path = `/threads/general/${encodeURIComponent(thread.id)}`;
  const address = `/#/u/${userId}/t/general/${encodeURIComponent(thread.id)}`;
  const endpoints = await api("GET", "/endpoints");
  const local = endpoints.find((ep: { name: string }) => ep.name === "gpu").models[0].id;
  const cloud = endpoints.find((ep: { name: string }) => ep.name === "router").models.find((m: { modelId: string }) => m.modelId === "cloud-model").id;
  // The thread's own pick, since an earlier test points the General column's Conversation at a local model.
  await api("PATCH", `${path}/settings`, { models: { chat: { offeringId: local } } });
  await page.goto(address);
  const drawer = await openSettings(page);
  // One task answers every thread: no Code mode switch, no Coding model.
  await expect(drawer.getByRole("checkbox", { name: "Code mode", exact: true })).toHaveCount(0);
  const conversation = drawer.getByRole("combobox", { name: "Conversation", exact: true });
  await expect(conversation).toHaveValue(local);
  await expect(conversation).toHaveAccessibleDescription("no fallback");
  await expect(drawer.getByRole("combobox", { name: "Coding" })).toHaveCount(0);
  for (const name of ["Helpers", "Images and speech"]) {
    const group = drawer.getByRole("group", { name });
    await expect(group.locator("select").first()).toBeHidden();
    await group.locator("summary").click();
  }
  await expect(drawer.getByRole("group", { name: "Helpers" }).getByRole("combobox", { name: "Watching threads" })).toBeVisible();
  await expect(drawer.getByRole("group", { name: "Images and speech" }).getByRole("combobox", { name: "Dictation" })).toBeVisible();
  for (const name of ["Helpers", "Images and speech"]) await drawer.getByRole("group", { name }).locator("summary").click();
  // Thinking: the user's default until the thread picks a level.
  const thinking = drawer.getByRole("combobox", { name: "Thinking", exact: true });
  await expect(thinking.locator("option:checked")).toHaveText("Default (Medium)");
  await thinking.selectOption("off");
  await expect.poll(async () => (await api("GET", `${path}/settings`)).thinkingSet).toBe(true);
  await thinking.selectOption("");
  await expect.poll(async () => (await api("GET", `${path}/settings`)).thinkingSet).toBe(false);
  await drawer.locator(".drawer-body").evaluate((el) => el.scrollTo(0, 0));
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/conversation-drawer-models-${page.viewportSize()!.width}.png` });
  await conversation.selectOption(cloud);
  await expect.poll(async () => (await api("GET", `${path}/settings`)).models.chat.model).toEqual({ offeringId: cloud });
  expect((await api("GET", `${path}/settings`)).models.code).toBeUndefined();
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Model:/ })).toContainText("cloud-model");

  await openProjectSettings(page, "Threads");
  // New threads say what new threads get; each select's empty choice is Default, naming the chat's own value it follows.
  // The chat's own Model and Mode live in its header, drawer and composer.
  for (const field of ["Model", "Thinking", "Fallback"])
    await expect(page.getByRole("combobox", { name: field, exact: true }).locator("option").first()).toHaveText(/^Default( \(.+\))?$/);
  // Model lists only models that answer in text: an embedding model on the same endpoint isn't offered.
  const routerId = endpoints.find((ep: { name: string }) => ep.name === "router").id;
  const embed = await api("POST", `/endpoints/${routerId}/models`, { modelId: "embed-only", embedding: true });
  await page.reload();
  const newModel = page.getByRole("combobox", { name: "Model", exact: true });
  await expect(newModel.locator("optgroup option", { hasText: "cloud-model" })).toHaveCount(1);
  await expect(newModel.locator("option", { hasText: "embed-only" })).toHaveCount(0);
  // One saved before the list was narrowed shows as itself, not as Default, until a text model is picked.
  await api("PATCH", path, { threadsModel: { offeringId: embed.id } });
  await page.reload();
  await expect(newModel).toHaveValue(embed.id);
  await expect(newModel.locator("option:checked")).toHaveText(`${embed.id} (not available)`);
  await api("PATCH", path, { threadsModel: null });
  await api("PATCH", `/endpoints/${routerId}/models`, { offeringIds: [embed.id], disabled: true });
  await page.reload();
  await expect(newModel).toHaveValue("");
  await expect(page.getByRole("combobox", { name: "Fallback", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Mode", exact: true })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Code mode", exact: true })).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/conversation-project-${page.viewportSize()!.width}.png`, fullPage: true });

  await page.goto(`/#/u/${userId}/models/tasks`);
  await expect(page.locator('tr[data-task="code"]')).toHaveCount(0);
  const row = page.locator('tr[data-task="chat"]');
  await expect(row.getByRole("cell", { name: "Conversation", exact: true })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/conversation-models-${page.viewportSize()!.width}.png` });
});

// Near the end of this file: it wipes Ada's memory.
test("Users: Delete user… asks for the box and the password, waits for their work to stop, then removes them", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/delete-user-${name}-${page.viewportSize()!.width}.png` }); };
  const login = `sam${page.viewportSize()!.width}`;
  await page.goto(`/#/u/${userId}/admin/users`);
  await page.getByLabel("Login name").fill(login);
  await page.getByLabel("Display name").fill("Sam");
  await page.getByLabel("Password", { exact: true }).fill("pw2");
  await page.getByRole("button", { name: "Add user" }).click();
  const row = page.locator("li").filter({ hasText: `(${login})` });
  await expect(row).toBeVisible();
  // Your own row has neither Change password… nor Delete user….
  await expect(page.locator("li").filter({ hasText: "(ada)" }).getByRole("button", { name: "Delete user…" })).toHaveCount(0);
  for (const name of ["Change password…", "Delete user…"]) expect(await hitHeight(row.getByRole("button", { name }))).toBeGreaterThanOrEqual(page.viewportSize()!.width < 600 ? 44 : 30);
  if (process.env.SCREENSHOTS) await row.screenshot({ path: `${process.env.SCREENSHOTS}/delete-user-row-${page.viewportSize()!.width}.png` });
  await row.getByRole("button", { name: "Delete user…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Sam?" });
  const remove = dialog.getByRole("button", { name: "Delete user" });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("I understand this can't be undone").check();
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Your password").fill("not-mine");
  await noHorizontalScroll(page);
  await shot("confirm");
  await remove.click();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong password.");
  await dialog.getByLabel("Your password").fill("pw");
  // Their work is running (the server's side is in daemon/test/delete-user.test.ts): the dialog waits until it stops.
  const path = `**/api/u/${userId}/admin/users/*/delete`;
  await page.route(path, (route) => route.fulfill({ json: { deleted: false, busy: [{ kind: "turn", user: "Sam", pool: "general" }] } }));
  await remove.click();
  const waiting = page.getByRole("dialog", { name: "Stopping Sam's work" });
  await expect(waiting.getByRole("status", { name: "Stopping" })).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Delete user" })).toBeDisabled();
  await waiting.locator("summary").click();
  await expect(waiting.getByText("Reply · General")).toBeVisible();
  await shot("stopping");
  await page.unrouteAll();
  await page.getByRole("dialog", { name: "Everything has stopped" }).getByRole("button", { name: "Delete user" }).click();
  await expect(page.getByText("Sam was deleted.")).toBeVisible();
  await expect(row).toHaveCount(0);
  await shot("done");
});

test("Settings → Reset: Sweep orphan data runs the sweep at once and says what it removed", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/reset`);
  const button = page.getByRole("button", { name: "Sweep orphan data" });
  await expect(button).toHaveAttribute("title", /every night/);
  await button.click();
  await expect(page.getByRole("status").filter({ hasText: /^(Removed .+\.|No orphan data found\.)$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sweep orphan data" })).toBeEnabled();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/clean-up-${page.viewportSize()!.width}.png` });
});

test("Settings → Reset: Wipe my memory asks for the box and the password, then wipes only the user's own", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/wipe-mine-${name}-${page.viewportSize()!.width}.png` }); };
  await newThread(page, "General");
  await send(page, "Something of mine to forget");
  await expect(page.getByText("You said: Something of mine to forget")).toBeVisible();
  // The reply shows before its turn ends; a wipe sent while it runs stops it first and asks again (the next test covers that).
  await expect.poll(async () => page.evaluate(async (path) => ((await (await fetch(path)).json()) as { busy: boolean }[]).some((t) => t.busy), `/api/u/${userId}/threads`)).toBe(false);
  await page.goto(`/#/u/${userId}/settings/reset`);
  await page.getByRole("button", { name: "Wipe my memory…" }).click();
  const dialog = page.getByRole("dialog", { name: "Wipe your memory?" });
  const wipe = dialog.getByRole("button", { name: "Wipe memory" });
  await dialog.getByLabel("I understand this can't be undone").check();
  await expect(wipe).toBeDisabled();
  await dialog.getByLabel("Your password").fill("pw");
  await noHorizontalScroll(page);
  await shot("confirm");
  await wipe.click();
  // Other work of the agent's can still run on this file's lyricad (a project thread's turn, a subagent, sleep), which the
  // poll above doesn't see: the wipe then stops it and asks again, as it would for any of the agent's work.
  const wiped = page.getByText("Memory wiped."), stopped = page.getByRole("dialog", { name: "Everything has stopped" });
  await expect(wiped.or(stopped)).toBeVisible();
  if (await stopped.isVisible()) await stopped.getByRole("button", { name: "Wipe memory" }).click();
  await expect(wiped).toBeVisible();
  const threads = await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/threads`) as unknown[];
  expect(threads).toEqual([]);
});

// Last in this file: it wipes this lyricad's memory.
test("Reset: Wipe memory asks for the box and the password, stops what runs, then wipes", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/wipe-${name}-${page.viewportSize()!.width}.png` }); };
  await newThread(page, "General");
  await send(page, "Something to forget");
  await expect(page.getByText("You said: Something to forget")).toBeVisible();
  await page.goto(`/#/u/${userId}/admin/reset`);
  await page.getByRole("button", { name: "Wipe memory…" }).click();
  const dialog = page.getByRole("dialog", { name: "Wipe all memory?" });
  const wipe = dialog.getByRole("button", { name: "Wipe memory" });
  await expect(wipe).toBeDisabled();
  await expect(dialog.getByLabel("Keep universal skills")).toBeChecked();
  await dialog.getByLabel("I understand this can't be undone").check();
  await expect(wipe).toBeDisabled();
  await dialog.getByLabel("Your password").fill("not-mine");
  await noHorizontalScroll(page);
  await shot("confirm");
  await wipe.click();
  await expect(dialog.getByRole("alert")).toHaveText("Wrong password.");
  await dialog.getByLabel("Your password").fill("pw");
  // Something is running (the server's side is in daemon/test/wipe.test.ts): until the polls say it stopped,
  // the dialog waits with a spinner and what it is stopping behind a disclosure.
  const busy = { wiped: false, busy: [{ kind: "turn", user: "Ada", pool: "general" }, { kind: "sleep", user: "Sam" }] };
  await page.route(`**/api/u/${userId}/admin/wipe`, (route) => route.fulfill({ json: busy }));
  await wipe.click();
  const waiting = page.getByRole("dialog", { name: "Stopping everything" });
  await expect(waiting.getByRole("status", { name: "Stopping" })).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Wipe memory" })).toBeDisabled();
  await waiting.locator("summary").click();
  await expect(waiting.getByText("Sleep · Sam")).toBeVisible();
  await shot("stopping");
  await page.unrouteAll();
  const stopped = page.getByRole("dialog", { name: "Everything has stopped" });
  await stopped.getByRole("button", { name: "Wipe memory" }).click();
  await expect(page.getByText("Memory wiped.")).toBeVisible();
  await shot("done");
  const threads = await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/threads`) as unknown[];
  expect(threads).toEqual([]);
});


test("Status shows each model host's state and its GPUs, and refreshes itself when the page comes back into focus", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as ModelsPage;
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", state: "up", shared: false, models: [] });
    real.hosts.push({ endpointId: "ep-box", status: {
      name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 96 * GB },
      update: { available: false, state: "idle" }, machine: { cpu: null, cores: 8, threads: 16, memory: 64 * GB }, apiAccess: null,
      gpus: [{ index: 0, name: "Fixture GPU", vendor: "nvidia", role: "shared", vram: { total: 16 * GB, used: 13 * GB },
        models: [{ id: "fixture/Fixture-27B-Q4_K_M.gguf", kind: "chat", state: "loaded", pinned: false, busy: false, vram: 9 * GB, lastUsed: null },
          { id: "recipe:00000000-0000-4000-8000-000000000001", name: "Fixture Image", kind: "image", state: "loaded", pinned: false, busy: false, vram: 4 * GB, lastUsed: null }],
        queue: { chat: 1, image: 0, background: 0 } }],
    } });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(real) });
  });
  await page.goto(`/#/u/${userId}/admin/status`);
  // The shell read the Models page before the made-up host joined it.
  await page.reload();
  const hosts = page.getByRole("region", { name: "Model hosts" });
  const box = hosts.locator(".status-host").filter({ hasText: "box" });
  await expect(box.locator(".status-word")).toHaveText("Online");
  await expect(box.locator(".gpu-line")).toHaveText(["GPU 0 · Fixture GPU13.0 / 16 GB", "CPU8 cores · 16 threads · 64 GB RAM"]);
  await expect(box).toContainText("Fixture 27B · Q4_K_M (loaded)");
  // An image model shows its recipe's name, not its recipe ID.
  await expect(box).toContainText("Fixture Image (loaded)");
  await expect(box).not.toContainText("recipe:");
  await expect(box).toContainText("Waiting: 1 chat");
  await noHorizontalScroll(page);
  await page.screenshot({ path: `shots/status-hosts-${page.viewportSize()!.width}.png` });
  // On a wide screen the cards take two columns: Status with Model hosts under it, Model calls beside them.
  const statusCard = page.getByRole("region", { name: "Status", exact: true });
  const calls = page.locator(".model-calls:not(.memory-use)");
  const beside = async () => { const [a, b] = [await statusCard.boundingBox(), await calls.boundingBox()]; return b!.x > a!.x + a!.width && Math.abs(b!.y - a!.y) < 1; };
  expect(await beside()).toBe(false);
  if (page.viewportSize()!.width >= 1280) {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await expect.poll(beside).toBe(true);
    const [a, h] = [await statusCard.boundingBox(), await hosts.boundingBox()];
    expect(h!.x).toBe(a!.x);
    expect(h!.y).toBeGreaterThan(a!.y + a!.height);
    await noHorizontalScroll(page);
    await page.screenshot({ path: "shots/status-two-up-1920.png" });
  }
  const read = page.waitForRequest((r) => r.url().endsWith(`/api/u/${userId}/admin/status`));
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await read;
});

test("Status model facts preserve existing facts and render empty, measured and missing data without phone overflow", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const displayPath = `/api/u/${userId}/me/display`;
  // The browser holds the session cookie; use its fetch as the other UI tests do.
  const original = await page.evaluate(async (path) => (await (await fetch(path)).json()).display, `/api/u/${userId}/me`);
  const show = (change: unknown) => page.evaluate(async ([path, data]) => {
    const response = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    if (!response.ok) throw new Error(`display: ${response.status} ${await response.text()}`);
  }, [displayPath, change] as const);
  try {
    await show({ showGeneral: false, showPrivate: false });
    await page.goto(`/#/u/${userId}/admin/status`);
    const facts = page.getByRole("region", { name: "Model calls", exact: true });
    await expect(facts).toContainText("No retained calls in the last 24 hours.");
    await expect(facts).toContainText("No pools shown");
    await noHorizontalScroll(page);
    await show({ showGeneral: true, showPrivate: false });
    const modelPort = Number(new URL(baseURL!).port) + 10;
    const seeded = await page.request.post(`http://127.0.0.1:${modelPort}/model-facts-fixture`, { data: { userId } });
    expect(seeded.ok()).toBe(true);
    await page.reload();
    const row = (name: string) => facts.getByRole("row").filter({ hasText: name });
    await expect(row("fixture-measured").getByRole("cell")).toHaveText(["fixture-measured · StatusFixture", /3$/, /60$/, /20 tok\/s$/, /3,000 tok\/s$/, /1$/]);
    await expect(row("fixture-without-speed").getByRole("cell").nth(3)).toHaveText(/—$/);
    await expect(row("fixture-without-speed").getByRole("cell").nth(3)).toHaveAttribute("title", /^Not measured/);
    // An image model's Speed is its seconds per image, measured on its host; it reads no prompt.
    // Its Output is the images it made, in place of zero tokens.
    await expect(row("fixture-image").getByRole("cell")).toHaveText(["fixture-image · StatusFixture", /3$/, /3 images$/, /17.3 s\/image$/, /—$/, /0$/]);
    await expect(row("fixture-image").getByRole("cell").nth(2)).toHaveAttribute("title", /^Images \(or clips\) its calls made/);
    await facts.getByRole("table").screenshot({ path: `shots/model-calls-table-${page.viewportSize()!.width}.png` });
    await expect(row("fixture-image").getByRole("cell").nth(3)).toHaveAttribute("title", /^Median sampling time per image on its host.* 8 steps · 1 MP · 0.5 it\/s\. 3 measured\.$/);
    await expect(row("fixture-image").getByRole("cell").nth(4)).toHaveAttribute("title", "An image model reads no prompt tokens.");
    await expect(facts).toContainText("Retained history · General · kept 31 days");
    await expect(facts).toContainText("37 calls");
    // Each head sorts its rows (a phone hides the heads; the order itself is model-facts.test.ts's), and the sort outlives a refresh.
    if (!phone(page)) {
      const dataRows = facts.locator(".model-table").getByRole("row");
      const calls = facts.getByRole("columnheader", { name: "Calls", exact: true });
      await calls.getByRole("button").click();
      await expect(calls).toHaveAttribute("aria-sort", "descending");
      await expect(dataRows.nth(1)).toContainText("fixture-cloud");
      if (process.env.SCREENSHOTS) await facts.getByRole("table").screenshot({ path: `${process.env.SCREENSHOTS}/model-calls-sorted-${page.viewportSize()!.width}.png` });
      const read = page.waitForRequest((r) => r.url().endsWith(`/api/u/${userId}/admin/status`));
      await page.getByRole("button", { name: "Refresh" }).click();
      await read;
      await expect(dataRows.nth(1)).toContainText("fixture-cloud");
    }
    // Each chart draws, from the facts alone, and its marks answer the pointer.
    for (const name of ["Calls per hour", "Output tokens per hour", "Speed per call · tok/s", "Calls by task"]) await expect(facts.getByRole("figure", { name, exact: true }).locator(".chart-box svg")).toBeVisible();
    const legend = facts.getByRole("list", { name: "Models on the charts" });
    await expect(legend.getByRole("listitem")).toHaveText(["fixture-cloud", "fixture-image", "fixture-measured", "fixture-without-speed-with-a-long-model-name-for-phone-wrapping"]);
    // Each legend name is a toggle: a model taken off leaves the charts, the facts line counts the rest, its row stays.
    const cloud = legend.getByRole("button", { name: "fixture-cloud", exact: true });
    await cloud.click();
    await expect(cloud).toHaveAttribute("aria-pressed", "false");
    await expect(facts).toContainText(/\d+ of 37 calls/);
    await expect(row("fixture-cloud")).toHaveClass(/\boff\b/);
    await noHorizontalScroll(page);
    await facts.screenshot({ path: `shots/model-calls-hidden-${page.viewportSize()!.width}.png` });
    // It stays off the next time Status opens in this browser, until Show all.
    await page.reload();
    await expect(cloud).toHaveAttribute("aria-pressed", "false");
    await legend.getByRole("button", { name: "Show all", exact: true }).click();
    await expect(cloud).toHaveAttribute("aria-pressed", "true");
    await expect(facts).not.toContainText(" of 37 calls");
    await expect(legend.getByRole("button", { name: "Show all", exact: true })).toHaveCount(0);
    await expect(page.getByText("Last sleep", { exact: true })).toBeVisible();
    await expect(page.locator("dt").filter({ hasText: /^Memory$/ })).toBeVisible();
    const statusReads = () => page.waitForRequest((r) => r.url().endsWith(`/api/u/${userId}/admin/status`));
    const read = statusReads();
    await page.getByRole("button", { name: "Refresh" }).click();
    await read;
    await expect(page.getByText("Tool network", { exact: true })).toBeVisible();
    await expect(page.getByText("Sleep time", { exact: true })).toBeVisible();
    await expect(page.locator("dt").filter({ hasText: "Start unlocked" })).toBeVisible();
    await noHorizontalScroll(page);
    // A longer window: the charts regroup by 6 hours or by day and the head says so; the calls before today count.
    const windowRead = page.waitForRequest((r) => r.url().includes(`/api/u/${userId}/admin/status?from=`));
    await facts.getByRole("button", { name: "Last 7 days" }).click();
    await windowRead;
    await expect(facts.getByRole("heading")).toHaveText("Model calls · last 7 days");
    await expect(facts.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "true");
    await expect(facts.getByRole("figure", { name: "Calls per 6 hours", exact: true }).locator(".chart-box svg")).toBeVisible();
    await facts.getByRole("button", { name: "Last 30 days" }).click();
    await expect(facts.getByRole("heading")).toHaveText("Model calls · last 30 days");
    await expect(facts).toContainText("61 calls");
    const days = facts.getByRole("figure", { name: "Calls per day", exact: true }).locator(".chart-box");
    await expect(days.locator("svg")).toBeVisible();
    await noHorizontalScroll(page);
    await facts.screenshot({ path: `shots/model-calls-30d-${page.viewportSize()!.width}.png` });
    // Narrowing: two clicks (taps on a phone) on the per-day chart pick the days between them.
    const plot = await days.locator("svg").boundingBox();
    await days.click({ position: { x: plot!.width * 0.55, y: plot!.height * 0.5 } });
    await expect(days.locator(".chart-pick")).toBeVisible();
    await days.click({ position: { x: plot!.width * 0.97, y: plot!.height * 0.5 } });
    await expect(facts.getByRole("heading")).toHaveText(/^Model calls · .+ \d\d:\d\d – .+ \d\d:\d\d$/);
    await expect(facts.getByRole("button", { name: "Last 30 days" })).toHaveAttribute("aria-pressed", "false");
    await facts.screenshot({ path: `shots/model-calls-span-${page.viewportSize()!.width}.png` });
    await facts.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(facts.getByRole("heading")).toHaveText("Model calls · last 30 days");
    if (!phone(page)) {
      // A mouse drag across the bars picks them too.
      const box = (await days.boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5, { steps: 5 });
      await expect(days.locator(".chart-pick")).toBeVisible();
      await page.mouse.up();
      await expect(facts.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
    }
    await facts.getByRole("button", { name: "Last 24 hours" }).click();
    await expect(facts.getByRole("heading")).toHaveText("Model calls · last 24 hours");
    // Changing pool visibility while Status stays open must discard its old aggregate.
    if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
    await page.locator(".showing summary").click();
    const general = page.locator(".showing").getByLabel("General", { exact: true });
    await general.click();
    await expect(general).not.toBeChecked();
    if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();
    await expect(facts).toContainText("No pools shown");
    await expect(facts).toContainText("No retained calls in the last 24 hours.");
    await expect(facts).not.toContainText("fixture-measured");
    // Reset counts from now on: the head says since when, and the seeded calls no longer count. Last, since it stays.
    await show({ showGeneral: true, showPrivate: false });
    await expect(facts).toContainText("37 calls");
    await facts.locator(".section-head").screenshot({ path: `shots/model-calls-reset-${page.viewportSize()!.width}.png` });
    const reset = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/api/u/${userId}/admin/status/reset`));
    await facts.getByRole("button", { name: "Reset", exact: true }).click();
    await reset;
    await expect(facts.getByRole("heading")).toHaveText(/^Model calls · since \d\d:\d\d$/);
    await expect(facts).toContainText(/No calls since \d\d:\d\d\./);
    await noHorizontalScroll(page);
  } finally { await show(original); }
});

// Memory use: synthetic lines reached through the last weeks. Near the end of the file, since its fixture adds memories.
test("Status's Memory use card shows the most used memories, each a link into the memory browser", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  expect((await page.request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/memory-use-fixture`, { data: { userId } })).ok()).toBe(true);
  await page.goto(`/#/u/${userId}/admin/status`);
  const card = page.getByRole("region", { name: "Memory use", exact: true });
  await expect(card.getByRole("heading")).toHaveText("Memory use · last 30 days");
  await expect(card).toContainText(/\d+ uses · 6 memories/);
  for (const name of ["Uses per day", "Most used"]) await expect(card.getByRole("figure", { name, exact: true }).locator(".chart-box svg")).toBeVisible();
  const how = card.getByRole("list", { name: "Uses on the charts" });
  await expect(how.getByRole("listitem")).toHaveText(["Recalled", "Searched", "Opened"]);
  // The same toggles: Recalled off, the facts line counts the rest; the last one on can't go.
  await how.getByRole("button", { name: "Recalled", exact: true }).click();
  await expect(card).toContainText(/\d+ of \d+ uses · 6 memories/);
  await how.getByRole("button", { name: "Searched", exact: true }).click();
  const opened = how.getByRole("button", { name: "Opened", exact: true });
  await expect(opened).toHaveAttribute("aria-disabled", "true");
  await opened.click({ force: true });
  await expect(opened).toHaveAttribute("aria-pressed", "true");
  await how.getByRole("button", { name: "Show all", exact: true }).click();
  await expect(card).not.toContainText(/ of \d+ uses/);
  // Five lines and a page; a phone hides the header row.
  await expect(card.getByRole("table", { name: "Most used memories" }).getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(6);
  await noHorizontalScroll(page);
  const width = page.viewportSize()!.width;
  await card.screenshot({ path: `shots/memory-use-${width}.png` });
  await card.getByRole("button", { name: "Last 7 days" }).click();
  await expect(card.getByRole("heading")).toHaveText("Memory use · last 7 days");
  await card.getByRole("link", { name: /rye starter/ }).first().click();
  await expect(page).toHaveURL(/\/memory\//);
});

// #591: a From sleep row whose text is long reads itself where it waits. Last in the file, so its
// fixture items are not on screen for the tests above.
test("a long From sleep row opens its own text in place and starts no chat", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  expect((await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/sleep-item-fixture`, { data: { userId } })).ok()).toBe(true);
  // The whole text reaches the API: these rows are no longer cut at 160 characters on the way here.
  expect(await page.evaluate(async path => (await (await fetch(path)).json()).items.map((i: { title: string }) => i.title), `/api/u/${userId}/notifications?type=sleep`))
    .toContain(SLEEP_FIXTURE.long);

  const start = page.viewportSize()!;   // the resize step below moves it, so keep this project's own
  const chats: string[] = [];
  page.on("request", r => { if (/\/sleep\/[a-z]+\/items\/[^/]+\/chat$/.test(r.url())) chats.push(`${r.method()} ${r.url()}`); });
  await page.goto(`/#/u/${userId}/notifications`);
  const url = page.url();
  const row = page.locator(".nrow.nsleep").filter({ hasText: SLEEP_FIXTURE.long.slice(0, 40) });
  const name = row.locator("> .main-col > .name");
  // The button's own label flips, so it is followed by its class; the role check below pins the words.
  const more = row.locator("> .main-col > .show-more");
  const lines = () => name.evaluate(el => ({ clamp: getComputedStyle(el).webkitLineClamp, clipped: el.scrollHeight - el.clientHeight }));
  const height = () => row.evaluate(el => el.getBoundingClientRect().height);
  // Both themes, for UI review. While open, the row's own picture too: on a phone the tall text
  // pushes its link, facts and buttons past the bottom of a viewport shot.
  const shoot = async (state: "collapsed" | "expanded") => {
    if (!process.env.SCREENSHOTS) return;
    const w = page.viewportSize()!.width;
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-row-${state}-${w}.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-row-${state}-${w}-dark.png` });
    if (state === "expanded") await row.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-row-${state}-row-${w}.png` });
  };

  // Collapsed: three lines, and the rest hidden.
  await expect(row.getByRole("button", { name: "Show more" })).toBeVisible();
  await expect(more).toHaveText("Show more");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect(await lines()).toEqual({ clamp: "3", clipped: expect.any(Number) });
  expect((await lines()).clipped).toBeGreaterThan(0);
  const collapsed = await height();
  await noHorizontalScroll(page);
  await shoot("collapsed");

  // The keyboard opens it, in place: same address, no chat started, nothing clipped.
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(more).toHaveText("Show less");
  await expect(name).toHaveAttribute("data-more", "");
  expect((await lines()).clipped).toBeLessThanOrEqual(1);
  expect(await height()).toBeGreaterThan(collapsed);
  expect(page.url()).toBe(url);
  expect(chats).toEqual([]);
  await noHorizontalScroll(page);   // while open, with the whole paragraph laid out
  await shoot("expanded");

  // And closes it again, with the space bar.
  await more.focus();
  await page.keyboard.press(" ");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect((await lines()).clipped).toBeGreaterThan(0);
  expect(Math.abs((await height()) - collapsed)).toBeLessThan(1);

  // A row that fits at this width has no disclosure; the same one gains it when the column narrows.
  const mid = page.locator(".nrow.nsleep").filter({ hasText: "second trellis" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(mid.getByRole("button", { name: "Show more" })).toBeVisible();
  await noHorizontalScroll(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(mid.locator(".show-more")).toHaveCount(0);
  // A short row never has one.
  await expect(page.locator(".nrow.nsleep").filter({ hasText: SLEEP_FIXTURE.short }).locator(".show-more")).toHaveCount(0);

  // #593: a long row's checkbox is named by its first words, not its whole text — the full item
  // made the checkbox announce a paragraph. A short row keeps its whole title, which identifies it.
  await expect(row.getByRole("checkbox")).toHaveAccessibleName("Select Fixture question about whether to plant the beds along the north wall this…");
  await expect(page.locator(".nrow.nsleep").filter({ hasText: SLEEP_FIXTURE.short }).getByRole("checkbox"))
    .toHaveAccessibleName(`Select ${SLEEP_FIXTURE.short}`);

  // The row is still selectable, and its own buttons are still the actions.
  await row.getByRole("checkbox").check();
  await expect(page.locator(".bulk").getByRole("button", { name: "Dismiss" })).toBeVisible();
  await row.getByRole("checkbox").uncheck();
  const dismissed = page.locator(".nrow.nsleep").filter({ hasText: SLEEP_FIXTURE.short });
  await dismissed.getByRole("button", { name: "Dismiss" }).click();
  await expect(dismissed).toHaveCount(0);
  expect(page.url()).toBe(url);
  expect(chats).toEqual([]);

  // The welcome page's From sleep card opens its item in place too (#594), at this size.
  await page.setViewportSize(start);
  await page.goto(`/#/u/${userId}`);
  const homeUrl = page.url();
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: "From sleep" }) });
  const item = card.locator(".sleep-item").filter({ hasText: SLEEP_FIXTURE.long.slice(0, 40) });
  const text = item.locator("> .main-col > .text");
  const homeMore = item.locator("> .main-col > .show-more");
  const clip = () => text.evaluate(el => el.scrollHeight - el.clientHeight);
  const shootHome = async (state: "collapsed" | "expanded") => {
    if (!process.env.SCREENSHOTS) return;
    const w = page.viewportSize()!.width;
    await page.emulateMedia({ colorScheme: "light" });
    await card.screenshot({ path: `${process.env.SCREENSHOTS}/welcome-sleep-${state}-${w}.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await card.screenshot({ path: `${process.env.SCREENSHOTS}/welcome-sleep-${state}-${w}-dark.png` });
  };
  await expect(homeMore).toHaveText("Show more");
  expect(await clip()).toBeGreaterThan(0);
  await noHorizontalScroll(page);
  await shootHome("collapsed");
  await homeMore.click();
  await expect(homeMore).toHaveText("Show less");
  expect(await clip()).toBeLessThanOrEqual(1);
  expect(page.url()).toBe(homeUrl);
  expect(chats).toEqual([]);
  await noHorizontalScroll(page);
  await shootHome("expanded");

  // One item, one state: dismissed on the From sleep card, it leaves the Notifications card too, and the other way round.
  const notes = page.locator(".card").filter({ has: page.getByRole("heading", { name: "Notifications" }) });
  const noted = (t: string) => notes.locator(".nrow.nsleep").filter({ hasText: t.slice(0, 40) });
  await expect(noted(SLEEP_FIXTURE.long)).toHaveCount(1);
  await item.getByRole("button", { name: "Dismiss" }).click();
  await expect(item).toHaveCount(0);
  await expect(noted(SLEEP_FIXTURE.long)).toHaveCount(0);
  const trellis = noted("second trellis");
  await expect(trellis).toHaveCount(1);
  await trellis.getByRole("button", { name: "Dismiss" }).click();
  await expect(trellis).toHaveCount(0);
  await expect(card.locator(".sleep-item").filter({ hasText: "second trellis" })).toHaveCount(0);

  // The fixture's sleep runs show on Status, each pool's last one with its outcome.
  await page.goto(`/#/u/${userId}/admin/status`);
  await expect(page.locator(".sleep-run").filter({ hasText: "General" }).first()).toContainText("Skipped: nothing new");
});

test("Updates: the last kept release's ⋯ opens Roll back below the list, not cut off by it", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const now = new Date().toISOString();
  const body = {
    available: true, running: { version: "0.1.0", build: "b03dde0aaaaaaaa" }, note: null, state: { state: "idle", since: now }, lastRollback: null,
    releases: [
      { commit: "b03dde0aaaaaaaa", builtAt: now, running: true, previous: false, rollback: { possible: false } },
      { commit: "05bf05dbbbbbbbb", builtAt: "2026-10-13T12:00:00Z", running: false, previous: true, rollback: { possible: true } },
    ],
  };
  await page.route(/\/api\/u\/[^/]+\/admin\/updates$/, (route) => route.fulfill({ json: body }));
  await page.goto(`/#/u/${userId}/admin/updates`);
  const section = page.getByRole("region", { name: "Updates" });
  // A release is one row: commit, date and state on one line, not stacked.
  const row = section.getByRole("listitem").filter({ hasText: "Running" });
  const [commit, state] = await Promise.all([row.locator(".mono").boundingBox(), row.locator(".state-word").boundingBox()]);
  expect(Math.abs(commit!.y + commit!.height / 2 - (state!.y + state!.height / 2))).toBeLessThan(4);
  await section.getByRole("button", { name: "Release actions" }).click();
  const item = section.getByRole("menuitem", { name: "Roll back" });
  await expect(item).toBeVisible();
  await item.scrollIntoViewIfNeeded();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/updates-menu-${page.viewportSize()!.width}.png` });
  // The menu hangs past the list's bottom edge; the item is what a tap at its centre reaches.
  const list = await section.getByRole("list", { name: "Kept releases" }).boundingBox();
  const box = (await item.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(list!.y + list!.height);
  expect(await item.evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
});

test("Updates: one Check shows Fetching, then the update note the updater fetched", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const now = new Date().toISOString();
  const idle = {
    available: true, running: { version: "0.1.0", build: "b03dde0aaaaaaaa" }, note: null, state: { state: "idle", since: now }, lastRollback: null,
    releases: [{ commit: "b03dde0aaaaaaaa", builtAt: now, running: true, previous: false, rollback: { possible: false } }],
  };
  // lyricad answers a waiting request as the step it starts with; the updater takes it a moment later.
  let checked = 0, reads = 0;
  await page.route(/\/api\/u\/[^/]+\/admin\/updates\/check$/, (route) => { checked++; return route.fulfill({ json: { ...idle, state: { state: "fetching", since: now } } }); });
  await page.route(/\/api\/u\/[^/]+\/admin\/updates$/, (route) => {
    if (checked && ++reads > 1) return route.fulfill({ json: { ...idle, note: { tag: "update/2026-11-07", commit: "ec6f4236aaaaaaa", message: "Updates fixes" } } });
    return route.fulfill({ json: checked ? { ...idle, state: { state: "fetching", since: now } } : idle });
  });
  await page.goto(`/#/u/${userId}/admin/updates`);
  const section = page.getByRole("region", { name: "Updates" });
  await section.getByRole("button", { name: "Check" }).click();
  await expect(section.locator(".state-line")).toContainText("Fetching");
  await expect(section.getByRole("button", { name: "Check" })).toBeDisabled();
  await expect(section).toContainText("update/2026-11-07");
  await expect(section.getByRole("button", { name: "Update" })).toBeEnabled();
  expect(checked).toBe(1);
});

test("Updates: an update's steps show in a box under Update, and a failed build its output in a block that scrolls", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const base = {
    available: true, running: { version: "0.1.0", build: "b03dde0aaaaaaaa" }, lastRollback: null,
    note: { tag: "update/2026-11-06", commit: "ec6f4236aaaaaaa", message: "Updates fixes" },
    releases: [{ commit: "b03dde0aaaaaaaa", builtAt: at(86400), running: true, previous: false, rollback: { possible: false } }],
  };
  const running = {
    ...base,
    state: {
      state: "building", since: at(95), tag: "update/2026-11-06", commit: "ec6f4236aaaaaaa",
      steps: [{ step: "fetching", started: at(100), ended: at(95) }, { step: "building", started: at(95) }],
    },
  };
  const output = Array.from({ length: 30 }, (_, i) => `npm warn line ${i + 1} ${"x".repeat(i === 29 ? 300 : 20)}`).join("\n") + "\nnpm error code ENOSPC";
  const failed = {
    ...base,
    state: {
      state: "failed", since: at(10), tag: "update/2026-11-06", commit: "ec6f4236aaaaaaa", error: "build", output,
      steps: [{ step: "fetching", started: at(100), ended: at(95) }, { step: "building", started: at(95), ended: at(10), failed: true }],
    },
  };
  let body: unknown = running;
  await page.route(/\/api\/u\/[^/]+\/admin\/updates$/, (route) => route.fulfill({ json: body }));
  await page.goto(`/#/u/${userId}/admin/updates`);
  const section = page.getByRole("region", { name: "Updates" });
  const box = section.getByRole("group", { name: "Update to update/2026-11-06" });
  await expect(box).toBeVisible();
  const steps = box.getByRole("listitem");
  await expect(steps).toHaveCount(6);
  await expect(steps.nth(0)).toHaveAttribute("data-state", "done");
  await expect(steps.nth(0)).toContainText("5 s");
  await expect(steps.nth(1)).toHaveAttribute("data-state", "doing");
  await expect(steps.nth(1)).toContainText("1 min 3");
  await expect(steps.nth(2)).toHaveAttribute("data-state", "todo");
  await expect(box.locator(".state-word")).toHaveText("Building");
  // The box takes the state line's place, and Update and Check wait for it.
  await expect(section.locator(".state-line")).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Update" })).toBeDisabled();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await box.screenshot({ path: `${process.env.SCREENSHOTS}/update-running-${page.viewportSize()!.width}.png` });

  body = failed;
  const done = section.getByRole("group", { name: "Update to update/2026-11-06" });
  await expect(done.getByRole("listitem").nth(1)).toHaveAttribute("data-state", "failed", { timeout: 10_000 });
  await expect(done.locator(".state-word")).toHaveText("Failed");
  await expect(done).toContainText("Build failed. Nothing changed.");
  const pre = done.locator(".update-output pre");
  await expect(pre).toContainText("npm error code ENOSPC");
  // The long line scrolls inside the block; the page doesn't.
  expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  // It opens at its end, where the error is.
  expect(await pre.evaluate((el) => el.scrollHeight <= el.clientHeight || el.scrollTop > 0)).toBe(true);
  await noHorizontalScroll(page);
  await expect(done.getByRole("button", { name: "Copy output" })).toBeVisible();
  // The output folds away and back.
  const toggle = done.getByRole("button", { name: "Output", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  if (process.env.SCREENSHOTS) await done.screenshot({ path: `${process.env.SCREENSHOTS}/update-failed-${page.viewportSize()!.width}.png` });
  await toggle.click();
  await expect(pre).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  if (process.env.SCREENSHOTS) await done.screenshot({ path: `${process.env.SCREENSHOTS}/update-failed-hidden-${page.viewportSize()!.width}.png` });
  await toggle.click();
  await expect(pre).toContainText("npm error code ENOSPC");
  await expect(section.getByRole("button", { name: "Update" })).toBeEnabled();
});

test("Updates: an update the updater hasn't taken says so after a minute", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const body = {
    available: true, running: { version: "0.1.0", build: "b03dde0aaaaaaaa" }, lastRollback: null, releases: [],
    note: { tag: "update/2026-11-06", commit: "ec6f4236aaaaaaa", message: "Updates fixes" },
    state: { state: "fetching", since: new Date(Date.now() - 120_000).toISOString(), tag: "update/2026-11-06" },
  };
  await page.route(/\/api\/u\/[^/]+\/admin\/updates$/, (route) => route.fulfill({ json: body }));
  await page.goto(`/#/u/${userId}/admin/updates`);
  const box = page.getByRole("group", { name: "Update to update/2026-11-06" });
  await expect(box).toContainText("The updater hasn't started.");
  await expect(box.getByRole("listitem").first()).toHaveAttribute("data-state", "todo");
});

test("Updates: Latest merge installs main's newest commit after a dialog that says it is less tested", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const now = new Date().toISOString();
  const head = "9e8353d33a51d7a2c8257bb7be70a40111e4ff51";
  const idle = {
    available: true, running: { version: "0.1.0", build: "ec6f4236b1ac" }, lastRollback: null, state: { state: "idle", since: now },
    note: { tag: "update/2026-11-06", commit: "ec6f4236b1ac371ea33b15ec5b88a59b06542830", message: "Updates fixes" },
    latest: { commit: head, at: "2026-11-07T11:20:00Z", title: "#795 Brief: terminal clients agreed, a lyrica-clients group reaches the socket" },
    releases: [{ commit: "ec6f4236b1ac371ea33b15ec5b88a59b06542830", builtAt: now, tag: "update/2026-11-06", running: true, previous: false, rollback: { possible: false } }],
  };
  let posted: unknown;
  let body: unknown = idle;
  await page.route(/\/api\/u\/[^/]+\/admin\/updates$/, (route) => {
    if (route.request().method() === "POST") {
      posted = route.request().postDataJSON();
      body = { ...idle, state: { state: "fetching", since: now, tag: "main", commit: head } };
    }
    return route.fulfill({ json: body });
  });
  await page.goto(`/#/u/${userId}/admin/updates`);
  const section = page.getByRole("region", { name: "Updates" });
  // The note's Update runs it already; ticking Latest merge shows main's head and offers it.
  await expect(section.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  const tick = section.getByRole("checkbox", { name: "Latest merge" });
  await expect(tick).not.toBeChecked();
  await tick.check();
  await expect(section.locator(".facts")).toContainText("9e8353d");
  await expect(section.locator(".facts")).toContainText("#795 Brief: terminal clients");
  await expect(section.locator(".setup.note")).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await section.screenshot({ path: `${process.env.SCREENSHOTS}/updates-latest-${page.viewportSize()!.width}.png` });
  await section.getByRole("button", { name: "Update", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Update to the latest merge?");
  await expect(dialog).toContainText("Not tagged as a release yet, so less tested.");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/updates-latest-dialog-${page.viewportSize()!.width}.png` });
  await dialog.getByRole("button", { name: "Update" }).click();
  await expect(section.getByRole("group", { name: "Update to the latest merge" })).toBeVisible();
  expect(posted).toEqual({ commit: head });
});

// Undo this night and Focus (docs/sleep.md, "Undo" and "Focus"). Last in the file, so its fixture night is not on the
// Sleep page for the tests above.
test("the newest night can be undone after a dialog, and a line for tonight saves and clears", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  expect((await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/sleep-night-fixture`, { data: { userId } })).ok()).toBe(true);
  await page.goto(`/#/u/${userId}/sleep`);
  const w = page.viewportSize()!.width;

  // Focus: Save waits for a change; a saved line offers Clear.
  const focus = page.getByRole("region", { name: "Focus" });
  const field = focus.getByRole("textbox").first();
  await expect(focus.getByRole("button", { name: "Save" }).first()).toBeDisabled();
  await field.fill("the trip to Lisbon");
  await focus.getByRole("button", { name: "Save" }).first().click();
  await expect(focus.getByRole("button", { name: "Clear" }).first()).toBeVisible();
  expect(await page.evaluate(async (path) => (await (await fetch(path)).json()).focus, `/api/u/${userId}/sleep`)).toEqual({ general: "the trip to Lisbon" });
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-focus-${w}.png` });

  // The newest night opens to its Undo, confirmed in a dialog; afterwards it reads Undone and its page is gone.
  const row = page.locator("details.sleep-run").first();
  await row.locator("summary").click();
  const undo = row.getByRole("button", { name: "Undo this night…" });
  await expect(undo).toBeVisible();
  await expect(row).toContainText("Fixture garden");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-undo-${w}.png` });
  await undo.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Undo this night?");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-undo-dialog-${w}.png` });
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(row.locator(".meta")).toHaveText("Undone");
  await expect(row).not.toContainText("Fixture garden");
  await expect(row.getByRole("button", { name: "Undo this night…" })).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-undone-${w}.png` });

  await focus.getByRole("button", { name: "Clear" }).first().click();
  await expect(field).toHaveValue("");
  await expect(focus.getByRole("button", { name: "Clear" })).toHaveCount(0);
});

test("Detach makes a branch a thread of its own, after asking", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = async (method: string, path: string, data?: unknown) => page.evaluate(async ({ method, path, data }) => {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  }, { method, path, data });
  const u = `/api/u/${userId}`;
  const path = (id: string) => `${u}/threads/general/${encodeURIComponent(id)}`;
  const source = await api("POST", `${u}/threads`, { pool: "general", title: "Bed layout" });
  await api("POST", `${path(source.id)}/messages`, { text: "Lay out the raised beds." });
  await expect.poll(async () => (await api("GET", path(source.id))).busy).toBe(false);
  const branch = await api("POST", `${path(source.id)}/messages/1/branch`, { title: "Bed layout, shady side" });
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(source.id)}`);
  // The source has no parent, so no Detach.
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Detach…" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(branch.id)}`);
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Detach…" })).toHaveAttribute("title", "Makes it a thread of its own, apart from the thread it came from.");
  await page.keyboard.press("t");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Detach Bed layout, shady side?" })).toBeVisible();
  const width = page.viewportSize()!.width;
  if (process.env.LYRICA_PROJECT_SHOTS) await page.screenshot({ path: `../shots/detach-dialog-${width}.png` });
  await dialog.getByRole("button", { name: "Detach", exact: true }).click();
  await expect(page.getByText("Now a thread of its own")).toBeVisible();
  expect((await api("GET", path(branch.id))).parent).toBeUndefined();
  const list: { id: string; children: { id: string }[] }[] = await api("GET", `${u}/threads`);
  expect(list.find(t => t.id === source.id)!.children).toEqual([]);
  expect(list.some(t => t.id === branch.id)).toBe(true);
});

test("Backup: Settings exports a sealed file after a passphrase and imports it again; a server's file opens Administration's Backup", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/backup-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const bytesOf = async (d: import("@playwright/test").Download) => { const chunks: Buffer[] = []; for await (const c of await d.createReadStream()) chunks.push(c as Buffer); return Buffer.concat(chunks); };
  await page.goto(`/#/u/${userId}/settings/backup`);
  const card = page.locator("section.card", { has: page.getByRole("heading", { name: "Backup" }) });
  await expect(card.getByRole("button", { name: "Export…" })).toBeVisible();
  await shot("idle");
  if (phone(page)) for (const name of ["Export…", "Import…"]) expect((await card.getByRole("button", { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // Export… opens its fields in place: the parts, Secrets, and a passphrase typed twice before Export enables.
  await card.getByRole("button", { name: "Export…" }).click();
  await expect(card.getByRole("checkbox", { name: "Profile and appearance" })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: "Secrets" })).toBeChecked();
  await expect(card.getByText("Encrypts the file. Without the passphrase the file can't be opened.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Export", exact: true })).toBeDisabled();
  // Why Export is disabled is in view: the rule under Passphrase, and a line while the two differ.
  await expect(card.getByText("At least 12 characters.")).toBeVisible();
  await card.getByLabel("Passphrase", { exact: true }).fill("correct horse battery");
  await card.getByLabel("Passphrase again").fill("correct horse");
  await expect(card.getByText("The two passphrases differ.")).toBeVisible();
  await card.getByLabel("Passphrase again").fill("correct horse battery");
  await expect(card.getByText("The two passphrases differ.")).toHaveCount(0);
  await shot("export");
  await noHorizontalScroll(page);
  // Without Secrets there is no passphrase, and the sentence says the file is plaintext.
  await card.getByRole("checkbox", { name: "Secrets" }).uncheck();
  await expect(card.getByLabel("Passphrase", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Exported as plaintext. API keys, tokens, sign-ins and private keys are left out.")).toBeVisible();
  await card.getByRole("checkbox", { name: "Secrets" }).check();
  await card.getByLabel("Passphrase", { exact: true }).fill("correct horse battery");
  await card.getByLabel("Passphrase again").fill("correct horse battery");
  const [file] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Export", exact: true }).click()]);
  expect(file.suggestedFilename()).toMatch(/^lyrica-settings-\d{4}-\d\d-\d\d\.lyrica$/);
  const bytes = await bytesOf(file);
  await expect(card.getByRole("status")).toHaveText("Exported.");
  await expect(card.getByRole("button", { name: "Export…" })).toBeFocused();

  // Import… says what the file holds, asks for its passphrase, and refuses a wrong one in words.
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), card.getByRole("button", { name: "Import…" }).click()]);
  await chooser.setFiles({ name: file.suggestedFilename(), mimeType: "application/gzip", buffer: bytes });
  await expect(card.locator(".import-facts")).toContainText(/^Settings · .*exported /);
  await expect(card.getByText("Settings with the same name are replaced. Nothing is deleted.")).toBeVisible();
  await card.getByLabel("Passphrase", { exact: true }).fill("not the passphrase");
  await shot("import");
  await noHorizontalScroll(page);
  await card.getByRole("button", { name: "Import", exact: true }).click();
  await expect(card.getByText("Wrong passphrase for this file.")).toBeVisible();
  await card.getByLabel("Passphrase", { exact: true }).fill("correct horse battery");
  await card.getByRole("button", { name: "Import", exact: true }).click();
  await expect(card.getByRole("status")).toContainText(/^Imported /);
  await shot("imported");

  // The server's file, exported in Administration and then picked in the thread list's Import…, opens Administration's Backup with it loaded.
  await page.goto(`/#/u/${userId}/admin/backup`);
  await card.getByRole("button", { name: "Export…" }).click();
  await expect(card.getByRole("checkbox", { name: "Server identity" })).toBeChecked();
  await card.getByLabel("Passphrase", { exact: true }).fill("correct horse battery");
  await card.getByLabel("Passphrase again").fill("correct horse battery");
  const [server] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Export", exact: true }).click()]);
  expect(server.suggestedFilename()).toMatch(/^lyrica-server-/);
  const serverBytes = await bytesOf(server);
  await page.goto(`/#/u/${userId}`);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.locator(".threads").evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.bottom - 6 }));
  });
  const [picked] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "Import…" }).click()]);
  await picked.setFiles({ name: server.suggestedFilename(), mimeType: "application/gzip", buffer: serverBytes });
  await expect(page).toHaveURL(/admin\/backup$/);
  await expect(card.locator(".import-facts")).toContainText(/^Server settings · /);
  // The server's identity is the file's, and restored only when asked for.
  await expect(card.getByRole("checkbox", { name: "Server identity" })).not.toBeChecked();
  await shot("import-server");
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("button", { name: "Export…" })).toBeVisible();
});

// The standalone host has its own HTML, script and styles. Only its API is simulated.
async function serveDashboard(page: Page, responses: Record<string, unknown>) {
  const data: Record<string, unknown> = {
    "/dashboard/me": { name: "Studio", access: "password", fingerprint: "00:11" },
    "/host/v1/status": { state: "running", modelsFolder: { path: "/models", free: 2 ** 38 }, gpus: [{ index: 0, name: "GPU", vram: { total: 2 ** 35 }, settings: {} }] },
    ...responses,
  };
  const writes: string[] = [];
  await page.route("https://host.test/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (["/", "/dashboard.css", "/dashboard.js"].includes(path) || path.startsWith("/fonts/")) {
      const file = path === "/" ? "/dashboard.html" : path;
      return route.fulfill({ path: fileURLToPath(new URL(`../../host/src/dashboard${file}`, import.meta.url)) });
    }
    if (request.method() !== "GET") writes.push(path);
    return route.fulfill({ json: data[path] ?? { models: [], downloads: [], recipes: [], starters: [], clients: [] } });
  });
  return writes;
}

test("the host dashboard lists its models folders, a drive that isn't mounted and duplicate files, and downloads into a picked folder", async ({ page }) => {
  const T = 2 ** 40;
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/dashboard-folders-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const writes = await serveDashboard(page, {
    "/host/v1/status": {
      state: "running", gpus: [{ index: 0, name: "GPU", vram: { total: 2 ** 35, used: 0 }, settings: { servers: [] }, models: [], queue: { chat: 0, image: 0, background: 0 } }], servers: [],
      modelsFolder: { path: "/srv/models", free: T / 2 },
      modelsFolders: [
        { name: "Main", path: "/srv/models", free: T / 2, size: T },
        { name: "nvme2", path: "/mnt/nvme2/models", free: 1.5 * T, size: 2 * T },
        { name: "nvme3", path: "/mnt/nvme3/models", free: null, size: null, unmounted: true },
      ],
      duplicates: [{ path: "lyrica/huggingface/org/repo/model.gguf", folders: ["Main", "nvme2"] }],
    },
  });
  await page.goto("https://host.test/#overview");
  await expect(page.locator("#facts")).toContainText("models folders /srv/models +2");
  const banner = page.locator("#problems");
  await expect(banner).toContainText("Models folder nvme3 not mounted at /mnt/nvme3/models. Mount the drive, then restart the host.");
  await expect(banner).toContainText("1 file is in two folders: Main's copy is used, and the other once it goes. Delete one copy.");
  await banner.getByRole("button", { name: "Show files" }).click();
  await expect(banner.locator(".dups")).toHaveText("lyrica/huggingface/org/repo/model.gguf in Main and nvme2");
  await expect(page.locator(".tile").filter({ hasText: "Models folders" })).toContainText("nvme3 not mounted");
  await shot("overview");
  await noHorizontalScroll(page);

  await page.goto("https://host.test/#download-text");
  await page.getByRole("button", { name: "Link" }).click();
  await page.getByLabel("Folder").selectOption("nvme2");
  await page.getByLabel("Link").fill("https://example.com/model.gguf");
  const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/host/v1/downloads"));
  await page.getByRole("button", { name: "Download" }).click();
  expect((await sent).postDataJSON()).toEqual({ source: "url", url: "https://example.com/model.gguf", folder: "nvme2" });
  expect(writes).toContain("/host/v1/downloads");
});

test("the model host drawer takes keyboard focus and saves a model's context and batch size", async ({ page }) => {
  const id = "studio-chat.gguf";
  const config = { contextLength: 32768, batchSize: 512 };
  const writes = await serveDashboard(page, {
    "/host/v1/models": { models: [{ id, server: "llamacpp", kind: "chat", state: "loaded", placement: { mode: "auto" }, size: 2 ** 33 }] },
    "/host/v1/models/settings": { settings: config, contextLength: config.contextLength, maxContextLength: 131072 },
  });
  await page.goto("https://host.test/#text");
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await settings.click();
  const drawer = page.getByRole("dialog", { name: "Model settings" });
  await expect(drawer.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(settings).toBeFocused();
  await settings.click();
  const flash = drawer.getByRole("checkbox", { name: "Flash attention" });
  await expect(flash).toBeChecked();
  await flash.uncheck();
  const choose = drawer.getByRole("button", { name: "Choose GPUs" });
  if (phone(page)) expect(await hitHeight(choose)).toBeGreaterThanOrEqual(44);
  await choose.click();
  await drawer.getByRole("checkbox", { name: /GPU 0/ }).check();
  if (phone(page)) {
    // Approximate the shorter viewport left by the software keyboard.
    await page.setViewportSize({ width: 390, height: 460 });
    const batch = drawer.getByRole("spinbutton", { name: "Batch size" });
    await batch.focus();
    await expect(batch).toBeInViewport({ ratio: 1 });
    await expect(drawer.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
  }
  await noHorizontalScroll(page);
  await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeInViewport({ ratio: 1 });
  const save = page.waitForRequest((r) => r.method() === "PUT");
  await drawer.getByRole("button", { name: "Save and reload" }).click();
  expect((await save).postDataJSON()).toMatchObject({ model: id, settings: { ...config, flashAttention: "off", placement: { gpus: [0] } } });
  await expect(drawer).toHaveCount(0);
  expect(writes).toEqual(["/host/v1/models/settings", "/host/v1/models/reload"]);
});

test("a Maya copy has a personal ablation default and shared DSpark and vision settings", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const id = "Maya-S/DeepSeek-V4.1-Flash-1214-Maya-S-IQ2_XXS-00001-of-00006.gguf";
  const title = "DeepSeek V4.1 Flash 1214 Maya-S";
  const shot = async (name: string) => {
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/maya-${name}-${page.viewportSize()!.width}.png`, scale: "css" });
  };
  const serving = { model: id, engine: "maya", settings: { placement: { mode: "auto" } }, contextLength: 1048576, maxContextLength: 1048576,
    trainedContextLength: 1048576, ramBytes: 0, kvBytes: 4722786304, recommended: null, extras: { vision: true, dspark: true, mtp: null } };
  await fakeHost(page, [], [{ id: "off-maya", modelId: id, status: "listed" }]);
  let ablate = true;
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json();
    real.entries.unshift({ key: "maya", name: title, starred: false,
      copies: [{ ...real.entries[0].copies[0], kind: "local", shared: true, offeringId: "off-maya", label: "box/" + id,
        rawName: id, endpointId: "ep-box", endpointName: "box", ablate, capabilities: { vision: true, contextWindow: 262144 } }] });
    real.total++;
    await route.fulfill({ json: real });
  });
  await page.route("**/offerings/off-maya/settings", async (route) => {
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({ scope: "mine", values: { ablate: false } });
      ablate = false;
    }
    await route.fulfill({ json: { ablate, values: {}, sources: {}, defaults: {}, dropped: [], contextWindow: { value: 262144, source: "host" } } });
  });
  await page.route("**/offerings/off-maya/serving", (route) => route.fulfill({ json: serving }));
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator('[data-entry="maya"]');
  await row.locator(".lrow-main").click();
  const box = row.getByLabel("Refusal ablation by default");
  await expect(box).toBeChecked();
  await shot("copy");
  await box.click();
  await expect(box).not.toBeChecked();
  await row.getByRole("button", { name: /^Settings for/ }).click();
  const drawer = page.getByRole("complementary", { name: "Settings for " + title });
  await drawer.getByRole("button", { name: "Serving" }).click();
  const draft = drawer.getByLabel("DSpark drafter");
  await expect(draft).toHaveValue("auto");
  await expect(drawer.getByText(/10–30 minutes/)).toBeVisible();
  await expect(drawer.getByLabel("Vision")).toBeChecked();
  const length = drawer.getByLabel("Context length", { exact: true });
  await length.fill("32768");
  await length.clear();
  await expect(length).toHaveAttribute("placeholder", String(serving.contextLength));
  await length.scrollIntoViewIfNeeded();
  await shot("serving");
  await draft.selectOption("off");
  await drawer.getByLabel("Vision").uncheck();
  const save = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/serving"));
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await save).postDataJSON().settings).toEqual({ ...serving.settings, dspark: "off", vision: false });

  await serveDashboard(page, {
    "/host/v1/models": { models: [{ id, engine: "maya", server: "llamacpp", kind: "chat", state: "loaded", placement: { mode: "auto" }, size: 310_600_167_556 }] },
    "/host/v1/models/settings": { ...serving, settings: { ...serving.settings, contextLength: 32768 }, contextLength: 32768, kvBytes: 73793536, calibration: { state: "complete", enabled: true, withDraft: 24, withoutDraft: 20 } },
  });
  await page.goto("https://host.test/#text");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const host = page.getByRole("dialog", { name: "Model settings" });
  await expect(host.getByText(/24.0 tok.*20.0 without/)).toBeVisible();
  const hostLength = host.getByLabel("Context length", { exact: true });
  await expect(hostLength).toHaveValue("32768");
  await hostLength.clear();
  await expect(hostLength).toHaveValue("");
  await hostLength.blur();
  await shot("host");
  await host.getByLabel("DSpark drafter").selectOption("on");
  await host.getByRole("checkbox", { name: /^Vision/ }).uncheck();
  const hostSave = page.waitForRequest((r) => r.method() === "PUT");
  await host.getByRole("button", { name: "Save", exact: true }).click();
  expect((await hostSave).postDataJSON().settings).toEqual({ ...serving.settings, dspark: "on", vision: false });
});

test("a GLM Maya copy can use built-in MTP without a separate drafter or vision", async ({ page }) => {
  const id = "Maya-XS/GLM-5.3-Maya-XS-00001-of-00004.gguf";
  const settings = { placement: { mode: "auto" } };
  await serveDashboard(page, {
    "/host/v1/models": { models: [{ id, engine: "maya", server: "llamacpp", kind: "chat", state: "loaded", placement: settings.placement, size: 169_990_267_456 }] },
    "/host/v1/models/settings": { model: id, engine: "maya", settings, contextLength: 262144, maxContextLength: 1048576,
      trainedContextLength: 1048576, ramBytes: 0, kvBytes: null, recommended: null, extras: { vision: false, mtp: "built-in" } },
  });
  await page.goto("https://host.test/#text");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const host = page.getByRole("dialog", { name: "Model settings" });
  await expect(host.getByLabel("DSpark drafter")).toHaveCount(0);
  await expect(host.getByRole("checkbox", { name: /^Vision/ })).toHaveCount(0);
  const mtp = host.getByLabel("MTP drafting");
  await expect(mtp).toHaveValue("auto");
  await mtp.selectOption("on");
  const save = page.waitForRequest((r) => r.method() === "PUT");
  await host.getByRole("button", { name: "Save", exact: true }).click();
  expect((await save).postDataJSON().settings).toEqual({ ...settings, mtp: true });
});

test("a model display name follows its copy and the relationship stays inside details", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const modelId = "lyrica/Qwen3.6-35B-A3B-HauhauCS/Qwen3.6-35B-A3B-HauhauCS-Aggressive-Q8_K_P.gguf";
  const model = { id: "off-qwen", modelId, status: "listed", displayName: null as string | null };
  const original = "kl0.0764-35b-a3b-3ref";
  await fakeHost(page, [], [model]);
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json();
    real.entries.unshift({ key: "tune", name: model.displayName ?? original, defaultName: original, starred: false,
      base: { key: "qwen", name: "Qwen3.6 35B" },
      copies: [{ ...real.entries[0].copies[0], kind: "local", shared: true, offeringId: model.id, label: "box/" + (model.displayName ?? modelId),
        displayName: model.displayName, rawName: modelId, endpointId: "ep-box", endpointName: "box", capabilities: { vision: true, contextWindow: 262144 } }] });
    real.total++;
    await route.fulfill({ json: real });
  });
  await page.route("**/offerings/off-qwen/display-name", (route) => {
    expect(route.request().method()).toBe("PUT");
    model.displayName = route.request().postDataJSON().displayName;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator('[data-entry="tune"]');
  await expect(row).toContainText(original);
  await expect(row).not.toContainText(/finetune|built on/i);
  await row.locator(".lrow-main").click();
  await expect(row).toContainText("Finetune of Qwen3.6 35B");
  const rename = async (name: string) => {
    await row.getByRole("button", { name: /^Actions for/ }).click();
    await page.getByText("Rename…", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Rename model" });
    await expect(dialog).toContainText("Everyone using box");
    await dialog.getByLabel("Display name").fill(name);
    await noHorizontalScroll(page);
    if (name && process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/rename-${page.viewportSize()!.width}.png`, scale: "css" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(row.locator(".lrow-main")).toContainText(name || original);
    await expect(row.locator(".copy .model-name")).toHaveText("Qwen3.6 35B A3B HauhauCS Aggressive · Q8_K_P");
    await expect(row.locator(".copy .model-name")).toHaveAttribute("title", modelId);
  };
  await rename("Qwen 3.6 35B · HauhauCS");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/named-${page.viewportSize()!.width}.png`, scale: "css" });
  await rename("");
  expect(model.displayName).toBeNull();
});

test("the host dashboard renames a loaded model without reloading it", async ({ page }) => {
  const id = "my-folder/qwen-3ref.gguf";
  const model = { id, server: "llamacpp", kind: "chat", size: 2 ** 33, state: "loaded", placement: { mode: "auto" }, displayName: undefined as string | undefined };
  const writes = await serveDashboard(page, { "/host/v1/models": { models: [model] } });
  await page.route("https://host.test/host/v1/models/display-name", (route) => {
    expect(route.request().postDataJSON()).toEqual({ model: id, displayName: "Qwen / Work" });
    model.displayName = "Qwen / Work";
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("https://host.test/#text");
  await page.getByRole("button", { name: "More for qwen 3ref" }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const drawer = page.getByRole("dialog", { name: "Rename model" });
  await expect(drawer).toContainText(id);
  await drawer.getByLabel("Display name").fill("Qwen / Work");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/host-rename-${page.viewportSize()!.width}.png`, scale: "css" });
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "More for Qwen / Work" })).toBeVisible();
  await expect(page.getByText("Qwen / Work", { exact: true })).toHaveAttribute("title", id);
  expect(writes).toEqual([]);
});

test("deleting a copy in Lyrica shows the work in its dialog, which Close hides while the delete goes on", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const models = [{ id: "off-atlas", modelId: "Atlas.gguf", status: "listed", downloaded: true }];
  await fakeHost(page, [], models);
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json();
    if (models.length) {
      const copy = real.entries[0].copies[0];
      real.entries.unshift({ key: "atlas", name: "Atlas", starred: false, groups: [],
        copies: [{ ...copy, offeringId: "off-atlas", label: "box", rawName: "Atlas.gguf", endpointId: "ep-box", endpointName: "box", downloaded: true }] });
      real.total++;
    }
    await route.fulfill({ json: real });
  });
  let release!: () => void;
  const checking = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/offerings/off-atlas/delete-copy", async (route) => {
    if (!route.request().postDataJSON().confirm) {
      return route.fulfill({ json: { usedIn: [], folder: "ssd", preview: "atlas-files", files: [{ path: "Atlas-00001-of-00002.gguf", size: 2 ** 30, downloaded: false }, { path: "Atlas-00002-of-00002.gguf", size: 2 ** 30, downloaded: false }] } });
    }
    expect(route.request().postDataJSON()).toEqual({ confirm: true, preview: "atlas-files" });
    await checking;
    models.pop();
    return route.fulfill({ json: { usedIn: [], deleted: ["Atlas.gguf"] } });
  });
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator("li.lrow").filter({ hasText: "Atlas" });
  await row.locator(".lrow-main").click();
  await row.getByRole("button", { name: "Actions for Atlas.gguf on box" }).click();
  await page.getByText("Delete from host…", { exact: true }).click();
  // What goes: every file, its total, and that a file Lyrica didn't download can't come back from here.
  const ask = page.getByRole("dialog");
  await expect(ask).toContainText("Folder ssd");
  await expect(ask).toContainText("2 files are deleted from the host, which frees 2.0 GB.");
  await expect(ask).toContainText("Not downloaded by Lyrica: can't be downloaded again from here.");
  await expect(ask.locator(".delete-files code")).toHaveText(["Atlas-00001-of-00002.gguf", "Atlas-00002-of-00002.gguf"]);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/delete-ask-${page.viewportSize()!.width}.png`, scale: "css" });
  await page.keyboard.press("Escape");
  const actions = row.getByRole("button", { name: "Actions for Atlas.gguf on box" });
  await expect(actions).toBeFocused();
  await actions.click();
  await page.getByText("Delete from host…", { exact: true }).click();
  await ask.getByRole("button", { name: "Delete", exact: true }).click();
  const working = page.getByRole("dialog", { name: "Deleting Atlas from box" });
  try {
    await expect(working.locator("li[aria-current=step]")).toHaveText("Removing files");
    // Close hides it; the delete goes on, and the row leaves once the host answers.
    await expect(working.getByRole("button", { name: "Close" })).toBeFocused();
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/deleting-${page.viewportSize()!.width}.png`, scale: "css" });
    await working.getByRole("button", { name: "Close" }).click();
    await expect(working).toHaveCount(0);
    await expect(row).toBeVisible();
  } finally { release(); }
  await expect(row).toHaveCount(0);
});

test("the model host deletes a model after confirmation, downloaded or not, with its shards, and reports a refused file", async ({ page }) => {
  const prefix = "lyrica/huggingface/studio/Atlas + A/Atlas.Q4";
  const first = prefix + "-00001-of-00002.gguf";
  const second = prefix + "-00002-of-00002.gguf";
  const voice = "lyrica/huggingface/studio/Voice";
  const local = { server: "llamacpp", kind: "chat", format: "gguf", size: 2 ** 31, state: "loaded", placement: { mode: "auto" }, downloaded: true };
  const models = [{ ...local, id: first }, { ...local, id: "manual.gguf", downloaded: false },
    { ...local, id: "lyrica/served.gguf", apiAccess: true }, { ...local, id: voice, server: "speech", kind: "speak", format: "onnx" }];
  const filesOf: Record<string, { path: string; size: number; downloaded: boolean }[]> = {
    [first]: [first, second].map((path) => ({ path, size: 2 ** 30, downloaded: true })),
    "manual.gguf": [{ path: "manual.gguf", size: 2 ** 30, downloaded: false }],
    [voice]: [voice + "/model.onnx", voice + "/voices/sam.bin"].map((path) => ({ path, size: 2 ** 30, downloaded: true })),
  };
  const deletes: string[] = [];
  await serveDashboard(page, { "/host/v1/models": { models } });
  let release!: () => void;
  const removing = new Promise<void>((resolve) => { release = resolve; });
  await page.route("https://host.test/host/v1/models/files*", async (route) => {
    const id = new URL(route.request().url()).searchParams.get("model")!;
    if (route.request().method() === "GET") return route.fulfill({ json: { folder: "ssd", files: filesOf[id], preview: id + "-files" } });
    expect(new URL(route.request().url()).searchParams.get("preview")).toBe(id + "-files");
    deletes.push(id);
    if (id === voice) return route.fulfill({ json: { deleted: [voice + "/model.onnx"], unloaded: [], left: { files: [voice + "/voices/sam.bin"], reason: "File not deleted." } } });
    if (id === first) await removing;
    models.splice(models.findIndex((m) => m.id === id), 1);
    return route.fulfill({ json: { deleted: filesOf[id]!.map((f) => f.path), unloaded: [] } });
  });
  await page.goto("https://host.test/#text");
  const more = (name: string) => page.getByRole("button", { name: "More for " + name, exact: true });
  const remove = page.getByRole("menuitem", { name: "Delete from host…" });
  await more("served").click();
  await expect(remove).toBeDisabled();
  await page.keyboard.press("Escape");
  const atlas = more("Atlas · Q4");
  await atlas.click();
  await remove.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Folder ssd");
  await expect(dialog).toContainText("2 files");
  await expect(dialog).toContainText("2.0 GB");
  await expect(dialog).toContainText(first);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/host-delete-${page.viewportSize()!.width}.png`, scale: "css" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(atlas).toBeFocused();
  expect(deletes).toEqual([]);
  await atlas.click();
  await remove.click();
  const confirm = dialog.getByRole("button", { name: "Delete", exact: true });
  await confirm.click();
  const progress = page.getByRole("status", { name: /Deleting Atlas/ });
  try {
    await expect(progress).toHaveText("Deleting");
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/host-progress-${page.viewportSize()!.width}.png`, scale: "css" });
  } finally { release(); }
  await expect(progress).toHaveCount(0);
  await expect(page.getByText("Atlas · Q4", { exact: true })).toHaveCount(0);
  // One Lyrica didn't download: the person asked, so it goes too.
  await more("manual").click();
  await remove.click();
  await expect(dialog).toContainText("manual.gguf");
  await confirm.click();
  await expect(page.getByText("manual", { exact: true })).toHaveCount(0);
  await more("Voice").click();
  await remove.click();
  await confirm.click();
  await expect(page.locator("#error-text")).toContainText("File not deleted.");
  await expect(page.locator("#error-text")).toContainText("1 of 2 files deleted");
  await expect(page.locator("#error-text")).toContainText("sam.bin");
  expect(deletes).toEqual([first, "manual.gguf", voice]);
});

test("the last image model's Delete menu stays reachable outside its group", async ({ page }) => {
  const writes = await serveDashboard(page, {
    "/host/v1/recipes": { recipes: [{ name: "Blue sky", id: "sky", arch: "demo", state: "confirmed", ready: true, does: ["generate"], parts: [] }] },
  });
  await page.goto("https://host.test/#images");
  await page.getByRole("button", { name: "More for Blue sky" }).click();
  const remove = page.getByRole("menuitem", { name: "Delete…" });
  await expect(remove).toBeInViewport({ ratio: 1 });
  await remove.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("no other recipe uses");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual([]);
  let release!: () => void;
  const deleting = new Promise<void>((resolve) => { release = resolve; });
  await page.route("https://host.test/host/v1/recipes/sky", async (route) => {
    await deleting;
    return route.fulfill({ json: { deleted: [], kept: [] } });
  });
  await page.getByRole("button", { name: "More for Blue sky" }).click();
  await remove.click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  const status = page.getByRole("status", { name: "Deleting Blue sky" });
  try {
    await expect(status).toHaveText("Deleting");
  } finally { release(); }
  await expect(status).toHaveCount(0);
});
