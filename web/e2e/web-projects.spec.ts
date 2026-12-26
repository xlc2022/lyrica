// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// The home page, the sidebar, projects, the split view, sharing and sleep. web-files.spec.ts has the files.
// Tests run in order on this file's own lyricad per size.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openProjectSettings, togglePrivate, threadIdOf, sendTo, hitHeight, noHorizontalScroll, needsSandbox } from "./helpers.ts";

test.describe.configure({ mode: "serial" });


test("the header greets the user and names the version and build, and the home box starts a thread", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}`);
  await expect(page.getByRole("heading", { level: 1, name: /^Good (night|morning|afternoon|evening), .+\.$/ })).toBeVisible();
  await expect(page.locator(".head .ver")).toHaveAttribute("title", /^Version \S+, build \S+$/);
  await page.getByLabel("Message", { exact: true }).fill("From the home box");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".msg.user").getByText("From the home box")).toBeVisible();
  await expect(page.getByText("You said: From the home box")).toBeVisible();
});


// The app's own fetch, so the request carries the signed-in session as the page's requests do.
async function apiGet<T>(page: Page, path: string): Promise<T> {
  const r = await page.evaluate(async (p) => { const res = await fetch(p, { credentials: "same-origin" }); return { ok: res.ok, status: res.status, body: await res.json() }; }, path);
  expect(r.status).toBe(200);
  return r.body as T;
}


// Playwright's contextmenu dispatch drops pointer coordinates; make the mouse event explicitly.
async function openListMenu(list: Locator) {
  await list.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.bottom - 6 }));
  });
}


test("home attachments and tool switches stay local until send and follow the selected pool", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}`);
  const threads = () => apiGet<{ id: string; pool: string }[]>(page, `/api/u/${userId}/threads`);
  const before = await threads();
  const uploads: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/uploads?")) uploads.push(r.url()); });
  const box = page.locator(".home-box");
  await expect(box.getByRole("button", { name: "Dictate", exact: true })).toBeVisible();
  await box.getByRole("button", { name: "Attach or switch tools" }).click();
  const menu = box.getByRole("menu", { name: "Attach and tools" });
  const images = menu.getByRole("checkbox", { name: "Images", exact: true });
  await expect(images).toBeChecked();
  await images.uncheck();
  await expect(images).not.toBeChecked();
  await box.locator('input[type="file"]').setInputFiles({ name: "general.txt", mimeType: "text/plain", buffer: Buffer.from("A made-up general attachment") });
  await expect(box.getByLabel("Message", { exact: true })).toHaveValue(/general.txt/);
  await page.keyboard.press("Escape");
  await box.getByRole("button", { name: "Private", exact: true }).click();
  await expect(box.getByLabel("Message", { exact: true })).toHaveValue("");
  await box.locator('input[type="file"]').setInputFiles({ name: "private.txt", mimeType: "text/plain", buffer: Buffer.from("A made-up private attachment") });
  await expect(box.getByLabel("Message", { exact: true })).toHaveValue(/private.txt/);
  await box.getByRole("button", { name: "General", exact: true }).click();
  await expect(box.getByLabel("Message", { exact: true })).toHaveValue(/general.txt/);
  await expect(box.getByLabel("Message", { exact: true })).not.toHaveValue(/private.txt/);
  await box.getByRole("button", { name: "Attach or switch tools" }).click();
  await expect(box.getByRole("checkbox", { name: "Images", exact: true })).not.toBeChecked();
  await page.keyboard.press("Escape");
  // No thread was made. Ids only: an earlier test's thread may still get its title meanwhile.
  expect((await threads()).map((t) => t.id)).toEqual(before.map((t) => t.id));
  expect(uploads).toEqual([]);
  await expect(box.getByRole("menu", { name: "Mode", exact: true })).toHaveCount(0);
  await noHorizontalScroll(page);
  await box.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".msg.user")).toContainText("general.txt");
  await expect(page.locator(".msg.user")).not.toContainText("private.txt");
  const made = (await threads()).find((t) => !before.some((b) => b.id === t.id));
  expect(made?.pool).toBe("general");
  expect(await apiGet(page, `/api/u/${userId}/threads/general/${encodeURIComponent(made!.id)}/settings`)).toMatchObject({ images: false });
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toContain("/threads/general/");
  expect(uploads[0]).toContain("name=general.txt");
});


test("sidebar context menus show past the sliding sidebar's edge", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const thread = await page.evaluate(async (uid) => {
    const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", title: "Overlay thread" }) });
    if (!r.ok) throw new Error(`threads: ${r.status}`);
    return await r.json() as { id: string };
  }, userId);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(thread.id)}`);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.getByRole("complementary", { name: "Threads", exact: true });
  // Retain the slide's transformed containing block even after the animation, as a composited sidebar can do.
  await side.evaluate((el) => { el.style.transition = "none"; el.style.transform = "translateX(0)"; });
  const menuAt = (target: Locator, y?: number) => target.evaluate((el, y) => {
    const side = el.closest(".side")!.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: side.right - 40, clientY: y ?? el.getBoundingClientRect().bottom }));
  }, y);
  // Visibility alone misses clipping: hit-test an item's portion beyond the sidebar edge.
  const reachesOutside = (item: Locator) => expect.poll(() => item.evaluate((el) => {
    const r = el.getBoundingClientRect(), side = document.querySelector(".side")!.getBoundingClientRect();
    const x = r.right - 4, y = r.top + r.height / 2;
    return x > side.right && el.contains(document.elementFromPoint(x, y));
  })).toBe(true);
  const row = side.getByRole("link", { name: /^Overlay thread/ }).first();
  await menuAt(row);
  const unread = page.getByRole("menu", { name: "Overlay thread menu" }).getByRole("menuitem", { name: "Mark as unread" });
  await reachesOutside(unread);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sidebar-menu-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  // The thread list's own context menu shares the sidebar's clipping layer.
  await menuAt(side.locator(".threads"), 120);
  await reachesOutside(page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New group…" }));
});


test("the thread menu renames, marks unread, groups, hides and deletes; a group shows and folds under any sort", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "A thread to manage");
  await expect(page.getByText("You said: A thread to manage")).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const row = page.locator(".threads").getByRole("link", { name: /A thread to manage/ }).first();
  const open = () => row.click({ button: "right" });

  await open();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByRole("textbox", { name: "Title" }).fill("Managed thread");
  await page.getByRole("button", { name: "Rename" }).click();
  const renamed = page.locator(".threads").getByRole("link", { name: /^Managed thread/ });
  await expect(renamed).toBeVisible();

  // From the keyboard: Shift+F10 opens the menu under the row, the arrows move, Escape closes.
  await renamed.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menu", { name: /Managed thread/ })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: /Managed thread/ })).toHaveCount(0);

  await renamed.click({ button: "right" });
  await page.keyboard.press("u");
  await expect(page.locator(".threads a.unread")).toHaveCount(1);
  await renamed.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Mark as read" })).toBeVisible();
  await page.keyboard.press("Escape");

  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to group" }).click();
  await page.getByRole("menuitem", { name: "New group…" }).click();
  await page.getByLabel("Group name").fill("Chores");
  await page.getByRole("button", { name: "Add" }).click();
  // The group shows under By date, its thread inside; folding it hides the thread, and the fold is saved.
  const chores = page.locator(".threads").getByRole("button", { name: /^Chores/ });
  await expect(chores).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".in-group").getByRole("link", { name: /^Managed thread/ })).toBeVisible();
  await chores.click();
  await expect(chores).toHaveAttribute("aria-expanded", "false");
  await expect(renamed).toHaveCount(0);
  await page.reload();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(chores).toHaveAttribute("aria-expanded", "false");
  await chores.click();
  await expect(renamed).toBeVisible();
  const sorting = page.locator(".showing");
  await expect(sorting.getByRole("radio", { name: "My groups" })).toHaveCount(0);
  await sorting.locator("summary").click();
  await sorting.getByRole("radio", { name: "Title" }).click();
  await expect(sorting.getByRole("radio", { name: "Title" })).toBeChecked();
  await sorting.locator("summary").click();
  await expect(page.locator(".in-group").getByRole("link", { name: /^Managed thread/ })).toBeVisible();
  await sorting.locator("summary").click();
  await sorting.getByRole("radio", { name: "By date" }).click();
  await sorting.locator("summary").click();

  // A row dragged out of its group onto the rest of the list leaves the group; dragged onto the group, it moves in.
  // A touch screen keeps the long press for the menu, whose Move to group does the same.
  const grouped = page.locator(".in-group").getByRole("link", { name: /^Managed thread/ });
  if (!phone(page)) {
    const list = page.locator("ul.threads");
    const box = (await list.boundingBox())!;
    await renamed.hover();
    await page.mouse.down();
    await list.hover({ position: { x: box.width / 2, y: box.height - 12 } });
    await list.hover({ position: { x: box.width / 2, y: box.height - 12 } });
    await expect(list).toHaveAttribute("data-drop", "none");
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/drag-out-of-group-${page.viewportSize()!.width}.png` });
    await page.mouse.up();
    await expect(grouped).toHaveCount(0);
    await expect(chores).toHaveText(/0$/);
    await expect(renamed).toBeVisible();
    // The open thread's facts line follows: its group word goes back to the picker's empty one.
    await expect(page.locator(".head").getByRole("button", { name: /^Chores/ })).toHaveCount(0);
    await renamed.hover();
    await page.mouse.down();
    await chores.hover();
    await chores.hover();
    await expect(page.locator(".in-group[data-drop]")).toHaveCount(1);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/drag-to-group-${page.viewportSize()!.width}.png` });
    await page.mouse.up();
    await expect(page.locator(".in-group[data-drop]")).toHaveCount(0);
    await expect(grouped).toBeVisible();
    await expect(chores).toHaveText(/1$/);
  }

  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Hide" }).click();
  await expect(renamed).toHaveCount(0);
  await sorting.locator("summary").click();
  await sorting.getByRole("checkbox", { name: "Hidden" }).click();
  await expect(sorting.getByRole("checkbox", { name: "Hidden" })).toBeChecked();
  await sorting.locator("summary").click();
  await expect(renamed).toBeVisible();
  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete this thread?" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(renamed).toHaveCount(0);
  // Deleting the open thread goes home, which closes the sidebar on a phone.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await sorting.locator("summary").click();
  await sorting.getByRole("checkbox", { name: "Hidden" }).click();
  await expect(sorting.getByRole("checkbox", { name: "Hidden" })).not.toBeChecked();
  await sorting.locator("summary").click();
  await noHorizontalScroll(page);
});


test("the thread header's ⋯ opens the thread's menu: Pin puts the thread under Pinned with a toast, and Unpin takes it out", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "A thread to pin");
  await expect(page.getByText("You said: A thread to pin")).toBeVisible();
  const more = page.getByRole("button", { name: "Thread actions" });
  const pinnedRows = page.locator(".threads .group-rows").filter({ has: page.locator(".eyebrow", { hasText: "Pinned" }) });
  const row = page.locator(".threads").getByRole("link", { name: /A thread to pin/ });

  await more.click();
  // The sidebar's own menu, its letter shortcuts with it.
  await page.getByRole("menuitem", { name: "Pin P", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Pinned to the top" })).toBeVisible();
  await expect(more).toBeFocused();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(pinnedRows.getByRole("link", { name: /A thread to pin/ })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();

  // Pressing ⋯ again closes the menu; Escape does too.
  await more.click();
  const unpin = page.getByRole("menuitem", { name: "Unpin" });
  await expect(unpin).toBeVisible();
  await noHorizontalScroll(page);
  await more.click();
  await expect(unpin).toHaveCount(0);
  await more.click();
  await page.keyboard.press("Escape");
  await expect(unpin).toHaveCount(0);
  await more.click();
  await unpin.click();
  await expect(page.getByRole("status").filter({ hasText: "Unpinned" })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(row).toBeVisible();
  await expect(pinnedRows.getByRole("link", { name: /A thread to pin/ })).toHaveCount(0);
});


test("a project: New project, suggested threads start into cards, the Threads popover, Start a thread, Resolve, and its settings page", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  // New project lives in the thread list's own menu, on its empty space.
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Threads/ })).toContainText("0");
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const row = page.locator(".side .thread.project");
  await expect(row).toHaveCount(1);
  await expect(page.locator(".side .eyebrow").first()).toContainText("Pinned");
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();

  // Suggested threads: Start one, then Start all; each becomes a card under the message.
  await send(page, "suggest: Alpha, Beta");
  await expect(page.getByText("Suggested.")).toBeVisible();
  const card = page.getByRole("group", { name: "Suggested threads" });
  await expect(card.getByRole("listitem")).toHaveCount(2);
  const starts: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/suggestions/")) starts.push(r.postData() ?? ""); });
  await card.getByRole("button", { name: "Start" }).first().click();
  await expect(page.locator(".tcard")).toHaveCount(1);
  await expect(page.locator(".tcard").first()).toContainText("Alpha");
  // Alpha's card fills in whenever its first update arrives, and the chat keeps to its bottom, so Start all slides
  // up a line at a moment no wait can predict; a tap aimed before the slide lands just under the button (seen in CI
  // at 390 px, more than 300 ms after Start). Tap again until the page asks to start Beta.
  await expect(async () => {
    await card.getByRole("button", { name: "Start all" }).click({ timeout: 2_000 });
    await expect.poll(() => starts.length, { timeout: 1_000 }).toBe(2);
  }).toPass();
  await expect(page.locator(".tcard")).toHaveCount(2);
  await expect(card.getByRole("link", { name: "Open" })).toHaveCount(2);
  const fact = page.getByRole("button", { name: /^Threads/ });
  await expect(fact).toContainText("2");
  await fact.click();
  // From 1180 px up the fact toggles the panel's threads list (pressed while it shows); below, the popover.
  const split = page.viewportSize()!.width >= 1180;
  const pop = split ? page.locator("aside.panel") : page.getByRole("dialog", { name: "The project's threads" });
  await expect(pop.getByRole("link", { name: /Alpha/ })).toBeVisible();
  await expect(pop.getByRole("link", { name: /Beta/ })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-threads-${page.viewportSize()!.width}.png` });
  if (split) { await expect(fact).toHaveAttribute("aria-pressed", "true"); await fact.click(); await expect(pop).toHaveCount(0); } else await page.keyboard.press("Escape");

  // Start a thread from a message's menu; the sidebar nests the project's threads with their state.
  // Start a thread is disabled while a notice is being swapped into the chat (live.ts `ended`), and Alpha's and Beta's
  // first updates land about now, so a tap could do nothing (seen in CI). Wait for both updates on their cards (each
  // also shows as its own notice) and for the item to be enabled, then tap once.
  await expect(page.locator(".tcard .tcard-line")).toHaveCount(2);
  await page.locator(".msg.user").first().getByRole("button", { name: "More actions" }).click();
  const startItem = page.getByRole("menuitem", { name: "Start a thread" });
  await expect(startItem).toBeEnabled();
  await startItem.click();
  await expect(page.locator(".tcard")).toHaveCount(3);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(page.locator(".side .children .thread")).toHaveCount(3);
  await expect(page.locator(".side .children .thread").first()).toContainText("Alpha");
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();

  // Pin from a card: that thread sits first among the project's threads in the sidebar, and Unpin puts it back.
  const beta = page.locator(".tcard").filter({ has: page.getByRole("link", { name: "Beta", exact: true }) });
  await beta.getByRole("button", { name: "Actions for Beta" }).click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Pinned to the top" })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(page.locator(".side .children .thread").first()).toContainText("Beta");
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();
  await beta.getByRole("button", { name: "Actions for Beta" }).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Unpinned" })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(page.locator(".side .children .thread").first()).toContainText("Alpha");
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();

  // Resolve from the card's menu: the sidebar folds it under Resolved, and its own message box is one Reopen link.
  const alpha = page.locator(".tcard").filter({ has: page.getByRole("link", { name: "Alpha", exact: true }) });
  await alpha.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Resolve" }).click();
  await expect(alpha).toContainText("Resolved");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-chat-${page.viewportSize()!.width}.png` });
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const resolvedRow = page.locator(".side .resolved-row");
  await expect(resolvedRow).toContainText("1");
  await resolvedRow.click();
  await page.locator(".side .resolved-row + ul .thread").click();
  // With the project chat open, the row opens Alpha beside it from 1180 px, and as the page below (docs/ux.md §6).
  const alphaView = phone(page) ? page : page.getByRole("complementary");
  await expect(alphaView.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  await expect(alphaView.getByLabel("Message", { exact: true })).toHaveCount(0);
  // Resolved, the header's Resolve stays, pressed.
  const resolveBtn = alphaView.getByRole("button", { name: "Resolve", exact: true });
  await expect(resolveBtn).toHaveAttribute("aria-pressed", "true");
  await alphaView.getByRole("button", { name: "Reopen" }).click();
  await expect(alphaView.getByLabel("Message", { exact: true })).toBeVisible();
  await expect(resolveBtn).toHaveAttribute("aria-pressed", "false");
  // Open again, its header's Resolve toggles: one press resolves it, a second press reopens it.
  await resolveBtn.click();
  await expect(alphaView.getByLabel("Message", { exact: true })).toHaveCount(0);
  await expect(resolveBtn).toHaveAttribute("aria-pressed", "true");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/resolve-toggle-${page.viewportSize()!.width}.png` });
  await resolveBtn.click();
  await expect(alphaView.getByLabel("Message", { exact: true })).toBeVisible();
  await expect(resolveBtn).toHaveAttribute("aria-pressed", "false");

  // The project settings page: Project holds the instructions, with no Goal box; Pause, in the header, applies at once.
  if (phone(page)) await page.getByText("Child thread of").getByRole("link").click();
  await openProjectSettings(page);
  await expect(page.getByLabel("Goal")).toHaveCount(0);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await expect(page.locator(".head .status-word")).toHaveText("Paused");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-settings-${page.viewportSize()!.width}.png` });
  const sections = page.getByRole("navigation", { name: "Project settings sections" });
  // The old sections' addresses still open the page.
  await expect(sections.getByRole("link")).toHaveText(["Project", "Threads", "Access", "Code", "Files", "Chat settings"]);
  await page.getByLabel("Instructions").fill("Keep answers short.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Instructions")).toHaveValue("Keep answers short.");
  // Thread starts: a typed number, clamped to its most on leaving the box, saved with the Threads card; its default is 6 on the cloud model here.
  await sections.getByRole("link", { name: "Threads" }).click();
  const startsBox = page.getByLabel("Thread starts");
  await expect(startsBox).toHaveAttribute("placeholder", "Default (6)");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/thread-starts-empty-${page.viewportSize()!.width}.png` });
  await startsBox.fill("50");
  await startsBox.blur();
  await expect(startsBox).toHaveValue("32");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/thread-starts-${page.viewportSize()!.width}.png` });
  await page.reload();
  await expect(page.getByLabel("Thread starts")).toHaveValue("32");
  await sections.getByRole("link", { name: "Project" }).click();
  // The project's page shows the instructions apart from what sleep writes, and its History says who changed
  // which part, and what Restore puts back.
  await page.getByLabel("Instructions").fill("Keep answers short and kind.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  // Memory: Outside memory, saved with the section, and the link to the project's own memory.
  const outside = page.getByRole("checkbox", { name: "Outside memory" });
  await expect(outside).not.toBeChecked();
  await outside.click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "Outside memory" })).toBeChecked();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-memory-switch-${page.viewportSize()!.width}.png` });
  await page.getByRole("link", { name: "Project memory" }).click();
  // The project's scope: its main page read always, no Journal or WAKE, and no Export… (the project's own file carries it).
  if (!phone(page)) await expect(page.getByRole("group", { name: "Scope" }).getByRole("button", { name: "Projects" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("article").getByRole("heading", { name: /^Always read/ })).toBeVisible();
  await expect(page.getByRole("group", { name: "Layer" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Memory actions" })).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-memory-${page.viewportSize()!.width}.png` });
  await noHorizontalScroll(page);
  await page.goBack();
  await expect(page.getByLabel("Instructions")).toHaveValue("Keep answers short and kind.");
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  // Folders and Machines are the drawer's own two controls, under Access.
  await sections.getByRole("link", { name: "Access", exact: true }).click();
  await expect(page.getByRole("group", { name: "Folders" })).toContainText("No folders allowed for this pool by an administrator.");
  const machinesRow = page.getByRole("group", { name: "Machines" });
  await expect(machinesRow).toContainText("sandbox");
  // A machine is added from + and its search, and taken off with its ✕.
  await page.evaluate(async () => {
    const userId = ((await (await fetch("/api/state")).json()) as { users: { id: string }[] }).users[0]!.id;
    const call = async (path: string, body: unknown) => (await fetch(`/api/u/${userId}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ draft: unknown }>;
    const probe = await call("/machines/probe", { name: "garden-pi", address: "pi@127.0.0.1:1" });
    await call("/machines", { name: "garden-pi", address: "pi@127.0.0.1:1", pool: "general", draft: probe.draft, hostKey: `SHA256:${"A".repeat(43)}` });
  });
  await page.reload();
  await machinesRow.getByRole("button", { name: "Add machine" }).click();
  await page.getByRole("searchbox", { name: "Search machines" }).fill("garden");
  await page.getByRole("dialog", { name: "Add machine" }).getByRole("button", { name: /garden-pi/ }).click();
  await expect(machinesRow.getByRole("button", { name: "Remove garden-pi" })).toBeVisible();
  await expect(machinesRow.getByRole("button", { name: "Add machine" })).toHaveCount(0);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.reload();
  await machinesRow.getByRole("button", { name: "Remove garden-pi" }).click();
  await expect(machinesRow.getByRole("button", { name: "Add machine" })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await expect(page.getByRole("group", { name: "Folders" }).getByText("Folders", { exact: true })).toHaveAttribute("title", "This chat's. Every thread it starts gets these or fewer.");
  await expect(page.getByRole("link", { name: "Chat settings" })).toHaveAttribute("title", "This chat's own models, network and local-only.");
  // The chat keeps its own drawer for network and local-only: the page links to it open.
  await page.getByRole("link", { name: "Chat settings" }).click();
  const chatDrawer = page.getByRole("complementary", { name: "Thread settings" });
  await expect(chatDrawer).toBeVisible();
  await chatDrawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await noHorizontalScroll(page);
});


test("saving project settings from a page left open keeps what was changed elsewhere meanwhile", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  type Settings = { projectSettings?: { commandRules?: { prefix: string; decision: string }[]; checks?: string[]; threadsStarts?: number; threadsFallback?: boolean } };
  const call = (method: string, path: string, body?: unknown) => page.evaluate(async ([m, p, b]: readonly [string, string, string | undefined]) =>
    await (await fetch(p, { method: m, headers: { "content-type": "application/json" }, body: b })).json() as unknown, [method, `/api/u/${userId}/threads${path}`, body === undefined ? undefined : JSON.stringify(body)] as const);
  const { id } = await call("POST", "", { pool: "general", project: true }) as { id: string };
  const thread = `/general/${encodeURIComponent(id)}`;
  await call("PATCH", thread, { commandRules: [{ prefix: "npm test", decision: "allow" }], checks: ["npm test"] });
  const section = (name: string) => page.goto(`/#/u/${userId}/p/general/${encodeURIComponent(id)}/${name}`);
  const save = async () => { await page.getByRole("button", { name: "Save" }).click(); await expect(page.getByText("Saved.")).toBeVisible(); };

  await section("code");
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByLabel("Command prefix").last().fill("docker");
  await call("PATCH", thread, { commandRules: [{ prefix: "npm test", decision: "allow" }, { prefix: "rm", decision: "forbid" }], checks: ["npm test", "npm run lint"] });
  await save();
  const now = await call("GET", thread) as Settings;
  expect(now.projectSettings?.commandRules).toEqual([{ prefix: "npm test", decision: "allow" }, { prefix: "rm", decision: "forbid" }, { prefix: "docker", decision: "ask" }]);
  expect(now.projectSettings?.checks).toEqual(["npm test", "npm run lint"]);

  await section("threads");
  await page.getByLabel("Thread starts").fill("7");
  await call("PATCH", thread, { threadsFallback: false });
  await save();
  expect((await call("GET", thread) as Settings).projectSettings).toMatchObject({ threadsStarts: 7, threadsFallback: false });
  // An untouched field follows what is stored.
  await expect(page.getByLabel("Fallback")).toHaveValue("off");
});

test("a suggested thread carries the person's request on its card, apart from the brief", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await send(page, "propose: Alpha | the pills are off");
  const card = page.getByRole("group", { name: "Suggested threads" });
  await expect(card).toBeVisible();
  // The person's words, quoted as they wrote them, and the brief below, as two parts.
  const request = card.locator(".suggestion-request");
  await expect(request).toContainText("Ada");
  await expect(request).toContainText("the pills are off");
  await expect(card.locator(".suggestion-text").first()).toContainText("Work on Alpha.");
  await expect(card.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/suggested-request-${page.viewportSize()!.width}.png` });
});


test("the project chat forwards the person's words to a thread, shown as theirs apart from the chat's note", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await send(page, "start: Garden beds");
  await expect(page.getByText("Started it.")).toBeVisible();
  await send(page, "forward Garden beds: raised beds after all, cedar not pine");
  await expect(page.getByText("Sent it.")).toBeVisible();
  await page.locator(".tcard").filter({ hasText: "Garden beds" }).getByRole("link", { name: "View thread" }).click();
  const view = phone(page) ? page : page.getByRole("complementary", { name: "Garden beds" });
  await view.getByRole("button", { name: /^Forwarded from/ }).click();
  const block = view.locator(".from-thread .body").last();
  await expect(block.locator(".suggestion-request")).toContainText("Ada");
  await expect(block.locator(".suggestion-request")).toContainText("raised beds after all, cedar not pine");
  await expect(block).toContainText("They changed their mind since the brief.");
  await expect(block).not.toContainText("forwarded from the project chat:");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/forwarded-${page.viewportSize()!.width}.png` });
  await noHorizontalScroll(page);
  if (phone(page)) {
    for (const selector of [".from-head", ".subnote a", ".from-thread .who a"]) {
      expect((await page.locator(selector).first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  }
});


test("a refused suggestion shows as the failed call it is, never as the person's request", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  // The request quotes words the person never said: the call is refused, and its card never carries the request or a Start.
  await send(page, "badpropose: Beta");
  await expect(page.locator('.state[data-state="failed"]')).toBeVisible();
  await expect(page.locator(".suggestion-request")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start all" })).toHaveCount(0);
});


test("a project thread and its permission card name the same approval", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await send(page, "start: Garden beds");
  const child = page.locator(".tcard").filter({ hasText: "Garden beds" });
  const threadUrl = await child.getByRole("link", { name: "View thread" }).getAttribute("href");
  const thread = await page.context().newPage();
  await thread.goto(threadUrl!);
  await expect(thread.getByRole("heading", { level: 1, name: "Garden beds" })).toBeVisible();
  // The fake model asks to run this command. The test denies it; nothing leaves the sandbox.
  await send(thread, "run: git push origin --delete lyrica/garden-beds");
  const permission = thread.getByRole("group", { name: "Allow bash?" });
  const summary = "bash: git push (branch or stash deletion)";
  await expect(permission).toContainText(summary);
  await expect(permission.locator("pre")).toContainText("git push origin --delete lyrica/garden-beds");
  await expect(child.getByText(summary, { exact: true })).toBeVisible();
  if (process.env.SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-card-approval-${page.viewportSize()!.width}.png` });
    await thread.screenshot({ path: `${process.env.SCREENSHOTS}/permission-card-approval-${page.viewportSize()!.width}.png` });
  }
  await permission.getByRole("button", { name: "Deny" }).click();
  await expect(child.getByText(summary, { exact: true })).toHaveCount(0);
  await thread.close();
});


test("hovering New project opens its flyout beside the item, and it flips at the right edge", async ({ page, baseURL }) => {
  test.skip(phone(page), "flyouts are for devices that can hover");
  await enter(page, baseURL!);
  const list = page.locator(".threads");
  // A right-click on the list itself, at the foot of the sidebar. Earlier tests fill the list, and a real
  // click at a point can land on a row if the list reloads in between (live sync reloads it on any change).
  // Playwright's dispatchEvent drops the point for a contextmenu event, so the event is made here.
  await list.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.bottom - 6 }));
  });
  const menu = page.getByRole("menu", { name: "Thread list menu" });
  const item = menu.getByRole("menuitem", { name: "New project" });
  await expect(item).toBeVisible();
  await item.hover();
  const fly = page.locator(".ctx-menu.flyout");
  await expect(fly.getByRole("menuitem", { name: "General" })).toBeVisible();
  // The menu itself stays as it was, and the item keeps its highlight while its flyout is open.
  await expect(menu.getByRole("menuitem", { name: "New group…" })).toBeVisible();
  await expect(item).toHaveAttribute("aria-expanded", "true");
  const f = (await fly.boundingBox())!, i = (await item.boundingBox())!;
  const first = (await fly.getByRole("menuitem", { name: "General" }).boundingBox())!;
  expect(Math.abs(first.y - i.y)).toBeLessThan(2); // its first row lines up with the item
  expect(f.x).toBeGreaterThanOrEqual(i.x + i.width - 2); // and it opens to the right
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/flyout-${page.viewportSize()!.width}.png` });

  // From the keyboard: → moves into the flyout, ← closes it and puts focus back on its item.
  await item.focus();
  await page.keyboard.press("ArrowRight");
  await expect(fly.getByRole("menuitem", { name: "General" })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(fly).toHaveCount(0);
  await expect(item).toBeFocused();

  // Resting on a sibling item closes it (the pointer is still on the item, so a click reopens the flyout first).
  await item.click();
  await expect(fly).toBeVisible();
  await menu.getByRole("menuitem", { name: "New group…" }).hover();
  await expect(fly).toHaveCount(0);

  // Near the right edge there is no room on the right, so it opens to the left instead.
  // The thread header's ⋯ puts its menu's right edge under the button, at the viewport's edge.
  await newThread(page, "General");
  const more = page.getByRole("button", { name: "Thread actions" });
  await more.click();
  const shareItem = page.getByRole("menuitem", { name: "Share with" });
  await expect(shareItem).toBeVisible();
  await shareItem.hover();
  await expect(fly).toBeVisible();
  const f2 = (await fly.boundingBox())!, i2 = (await shareItem.boundingBox())!;
  expect(f2.x + f2.width).toBeLessThanOrEqual(i2.x + 1); // it opens to the left of its item
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/flyout-flip-${page.viewportSize()!.width}.png` });
});


test("a menu that grows under a resting pointer keeps the flyout that pointer opened", async ({ page, baseURL }) => {
  test.skip(phone(page), "flyouts are for devices that can hover");
  const userId = await enter(page, baseURL!);
  // A project, so the thread menu adds Move to project once its projects arrive; they are held back until Share with is open.
  await page.evaluate(async (uid) => {
    for (const body of [{ pool: "general", project: true, title: "Late project" }, { pool: "general", title: "Late items" }]) {
      const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`threads: ${r.status}`);
    }
  }, userId);
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route(/\/threads\?all=1$/, async (route) => { await held; await route.continue(); });
  // Opened at the foot of the window, the menu is kept on screen, so the late item pushes its rows up under the pointer.
  const row = page.getByRole("link", { name: "Late items" }).first();
  await expect(row).toBeVisible();
  await row.evaluate((el) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: innerHeight - 4 })));
  const menu = page.getByRole("menu", { name: "Late items menu" });
  const share = menu.getByRole("menuitem", { name: "Share with" });
  await share.click();
  await expect(share).toHaveAttribute("aria-expanded", "true");
  release();
  await expect(menu.getByRole("menuitem", { name: "Move to project" })).toBeVisible();
  // Move to group now sits where Share with was; resting there longer than the hover delay doesn't open it.
  await page.waitForTimeout(600);
  await expect(share).toHaveAttribute("aria-expanded", "true");
  await expect(menu.getByRole("menuitem", { name: "Move to group" })).toHaveAttribute("aria-expanded", "false");
  await page.unroute(/\/threads\?all=1$/);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
});


test("tapping New project on a phone replaces the menu in place with its choices", async ({ page, baseURL }) => {
  test.skip(!phone(page), "devices that can hover get the flyout instead");
  await enter(page, baseURL!);
  await page.getByRole("button", { name: "Show threads" }).click();
  const list = page.locator(".threads");
  // Scrolled and measured again on each try: earlier tests may fill the list, and the status panel below it can
  // still be growing, which shortens the list and leaves a row, not the strip under the last one, at its foot.
  // A click there opens the row's menu instead; close that and try again until the list's own menu opens.
  const listMenu = page.getByRole("menu", { name: "Thread list menu" });
  await expect(async () => {
    if (await page.getByRole("menu").count()) await page.keyboard.press("Escape");
    await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const box = (await list.boundingBox())!;
    await list.click({ button: "right", position: { x: box.width / 2, y: box.height - 6 }, timeout: 2000 });
    await expect(listMenu).toBeVisible({ timeout: 1000 });
  }).toPass();
  await listMenu.getByRole("menuitem", { name: "New project" }).click();
  // Without hover the menu is replaced in place by a ‹ Back row, as today.
  await expect(page.locator(".ctx-menu .back")).toBeVisible();
  await expect(page.locator(".flyout")).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/submenu-in-place-390.png` });
});


test("New project in the sidebar creates a pinned project and opens it", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.locator(".side");
  // One row style each, and opening one choice closes the other.
  await side.getByRole("button", { name: "New thread" }).click();
  await expect(side.getByRole("group", { name: "New thread in" })).toBeVisible();
  // Clicking the row again closes its choice; the row stays put, collapsed.
  await side.getByRole("button", { name: "New thread" }).click();
  await expect(side.getByRole("group", { name: "New thread in" })).toHaveCount(0);
  await expect(side.getByRole("button", { name: "New thread" })).toHaveAttribute("aria-expanded", "false");
  await side.getByRole("button", { name: "New thread" }).click();
  await expect(side.getByRole("group", { name: "New thread in" })).toBeVisible();
  await side.getByRole("button", { name: "New project" }).click();
  await expect(side.getByRole("group", { name: "New thread in" })).toHaveCount(0);
  const choice = side.getByRole("group", { name: "New project in" });
  await expect(choice).toBeVisible();
  // The row stays in place above its choice, so the choice reads as its own.
  await expect(side.getByRole("button", { name: "New project" })).toHaveAttribute("aria-expanded", "true");
  await expect(side.getByRole("button", { name: "New thread" })).toHaveAttribute("aria-expanded", "false");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/sidebar-new-${page.viewportSize()!.width}.png` });
  // Escape closes the choice too, and focus goes back to its row.
  await page.keyboard.press("Escape");
  await expect(choice).toHaveCount(0);
  await expect(side.getByRole("button", { name: "New project" })).toHaveAttribute("aria-expanded", "false");
  await expect(side.getByRole("button", { name: "New project" })).toBeFocused();
  // Going to another page folds the choice back under its row.
  await side.getByRole("button", { name: "New project" }).click();
  await expect(choice).toBeVisible();
  await side.getByRole("link", { name: "Memory" }).click();
  await expect(page).toHaveURL(/memory/);
  await expect(choice).toHaveCount(0);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(side.getByRole("button", { name: "New project" })).toHaveAttribute("aria-expanded", "false");
  // Search's field and a New choice close each other.
  await side.getByRole("button", { name: "New thread" }).click();
  await side.getByText("Search", { exact: true }).click();
  const field = side.getByRole("searchbox", { name: "Search titles and messages" });
  await expect(field).toBeVisible();
  await expect(side.getByRole("group", { name: "New thread in" })).toHaveCount(0);
  await field.fill("zz");
  await side.getByRole("button", { name: "New project" }).click();
  await expect(field).toBeHidden();
  await side.getByText("Search", { exact: true }).click();
  await expect(field).toHaveValue("");
  await expect(choice).toHaveCount(0);
  await side.getByRole("button", { name: "New project" }).click();
  await choice.getByRole("button", { name: "General" }).click();
  // A new project is created pinned and opened at once, same as the list menu's item does.
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  // Earlier tests share this user, so look for the project just opened: it is the current row, under Pinned.
  await expect(side.locator('.thread.project[aria-current="page"]')).toHaveCount(1);
  await expect(side.locator(".eyebrow").first()).toContainText("Pinned");
});


test("the split view: a thread from its card opens in the panel, links inside it grow the breadcrumb, Open as a page, Open in panel and Close panel; Open beside, View thread and the Threads list open beside at 1180 px up, and below it they navigate", async ({ page, baseURL }) => {
  test.skip(phone(page), "the panel starts at 1180 px");
  // While window.holdHash is set, the next address change reaches the app that many ms late, so the race below can be forced.
  await page.addInitScript(() => {
    const w = window as unknown as { holdHash?: number };
    addEventListener("hashchange", (e) => {
      const ms = w.holdHash;
      if (!ms) return;
      w.holdHash = undefined;
      e.stopImmediatePropagation();
      setTimeout(() => dispatchEvent(new HashChangeEvent("hashchange", { oldURL: e.oldURL, newURL: e.newURL })), ms);
    });
  });
  await enter(page, baseURL!);
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await send(page, "start: Alpha");
  const card = page.locator(".tcard").first();
  await expect(card).toContainText("Alpha");
  // The card's title opens the thread beside the chat; focus lands on its heading, Esc closes it.
  await card.getByRole("link", { name: "Alpha" }).click();
  const panel = page.getByRole("complementary", { name: "Alpha" });
  await expect(panel.getByRole("heading", { level: 1, name: "Alpha" })).toBeFocused();
  await expect(panel.getByLabel("Message", { exact: true })).toBeVisible();
  // Open as a page and Close panel follow the thread's own buttons at the same spacing, as one row.
  const gaps = await panel.locator(".thread-head").evaluate((head) => {
    const buttons = [...head.querySelectorAll(".head-actions > *, .panel-actions > *")].map((el) => el.getBoundingClientRect());
    return buttons.slice(1).map((b, i) => Math.round(b.left - buttons[i]!.right));
  });
  expect(new Set(gaps).size, JSON.stringify(gaps)).toBe(1);
  if (process.env.SCREENSHOTS) await panel.locator(".thread-head").screenshot({ path: `${process.env.SCREENSHOTS}/panel-head-${page.viewportSize()!.width}.png` });
  await expect(page.locator("main .tcard")).toHaveCount(1);
  expect(page.url()).toContain("/panel/t/general/");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(page.url()).not.toContain("/panel/");
  // A link inside the panel replaces what it shows and the breadcrumb grows: a mention of Beta, written in Alpha's box.
  await send(page, "start: Beta");
  // Read Beta's link from this project's card: the sidebar can also list an earlier test's project with its own Beta.
  const betaHref = (await page.locator("main .tcard").getByRole("link", { name: "Beta", exact: true }).getAttribute("href"))!;
  const betaId = decodeURIComponent(betaHref.split("/t/general/")[1]!);
  await card.getByRole("link", { name: "Alpha" }).click();
  await expect(panel).toBeVisible();
  await panel.getByLabel("Message", { exact: true }).fill(`[t:${betaId}]`);
  await panel.getByRole("button", { name: "Send" }).click();
  // The list reloads as the agent's reply lands: one that re-renders the page before the address catches up mustn't drop the crumbs.
  const betaLink = panel.locator(".msg.agent").last().getByRole("link", { name: "Beta" });
  await expect(betaLink).toBeVisible();
  await page.evaluate(() => { (window as unknown as { holdHash?: number }).holdHash = 1000; });
  await betaLink.click();
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  const beta = page.getByRole("complementary", { name: "Alpha › Beta" });
  await expect(beta.getByRole("heading", { level: 1, name: "Beta" })).toBeFocused();
  await expect(beta.getByRole("navigation", { name: "Opened from" })).toContainText("Alpha");
  await beta.getByRole("navigation", { name: "Opened from" }).getByRole("link", { name: "Alpha" }).click();
  await expect(page.getByRole("complementary", { name: "Alpha" })).toBeVisible();
  // From the chat's header, Settings opens Project settings beside the chat and closes it again.
  const settingsLink = page.locator(".head-actions").getByRole("link", { name: "Project settings" });
  await settingsLink.click();
  await expect(page.getByRole("complementary", { name: /Project settings$/ }).getByLabel("Instructions")).toBeVisible();
  await expect(settingsLink).toHaveAttribute("aria-current", "true");
  await settingsLink.click();
  await expect(page.getByRole("complementary", { name: /Project settings$/ })).toHaveCount(0);
  // Project opens the project's overview beside the chat, pressed while it shows; Project settings inside it opens one crumb deeper; Open as a page is the page on its own.
  const projectButton = page.locator(".head-actions").getByRole("button", { name: "Project", exact: true });
  await expect(projectButton).toHaveAttribute("aria-pressed", "false");
  await projectButton.click();
  await expect(page.getByRole("complementary", { name: "Threads" }).getByRole("heading", { level: 1, name: "Threads" })).toBeFocused();
  await expect(projectButton).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("complementary", { name: "Threads" }).getByRole("link", { name: "Project settings" }).click();
  const settings = page.getByRole("complementary", { name: /Project settings$/ }); // its trail starts afresh after a reload
  await expect(projectButton).toHaveAttribute("aria-pressed", "false");
  await expect(settings.getByLabel("Instructions")).toBeVisible();
  await settings.getByLabel("Instructions").fill("A split view.");
  await settings.getByRole("button", { name: "Save" }).click();
  await expect(settings.getByText("Saved.")).toBeVisible();
  // The divider resizes the panel with the keyboard, and the width is remembered.
  const divider = page.getByRole("separator", { name: "Panel width" });
  await divider.focus();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(divider).toHaveAttribute("aria-valuenow", "460");
  await page.reload();
  await expect(page.getByRole("separator", { name: "Panel width" })).toHaveAttribute("aria-valuenow", "460");
  // Dragging it changes the column itself, not just its number: --panel-w has to reach .app's grid.
  const dbox = (await divider.boundingBox())!;
  await page.mouse.move(dbox.x + dbox.width / 2, dbox.y + dbox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dbox.x + dbox.width / 2 - 70, dbox.y + dbox.height / 2);
  await page.mouse.up();
  await expect(divider).toHaveAttribute("aria-valuenow", "530");
  const dragged = (await settings.boundingBox())!;
  expect(Math.round(dragged.width)).toBe(530);
  // Dragged far left it stops where the conversation keeps its 48ch, and far right at 280 px.
  const wbox = (await divider.boundingBox())!;
  await page.mouse.move(wbox.x + wbox.width / 2, wbox.y + wbox.height / 2);
  await page.mouse.down();
  await page.mouse.move(wbox.x - 600, wbox.y + wbox.height / 2);
  await page.mouse.up();
  const conversation = (await page.getByRole("main").boundingBox())!;
  expect(conversation.width).toBeGreaterThan(360);
  expect((await settings.boundingBox())!.width).toBeGreaterThan(600);
  await divider.focus();
  await page.keyboard.press("End");
  await expect(divider).toHaveAttribute("aria-valuenow", "280");
  expect(Math.round((await settings.boundingBox())!.width)).toBe(280);
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(divider).toHaveAttribute("aria-valuenow", "320");
  await settings.getByRole("link", { name: "Open as a page" }).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Project settings" })).toBeVisible();
  expect(page.url()).toContain("/p/general/");
  // The page opened that way goes back beside the chat with Open in panel in the same place, or with Esc.
  await page.getByRole("link", { name: "Open in panel" }).click();
  await expect(settings).toBeVisible();
  await settings.getByRole("link", { name: "Open as a page" }).click();
  await expect(settings).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(settings).toBeVisible();
  await expect(page.getByRole("link", { name: "Open in panel" })).toHaveCount(0);
  // Below 1180 px the same address shows the panel's page on its own.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 1000, height: size.height });
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Project settings" })).toBeVisible();
  await page.setViewportSize(size);
  await expect(settings).toBeVisible();
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(settings).toHaveCount(0);
  // The Threads fact in the chat's facts line toggles the project's threads list in the panel, pressed while it shows.
  const fact = page.locator(".tfacts").getByRole("button", { name: /^Threads/ });
  await expect(fact).toHaveAttribute("aria-pressed", "false");
  await fact.click();
  const threadList = page.locator("aside.panel");
  await expect(threadList.getByRole("heading", { level: 1, name: "Threads" })).toBeFocused();
  await expect(fact).toHaveAttribute("aria-pressed", "true");
  expect(page.url()).toMatch(/\/panel\/.*\/threads$/);
  // The popover's groups and rows (§5): state as a word, time in mono. A row swaps that thread into the panel; the breadcrumb grows.
  await expect(threadList.locator(".picker-ep").first()).toBeVisible();
  await expect(threadList.getByRole("link", { name: /Alpha/ })).toBeVisible();
  await expect(threadList.getByRole("link", { name: /Beta/ })).toBeVisible();
  await threadList.getByRole("link", { name: /^Alpha/ }).click();
  const alphaTrail = page.getByRole("complementary", { name: "Threads › Alpha" });
  await expect(alphaTrail.getByRole("heading", { level: 1, name: "Alpha" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(fact).toHaveAttribute("aria-pressed", "false");
  // Open beside: a child row's menu item, and Shift+click on the row itself, open it in the panel beside the chat in a fresh trail.
  const betaRow = page.locator('.side li:has(> .trow a[aria-current="page"]) .children a.thread, .side li:has(> .children a[aria-current="page"]) .children a.thread').filter({ has: page.locator(".title", { hasText: /^Beta$/ }) });
  await betaRow.click({ button: "right" });
  await page.getByRole("menu", { name: "Beta menu" }).getByRole("menuitem", { name: "Open beside" }).click();
  const betaBeside = page.getByRole("complementary", { name: "Beta" });
  await expect(betaBeside.getByRole("heading", { level: 1, name: "Beta" })).toBeFocused();
  const alphaRow = page.locator(".side li:has(> .trow a[aria-current=\"page\"]) .children a.thread").filter({ has: page.locator(".title", { hasText: /^Alpha$/ }) });
  await alphaRow.click({ modifiers: ["Shift"] });
  const alphaBeside = page.getByRole("complementary", { name: "Alpha" });
  await expect(alphaBeside.getByRole("heading", { level: 1, name: "Alpha" })).toBeFocused();
  // With the parent open, a plain click on a child row opens it beside too, replacing what the panel shows; the chat stays.
  const chatTitle = (await page.locator("main h1").innerText()).trim();
  await betaRow.click();
  await expect(page.getByRole("complementary", { name: "Beta" }).getByRole("heading", { level: 1, name: "Beta" })).toBeFocused();
  await expect(page.locator("main h1")).toHaveText(chatTitle);
  await alphaRow.click();
  await expect(alphaBeside.getByRole("heading", { level: 1, name: "Alpha" })).toBeFocused();
  // The row of the thread in the panel is outlined, and only that one.
  await expect(alphaRow).toHaveAttribute("data-beside", "true");
  await expect(betaRow).not.toHaveAttribute("data-beside");
  await expect(page.locator(".side a.thread[data-beside]")).toHaveCount(1);
  // A double-click on a row's title renames it in place; so does one on the chat's title.
  await betaRow.locator(".title").dblclick();
  const rowField = page.locator(".side .children a.thread").getByRole("textbox", { name: "Title" });
  await rowField.fill("Beta two");
  await rowField.press("Enter");
  await expect(page.locator(".side .children a.thread .title", { hasText: /^Beta two$/ })).toBeVisible();
  await page.locator("main h1").dblclick();
  const titleField = page.locator("main h1").getByRole("textbox", { name: "Title" });
  await titleField.fill("Split project");
  await titleField.press("Enter");
  await expect(page.locator("main").getByRole("heading", { level: 1, name: "Split project" })).toBeVisible();
  await expect(page.locator(".side a.thread.project .title", { hasText: /^Split project$/ })).toBeVisible();
  await page.getByRole("button", { name: "Close panel" }).click();
  // View thread at a card's foot opens the thread beside the chat; so does a double-click on the card's empty space.
  const alphaCard = page.locator(".tcard").filter({ has: page.getByRole("link", { name: "Alpha", exact: true }) });
  await alphaCard.getByRole("link", { name: "View thread" }).click();
  const viewed = page.getByRole("complementary", { name: "Alpha" });
  await expect(viewed.getByRole("heading", { level: 1, name: "Alpha" })).toBeFocused();
  await page.keyboard.press("Escape");
  await alphaCard.dblclick({ position: { x: 4, y: 4 } });
  await expect(viewed).toBeVisible();
  expect(page.url()).toContain("/panel/");
  await page.keyboard.press("Escape");
  // Below 1180 px they navigate: Threads is the popover again, View thread goes to the page, Shift+click on a row opens it as the page, and its menu has no Open beside.
  await page.setViewportSize({ width: 1000, height: size.height });
  await fact.click();
  const pop = page.getByRole("dialog", { name: "The project's threads" });
  await expect(pop).toBeVisible();
  expect(page.url()).not.toContain("/panel/");
  await page.keyboard.press("Escape");
  await alphaCard.getByRole("link", { name: "View thread" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  expect(page.url()).not.toContain("/panel/");
  const betaTwo = page.locator(".side li:has(> .children a[aria-current=\"page\"]) .children a.thread").filter({ has: page.locator(".title", { hasText: /^Beta two$/ }) });
  await betaTwo.click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Beta two menu" }).getByRole("menuitem", { name: "Open beside" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await betaTwo.click({ modifiers: ["Shift"] });
  await expect(page.getByRole("heading", { level: 1, name: "Beta two" })).toBeVisible();
  expect(page.url()).not.toContain("/panel/");
  await page.setViewportSize(size);
  await noHorizontalScroll(page);
});


test("a project's Threads list takes the width it is shown in: its rows use the whole panel or page, and its chips wrap only when the list is genuinely narrow", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  // A project, and one thread whose title is long enough that a row held to a settings column cuts it to a letter.
  const project = await page.evaluate(async (uid) => {
    const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "The kitchen garden" }) });
    if (!r.ok) throw new Error(`project: ${r.status}`);
    return await r.json() as { id: string };
  }, userId);
  const path = `t/general/${encodeURIComponent(project.id)}`;
  await page.goto(`/#/u/${userId}/${path}`);
  await send(page, "start: Water the north beds twice a week");
  await expect(page.getByText("Started it.")).toBeVisible();
  // The agent's checklist, as the daemon sends it once the agent has written one: the chips are what move to a line of their own.
  const steps = [{ text: "Carry the water", state: "done" }, { text: "Soak the soil", state: "doing" }, { text: "Sweep the path", state: "todo" }];
  await page.route("**/overview", async (route) => {
    try {
      const json = await (await route.fetch()).json() as { threads: object[] };
      await route.fulfill({ json: { ...json, threads: json.threads.map((t) => ({ ...t, steps })) } });
    } catch { await route.continue().catch(() => {}); }
  });
  // The list: in the panel from the split width, opened by the Threads fact, and that page on its own below it (docs/ux.md §6).
  const split = page.viewportSize()!.width >= 1180;
  if (split) {
    await page.locator(".tfacts").getByRole("button", { name: /^Threads/ }).click();
    await expect(page.getByRole("complementary", { name: "Threads" }).getByRole("heading", { level: 1, name: "Threads" })).toBeFocused();
  } else await page.goto(`/#/u/${userId}/${path}/threads`);
  const row = page.locator(".threads-list .thread-item").filter({ hasText: "Water the north beds" });
  await expect(row).toBeVisible();
  // Measured in one go on an attached row: the thread moving between the state groups as its turn ends remounts it.
  const measure = () => row.evaluate((el) => {
    const title = el.querySelector<HTMLElement>(".title")!, chips = el.querySelector<HTMLElement>(".tchips")!;
    const box = title.getBoundingClientRect();
    return {
      list: el.closest<HTMLElement>(".threads-list")!.getBoundingClientRect().width,
      // The panel it sits in, or the page's own column below the split width.
      column: (el.closest("aside.panel") ?? document.querySelector("main")!).getBoundingClientRect().width,
      cut: title.scrollWidth > title.clientWidth + 1,
      under: chips.getBoundingClientRect().top > box.bottom - 1,
    };
  });
  type Row = { list: number; column: number; cut: boolean; under: boolean };
  const measured = async () => { let m: Row | undefined; await expect(async () => { m = await measure(); }).toPass(); return m!; };
  // As the panel opens it (420 px) and as a phone shows it (390 px): the list is the column's whole width, well past
  // the 196 px track, and this is narrow enough that the chips still take a line below the title.
  const first = await measured();
  expect(first.list, JSON.stringify(first)).toBeGreaterThanOrEqual(first.column - 1);
  expect(first.list, JSON.stringify(first)).toBeGreaterThan(330);
  expect(first.under, JSON.stringify(first)).toBe(true);
  await noHorizontalScroll(page);
  await shot("threads-list");
  if (split) {
    // Widened past 600 px, where a settings page would put its content in the 196 px section column: the rows keep
    // the whole width, the title is not cut, and the chips stay on its line (#992).
    const divider = page.getByRole("separator", { name: "Panel width" });
    await divider.focus();
    await page.keyboard.press("Home");
    await expect(divider).toHaveAttribute("aria-valuenow", "1000");
    const wide = await measured();
    expect(wide.column, JSON.stringify(wide)).toBeGreaterThan(600);
    expect(wide.list, JSON.stringify(wide)).toBeGreaterThanOrEqual(wide.column - 1);
    expect(wide.cut, JSON.stringify(wide)).toBe(false);
    expect(wide.under, JSON.stringify(wide)).toBe(false);
    await shot("threads-list-wide");
    // A page that does have a section list keeps it: Project settings, one crumb deeper in the same panel, still puts
    // its content beside the 196 px track rather than across the whole width.
    await page.getByRole("complementary", { name: "Threads" }).getByRole("link", { name: "Project settings" }).click();
    const settings = page.getByRole("complementary", { name: /Project settings$/ });
    await expect(settings.getByRole("heading", { level: 1, name: "Project settings" })).toBeVisible();
    await expect(settings.getByLabel("Instructions")).toBeVisible();
    const columns = await settings.locator(".page-body").evaluate((el) => ({
      body: el.getBoundingClientRect().width,
      nav: el.querySelector<HTMLElement>(".subnav")!.getBoundingClientRect().width,
      content: el.querySelector<HTMLElement>(".content")!.getBoundingClientRect().width,
    }));
    expect(Math.round(columns.nav), JSON.stringify(columns)).toBe(196);
    expect(columns.content, JSON.stringify(columns)).toBeLessThanOrEqual(columns.body - columns.nav);
    expect(columns.content, JSON.stringify(columns)).toBeGreaterThan(columns.body - columns.nav - 20); // up to a scrollbar
    await shot("settings-columns-wide");
  }
  await page.unrouteAll({ behavior: "ignoreErrors" });
});


test("watching threads: writing in a project's thread leads to a look, shown as a marker that names the other thread the agent told; the switch turns it off", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  const projectUrl = page.url();
  await send(page, "start: Alpha");
  await expect(page.getByText("Started it.")).toBeVisible();
  await send(page, "start: Beta");
  await expect(page.getByText("Started it.")).toHaveCount(2);
  // Write in Alpha (beside the chat on a wide screen, as the page on a phone); the look comes to the project chat.
  // Its anchor can be a non-displayed entry before the user message. It must stay there,
  // rather than moving under each new reply or child update (and putting Beta first).
  const alphaCard = page.locator(".msg.user").filter({ has: page.getByText("start: Alpha", { exact: true }) }).locator("+ .tcard");
  await expect(alphaCard.getByRole("link", { name: "Alpha", exact: true })).toBeVisible();
  await expect(page.locator(".tcard-title")).toHaveText(["Alpha", "Beta"]);
  await page.locator(".tcard").first().getByRole("link", { name: "Alpha" }).click();
  const alpha = phone(page) ? page : page.getByRole("complementary", { name: "Alpha" });
  // On a phone the page is still the project chat for a moment after the click; its composer has the same label.
  await expect(alpha.getByRole("heading", { level: 1, name: "Alpha", exact: true })).toBeVisible();
  await alpha.getByLabel("Message", { exact: true }).fill("use the raised beds");
  await alpha.getByRole("button", { name: "Send" }).click();
  await expect(alpha.getByText(/You said: use the raised beds/)).toBeVisible();
  if (phone(page)) await page.goto(projectUrl);
  const look = page.locator("main .marker[data-type='watching']");
  await expect(look.getByRole("button")).toContainText("Checked the other threads", { timeout: 20_000 });
  await expect(look.getByRole("button")).toContainText("told 1", { timeout: 20_000 });
  // The look shows live first and its stored copy replaces it, a new element that opens closed: wait for the stored one (it alone has a number).
  await expect(look).toHaveAttribute("id", /^m-\d+$/);
  await look.getByRole("button").click();
  await expect(look.getByText("Heads up: the plan changed.")).toBeVisible();
  // Looked at Alpha, told Beta.
  await expect(look.getByRole("link", { name: "Alpha" })).toHaveCount(1);
  await expect(look.getByRole("link", { name: "Beta" })).toHaveCount(1);
  await expect(page.locator("main .threads-card")).toHaveCount(0);
  await expect(page.locator("main .msg.user").filter({ hasText: "[Watching threads]" })).toHaveCount(0);
  // The one switch, on by default, saves off: both the looks and waiting in a turn.
  await openProjectSettings(page, "Threads");
  await expect(page.getByRole("checkbox", { name: "Watching threads" })).toHaveCount(0);
  const check = page.getByRole("checkbox", { name: "Check on threads" });
  await expect(check).toBeChecked();
  await check.uncheck();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "Check on threads" })).not.toBeChecked();
  await noHorizontalScroll(page);
});


test("a project's thread cards: the checklist's count after the state word opens its popover, and the current step is the first line until all are done or the thread is resolved", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await openListMenu(page.locator(".threads"));
  await page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "New project" }).click();
  await page.getByRole("menuitem", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  // No looks: one could message Gamma after it is resolved, and a message reopens it.
  await page.evaluate(async (path) => {
    const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ watchThreads: false }) });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`);
  await send(page, "suggest: Gamma, Delta");
  await expect(page.getByText("Suggested.")).toBeVisible();
  await page.getByRole("group", { name: "Suggested threads" }).getByRole("button", { name: "Start all" }).click();
  await expect(page.locator(".tcard")).toHaveCount(2);
  const cardOf = (name: string) => page.locator(".tcard").filter({ has: page.getByRole("link", { name, exact: true }) });
  const [gamma, delta] = [cardOf("Gamma"), cardOf("Delta")];
  const idOf = async (card: Locator) => threadIdOf((await card.locator(".tcard-title").getAttribute("href"))!);
  await expect(gamma.locator(".tcard-count, .tcard-step")).toHaveCount(0);

  // One mid-way, one all done.
  await sendTo(page, userId, await idOf(gamma), "steps: done Sow the beds; doing Water the rows; todo Weed the paths");
  await sendTo(page, userId, await idOf(delta), "steps: done Sow the beds; done Water the rows; done Weed the paths");
  const count = gamma.getByRole("button", { name: "Checklist, 1 of 3 steps done" });
  await expect(count).toHaveAttribute("title", "Checklist");
  // Only the numbers are mono.
  await expect(count).toHaveText("1 of 3");
  await expect(count.locator(".num")).toHaveText(["1", "3"]);
  await expect(count.locator(".num").first()).toHaveCSS("font-family", /Plex Mono|monospace/);
  await expect(count).not.toHaveCSS("font-family", /Plex Mono|monospace/);
  await expect(gamma.locator(".tstate + .tcard-count")).toHaveCount(1);
  const step = gamma.locator(".tcard-step");
  await expect(step).toContainText("Water the rows");
  await expect(step.locator(".step-mark")).toHaveText("✱");
  await expect(step).toHaveCSS("white-space", "nowrap");
  await expect(step).toHaveCSS("text-overflow", "ellipsis");
  await expect(delta.getByRole("button", { name: "Checklist, 3 of 3 steps done" })).toBeVisible();
  await expect(delta.locator(".tcard-step")).toHaveCount(0);
  // Each thread's report notice lands after its turn and redraws the cards, closing a popover opened before it.
  await expect(page.getByText("ended without a report", { exact: false })).toHaveCount(2);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/checklist-cards-${page.viewportSize()!.width}.png` });
  if (phone(page)) expect(await hitHeight(count)).toBeGreaterThanOrEqual(44);

  await count.click();
  const pop = page.getByRole("dialog", { name: "Checklist" });
  await expect(pop.getByRole("listitem").locator(".step-mark")).toHaveText(["✓", "✱", "○"]);
  if (phone(page)) {
    // On a phone it opens in flow under the card's head, inside the card, with no shadow.
    const [p, c, h] = await Promise.all([pop.boundingBox(), gamma.boundingBox(), gamma.locator(".tcard-head").boundingBox()]);
    expect(p!.x).toBeGreaterThanOrEqual(c!.x);
    expect(p!.x + p!.width).toBeLessThanOrEqual(c!.x + c!.width + 1);
    expect(p!.y).toBeGreaterThanOrEqual(h!.y + 20);
    expect(p!.y + p!.height).toBeLessThanOrEqual(c!.y + c!.height + 1);
    await expect(pop).toHaveCSS("box-shadow", "none");
  }
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/checklist-card-popover-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);

  // Resolved: the count stays, the step line goes.
  await gamma.getByRole("button", { name: "Actions for Gamma" }).click();
  await page.getByRole("menuitem", { name: "Resolve" }).click();
  await expect(gamma).toContainText("Resolved");
  await expect(gamma.locator(".tcard-step")).toHaveCount(0);
  await expect(count).toBeVisible();
  await noHorizontalScroll(page);
});


test("Share with sends a copy; the recipient sees it in Notifications and adds it to Private", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const pronouns = { subj: "they", obj: "them", poss: "their", possPro: "theirs", refl: "themself" };
  await page.evaluate(async ([path, data]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    if (!r.ok && r.status !== 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  }, [`/api/u/${userId}/admin/users`, { login: "sam", password: "pw-sam", displayName: "Sam", pronouns, admin: false }] as const);
  // Ada's thread with one exchange.
  const t = await page.evaluate(async ([uid]) => {
    const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", title: "Seed order" }) });
    const th = (await r.json()) as { id: string };
    await fetch(`/api/u/${uid}/threads/general/${encodeURIComponent(th.id)}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "beans and squash" }) });
    return th.id;
  }, [userId] as const);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(t)}`);
  await expect(page.getByText("You said: beans and squash").last()).toBeVisible({ timeout: 15_000 });
  // The reply shows while it is written, but is stored only when the turn ends, and a share copies what is stored.
  await expect.poll(() => page.evaluate(async (path) => ((await (await fetch(path)).json()) as { busy: boolean }).busy, `/api/u/${userId}/threads/general/${encodeURIComponent(t)}`)).toBe(false);
  // On a phone the sidebar is an overlay: open it when its user button isn't showing.
  const openSide = async () => { if (phone(page) && !(await page.getByRole("button", { name: /Switch user/ }).isVisible())) await page.getByRole("button", { name: "Show threads" }).click(); };
  // Share with › Sam, confirm.
  await openSide();
  await page.getByRole("link", { name: "Seed order" }).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Share with" }).click();
  await page.getByRole("menuitem", { name: "Sam" }).click();
  await expect(page.getByRole("heading", { name: "Send a copy to Sam?" })).toBeVisible();
  await page.getByRole("button", { name: "Send a copy" }).click();
  await expect(page.getByRole("heading", { name: "Send a copy to Sam?" })).toBeHidden();
  // Sam logs in: the sidebar counts one, the page shows the share, Add to Private opens the copy.
  await openSide();
  await page.getByRole("button", { name: /Switch user/ }).click();
  await page.getByRole("menuitem", { name: "Log in as another user…" }).click();
  await page.getByLabel("Login name", { exact: true }).fill("sam");
  await page.getByLabel("Password", { exact: true }).fill("pw-sam");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByText("Switch user")).toBeAttached();
  await openSide();
  const link = page.getByRole("link", { name: /^Notifications/ });
  await expect(link.locator(".count")).toHaveText("1");
  await link.click();
  const row = page.locator(".nrow", { hasText: "Ada shared “Seed order” with you" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Add to Private" }).click();
  await expect(page.getByText("You said: beans and squash").last()).toBeVisible();
  await expect(page).toHaveURL(/\/t\/private\//);
  await openSide();
  await expect(page.getByRole("link", { name: /^Notifications/ }).locator(".count")).toHaveCount(0);
  await noHorizontalScroll(page);
});


test("Sleep History and memory versions: the sidebar link opens it empty, each pool's card sets its schedule and fallback, Sleep now asks and then runs, and the administrator sets the time", async ({ page, baseURL, request }, testInfo) => {
  const userId = await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.locator('a[data-nav="sleep"]').click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/sleep$`));
  await expect(page.getByRole("heading", { level: 1, name: "Sleep" })).toBeVisible();
  await expect(page.getByText("Nothing to raise.")).toBeVisible();
  await expect(page.getByText("No sleep yet.")).toHaveCount(2);
  if (phone(page)) expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await noHorizontalScroll(page);

  // General's card: Change… opens its schedule; Only on request is saved and the card says so. Private stays nightly.
  const general = page.locator(".sleep-pool[data-pool=general]"), priv = page.locator(".sleep-pool[data-pool=private]");
  await expect(general).toContainText("Nightly at");
  await general.getByRole("button", { name: "Change…" }).click();
  const schedule = page.getByRole("dialog", { name: "General sleep" });
  await expect(schedule.getByLabel("Time")).not.toHaveValue("");
  await page.screenshot({ path: testInfo.outputPath("sleep-schedule.png") });
  await schedule.getByLabel("Schedule").selectOption({ label: "Only on request" });
  await expect(schedule.getByLabel("Time")).toHaveCount(0);
  const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith("/sleep/general"));
  await schedule.getByRole("button", { name: "Save" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(schedule).toHaveCount(0);
  await expect(general).toContainText("Only on request");
  await expect(priv).toContainText("Nightly at");
  // Private's own time, and its Fallback off, saved at once.
  await priv.getByRole("button", { name: "Change…" }).click();
  await page.getByRole("dialog", { name: "Private sleep" }).getByLabel("Time").fill("02:30");
  await page.getByRole("dialog", { name: "Private sleep" }).getByRole("button", { name: "Save" }).click();
  await expect(priv).toContainText("Nightly at 02:30");
  await priv.getByRole("checkbox", { name: "Fallback" }).uncheck();
  await page.reload();
  await expect(priv.getByRole("checkbox", { name: "Fallback" })).not.toBeChecked();
  await expect(general.getByRole("checkbox", { name: "Fallback" })).toBeChecked();
  await expect(priv).toContainText("Nightly at 02:30");

  // Something has to have happened since the last sleep, or Sleep now is refused ("nothing is new").
  await newThread(page, "General");
  await send(page, "Pelicans eat fish");
  await expect(page.getByText("You said: Pelicans eat fish")).toBeVisible();
  await page.goto(`/#/u/${userId}/sleep`);

  // Sleep now → General asks first; confirming runs it. The fake model never calls the sleep tools. It opens no thread: the page stays put.
  await general.getByRole("button", { name: "Sleep now" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Sleep now" }).click();
  const row = page.locator(".sleep-run[data-pool=general]");
  // The fake model only echoes and never calls the sleep tools, so the phases end unwritten: the run is partial.
  await expect(row).toHaveAttribute("data-status", "partial");
  await expect(row).toContainText("Stopped early");
  await expect(page.getByRole("heading", { name: "History", exact: true })).toBeVisible();
  // Private hasn't slept: only its card still says so.
  await expect(general.getByText("No sleep yet.")).toHaveCount(0);
  await expect(priv.getByText("No sleep yet.")).toBeVisible();
  // One night in all, and its card shows it: no Show all yet.
  await expect(page.getByRole("link", { name: "Show all", exact: true })).toHaveCount(0);
  await row.locator("summary.sleep-sum").click();
  await expect(row.locator(".sleep-detail")).toBeVisible();
  await expect(row.locator(".sleep-detail")).not.toContainText("Loading…");
  if (phone(page)) expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await noHorizontalScroll(page);
  // Items need the agent to call tools, which the fake model doesn't: Start a chat and Dismiss are covered by daemon tests.
  await expect(page.locator("ul.sleep-items")).toHaveCount(0);

  // More nights: one preview, a heading link, then server-side paging and search.
  const fixture = await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/history-fixture`, { data: { userId } });
  expect(fixture.ok()).toBe(true);
  await page.reload();
  await expect(page.locator(".sleep-run")).toHaveCount(1);
  const historyHead = page.locator(".section-head", { has: page.getByRole("heading", { name: "History", exact: true }) });
  const all = historyHead.getByRole("link", { name: "Show all" });
  const headingBox = await historyHead.getByRole("heading").boundingBox();
  const linkBox = await all.boundingBox();
  expect(Math.abs(headingBox!.y - linkBox!.y)).toBeLessThan(12);
  expect(linkBox!.x).toBeGreaterThan(headingBox!.x + headingBox!.width);
  const headBox = await historyHead.boundingBox();
  expect(headBox!.x + headBox!.width - (linkBox!.x + linkBox!.width)).toBeLessThan(2);
  await page.screenshot({ path: testInfo.outputPath("sleep-preview.png") });
  await all.click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/history/sleep$`));
  await expect(page.getByRole("heading", { level: 1, name: "Sleep history" })).toBeVisible();
  await expect(page.locator(".sleep-run")).toHaveCount(20);
  await page.screenshot({ path: testInfo.outputPath("sleep-history.png") });
  const firstIds = await page.locator(".sleep-run").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-run")));
  await page.getByRole("button", { name: "Page 2", exact: true }).click();
  await expect(page.locator(".sleep-run")).toHaveCount(5);
  const secondIds = await page.locator(".sleep-run").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-run")));
  expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
  // The page number rides in the address; the current button stays focusable, marked as such.
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/history/sleep\\?page=2$`));
  const pager = page.getByRole("navigation", { name: "Pages", exact: true });
  const currentPage = pager.getByRole("button", { name: "Page 2", exact: true });
  await expect(currentPage).toHaveAttribute("aria-current", "page");
  await expect(currentPage).toBeEnabled();
  // Only the digits are mono, never the whole phrase.
  await expect(pager.locator("> span.num")).toHaveCount(0);
  await page.getByLabel("Search", { exact: true }).fill("endpoint-down");
  await expect(page.locator(".sleep-run")).toHaveCount(1);
  await expect(page.locator(".sleep-run")).toContainText("Skipped: the endpoint was down");
  await expect(page.locator("main").getByRole("navigation", { name: "Pages", exact: true })).toContainText("Page 1 of 1");
  // The search text rides in the address too, so Back leaves this page for good and returns to it with the same search.
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/history/sleep\\?q=endpoint-down$`));
  await page.goto(`/#/u/${userId}/sleep`);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/history/sleep\\?q=endpoint-down$`));
  await expect(page.locator(".sleep-run")).toHaveCount(1);
  await noHorizontalScroll(page);
  await page.getByLabel("Search", { exact: true }).fill("absent-night");
  await expect(page.getByText("Nothing matches.")).toBeVisible();

  // A page sleep wrote: its lines mark no source, and a cited page reads as its title with the user's name, never as a mention token.
  await page.goto(`/#/u/${userId}/memory/general/p:lineage-use-1`);
  const usePage = page.locator("article.mem-item");
  await expect(usePage.getByRole("heading", { name: "Fixture use 1" })).toBeVisible();
  await expect(usePage.locator(".ln .tx a.wl")).toContainText("Fixture lineage for ");
  await expect(usePage).not.toContainText("[u:");
  await expect(usePage.locator(".ln .yours")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("cited-title.png") });
  // A line from a thread marks its message's date; its preview names the thread, and its History holds the earlier draft.
  await page.goto(`/#/u/${userId}/memory/general/p:lineage-fixture`);
  const sourced = page.locator(".ln", { hasText: "second draft" });
  await expect(sourced.locator(".src a.cite")).toHaveCount(1);
  await expect(sourced.locator(".src .preview")).toContainText("Thread · Lineage fixture · ");
  await expect(sourced.locator(".src .preview")).toContainText("“Fixture source 1”");
  await sourced.getByRole("button", { name: /^History 2$/ }).click();
  await expect(sourced.getByLabel("History").locator("details")).toHaveCount(2);
  await sourced.getByLabel("History").locator("details").nth(1).locator("summary").click();
  await expect(sourced.getByLabel("History").getByRole("button", { name: "Restore" })).toHaveCount(1);
  await noHorizontalScroll(page);

  // Both delete dialogs explain that the whole source message is excluded. Cancel keeps it intact.
  await sourced.getByRole("button", { name: "Line actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const deletion = page.getByRole("dialog");
  await expect(deletion).toContainText("won't save new memories");
  await noHorizontalScroll(page);
  await page.keyboard.press("Escape");
  await expect(deletion).toBeHidden();
  await usePage.getByRole("button", { name: "Delete…" }).click();
  await expect(deletion).toContainText("won't save new memories");
  await deletion.getByRole("button", { name: "Cancel" }).click();
  await expect(sourced).toBeVisible();

  // WAKE's sleep versions use the same preview and page, retaining Restore; the preview holds the newest earlier version.
  await page.goto(`/#/u/${userId}/memory/general/wake`);
  await expect(page.locator(".hist details")).toHaveCount(1);
  await expect(page.locator(".hist ins")).toHaveText("23");
  await expect(page.locator(".history").getByRole("button", { name: "Restore" })).toBeVisible();
  await page.locator(".history").getByRole("link", { name: "Show all" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Memory history" })).toBeVisible();
  await expect(page.locator(".hist details")).toHaveCount(20);
  await page.getByRole("button", { name: "Page 2", exact: true }).click();
  await expect(page.locator(".hist details")).toHaveCount(4);
  await expect(page.locator(".hist .n").first()).toHaveText("4 of 24");
  await expect(page.locator(".hist .n").last()).toHaveText("1 of 24");
  await page.getByLabel("Search", { exact: true }).fill("Fixture dream 1");
  await expect(page.locator(".hist details")).toHaveCount(11);
  await expect(page.locator(".hist details").first().getByRole("button", { name: "Restore" })).toBeVisible();
  await noHorizontalScroll(page);
  await page.goto(`/#/u/${userId}/sleep`);

  // Journal entries themselves also have a one-entry preview and a shared history page.
  await page.goto(`/#/u/${userId}/memory`);
  await page.getByRole("group", { name: "Layer", exact: true }).getByRole("button", { name: "Journal", exact: true }).click();
  const journal = page.getByRole("region", { name: "Browse memory", exact: true });
  await expect(journal.locator(".mem-list > a")).toHaveCount(1);
  await journal.getByRole("link", { name: "Show all", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Journal history" })).toBeVisible();
  await expect(page.locator("main .list > li")).toHaveCount(20);
  await page.getByRole("button", { name: "Page 2", exact: true }).click();
  await expect(page.locator("main .list > li")).toHaveCount(4);
  await page.getByLabel("Search", { exact: true }).fill("Fixture journal 1");
  await expect(page.locator("main .list > li")).toHaveCount(11);
  await noHorizontalScroll(page);
  await page.goto(`/#/u/${userId}/sleep`);

  // Private hidden in the Sort menu: its line shows and its card goes. Then back on.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await togglePrivate(page);
  if (phone(page)) await page.locator(".scrim").first().click({ position: { x: 370, y: 400 } });
  await expect(page.getByText("Private is hidden.")).toBeVisible();
  await expect(general).toBeVisible();
  await expect(priv).toHaveCount(0);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await togglePrivate(page);
  if (phone(page)) await page.locator(".scrim").first().click({ position: { x: 370, y: 400 } });
  await expect(page.getByText("Private is hidden.")).toHaveCount(0);

  // Administration → Sleep: the time saves, then Save is off again.
  await page.goto(`/#/u/${userId}/admin/sleep`);
  const time = page.getByLabel("Sleep time");
  const save = page.getByRole("button", { name: "Save" });
  await expect(time).not.toHaveValue("");
  await expect(save).toBeDisabled();
  // Another time half a day away, as serve.ts sets it, so later tests in this run don't reach it either.
  const later = new Date(Date.now() + 13 * 3600_000).toISOString().slice(11, 16);
  const next = await time.inputValue() === later ? new Date(Date.now() + 14 * 3600_000).toISOString().slice(11, 16) : later;
  await time.fill(next);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(page.getByLabel("Sleep time")).toHaveValue(next);
});


// #1412: a project thread's update showed only on its card's one line; in the chat it flashed on a reload and went
// once the project's overview arrived. It shows where it arrived, its first lines and Show more, after a reload too.
test("a project thread's update shows in the project chat, its first lines and Show more, and stays after a reload", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async (userId) => {
    const r = await fetch(`/api/u/${userId}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "Soil project" }) });
    if (!r.ok) throw new Error(`Create project: ${r.status}`);
    return r.json() as Promise<{ id: string }>;
  }, userId);
  // No look at the threads: only the update is under test.
  await page.evaluate(async (path) => {
    const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ watchThreads: false }) });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(project.id)}`);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);
  await send(page, "start report: Soil audit");
  await expect(page.getByText("Started it.")).toBeVisible();
  const card = page.locator(".tcard").filter({ has: page.locator(".tcard-title", { hasText: "Soil audit" }) });
  await expect(card.locator(".tcard-line")).toHaveText("Report on Soil audit, part 1 of 2.");

  const update = page.locator(".subagent.delivered[data-status=update]");
  const check = async () => {
    await expect(update).toHaveCount(1);
    // As it shows, not just as written: a head reads in sentence case, like the docs write it.
    await expect(update.locator(".sub-head b")).toHaveText("Child thread", { useInnerText: true });
    await expect(update.getByRole("link", { name: "Soil audit" })).toBeVisible();
    await expect(update.getByText("Report on Soil audit, part 1 of 2.")).toBeVisible();
    await expect(update.getByRole("table")).toBeVisible();
    await expect(update.getByText("End of the report on Soil audit.")).not.toBeInViewport();
  };
  await check();
  // After a reload the card is drawn from the project's overview, and the update stays beside it.
  await page.reload();
  await expect(card.locator(".tcard-line")).toHaveText("Report on Soil audit, part 1 of 2.");
  await check();
  await update.scrollIntoViewIfNeeded();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-update-${page.viewportSize()!.width}.png` });
  await update.getByRole("button", { name: "Show more" }).click();
  const last = update.getByText("End of the report on Soil audit.");
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expect(update.getByRole("button", { name: "Show less" })).toBeVisible();
  await noHorizontalScroll(page);
});


test("project tree keeps unpinned projects together above recent conversations", async ({ page, baseURL }) => {
  const user = await enter(page, baseURL!);
  const create = (title: string, project: boolean) => page.evaluate(async ({ user, title, project }) => {
    const threads = `/api/u/${user}/threads`;
    const response = await fetch(threads, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", title, project }) });
    if (!response.ok) throw new Error(`create: ${response.status}`);
    const id = encodeURIComponent((await response.json()).id);
    if (project) {
      const unpin = await fetch(`${threads}/general/${id}/pin`, { method: "DELETE" });
      if (!unpin.ok) throw new Error(`unpin: ${unpin.status}`);
    }
    return `/#/u/${user}/t/general/${id}`;
  }, { user, title, project });
  const garden = await create("Kitchen garden", true);
  const guide = await create("Field guide", true);
  await page.goto(garden);
  await send(page, "start: Seed calendar");
  await expect(page.getByText("Started it.")).toBeVisible();
  await page.goto(guide);
  await send(page, "start: Cover art");
  await expect(page.getByText("Started it.")).toBeVisible();
  await create("Train times", false);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const sidebar = page.locator(".threads");
  const train = sidebar.getByRole("link", { name: /^Train times/ });
  await expect(train).toBeVisible();
  const projects = sidebar.locator(".group-rows").filter({ has: page.getByText("Projects", { exact: true }) });
  const cover = projects.getByRole("link", { name: /^Cover art/ });
  await expect(cover).toBeVisible();
  await expect(projects.getByRole("link", { name: /^Seed calendar/ })).toBeVisible();
  await expect(projects.or(train).first()).toHaveClass(/group-rows/);
  await noHorizontalScroll(page);
  const shot = async (name: string) => {
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}.png`, scale: "css" });
  };
  await shot("tree");
  await cover.click();
  const pane = phone(page) ? page.locator("main") : page.locator(".panel");
  await expect(pane.getByRole("heading", { level: 1, name: "Cover art" })).toBeVisible();
  await expect(pane.locator(".msg.agent").last()).toContainText("Work on Cover art.");
  if (!phone(page)) await expect(page.locator("main h1")).toHaveText("Field guide");
  await noHorizontalScroll(page);
  await shot("child");
  await page.emulateMedia({ colorScheme: "dark" });
  await pane.getByRole("button", { name: "Thread settings" }).click();
  const drawer = pane.getByRole("complementary", { name: "Thread settings" });
  await expect(drawer).toContainText("Cover art");
  await noHorizontalScroll(page);
  await shot("settings");
  const access = drawer.getByRole("group", { name: "Access", exact: true });
  await expect(access.locator("summary")).toHaveCount(4);
  await access.getByRole("group", { name: "Machines" }).locator("summary").click();
  await expect(access.getByText("sandbox", { exact: true })).toBeVisible();
  await noHorizontalScroll(page);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(pane.getByRole("heading", { level: 1, name: "Cover art" })).toBeVisible();
});


test("project memory lists visible projects and opens their own summary, lines and pages", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.evaluate(async (uid) => {
    for (const [pool, title] of [["private", "Kyoto in spring"], ["general", "Home lab"]]) {
      const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool, project: true, title }) });
      if (!r.ok) throw new Error(`project: ${r.status}`);
    }
  }, userId);
  await page.goto(`/#/u/${userId}/memory`);
  await page.getByRole("group", { name: "Scope" }).getByRole("button", { name: "Projects" }).click();
  const list = page.getByRole("region", { name: "Browse projects" });
  const lab = list.getByRole("link", { name: /Home lab/ });
  const article = page.getByRole("article");
  await expect(list.getByRole("link", { name: /Kyoto in spring.*Private project/ })).toBeVisible();
  await expect(lab).toContainText("No summary yet");
  if (phone(page)) await expect(article).toBeHidden();
  else await expect(article.getByRole("heading", { name: "Home lab" })).toBeVisible();
  await list.getByLabel("Sort projects").selectOption("title");
  await lab.click();
  await article.getByRole("button", { name: "Edit", exact: true }).click();
  await article.getByLabel("Summary").fill("Moving backups and model storage to the new server in the study.");
  await article.getByRole("button", { name: "Save" }).click();
  await expect(article).toContainText("Moving backups");
  const add = async (text: string) => {
    await article.getByRole("button", { name: "Add line" }).click();
    await article.getByLabel("New line").fill(text);
    await article.getByRole("button", { name: "Add", exact: true }).click();
    await expect(article.getByRole("list")).toContainText(text);
  };
  await add("Keep an offline copy of the music library.");
  await page.getByRole("button", { name: "New page" }).click();
  const form = page.locator("form.new-page");
  await form.getByLabel("Title").fill("Storage");
  await form.getByLabel("Summary").fill("Disk layout and partitions.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(article.getByRole("heading", { name: "Storage" })).toBeVisible();
  await add("Leave room for snapshots.");
  await article.getByRole("link", { name: "Home lab" }).click();
  await expect(article.getByRole("heading", { name: "Always read 1" })).toBeVisible();
  await expect(article.getByRole("link", { name: /Storage/ })).toContainText("Disk layout");
  await noHorizontalScroll(page);
  await page.getByRole("button", { name: "Search project memory" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("searchbox").fill("snapshots");
  await expect(dialog.getByRole("link", { name: /snapshots/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  if (phone(page)) await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(lab).toContainText("2 pages · 2 lines");
  await expect(list.getByLabel("Sort projects")).toHaveValue("title");
  await list.getByRole("searchbox").fill("snapshots");
  await expect(lab).toContainText("snapshots");
  await lab.click();
  await expect(article.getByRole("heading", { name: "Storage" })).toBeVisible();
  await expect(article.locator("[data-focused]")).toContainText("snapshots");
  await article.getByRole("button", { name: "Line actions" }).click();
  await expect(article.getByRole("menu")).toContainText("Written by you");
  await page.keyboard.press("Escape");
  await article.getByRole("button", { name: "Edit", exact: true }).click();
  await article.getByRole("button", { name: "Delete…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(article.getByRole("heading", { name: "Other pages 0" })).toBeVisible();
  if (phone(page)) await page.getByRole("link", { name: "Projects", exact: true }).click();
  await list.getByRole("searchbox").clear();
  await list.getByRole("link", { name: /Kyoto in spring/ }).click();
  await expect(article.getByRole("heading", { name: "Kyoto in spring" })).toBeVisible();
  await add("Reserve a place at the pottery workshop.");
  await page.reload();
  await expect(article.getByRole("list")).toContainText("pottery workshop");
  await noHorizontalScroll(page);
});


test("a project thread's proposed skill offers Save project skill and Save universal skill in the card, Notifications and Settings, and import warns before dropping it", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async (uid) => {
    const r = await fetch(`/api/u/${uid}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "Garden" }) });
    if (!r.ok) throw new Error(`project: ${r.status}`);
    return await r.json() as { id: string };
  }, userId);
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  const path = `t/general/${encodeURIComponent(project.id)}`;
  await page.goto(`/#/u/${userId}/${path}`);
  await send(page, "skill: render-check | Before saying a scene renders. | 1. Take a screenshot.");
  await expect(page.getByText("Saved it.")).toBeVisible();
  const card = page.getByRole("group", { name: "Skill render-check" });
  await expect(card).toHaveAttribute("data-pending", "Skill");
  await expect(card).toContainText("Project · Garden");
  await expect(card.getByRole("button", { name: "Save project skill" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Save universal skill" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await shot("project-skill-card");

  // The other two places a project draft can be approved keep its project and both choices.
  await page.goto(`/#/u/${userId}/notifications`);
  const row = page.locator(".nrow").filter({ hasText: "A new skill for Garden: render-check" });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("button", { name: "Save project skill" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Save universal skill" })).toBeVisible();
  await page.goto(`/#/u/${userId}/settings/skills`);
  const section = page.getByRole("region", { name: "Skills" });
  const waiting = section.locator(".skill").filter({ hasText: "render-check" });
  await expect(waiting).toContainText("Project · Garden");
  await expect(waiting.getByRole("button", { name: "Save project skill" })).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Save universal skill" })).toBeVisible();

  // Saving on the card makes it the project's skill, which Settings marks as such.
  await page.goto(`/#/u/${userId}/${path}`);
  await card.getByRole("button", { name: "Save project skill" }).click();
  await expect(card.getByText("Saved to project skills")).toBeVisible();
  await expect(card.getByRole("button", { name: "Save project skill" })).toHaveCount(0);
  await page.goto(`/#/u/${userId}/settings/skills`);
  const active = section.locator(".skill").filter({ hasText: "render-check" });
  await expect(active).toContainText("Project · Garden");
  await expect(active.getByRole("button", { name: "Remove" })).toBeVisible();
  await shot("project-skill-settings");

  // Exporting carries the project; importing into Private, which has no Garden, warns that it will drop the skill.
  await section.getByRole("button", { name: "More skill actions" }).click();
  const saving = page.waitForEvent("download");
  await section.getByRole("menuitem", { name: "Export all" }).click();
  const file = await saving;
  await section.getByRole("button", { name: "More skill actions" }).click();
  await section.getByRole("menuitem", { name: "Import…" }).click();
  await section.locator("form.import-skills input[type=file]").setInputFiles(await file.path());
  await section.locator("form.import-skills select").selectOption("private");
  await section.locator("form.import-skills").getByRole("button", { name: "Import" }).click();
  const dialog = page.getByRole("dialog", { name: "Project skills won't be imported?" });
  await expect(dialog).toContainText("dropped and will not be imported: render-check");
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  await expect(section.getByRole("status")).toHaveText("Nothing new to import · 1 skipped");
  await section.getByRole("button", { name: "Done" }).click();
  await noHorizontalScroll(page);
});
