// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// Models: endpoints, tasks, text and image models, downloads and uploads, model hosts and their own dashboard, cloud
// image providers, plans and Claude.
// Tests run in order on this file's own lyricad per size.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Download, type Locator, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, threadIdOf, hitHeight, noHorizontalScroll, fetchReal } from "./helpers.ts";
import type { ModelsPage } from "../src/api.ts";

test.describe.configure({ mode: "serial" });
// Routes that fetch the real response (fakeHost, fakeImages) can still be running when a test ends.
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });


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


async function fakeHost(page: Page, downloads: Record<string, unknown>[], models: Record<string, unknown>[] = [], gpus: unknown[] = []) {
  const GB = 2 ** 30;
  const started: unknown[] = [];
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    real.endpoints.push({ ...local, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models });
    real.hosts.push({ endpointId: "ep-box", status: {
      name: "box", version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus, downloads: { active: downloads.filter((d) => d.state === "downloading").length },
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
  const files = page.getByRole("group", { name: "Files to download" });
  // An answer that comes after the name changed is another repository's: its files aren't offered.
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route(/\/hub\/files\?/, async (route) => { await held; await route.fallback(); }, { times: 1 });
  await page.getByLabel("Repository").fill("a/m-GGUF");
  await page.getByRole("button", { name: "Look up" }).click();
  await page.getByLabel("Repository").fill("https://huggingface.co/a/m-GGUF/tree/main");
  answer();
  await expect(page.getByRole("button", { name: "Look up" })).toBeEnabled();
  await expect(files).toHaveCount(0);
  await page.getByRole("button", { name: "Look up" }).click();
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


test("Downloads: a host that misses a status check stays the one to download to, and a download started elsewhere shows", async ({ page, baseURL }) => {
  await page.clock.install();
  const userId = await enter(page, baseURL!);
  const downloads: Record<string, unknown>[] = [];
  await fakeHost(page, downloads);
  // Two hosts; the second one drops out and comes back.
  let off = false;
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    const local = real.endpoints.find((e) => e.kind === "local")!;
    for (const name of ["attic", "box"]) {
      const down = off && name === "box";
      real.endpoints.push({ ...local, id: `ep-${name}`, name, api: "host", addresses: [`${name}.lan:7236`], fingerprint: "SHA256:aaaa", state: down ? "unreachable" : "up", shared: false, models: [] });
      real.hosts.push({ endpointId: `ep-${name}`, ...(down ? { error: "box can't be reached." } : { status: {
        name, version: "0.9.0", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: name === "box" ? downloads.length : 0 },
        modelsFolder: { path: "/srv/models", free: 96 * 2 ** 30 },
      } }) });
    }
    await route.fulfill({ json: real });
  });
  await page.route(/\/hosts\/ep-attic\/downloads\?preview=1$/, (route) => route.fulfill({ json: { downloads: [], finishedTotal: 0 } }));
  await page.route(/\/hosts\/ep-attic\/text-starters$/, (route) => route.fulfill({ json: { starters: [] } }));
  await page.goto(`/#/u/${userId}/models/downloads/text`);
  const to = page.getByRole("combobox", { name: "Download to" });
  await to.selectOption("ep-box");
  const go = page.getByRole("button", { name: "Download", exact: true });
  await expect(go).toBeEnabled();
  off = true;
  await page.clock.fastForward(31_000);
  await expect(to.locator("option:checked")).toHaveText("box · can't be reached");
  await expect(go).toBeDisabled();
  off = false;
  await page.clock.fastForward(31_000);
  await expect(go).toBeEnabled();
  await expect(to).toHaveValue("ep-box");
  // The open Downloads page shows one started elsewhere at the next status check.
  await page.goto(`/#/u/${userId}/models/downloads`);
  await expect(page.locator(".head .cap")).toHaveText(/^Nothing running/);
  downloads.push({ id: "late", source: "url", repo: null, url: null, path: "lyrica/url/example.org/late.gguf", size: 100, received: 1, state: "downloading", verified: null, error: null, startedAt: new Date().toISOString() });
  await page.clock.fastForward(31_000);
  await expect(page.locator("li.dl[data-download=late]")).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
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
  // A read that fails says so, keeps the download and is tried again.
  const reads = /\/hosts\/ep-box\/downloads\?preview=1$/;
  let failed = 0;
  await page.route(reads, (route) => { failed++; return route.fulfill({ status: 502, json: { error: "box didn't answer" } }); });
  await expect(page.getByRole("alert")).toContainText("Box didn't answer.");
  await expect(running).toBeVisible();
  await expect.poll(() => failed).toBeGreaterThan(1);
  await page.unroute(reads);
  await expect(page.getByRole("alert")).toHaveCount(0);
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
      negativePrompt: { value: "boats", source: "starter" }, defaults: { steps: 8, cfg: 1, width: 1024, height: 1024 } },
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
      const recipe = recipes.find((r) => path === `recipes/${r.id}`)!;
      const d = recipe.defaults as Record<string, unknown>;
      for (const [k, v] of Object.entries(body.change.defaults!)) if (v === null) delete d[k]; else d[k] = v;
      if ("negativePrompt" in body.change.defaults!) recipe.negativePrompt = { value: String(d.negativePrompt), source: "recipe" };
      if ("editMegapixels" in recipe) recipe.editMegapixels = d.editMegapixels ?? 4;
    }
    const own = recipes.find((r) => path === `recipes/${r.id}`) as { loras: { file: string; strength: number }[] } | undefined;
    if (own && body.do === "change" && (body.change?.op === "addLora" || body.change?.op === "setLora")) {
      own.loras = [...own.loras.filter((l) => l.file !== body.change!.file), { file: body.change.file!, strength: body.change.strength! }];
    }
    return route.fulfill(json(body.do === "copy" ? { ...recipes[0], id: "00000000-0000-4000-8000-000000000003", name: body.name } : body.do === "delete" ? { deleted: [], kept: [] } : { models: 0, parts: 6, proposals: 1 }));
  });
  await page.route(/\/api\/u\/[^/]+\/offerings\/off-z\/delete-copy$/, (route) => route.fulfill(json({ usedIn: [] })));
  // Starter recipes: Z-Image Turbo's parts are all here; FLUX.1 schnell's model isn't, and its hub wants a token.
  const sp = (path: string, size: number, present: boolean) => ({ role: "diffusion", source: "huggingface", repo: "Comfy-Org/x", path, sha256: "00", size: size * GB, present });
  const starters = [
    { id: "z-image-turbo", name: "Z-Image Turbo", family: "Z-Image", does: ["create"], template: "z-image", parts: [sp("split_files/z_image_turbo_bf16.safetensors", 12.3, true)], loras: [], defaults: {} },
    { id: "flux-schnell", name: "FLUX.1 schnell", family: "FLUX", does: ["create"], template: "flux", parts: [{ ...sp("flux1-schnell.safetensors", 11.9, false), token: true }, { ...sp("ae.safetensors", 0.3, true), role: "vae" }], loras: [], defaults: {} },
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
  // A fake clock that runs on its own, so the check that the toast stays can jump past a passing toast's four seconds.
  await page.clock.install();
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
  await page.clock.fastForward(4500);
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


test("a host's engines: installed and uninstalled from its card after a dialog, with progress, a failure and a locked host in words", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/engines-${name}-${page.viewportSize()!.width}.png` }); };
  let update: Record<string, unknown> = { available: true, state: "idle" };
  let locked: string | undefined;
  const engine = (id: string, name: string, runs: string, download: number, disk: number | null, more: object = {}) => ({ id, name, runs, download, disk, installed: false, models: [], ...more });
  const engines = [
    engine("llamacpp", "llama.cpp", "Chat, embeddings, reranking", 2.5, 7, { installed: true, always: true, models: [{ id: "ada/Small-Q4_K_M.gguf" }] }),
    engine("comfyui", "ComfyUI", "Images and videos", 4, 12, { installed: true }),
    engine("vllm", "vLLM", "Safetensors models, dictation", 9, 33, { installed: true, models: [{ id: "ada/hearing", name: "Hearing" }] }),
    engine("kokoro", "Kokoro", "Voices", 2.1, 6),
    engine("maya", "Project Maya", "Large GGUF models", 3.7, null, { reason: "needs NVIDIA driver 580 or newer (this host has 575.51)" }),
  ];
  const status = () => ({ name: "box", version: "one", commit: "aaaa", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, update,
    engineChoice: { asked: true, free: 212 * 2 ** 30, engines, ...(locked ? { locked } : {}) } });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    real.endpoints.push({ ...real.endpoints.find((e) => e.kind === "local")!, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    await route.fulfill(json(real));
  });
  const asked: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/engines$/, async (route) => {
    const body = route.request().postDataJSON() as { engines: string[] };
    asked.push(body);
    update = { available: true, state: "downloading", engines: body.engines };
    await route.fulfill(json(status()));
  });
  await page.goto(`/#/u/${userId}/models/hosts`);
  const card = page.locator("article.host[data-endpoint=ep-box]");
  const drawer = page.getByRole("complementary", { name: "Engines on box" });
  await card.getByRole("button", { name: "3 engines" }).click();
  await expect(drawer.locator("[data-engine=llamacpp]")).toContainText("Always installed");
  await expect(drawer.locator("[data-engine=maya]")).toContainText("Needs NVIDIA driver 580 or newer (this host has 575.51)");
  await expect(drawer.locator("[data-engine=maya]").getByRole("button")).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.waitForTimeout(400); // The drawer slides in.
  await shot("drawer");

  await drawer.getByRole("button", { name: "Uninstall vLLM" }).click();
  const ask = page.getByRole("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Uninstall vLLM from box?");
  await expect(ask).toContainText("This will free about 33 GB. Hearing will stop working until vLLM is installed again. The files will stay on the host. The host will pause once running jobs finish, then restart.");
  await shot("uninstall");
  await ask.getByRole("button", { name: "Cancel" }).click();
  expect(asked).toEqual([]);

  await drawer.getByRole("button", { name: "Install Kokoro" }).click();
  await expect(ask).toContainText("This will download 2.1 GB and use 6 GB of disk.");
  await ask.getByRole("button", { name: "Install", exact: true }).click();
  await expect(drawer.locator("[data-engine=kokoro]")).toContainText("Downloading");
  expect(asked).toEqual([{ engines: ["comfyui", "vllm", "kokoro"] }]);
  await expect(drawer.getByRole("button", { name: "Uninstall vLLM" })).toBeDisabled();
  await shot("downloading");
  await page.keyboard.press("Escape");
  // The host serves on while it downloads.
  await expect(card.locator(".status-word")).toHaveText("Online");
  await expect(card).toContainText("Installing Kokoro: downloading.");

  update = { available: true, state: "building", engines: ["comfyui", "vllm", "kokoro"] };
  await page.reload();
  await expect(card.locator(".status-word")).toHaveText("Changing engines");
  update = { available: true, state: "failed", error: "not enough disk", engines: ["comfyui", "vllm", "kokoro"] };
  await page.reload();
  await expect(card).toContainText("Kokoro not installed: Docker's drive needs 6 GB free, so nothing changed.");
  update = { available: true, state: "idle" };
  locked = "Set by services.lyrica-host.engines on the host.";
  await page.reload();
  await card.getByRole("button", { name: "3 engines" }).click();
  await expect(drawer).toContainText(locked);
  await expect(drawer.getByRole("button", { name: "Install Kokoro" })).toBeDisabled();
  await noHorizontalScroll(page);
});

test("pairing a host whose installer left its engines to be chosen ends with them, ComfyUI ticked", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  let update: Record<string, unknown> = { available: true, state: "idle" };
  let paired: Record<string, unknown> | undefined, template: Record<string, unknown> = {};
  const status = () => ({ name: "box", version: "one", commit: "aaaa", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, update,
    engineChoice: { asked: "engines" in update, free: 212 * 2 ** 30, engines: [
      { id: "llamacpp", name: "llama.cpp", runs: "Chat, embeddings, reranking", download: 2.5, disk: 7, installed: true, always: true, models: [] },
      { id: "comfyui", name: "ComfyUI", runs: "Images and videos", download: 4, disk: 12, installed: false, models: [] },
      { id: "vllm", name: "vLLM", runs: "Safetensors models, dictation", download: 9, disk: 33, installed: false, models: [] },
      { id: "koharu", name: "Koharu", runs: "Image translation", download: 2.6, disk: 7, installed: false, reason: "needs an NVIDIA GPU", models: [] },
    ] } });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    template = real.endpoints.find((e) => e.kind === "local")!;
    if (paired) { real.endpoints.push(paired); real.hosts.push({ endpointId: "ep-box", status: status() }); }
    await route.fulfill(json(real));
  });
  await page.route(/\/api\/u\/[^/]+\/hosts$/, async (route) => {
    paired = { ...template, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [] };
    await route.fulfill(json(paired));
  });
  let asked: unknown;
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/engines$/, async (route) => {
    asked = route.request().postDataJSON();
    update = { available: true, state: "downloading", engines: (asked as { engines: string[] }).engines };
    await route.fulfill(json(status()));
  });
  await page.goto(`/#/u/${userId}/models/hosts/add-host`);
  await page.getByLabel("Name", { exact: true }).fill("box");
  await page.getByLabel("Addresses").fill("box.lan");
  await page.getByLabel("Pairing code").fill("abcd-efgh");
  await page.getByRole("button", { name: "Pair", exact: true }).click();
  const step = page.getByRole("region", { name: "Engines" });
  await expect(step.getByRole("checkbox", { name: /llama\.cpp/ })).toBeDisabled();
  await expect(step.getByRole("checkbox", { name: /ComfyUI/ })).toBeChecked();
  await expect(step.getByRole("checkbox")).toHaveCount(3);
  await step.getByRole("checkbox", { name: /vLLM/ }).check();
  await expect(step).toContainText("13.0 GB to download · 52 GB on disk");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/engines-pairing-${page.viewportSize()!.width}.png`, fullPage: true });
  await step.getByRole("button", { name: "Install" }).click();
  await expect(step).toContainText("Installing ComfyUI and vLLM: downloading.");
  expect(asked).toEqual({ engines: ["comfyui", "vllm"] });
});

test("a model without its engine says which one it needs, and Install brings the engine; a starter brings its own", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/engines-${name}-${page.viewportSize()!.width}.png` }); };
  let update: Record<string, unknown> = { available: true, state: "idle" }, free = 212 * GB;
  const status = () => ({ name: "box", version: "one", commit: "aaaa", fingerprint: "SHA256:aaaa", state: "running", gpus: [], downloads: { active: 0 }, modelsFolder: { path: "/srv/models", free: 2 ** 40 }, update,
    engineChoice: { asked: true, free, engines: [
      { id: "llamacpp", name: "llama.cpp", runs: "Chat, embeddings, reranking", download: 2.5, disk: 7, installed: true, always: true, models: [] },
      { id: "vllm", name: "vLLM", runs: "Safetensors models, dictation", download: 9, disk: 33, installed: false, models: [{ id: "ada/hearing" }] },
      { id: "kokoro", name: "Kokoro", runs: "Voices", download: 2.1, disk: 6, installed: false, models: [] },
    ] } });
  await page.route(/\/api\/u\/[^/]+\/models\/page$/, async (route) => {
    const real = await (await fetchReal(route)).json() as { endpoints: Record<string, unknown>[]; hosts: unknown[] };
    real.endpoints.push({ ...real.endpoints.find((e) => e.kind === "local")!, id: "ep-box", name: "box", api: "host", addresses: ["box.lan:7236"], fingerprint: "SHA256:aaaa", state: "up", shared: false, models: [] });
    real.hosts.push({ endpointId: "ep-box", status: status() });
    await route.fulfill(json(real));
  });
  await page.route(/\/api\/u\/[^/]+\/library\/text\?/, async (route) => {
    const real = await (await fetchReal(route)).json() as { total: number; entries: { key: string; name: string; copies: Record<string, unknown>[] }[] };
    const one = real.entries[0]!;
    await route.fulfill(json({ total: 1, entries: [{ ...one, key: "hearing", name: "Hearing", copies: [{ ...one.copies[0]!, offeringId: "off-hearing", endpointId: "ep-box", endpointName: "box", rawName: "ada/hearing", kind: "local", status: "listed", shared: false }] }] }));
  });
  const asked: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/engines$/, async (route) => {
    const body = route.request().postDataJSON() as { engines: string[] };
    asked.push(body);
    update = { available: true, state: "downloading", engines: body.engines };
    await route.fulfill(json(status()));
  });
  await page.route(/\/api\/u\/[^/]+\/hosts\/ep-box\/text-starters(\/[^/]+\/download)?$/, (route) => {
    if (route.request().method() === "POST") { asked.push("files"); return route.fulfill(json({ downloads: [] })); }
    return route.fulfill(json({ starters: [
      { id: "voice", model: "m/v", name: "Kokoro 82M", kind: "speak", server: "speech", vision: false, repo: "a/v", size: 0.4 * GB, needs: 1 * GB, state: "available", fits: "gpu", missing: "kokoro" },
    ] }));
  });

  await page.goto(`/#/u/${userId}/models/downloads/text`);
  await page.getByText("Voice", { exact: true }).click();
  await expect(page.locator(".starter")).toContainText("needs Kokoro engine");
  // Too little disk: the reason is on the page, since a phone shows no tooltip.
  free = 2 * GB;
  await page.reload();
  await page.getByText("Voice", { exact: true }).click();
  await expect(page.getByText("Kokoro needs 6 GB on Docker's drive, which has 2.0 GB free.")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Kokoro 82M/ })).toBeDisabled();
  await noHorizontalScroll(page);
  await shot("starter-off");
  free = 212 * GB;
  await page.reload();
  await page.getByText("Voice", { exact: true }).click();
  await page.getByRole("radio", { name: /Kokoro 82M/ }).check();
  await expect(page.locator(".dl-foot")).toContainText("0.4 GB to download, and 2.1 GB for the engine");
  await shot("starter");
  await page.getByRole("button", { name: "Install engine and download…" }).click();
  const ask = page.getByRole("dialog");
  await expect(ask.getByRole("heading")).toHaveText("Install the Kokoro engine and Kokoro 82M on box?");
  await expect(ask).toContainText("This will download 2.1 GB for the engine and 0.4 GB for Kokoro 82M. The engine will use 6 GB of disk. The host will keep serving");
  await shot("starter-ask");
  await ask.getByRole("button", { name: "Install", exact: true }).click();
  await expect.poll(() => asked).toEqual(["files", { engines: ["kokoro"] }]);

  asked.length = 0;
  update = { available: true, state: "idle" };
  await page.goto(`/#/u/${userId}/models/text`);
  await page.reload();
  await page.locator("[data-entry=hearing] .lrow-main").click();
  const copy = page.locator("[data-offering=off-hearing]");
  await expect(copy).toContainText("needs vLLM");
  update = { available: true, state: "downloading" };
  await page.reload();
  await page.locator("[data-entry=hearing] .lrow-main").click();
  await expect(copy).toContainText("The host is updating.");
  await expect(copy.getByRole("button", { name: "Install vLLM…" })).toBeDisabled();
  await shot("model-off");
  update = { available: true, state: "idle" };
  await page.reload();
  await page.locator("[data-entry=hearing] .lrow-main").click();
  await noHorizontalScroll(page);
  await shot("model");
  await copy.getByRole("button", { name: "Install vLLM…" }).click();
  await expect(ask.getByRole("heading")).toHaveText("Install vLLM on box?");
  await ask.getByRole("button", { name: "Install", exact: true }).click();
  await expect(copy).toContainText("installing vLLM");
  expect(asked).toEqual([{ engines: ["vllm"] }]);
});


test("a host's System RAM: off until set in its drawer, then a block on its card with what spilled models keep there", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const GB = 2 ** 30;
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/system-ram-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  const big = "lyrica/huggingface/ada/Big-MoE-GGUF/Big-MoE-Q6_K.gguf";
  let localOffering = "";
  let off = false;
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
    real.hosts.push(off ? { endpointId: "ep-box", error: "box is off" } : { endpointId: "ep-box", status: status() });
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

  // Edit opened while the host is off: once it answers, its allowance shows, and a new name is all Save sends.
  off = true;
  asked.length = 0;
  const renamed: unknown[] = [];
  await page.route(/\/api\/u\/[^/]+\/endpoints\/ep-box$/, (route) => { renamed.push(route.request().postDataJSON()); return route.fulfill(json({})); });
  await page.goto(`/#/u/${userId}/models/hosts`);
  await page.reload();
  await card.getByRole("button", { name: "Edit" }).click();
  await expect(field).toHaveCount(0);
  off = false;
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await expect(field).toHaveValue("48");
  await drawer.getByLabel("Name", { exact: true }).fill("box two");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer).toHaveCount(0);
  expect(renamed).toEqual([{ name: "box two" }]);
  expect(asked).toEqual([]);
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
  const opened = images.read.count;
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await expect.poll(() => post("manage")).toEqual([{ method: "POST", path: "/host/v1/scan" }]);
  await expect.poll(() => images.read.count).toBeGreaterThan(opened);
  // A scan that fails says so, and the lists are still read again for what the others found.
  const scans = /\/hosts\/ep-box\/manage$/;
  const before = images.read.count;
  await page.route(scans, (route) => route.fulfill({ status: 502, json: { error: "box can't be reached." } }));
  await page.getByRole("button", { name: "Scan", exact: true }).click();
  await expect(page.getByText("box can't be reached.")).toBeVisible();
  await expect.poll(() => images.read.count).toBeGreaterThan(before);
  await page.unroute(scans);
  await page.reload();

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
  const negative = block.locator(".recipe-negative");
  await negative.locator("summary").click();
  const field = negative.getByRole("textbox", { name: "Negative prompt" });
  await expect(field).toHaveValue("boats");
  await field.fill("trees");
  await negative.getByRole("button", { name: "Cancel" }).click();
  await expect(field).toHaveValue("boats");
  await negative.getByRole("button", { name: "Clear" }).click();
  await negative.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => post(`recipes/${images.zi}`).at(-1)).toEqual({ do: "change", change: { op: "defaults", defaults: { negativePrompt: "" } } });
  await expect(negative.locator("summary")).toContainText("None");
  await negative.locator("summary").click();
  await expect(field).toHaveValue("");
  await field.fill("trees");
  await field.press("Escape");
  await expect(field).toBeHidden();
  await noHorizontalScroll(page);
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
  await expect(startersList.getByRole("radio", { name: /FLUX\.1 schnell/ })).toHaveAccessibleName(/generate · 2 parts · 11\.9 GB to download.*Needs a Hugging Face token\. Save one in Downloads → Accounts\./);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/starter-token-${page.viewportSize()!.width}.png`, fullPage: true });
  // Greyed out until a token for its hub is saved.
  await expect(startersList.getByRole("radio", { name: /FLUX\.1 schnell/ })).toBeDisabled();
  await page.route(/\/api\/u\/[^/]+\/hub-tokens$/, (route) => route.fulfill({ json: [{ hub: "huggingface", last4: "abcd", shared: false }] }));
  await page.reload();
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


test("Image models: set the edit resolution limit on one Qwen copy", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const images = await fakeImages(page);
  await fakeHost(page, [], [images.offering]);
  Object.assign(images.recipes[0]!, { arch: "qwen-image-2.1", template: "qwen-image-2.1", name: "Qwen Turbo", does: ["create", "edit"], editMegapixels: 4 });
  await page.goto(`/#/u/${userId}/models/images`);
  const open = async () => {
    await openGroup(page, "Qwen-Image 2.1");
    await page.getByRole("list", { name: "Qwen-Image 2.1 models" }).getByRole("button", { name: /^Qwen Turbo/ }).click();
  };
  await open();
  const block = page.getByRole("region", { name: "Qwen Turbo on box" });
  const limit = block.getByRole("spinbutton", { name: "Edit resolution limit" });
  await expect(limit).toHaveValue("4");
  await expect(block).toContainText("of 4 MP");
  await noHorizontalScroll(page);
  if (phone(page)) expect((await limit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  if (process.env.SCREENSHOTS) await block.screenshot({ path: `${process.env.SCREENSHOTS}/qwen-${page.viewportSize()!.width}.png` });
  await limit.fill("2");
  await limit.press("Enter");
  await expect.poll(() => images.asked.at(-1)).toEqual({ path: `recipes/${images.zi}`, body: { do: "change", change: { op: "defaults", defaults: { editMegapixels: 2 } } } });
  await page.reload();
  await open();
  await expect(limit).toHaveValue("2");
  await limit.fill("0");
  await limit.blur();
  await expect(limit).toHaveValue("1");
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
  await expect(block.getByRole("spinbutton", { name: "Edit resolution limit" })).toHaveCount(0);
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
  const denoise = sampler.getByLabel("denoise of node 3", { exact: true });
  await denoise.fill("0.8");
  // Cleared a character at a time and left empty, it is the number it was before, not a piece of it.
  await denoise.press("End");
  for (let i = 0; i < 3; i++) await denoise.press("Backspace");
  await denoise.blur();
  await expect(denoise).toHaveValue("1");
  await denoise.fill("0.8");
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
  // JSON that isn't an API workflow is refused, and the page keeps it.
  const views = page.getByRole("group", { name: "View" });
  await views.getByRole("button", { name: "JSON" }).click();
  await page.getByLabel("Workflow JSON").fill('{"nodes":[],"links":[]}');
  await views.getByRole("button", { name: "Form" }).click();
  await expect(page.getByRole("alert")).toHaveText("Not an API workflow. ComfyUI's Export (API) makes the file.");
  // Reset to template asks, then puts the model back on the built-in, in the JSON view too.
  await page.getByRole("button", { name: "Reset to template…" }).click();
  const resetAsk = page.getByRole("dialog", { name: "Reset to template?" });
  await expect(resetAsk).toContainText("Z-Image Turbo goes back to the z-image template as shipped. Its revision is deleted.");
  await shot("reset");
  await resetAsk.getByRole("button", { name: "Reset" }).click();
  await expect(page.locator(".head .cap")).toHaveText("generate · box · template z-image");
  expect(sent.at(-1)).toMatchObject({ method: "DELETE", path: `/host/v1/recipes/${images.zi}/workflow` });
  expect(JSON.parse(await page.getByLabel("Workflow JSON").inputValue())).toEqual(graph(1));
  await views.getByRole("button", { name: "Form" }).click();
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
  // Text selected by dragging out of the dialog leaves it open.
  const typed = (await asNew.getByLabel("Name", { exact: true }).boundingBox())!;
  await page.mouse.move(typed.x + 60, typed.y + typed.height / 2);
  await page.mouse.down();
  await page.mouse.move(2, 2, { steps: 4 });
  await page.mouse.up();
  await expect(asNew).toBeVisible();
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
    if (m.method === "PUT") return route.fulfill(json({ ...current, revision: 2, workflow: m.body!.workflow ?? graph, layout: m.body!.layout ?? null, label: m.body!.name ?? current.label }));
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
  // Only looked at, the graph is no edit: a new name goes alone.
  await page.getByLabel("Name", { exact: true }).fill("Z restyled");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => sent.find((m) => m.method === "PUT")?.body).toEqual({ name: "Z restyled" });
  // A node from this host's list, its settings set on the node itself.
  await page.getByLabel("Add node").fill("sharp");
  await page.getByRole("list", { name: "Nodes" }).getByRole("button", { name: /ImageSharpen/ }).click();
  await expect(canvas.locator(".react-flow__node")).toHaveCount(7);
  const sharpen = canvas.locator('.react-flow__node[data-id="10"]');
  const at = async () => (await sharpen.getAttribute("style"))!.match(/translate\([^)]*\)/)![0];
  const before = await at();
  // An edit keeps every node on screen: none hides to be measured again.
  await canvas.evaluate((el) => {
    const w = window as unknown as { hid: number };
    w.hid = 0;
    new MutationObserver((ms) => { for (const m of ms) if ((m.target as HTMLElement).style.visibility === "hidden") w.hid++; }).observe(el, { subtree: true, attributeFilter: ["style"] });
  });
  await canvas.getByLabel("sigma of node 10", { exact: true }).fill("0.5");
  // A blank made a fixed value, and a fixed value made a blank, on the sampler.
  await canvas.getByLabel("How steps of node 3 is set").selectOption({ label: "Fixed" });
  await canvas.getByLabel("steps of node 3", { exact: true }).fill("30");
  await canvas.getByLabel("How denoise of node 3 is set").selectOption({ label: "Shift" });
  expect(await page.evaluate(() => (window as unknown as { hid: number }).hid)).toBe(0);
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
  await expect.poll(() => sent.filter((m) => m.method === "PUT")).toHaveLength(2);
  const put = sent.findLast((m) => m.method === "PUT")!.body!;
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
    if (path === "/serving-tips.js") {
      // As host/src/server.ts serves it.
      const tips = readFileSync(new URL("../../host/src/dashboard/serving-tips.json", import.meta.url), "utf8").trim();
      return route.fulfill({ contentType: "text/javascript", body: `const TIPS = ${tips};\n` });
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
  // The response, not the request: the route records the write before it answers, and only then.
  const sent = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/host/v1/downloads"));
  await page.getByRole("button", { name: "Download" }).click();
  expect((await sent).request().postDataJSON()).toEqual({ source: "url", url: "https://example.com/model.gguf", folder: "nvme2" });
  expect(writes).toContain("/host/v1/downloads");
});


test("the host dashboard sends an access token to the hub it was typed for only", async ({ page }) => {
  await serveDashboard(page, { "/host/v1/hub/files": { revision: "abc", files: [] } });
  const token = async () => {
    const asked = page.waitForRequest((r) => r.url().includes("/host/v1/hub/files"));
    await page.getByRole("button", { name: "List files" }).click();
    return (await asked).headers()["x-hub-token"];
  };
  await page.goto("https://host.test/#download-text");
  await page.getByRole("button", { name: "Hugging Face" }).click();
  await page.getByLabel("Repository").fill("org/repo");
  await page.getByLabel("Access token").fill("hf_secret");
  expect(await token()).toBe("hf_secret");
  await page.getByRole("button", { name: "ModelScope" }).click();
  await expect(page.getByLabel("Access token")).toHaveValue("");
  expect(await token()).toBeUndefined();
});


test("the host dashboard names an update and offers no Resume or Restart until it ends", async ({ page }) => {
  const host = (update: object) => ({ "/host/v1/status": { state: "paused", update, modelsFolder: { path: "/models", free: 2 ** 38 }, gpus: [] } });
  const writes = await serveDashboard(page, host({ available: true, state: "building", tag: "update/2026-12-26" }));
  await page.goto("https://host.test/");
  await expect(page.locator("#state")).toHaveText("Building");
  await expect(page.locator("#state")).toHaveAttribute("title", "Updating to update/2026-12-26");
  await expect(page.getByRole("button", { name: "Resume" })).toBeDisabled();
  await page.getByRole("button", { name: "More for Studio" }).click();
  // Disabled, but it says why when pressed: a phone shows no tooltip.
  await page.getByRole("menuitem", { name: "Restart…" }).press("Enter");
  await expect(page.getByText("The host is updating.")).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/dashboard-updating-${page.viewportSize()!.width}.png` });
  expect(writes).toEqual([]);
  // New engines' images come while the host serves: its own state, and Resume, stay.
  await serveDashboard(page, host({ available: true, state: "downloading", engines: ["vllm"] }));
  await page.reload();
  await expect(page.locator("#state")).toHaveText("Paused");
  await expect(page.getByRole("button", { name: "Resume" })).toBeEnabled();
});


test("the host dashboard shows no API key after signing out", async ({ page }) => {
  await serveDashboard(page, {
    "/dashboard/api-access": { apiAccess: { model: "chat.gguf", shareCache: true, since: "2026-01-01T00:00:00Z", requests: 0, tokens: 0, addresses: { lan: null, tailnet: null, tailnetName: null }, certificate: { fingerprint: "ab".repeat(32), changedAt: null } } },
    "/dashboard/api-access/key": { key: "sk-quokka-lantern-9931" },
  });
  await page.goto("https://host.test/#overview");
  await page.goto("https://host.test/#api");
  await page.getByRole("button", { name: "Regenerate key…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Regenerate key" }).click();
  await expect(page.locator("#content")).toContainText("sk-quokka-lantern-9931");
  await page.route("https://host.test/dashboard/me", (route) => route.fulfill({ json: { name: "Studio", access: null, fingerprint: "00:11", passwordSet: true } }));
  await page.getByRole("button", { name: "More for Studio" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.locator("#login")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("https://host.test/#overview");
  await page.goForward();
  await expect(page.locator("#main")).toBeHidden();
  await expect(page.locator("body")).not.toContainText("sk-quokka-lantern-9931");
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


test("a Strata copy shows only the settings Strata takes, here and on the host", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const id = "Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf", title = "Muse Glimmer 1.5 30B";
  const shot = async (name: string) => {
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/strata-${name}-${page.viewportSize()!.width}.png`, scale: "css" });
  };
  const serving = { model: id, engine: "strata", gpus: [0, 2], settings: { placement: { mode: "auto" } }, contextLength: 204800, maxContextLength: 1048576,
    trainedContextLength: 1048576, ramBytes: 0, kvBytes: 2889875456, recommended: null, visionDefault: false, extras: { vision: true, mtp: "dflash", draftTokens: 15 } };
  const gpus = ["CMP 100-210", "RTX 3090", "CMP 100-210"].map((name, index) => ({ index, name, vendor: "nvidia", role: "shared", vram: { total: 16 * 2 ** 30, used: 0 }, settings: { servers: [] }, models: [], queue: { chat: 0, image: 0, background: 0 } }));
  await fakeHost(page, [], [{ id: "off-strata", modelId: id, status: "listed" }], gpus);
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json();
    real.entries.unshift({ key: "strata", name: title, starred: false,
      copies: [{ ...real.entries[0].copies[0], kind: "local", shared: true, offeringId: "off-strata", label: "box/" + id,
        rawName: id, endpointId: "ep-box", endpointName: "box", capabilities: { vision: true, contextWindow: 204800 } }] });
    real.total++;
    await route.fulfill({ json: real });
  });
  await page.route("**/offerings/off-strata/settings", (route) => route.fulfill({ json: { values: {}, sources: {}, defaults: {}, dropped: [], contextWindow: { value: 204800, source: "host" } } }));
  await page.route("**/offerings/off-strata/serving", (route) => route.fulfill({ json: serving }));
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator('[data-entry="strata"]');
  await row.locator(".lrow-main").click();
  await row.getByRole("button", { name: /^Settings for/ }).click();
  const drawer = page.getByRole("complementary", { name: "Settings for " + title });
  await drawer.getByRole("button", { name: "Serving" }).click();
  const check = async (at: typeof drawer) => {
    await expect(at.getByText("Placement · Strata")).toBeVisible();
    for (const label of ["Stretch", "Flash attention", "Draft tokens", "Parallel", "Batch size", "Template"]) await expect(at.getByLabel(label, { exact: true })).toHaveCount(0);
    // Its pictures take minutes each on the processor, so Vision starts off.
    const vision = at.getByRole("checkbox", { name: /^Vision/ });
    await expect(vision).not.toBeChecked();
    await vision.check();
    await expect(at.getByRole("checkbox", { name: /^DFlash/ })).toBeChecked();
    // One GPU, and only those Strata can use.
    await at.getByRole("button", { name: "Choose GPUs" }).click();
    await expect(at.getByRole("checkbox", { name: /^GPU/ })).toHaveCount(2);
    const first = at.getByRole("checkbox", { name: /^GPU 0/ }), second = at.getByRole("checkbox", { name: /^GPU 2/ });
    await first.check();
    await second.check();
    await expect(first).not.toBeChecked();
    await at.getByLabel("KV cache").selectOption("q4_1");
    await at.getByLabel("KV cache").scrollIntoViewIfNeeded();
  };
  // Strata has no flash attention setting: the host refuses one sent with the cache.
  const saved = { placement: { mode: "gpus", gpus: [2] }, vision: true, kvCacheType: "q4_1" };
  await check(drawer);
  await shot("serving");
  const save = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/serving"));
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await save).postDataJSON().settings).toEqual(saved);

  await serveDashboard(page, {
    "/host/v1/status": { state: "running", modelsFolder: { path: "/models", free: 2 ** 38 }, gpus, servers: [] },
    "/host/v1/models": { models: [{ id, engine: "strata", server: "llamacpp", kind: "chat", state: "loaded", placement: { mode: "auto" }, size: 12_627_774_976 }] },
    "/host/v1/models/settings": serving,
  });
  await page.goto("https://host.test/#text");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const host = page.getByRole("dialog", { name: "Model settings" });
  await check(host as typeof drawer);
  await shot("host");
  const hostSave = page.waitForRequest((r) => r.method() === "PUT");
  await host.getByRole("button", { name: "Save", exact: true }).click();
  expect((await hostSave).postDataJSON().settings).toEqual(saved);

  // On a card with room to read pictures Vision starts on, and unticking it is saved.
  serving.visionDefault = true;
  await page.goto(`/#/u/${userId}/models/text`);
  await row.locator(".lrow-main").click();
  await row.getByRole("button", { name: /^Settings for/ }).click();
  await drawer.getByRole("button", { name: "Serving" }).click();
  const vision = drawer.getByRole("checkbox", { name: /^Vision/ });
  await expect(vision).toBeChecked();
  await vision.uncheck();
  const off = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/serving"));
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await off).postDataJSON().settings).toEqual({ placement: { mode: "auto" }, vision: false });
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


test("a copy with a DFlash file drafts up to its own block, and one on vLLM can turn it off", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => {
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/dflash-${name}-${page.viewportSize()!.width}.png`, scale: "css" });
  };
  const id = "Model-Q4_K.gguf";
  const settings = { placement: { mode: "auto" } };
  const serving = { model: id, settings, contextLength: 131072, maxContextLength: 131072, trainedContextLength: 131072, ramBytes: 0, kvBytes: null,
    recommended: null, extras: { vision: true, mtp: "dflash", draftTokens: 15 } };
  await fakeHost(page, [], [{ id: "off-dflash", modelId: id, status: "listed" }]);
  await page.route(/\/api\/u\/[^/]+\/library\/text(\?.*)?$/, async (route) => {
    const real = await (await fetchReal(route)).json();
    real.entries.unshift({ key: "dflash", name: "Drafting model", starred: false,
      copies: [{ ...real.entries[0].copies[0], kind: "local", shared: true, offeringId: "off-dflash", label: "box/" + id,
        rawName: id, endpointId: "ep-box", endpointName: "box", capabilities: { vision: true, contextWindow: 131072 } }] });
    real.total++;
    await route.fulfill({ json: real });
  });
  await page.route("**/offerings/off-dflash/settings", (route) => route.fulfill({ json: { values: {}, sources: {}, defaults: {}, dropped: [], contextWindow: { value: 131072, source: "host" } } }));
  await page.route("**/offerings/off-dflash/serving", (route) => route.fulfill({ json: serving }));
  await page.goto(`/#/u/${userId}/models/text`);
  const row = page.locator('[data-entry="dflash"]');
  await row.locator(".lrow-main").click();
  await row.getByRole("button", { name: /^Settings for/ }).click();
  const drawer = page.getByRole("complementary", { name: "Settings for Drafting model" });
  await drawer.getByRole("button", { name: "Serving" }).click();
  await expect(drawer.getByRole("checkbox", { name: /^DFlash/ })).toBeChecked();
  const tokens = drawer.getByLabel("Draft tokens");
  await expect(tokens).toHaveAttribute("placeholder", "15");
  await tokens.fill("40");
  await tokens.blur();
  await expect(tokens).toHaveValue("15");
  await shot("web");
  const save = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/serving"));
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  expect((await save).postDataJSON().settings).toEqual({ ...settings, draftMax: 15 });

  await serveDashboard(page, {
    "/host/v1/models": { models: [{ id: "Model-NVFP4", server: "vllm", kind: "chat", state: "loaded", placement: settings.placement, size: 17_000_000_000 }] },
    "/host/v1/models/settings": { ...serving, model: "Model-NVFP4", extras: { vision: false, mtp: "dflash", draftTokens: 15 } },
  });
  await page.goto("https://host.test/#text");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const host = page.getByRole("dialog", { name: "Model settings" });
  await expect(host.getByLabel("Draft tokens")).toHaveCount(0);
  await host.getByRole("checkbox", { name: /^DFlash/ }).uncheck();
  await shot("host");
  const hostSave = page.waitForRequest((r) => r.method() === "PUT");
  await host.getByRole("button", { name: "Save", exact: true }).click();
  expect((await hostSave).postDataJSON().settings).toEqual({ ...settings, mtp: false });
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
