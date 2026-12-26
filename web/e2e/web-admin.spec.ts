// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// The phone check, web search, the sidebar, Administration, question and run cards, moving threads into projects,
// push, users, Reset, Status, updates, nights and backup. web-models.spec.ts has Models.
// Tests run in order on this file's own lyricad per size.
import { createServer } from "node:http";
import { expect, test, type Download, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, openProjectSettings, threadIdOf, sendTo, hitHeight, noHorizontalScroll, fetchReal, SLEEP_FIXTURE } from "./helpers.ts";
import type { ModelsPage } from "../src/api.ts";

test.describe.configure({ mode: "serial" });
// Routes that fetch the real response (fetchReal) can still be running when a test ends.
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

  // Try bot checks: off by default, saved when toggled, and kept on a reload.
  const checks = section.getByLabel("Try bot checks");
  await expect(checks).not.toBeChecked();
  // It saves on the click and shows the saved state, so the box changes once the server has it.
  await checks.click();
  await expect(checks).toBeChecked();
  await shot("web-search-bot-checks");
  await page.reload();
  await expect(section.getByLabel("Try bot checks")).toBeChecked();
  await section.getByLabel("Try bot checks").click();
  await expect(section.getByLabel("Try bot checks")).not.toBeChecked();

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
  // A draft that comes while the field holds unsaved text leaves it alone and says so; so does discarding the draft.
  await expect.poll(async () => (await api("GET", `${u}/threads/general/${encodeURIComponent(p.id)}`)).busy).toBe(false);
  await instructions.fill("Typed and not saved");
  await api("POST", `${u}/threads/general/${encodeURIComponent(p.id)}/messages`, { text: "draft: Keep a weeding journal" });
  await expect(page.getByText("The agent drafted other instructions meanwhile. Save will discard that draft.")).toBeVisible();
  await expect(instructions).toHaveValue("Typed and not saved");
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect(page.getByText("The agent drafted other instructions meanwhile.", { exact: false })).toHaveCount(0);
  await expect(instructions).toHaveValue("Typed and not saved");
  await instructions.fill("Keep a planting journal for the herbs");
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
  // A refusal shows in the dialog.
  await page.route("**/continue-as-project", (r) => r.fulfill({ status: 503, json: { error: "restarting soon" } }), { times: 1 });
  await page.getByRole("dialog").getByRole("button", { name: "Continue as project", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(/restarting soon/i);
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
  await send(page, "root: Installs the print service. Goes slowly.");
  // The turn's end replaces the card with its stored copy: what is being typed goes on in it.
  const password = page.locator(".question-card input[type=password]");
  await password.pressSequentially("half");
  await page.getByLabel("Keep for").fill("7");
  await password.focus();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0, { timeout: 15_000 });
  await expect(password).toBeEnabled();
  await page.keyboard.type(" and half");
  await expect(password).toHaveValue("half and half");
  await expect(page.getByLabel("Keep for")).toHaveValue("7");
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
  // Run closes the question (daemon/src/routes/conversation.ts), and the card's change reloads the list, so the row goes.
  await expect(row).toHaveCount(0);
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
  // Greyed out, a tap on it says why and asks nothing.
  const runs = /\/sleep\/[^/]+\/runs\/[^/]+$/;
  await page.route(runs, async (route) => { const run = await (await fetchReal(route)).json() as object; await route.fulfill({ json: { ...run, undo: { blocked: "Sleep is running. Undo after it ends." } } }); });
  await page.reload();
  await row.locator("summary").click();
  await undo.click({ force: true });
  await expect(row.getByRole("tooltip")).toHaveText("Sleep is running. Undo after it ends.");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sleep-undo-blocked-${w}.png` });
  await page.unroute(runs);
  await page.reload();
  await row.locator("summary").click();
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


test("a tap on a greyed-out switch says why, and Escape closes that before the drawer", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const id = await page.evaluate(async (u) => {
    const post = async (path: string, data: unknown) => (await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })).json();
    const source = await post(`${u}/threads`, { pool: "general", title: "Seed order" });
    const path = `${u}/threads/general/${encodeURIComponent(source.id)}`;
    await post(`${path}/messages`, { text: "List the seeds." });
    while ((await (await fetch(path)).json()).busy) await new Promise((r) => setTimeout(r, 100));
    return (await post(`${path}/messages/1/branch`, { title: "Seed order, cheaper" })).id as string;
  }, `/api/u/${userId}`);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(id)}`);
  const settings = await openSettings(page);
  const localOnly = settings.getByRole("checkbox", { name: "Local-only" });
  await expect(localOnly).toBeDisabled();
  await localOnly.click({ force: true });
  const why = settings.getByRole("tooltip");
  await expect(why).toHaveText("Set in the thread this one was branched from.");
  await expect(localOnly).not.toBeChecked();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/greyed-switch-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(why).toHaveCount(0);
  await expect(localOnly).toBeVisible();
  await localOnly.click({ force: true });
  await settings.getByText("Privacy and network").click();
  await expect(why).toHaveCount(0);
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
