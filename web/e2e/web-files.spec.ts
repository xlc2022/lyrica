// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// Files: Project settings → Files, a project chat's Files panel, the Files panel's tree, Videos, Images and keys,
// Auto-name, the file viewer, and exporting and importing a thread.
// Tests run in order on this file's own lyricad per size.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, test, type Download, type Page } from "@playwright/test";
import { phone, enter, newThread, send, location_of, threadIdOf, hitHeight, noHorizontalScroll, needsSandbox } from "./helpers.ts";

test.describe.configure({ mode: "serial" });


test("Project settings → Files: the project folder one folder at a time, with Upload, New folder, Open, Rename, Move to, Delete and the Images and Videos tabs", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.locator(".side");
  await side.getByRole("button", { name: "New project" }).click();
  await side.getByRole("group", { name: "New project in" }).getByRole("button", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const upload = (name: string, b64: string) => page.evaluate(async ([path, b64]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return ((await r.json()) as { path: string }).path;
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=${encodeURIComponent(name)}`, b64] as const);
  await upload("plan.md", Buffer.from("# The plan\n\nWater the trays.\n").toString("base64"));
  await upload("tray.png", "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNJjFAAAiOQZ3YJ5p9QAAAABJRU5ErkJggg==");

  await page.goto(`/#/u/${encodeURIComponent(userId)}/p/general/${encodeURIComponent(threadId)}/files`);
  const section = page.getByRole("region", { name: "Files", exact: true });
  await expect(section.getByRole("button", { name: "Files", exact: true })).toHaveAttribute("aria-pressed", "true");
  const rows = section.locator(".pfile-row");
  const row = (name: string) => rows.filter({ has: page.getByText(name, { exact: true }) });
  // The project chat's uploads land in shared/, where its threads read them at /shared.
  await expect(row("shared")).toContainText("Folder");
  // New folder names its row in place.
  await section.getByRole("button", { name: "New folder" }).click();
  await section.getByLabel("Folder name").fill("notes");
  await section.getByLabel("Folder name").press("Enter");
  await expect(row("notes")).toBeVisible();
  // Open goes into a folder; the crumbs come back out.
  await row("shared").getByRole("button", { name: "Open" }).click();
  await row("uploads").getByRole("button", { name: "Open" }).click();
  await expect(section.getByRole("navigation", { name: "Folder" })).toHaveText("Project folder/shared/uploads");
  await expect(row("plan.md")).toContainText("B");
  // A file opens in the viewer, the project chat beside it from 1180 px up.
  await row("plan.md").getByRole("button", { name: "Open" }).click();
  const viewer = page.getByRole("dialog", { name: "plan.md" });
  await expect(viewer.locator(".viewer-head .fname")).toHaveText("shared/uploads/plan.md");
  await expect(viewer.locator(".viewer-prose")).toBeVisible();
  if (!phone(page)) await expect(viewer.locator(".viewer-thread h1")).toBeVisible();
  else await expect(viewer.getByRole("button", { name: "Thread", exact: true })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-project-${page.viewportSize()!.width}.png` });
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  // Upload puts files in the folder shown.
  await section.locator('input[type="file"]').setInputFiles({ name: "seeds.txt", mimeType: "text/plain", buffer: Buffer.from("Basil, chard") });
  await expect(row("seeds.txt")).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-files-${page.viewportSize()!.width}.png` });
  // Rename edits the name in place.
  await row("seeds.txt").getByRole("button", { name: "Actions for seeds.txt" }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await section.getByLabel("New name").fill("sowing.txt");
  await section.getByLabel("New name").press("Enter");
  await expect(row("sowing.txt")).toBeVisible();
  // Move to… opens a drawer with every other folder.
  await row("plan.md").getByRole("button", { name: "Actions for plan.md" }).click();
  // Copy path sits in the row's ⋯, since the viewer's Copy takes a text file's contents.
  await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-files-menu-${page.viewportSize()!.width}.png` });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  const drawer = page.getByRole("complementary", { name: "Move plan.md" });
  await expect(drawer.getByLabel("Folder").locator("option")).toHaveText(["Project folder", "notes", "shared"]);
  await drawer.getByLabel("Folder").selectOption({ label: "notes" });
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-files-move-${page.viewportSize()!.width}.png` });
  await drawer.getByRole("button", { name: "Move" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(row("plan.md")).toHaveCount(0);
  await section.getByRole("navigation", { name: "Folder" }).getByRole("button", { name: "Project folder" }).click();
  // Download as zip opens Zipping <name>: the spinner and Listing files until lyricad answers, then the bar; the browser saves it.
  let held: (() => Promise<void>) | undefined;
  await page.route("**/files/zip", (route) => { held = () => route.continue(); });
  await row("notes").getByRole("button", { name: "Actions for notes" }).click();
  await page.getByRole("menuitem", { name: "Download as zip" }).click();
  const zipping = page.getByRole("dialog", { name: "Zipping notes" });
  await expect(zipping.getByRole("progressbar", { name: "Zipping notes" })).toHaveAttribute("aria-valuetext", "Listing files");
  await expect(zipping.getByRole("button", { name: "Cancel" })).toBeFocused();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-files-zipping-${page.viewportSize()!.width}.png` });
  const saved = page.waitForEvent("download");
  await expect.poll(() => !!held).toBe(true);
  await held!();
  expect((await saved).suggestedFilename()).toBe("notes.zip");
  await expect(zipping).toHaveCount(0);
  await page.unroute("**/files/zip");
  await row("notes").getByRole("button", { name: "Open" }).click();
  await expect(row("plan.md")).toBeVisible();
  // Delete… is confirmed by a dialog named after the file.
  await row("plan.md").getByRole("button", { name: "Actions for plan.md" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete plan.md?" });
  await expect(dialog).toContainText("for every thread of the project");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(section.getByText("Empty")).toBeVisible();
  // Images: the folder's images as a grid, each opening large.
  await section.getByRole("button", { name: "Images", exact: true }).click();
  await expect(section.locator(".pfiles-grid img")).toHaveCount(1);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-images-${page.viewportSize()!.width}.png` });
  await section.getByRole("button", { name: /^Open .*\.png$/ }).click();
  await expect(page.locator("dialog.viewer .viewer-media img")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.viewer")).toHaveCount(0);
  await section.getByRole("button", { name: "Videos", exact: true }).click();
  await expect(section.getByText("No videos yet.")).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-videos-${page.viewportSize()!.width}.png` });
  // A late answer for the tab left behind doesn't replace the one shown.
  await page.route("**/images", async (r) => { await new Promise((done) => setTimeout(done, 1000)); await r.continue(); });
  await section.getByRole("button", { name: "Images", exact: true }).click();
  const late = page.waitForResponse("**/images");
  await section.getByRole("button", { name: "Videos", exact: true }).click();
  await late;
  await expect(section.getByText("No videos yet.")).toBeVisible();
  await page.unrouteAll();
  await noHorizontalScroll(page);
});


test("a project chat's Files panel lists thread folders by title and renames and deletes their entries through the owning thread", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.locator(".side");
  await side.getByRole("button", { name: "New project" }).click();
  await side.getByRole("group", { name: "New project in" }).getByRole("button", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  const chatId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  await send(page, "suggest: Alpha");
  await page.getByRole("group", { name: "Suggested threads" }).getByRole("button", { name: "Start", exact: true }).click();
  const link = page.locator(".tcard").getByRole("link", { name: "Alpha", exact: true });
  await expect(link).toBeVisible();
  const alpha = threadIdOf((await link.getAttribute("href"))!);
  // A thread with a folder of its own is a code thread, which this lyricad doesn't make: its folder comes from a stand-in listing.
  const member = `/thread-workspaces/${encodeURIComponent(alpha)}`;
  const shared = "/workspace/shared";
  const entry = (dir: string, name: string, kind: "file" | "folder", contentsSize?: number) => ({ name, path: `${dir}/${name}`, kind, size: 12, contentsSize, modified: "2026-11-11T05:00:00.000Z" });
  // Stand in for filesystem-backed routes only. Read through the project; write through the member's /workspace.
  const roots = [{ path: "/workspace", writable: true, kind: "thread" }, { path: member, writable: false, kind: "member", threadId: alpha }];
  let notes = "notes";
  let deleted = false;
  await page.route(`**/api/u/*/threads/general/${encodeURIComponent(chatId)}/files?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const dir = query.get("dir") ?? "/workspace";
    const entries = dir === member ? [entry(member, "checkout", "folder", 480 * 1024 ** 2), ...deleted ? [] : [entry(member, notes, "folder", 5)], entry(member, "offline", "folder"), entry(member, "report.md", "file")]
      : dir === "/workspace" ? [entry(dir, "shared", "folder", 5)] : dir === shared ? [entry(dir, encodeURIComponent(alpha), "folder", 5)] : [];
    // The rows come first; folder sizes only with sizes=1, the panel's second request.
    return route.fulfill({ json: { roots, dir, entries: query.get("sizes") === "1" ? entries : entries.map((e) => ({ ...e, contentsSize: undefined })), more: false } });
  });
  const mutation = (op: string) => `**/api/u/*/threads/general/${encodeURIComponent(alpha)}/files/${op}`;
  await page.route(mutation("rename"), (route) => {
    expect(route.request().postDataJSON()).toEqual({ from: "/workspace/notes", to: "/workspace/drafts" });
    notes = "drafts";
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(mutation("delete"), (route) => {
    expect(route.request().postDataJSON()).toEqual({ paths: ["/workspace/drafts"] });
    deleted = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/u/*/threads/general/${encodeURIComponent(chatId)}/files/content?*`, (route) => route.fulfill({ body: "# Findings\n", contentType: "text/markdown; charset=utf-8" }));
  if (phone(page)) await page.goto(`/#/u/${encodeURIComponent(userId)}/t/general/${encodeURIComponent(chatId)}/files`);
  else await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await expect(panel.getByRole("button", { name: "Project folder", exact: true })).toBeVisible();
  const threads = panel.getByRole("button", { name: "Threads", exact: true });
  await expect(threads).toHaveAttribute("aria-expanded", "true");
  const folder = panel.getByRole("button", { name: "Alpha", exact: true });
  await folder.click();
  const note = panel.getByRole("button", { name: "notes", exact: true });
  await expect(note).toBeVisible();
  const memberRow = (name: string) => panel.locator(".frow").filter({ has: page.getByRole("button", { name, exact: true }) });
  await expect(memberRow("notes").locator(".fsize")).toHaveText("5 B");
  await expect(memberRow("checkout").locator(".fsize")).toHaveText("480.0 MB");
  await expect(memberRow("offline").locator(".fsize")).toBeEmpty();
  await expect(panel.getByRole("button", { name: /^(Rename|Delete) Alpha$/ })).toHaveCount(0);
  if (!phone(page)) await memberRow("checkout").hover();
  await expect(panel.getByRole("button", { name: "Rename checkout", exact: true })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/project-chat-files-${page.viewportSize()!.width}.png` });
  if (!phone(page)) await note.hover();
  await panel.getByRole("button", { name: "Rename notes", exact: true }).click();
  const field = panel.getByRole("textbox", { name: "New name" });
  await field.fill("drafts");
  await field.press("Enter");
  const renamed = panel.getByRole("button", { name: "drafts", exact: true });
  await expect(renamed).toBeVisible();
  if (!phone(page)) await renamed.hover();
  await panel.getByRole("button", { name: "Delete drafts", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete Alpha/drafts?" });
  await expect(confirm).toBeVisible();
  expect(deleted).toBe(false);
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(renamed).toHaveCount(0);
  expect(deleted).toBe(true);
  await panel.getByRole("button", { name: "report.md", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: "report.md" });
  await expect(viewer.locator(".viewer-head .fname")).toHaveText("Alpha/report.md");
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  // Folding Threads hides the thread folders.
  await threads.click();
  await expect(folder).toHaveCount(0);
  await panel.getByRole("button", { name: "shared", exact: true }).click();
  await expect(folder).toHaveAttribute("title", `${shared}/${encodeURIComponent(alpha)}`);
  // The project settings listing follows the same titles and puts sizes after the actions.
  await page.goto(`/#/u/${encodeURIComponent(userId)}/p/general/${encodeURIComponent(chatId)}/files`);
  const files = page.getByRole("region", { name: "Files" });
  await files.getByRole("button", { name: "Open", exact: true }).click();
  const row = files.locator(".pfile-row").filter({ hasText: "Alpha" });
  await expect(row.locator(".fsize")).toHaveText("5 B");
  await row.getByRole("button", { name: "Open", exact: true }).click();
  await expect(files.getByRole("navigation", { name: "Folder" })).toContainText("Alpha");
});


test("project shared folders use thread titles and show file and folder sizes at the right", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.locator(".side");
  await side.getByRole("button", { name: "New project" }).click();
  await side.getByRole("group", { name: "New project in" }).getByRole("button", { name: "General" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "New project" })).toBeVisible();
  await send(page, "start: Draft the release notes");
  const child = page.locator(".tcard").getByRole("link", { name: "Draft the release notes", exact: true });
  await expect(child).toBeVisible();
  const id = threadIdOf((await child.getAttribute("href"))!);
  const shared = "/shared";
  const part = `${shared}/${encodeURIComponent(id)}`;
  const orphan = "web%2F00000000";
  const entry = (path: string, kind: "file" | "folder", size: number, contentsSize?: number) => ({
    name: path.split("/").at(-1), path, kind, size, contentsSize, modified: "2026-11-11T05:00:00.000Z",
  });
  // Code threads have a /shared root of their own. Stand in for the sandbox's listing, not the real project thread list.
  await page.route(`**/api/u/*/threads/general/${encodeURIComponent(id)}/files?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const dir = query.get("dir") ?? "/workspace";
    const roots = [{ path: "/workspace", kind: "thread", writable: true }, { path: shared, kind: "shared", writable: true }];
    const entries = dir === shared ? [entry(part, "folder", 4096, 2089), entry(`${shared}/${orphan}`, "folder", 4096, 0)]
      : dir === part ? [entry(`${part}/archive`, "folder", 4096), entry(`${part}/assets`, "folder", 4096, 480 * 1024 ** 2), entry(`${part}/notes.md`, "file", 2089)] : [];
    return route.fulfill({ json: { roots, dir, entries: query.get("sizes") === "1" ? entries : entries.map((e) => ({ ...e, contentsSize: undefined })), more: false } });
  });
  await page.goto(`/#/u/${encodeURIComponent(userId)}/t/general/${encodeURIComponent(id)}/files`);
  const tree = page.getByRole("tree", { name: "Folders and files" });
  await tree.getByRole("button", { name: "Shared folder", exact: true }).click();
  const folder = tree.getByRole("button", { name: "Draft the release notes", exact: true });
  await expect(folder).toHaveAttribute("title", part);
  await folder.click();
  const row = (name: string) => tree.locator(".frow").filter({ has: page.getByRole("button", { name, exact: true }) });
  const size = (name: string) => row(name).locator(".fsize");
  await expect(size("Draft the release notes")).toHaveText("2 KB");
  await expect(size(orphan)).toHaveText("0 B");
  await expect(size("notes.md")).toHaveText("2 KB");
  await expect(size("assets")).toHaveText("480.0 MB");
  await expect(size("archive")).toBeEmpty();
  const sizeRight = (name: string) => size(name).evaluate((el) => el.getBoundingClientRect().right);
  expect(await sizeRight("notes.md")).toBeCloseTo(await sizeRight("assets"));
  const actions = (name: string) => row(name).locator(".frow-acts");
  const actionRight = (name: string) => actions(name).evaluate((el) => el.getBoundingClientRect().right);
  const unknown = await actionRight("archive");
  expect(unknown).toBeCloseTo(await actionRight("notes.md"));
  expect(unknown).toBeCloseTo(await actionRight("assets"));
  expect(await actions("assets").evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThan(await sizeRight("assets"));
  expect(unknown).toBeCloseTo(await row("assets").evaluate((el) => el.getBoundingClientRect().right));
  if (!phone(page)) {
    await row("archive").hover();
    await expect(row("archive").getByRole("button", { name: "Delete archive" })).toBeVisible();
    expect(await actionRight("archive")).toBeCloseTo(unknown);
  }
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/shared-folder-${page.viewportSize()!.width}.png` });
});


test("the Files panel: a tree one folder at a time, a file shown, search, the Images and Videos tabs, and the menu's attach, new folder, rename and delete", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello files");
  await expect(page.getByText("You said: hello files")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  // Two uploads through the message box's route: a note and a tiny image.
  const upload = (name: string, b64: string) => page.evaluate(async ([path, b64]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return ((await r.json()) as { path: string }).path;
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=${encodeURIComponent(name)}`, b64] as const);
  await upload("plan.md", Buffer.from("# The plan\n\nWater the trays.\n").toString("base64"));
  // An uploaded image gets a random name with its extension (docs/workspace.md), so the test reads the name back.
  const trayPath = await upload("tray.png", "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNJjFAAAiOQZ3YJ5p9QAAAABJRU5ErkJggg==");
  expect(trayPath).toMatch(/^\/workspace\/uploads\/[0-9a-f]{12}\.png$/);
  const tray = trayPath.slice("/workspace/uploads/".length);

  await page.getByRole("link", { name: "Files and images" }).click();
  // Beside the conversation from 1180 px; the page on its own on a phone.
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await expect(panel.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
  await panel.getByRole("button", { name: "uploads", exact: true }).click();
  // Click and drag with the mouse across the tree draws a box; the rows it touches are the selection.
  {
    const t = (await panel.getByRole("tree").boundingBox())!;
    const p = (await panel.getByRole("button", { name: "plan.md", exact: true }).boundingBox())!, i = (await panel.getByRole("button", { name: tray, exact: true }).boundingBox())!;
    await page.mouse.move(t.x + 12, Math.min(p.y, i.y) + 4);
    await page.mouse.down();
    await page.mouse.move(t.x + 60, Math.max(p.y + p.height, i.y + i.height) - 4, { steps: 6 });
    await expect(panel.getByRole("tree").locator(".selbox")).toBeVisible();
    await page.mouse.up();
    const bar = panel.getByRole("toolbar", { name: "Selection" });
    await expect(bar).toContainText(Math.abs(p.y - i.y) > p.height * 1.5 ? /\d+ selected/ : "2 selected");
    await expect(panel.getByRole("button", { name: "plan.md", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(panel.getByRole("button", { name: tray, exact: true })).toHaveAttribute("aria-pressed", "true");
    await bar.getByRole("button", { name: "Clear the selection" }).click();
  }
  await panel.getByRole("button", { name: "plan.md", exact: true }).click();
  // A file opens in the viewer: Markdown rendered, its Source a segment away, the thread beside it from 1180 px up.
  const viewer = page.getByRole("dialog", { name: "plan.md" });
  await expect(viewer.locator(".viewer-prose h1")).toHaveText("The plan");
  await expect(viewer.locator(".viewer-facts")).toContainText("Markdown");
  await viewer.getByRole("button", { name: "Source" }).click();
  await expect(viewer.locator(".viewer-text")).toContainText("# The plan");
  const beside = viewer.getByRole("region", { name: "hello files" });
  if (phone(page)) {
    await expect(beside).toHaveCount(0);
    await viewer.getByRole("button", { name: "Thread", exact: true }).click();
    await expect(beside.getByRole("heading", { level: 1, name: "hello files" })).toBeVisible();
    await expect(viewer.locator(".viewer-file")).toHaveCount(0);
    await beside.getByRole("button", { name: "Close panel" }).click();
    await expect(viewer.locator(".viewer-file")).toBeVisible();
  } else {
    await expect(beside.getByRole("heading", { level: 1, name: "hello files" })).toBeVisible();
    await expect(beside.getByText("You said: hello files")).toBeVisible();
    // One unsent text per thread: typed here, it is in the thread's own box behind the viewer too.
    await beside.getByLabel("Message", { exact: true }).fill("typed beside the file");
  }
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-markdown-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  if (!phone(page)) {
    const box = page.getByLabel("Message", { exact: true });
    await expect(box).toHaveValue("typed beside the file");
    await box.fill("");
  }
  await panel.getByLabel("Search files").fill(tray.slice(0, 6));
  await expect(panel.getByRole("button", { name: `uploads/${tray}`, exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /plan\.md/ })).toHaveCount(0);
  // A wildcard fits the whole name; /…/ is a regular expression.
  await panel.getByLabel("Search files").fill("plan.*");
  await expect(panel.getByRole("button", { name: /plan\.md/ }).first()).toBeVisible();
  await expect(panel.getByRole("button", { name: `uploads/${tray}`, exact: true })).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-glob-${page.viewportSize()!.width}.png` });
  await panel.getByLabel("Search files").fill("/^plan\\.(md|txt)$/");
  await expect(panel.getByRole("button", { name: /plan\.md/ }).first()).toBeVisible();
  await expect(panel.getByRole("button", { name: `uploads/${tray}`, exact: true })).toHaveCount(0);
  await panel.getByLabel("Search files").fill("");

  // The menu on a file: Attach puts its path in the message box.
  const open = async (name: string) => {
    // Back on the Files page (a phone), the tree starts afresh with uploads folded.
    const uploads = panel.getByRole("button", { name: "uploads", exact: true });
    await expect(uploads).toBeVisible();
    if ((await uploads.getAttribute("aria-expanded")) === "false") await uploads.click();
    if (phone(page)) { await panel.getByRole("button", { name, exact: true }).click(); await page.getByRole("dialog", { name }).getByRole("button", { name: "File actions" }).click(); }
    else await panel.getByRole("button", { name, exact: true }).click({ button: "right" });
    return page.getByRole("menu", { name: "File actions" });
  };
  let menu = await open("plan.md");
  await menu.getByRole("menuitem", { name: "Attach to message" }).click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(/\/workspace\/uploads\/plan\.md/);
  // Sent, the message names the file, and Show in thread goes to it.
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("You said: /workspace/uploads/plan.md")).toBeVisible();
  // Once the turn ends, the stored message (with its number) replaces the live one.
  await expect(page.locator(".msg.user", { hasText: "/workspace/uploads/plan.md" })).toHaveAttribute("id", /^m-/);
  if (phone(page)) await page.getByRole("link", { name: "Files and images" }).click();
  menu = await open("plan.md");
  await menu.getByRole("menuitem", { name: "Show in thread" }).click();
  await expect(page.locator(".msg.user.flash")).toContainText("/workspace/uploads/plan.md");
  // The path in the agent's reply is a link that shows the file; the person's message links it too.
  await expect(page.locator(".msg.user a.fpath", { hasText: "/workspace/uploads/plan.md" })).toBeVisible();
  await page.locator(".prose a.fpath", { hasText: "/workspace/uploads/plan.md" }).first().click();
  const linked = page.getByRole("dialog", { name: "plan.md" });
  await expect(linked.locator(".viewer-head .fname")).toHaveText("uploads/plan.md");
  await expect(linked.locator(".viewer-prose")).toContainText("Water the trays.");
  // Download and Copy sit in the viewer's header as buttons, beside the library's ⋯; a text file's Copy takes its
  // text, not its path (Copy path is in the ⋯).
  await expect(linked.getByRole("button", { name: "Download", exact: true })).toBeVisible();
  await expect(linked.locator(".viewer-head").getByRole("button", { name: "Copy path", exact: true })).toHaveCount(0);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  // The header's own Copy: the thread beside the file has its messages' Copy buttons too.
  const head = linked.locator(".viewer-head");
  await head.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(head.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("# The plan\n\nWater the trays.\n");
  await linked.getByRole("button", { name: "Close", exact: true }).click();
  await expect(linked).toHaveCount(0);
  if (phone(page)) { await page.goBack(); await page.getByRole("heading", { level: 1, name: "hello files" }).waitFor(); }
  else {
    // The same link opens the file again, though the address already names it.
    await page.locator(".prose a.fpath", { hasText: "/workspace/uploads/plan.md" }).first().click();
    await expect(linked).toBeVisible();
    await linked.getByRole("button", { name: "Close", exact: true }).click();
  }
  // An image the agent writes from the thread folder shows in the message and opens large.
  await page.getByLabel("Message", { exact: true }).fill(`![the tray](${trayPath})`);
  // An image named in the draft shows above the box with its ✕, a 44 px target on a phone (docs/ux.md §6, The message box).
  const remove = page.getByRole("list", { name: "Attached images" }).getByRole("button", { name: `Remove ${tray}` });
  await expect(remove).toBeVisible();
  if (phone(page)) expect(await hitHeight(remove)).toBeGreaterThanOrEqual(44);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/attachments-${page.viewportSize()!.width}.png` });
  await page.getByRole("button", { name: "Send" }).click();
  const thumb = page.getByRole("button", { name: "the tray, open large" });
  await expect(thumb).toBeVisible();
  await thumb.click();
  await expect(page.locator("dialog.lightbox img")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog.lightbox")).toBeHidden();
  if (phone(page)) await page.getByRole("link", { name: "Files and images" }).click();
  // A new folder under uploads, renamed, then deleted with the note.
  await expect(panel.getByRole("button", { name: "uploads", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "uploads", exact: true }).click({ button: "right" });
  menu = page.getByRole("menu", { name: "File actions" });
  await menu.getByRole("menuitem", { name: "New folder…" }).click();
  await menu.getByLabel("Folder name").fill("drafts");
  await menu.getByRole("button", { name: "Add" }).click();
  await expect(panel.getByRole("button", { name: "drafts", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "drafts", exact: true }).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Rename…" }).click();
  await menu.getByLabel("New name").fill("sketches");
  // The menu's item style once made this button transparent, its white text invisible.
  const renameButton = menu.getByRole("button", { name: "Rename" });
  await expect(renameButton).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const fill = await renameButton.evaluate((b) => getComputedStyle(b).backgroundColor);
  await renameButton.hover();
  await expect(renameButton).toHaveCSS("background-color", fill);
  await menu.getByRole("button", { name: "Rename" }).click();
  await expect(panel.getByRole("button", { name: "sketches", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "sketches", exact: true }).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Delete…" }).click();
  await expect(page.getByRole("dialog")).toContainText("deleted for good");
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(panel.getByRole("button", { name: "sketches", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "plan.md", exact: true })).toBeVisible();
  // Rename and Delete at the right of a row in a writable folder: shown on hover (always on a phone), the name edited in place.
  await panel.getByRole("button", { name: "plan.md", exact: true }).hover();
  await panel.getByRole("button", { name: "Rename plan.md" }).click();
  const newName = panel.getByRole("textbox", { name: "New name" });
  await expect(newName).toHaveValue("plan.md");
  await newName.fill("notes.md");
  await newName.press("Enter");
  await expect(panel.getByRole("button", { name: "notes.md", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "notes.md", exact: true }).hover();
  await panel.getByRole("button", { name: "Delete notes.md" }).click();
  await expect(page.getByRole("dialog")).toContainText("notes.md is deleted for good");
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(panel.getByRole("button", { name: "notes.md", exact: true })).toHaveCount(0);
  // Beside the thread, the tree follows what the agent writes: a command's file shows once the call ends, with nothing reopened.
  if (!phone(page)) {
    await send(page, "run: echo made > /workspace/uploads/made.txt");
    const allow = page.getByRole("group", { name: "Allow bash?" });
    if (await allow.isVisible({ timeout: 3000 }).catch(() => false)) await allow.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(page.getByText("The command finished.")).toBeVisible();
    await expect(panel.getByRole("button", { name: "made.txt", exact: true })).toBeVisible();
  }

  const pot = (await upload("pot.png", "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNJjFAAAiOQZ3YJ5p9QAAAABJRU5ErkJggg==")).slice("/workspace/uploads/".length);
  await panel.getByRole("tab", { name: "Images" }).click();
  const grid = panel.locator(".igrid");
  await expect(grid.getByRole("button", { name: tray, exact: true })).toBeVisible();
  await expect(grid.getByRole("button", { name: pot, exact: true })).toBeVisible();
  // Click and drag with the mouse draws a box; the images it touches are the selection, and nothing opens.
  const g = (await grid.boundingBox())!, a = (await grid.getByRole("button", { name: tray, exact: true }).boundingBox())!, b = (await grid.getByRole("button", { name: pot, exact: true }).boundingBox())!;
  await page.mouse.move(g.x + 10, g.y + 4);
  await page.mouse.down();
  await page.mouse.move(g.x + 40, g.y + 40, { steps: 3 });
  await expect(grid.locator(".selbox")).toBeVisible();
  await page.mouse.move(Math.max(a.x + a.width, b.x + b.width) - 4, Math.max(a.y + a.height, b.y + b.height) - 4, { steps: 5 });
  await page.mouse.up();
  await expect(grid.locator(".selbox")).toHaveCount(0);
  const bar = panel.getByRole("toolbar", { name: "Selection" });
  await expect(bar).toContainText("2 selected");
  await expect(page.getByRole("dialog", { name: tray })).toHaveCount(0);
  // Ctrl-click still takes one out.
  await grid.getByRole("button", { name: pot, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await expect(bar).toContainText("1 selected");
  await bar.getByRole("button", { name: "Clear the selection" }).click();
  await panel.getByRole("group", { name: "Show" }).getByRole("button", { name: "Made by Lyrica" }).click();
  await expect(panel.getByText("No images yet")).toBeVisible();
  // Videos: the thread's clips, an uploaded one with no poster showing its own first frame, opening in the viewer to play.
  await page.evaluate(async (path) => {
    const ftyp = Uint8Array.from([0, 0, 0, 24, ...[..."ftypisom"].map((c) => c.charCodeAt(0)), 0, 0, 2, 0, ...[..."isomiso2"].map((c) => c.charCodeAt(0))]);
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: ftyp });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/files/upload?dir=${encodeURIComponent("/workspace/uploads")}&name=clip.mp4`);
  await panel.getByRole("tab", { name: "Videos" }).click();
  await expect(panel.getByRole("heading", { level: 1, name: "Videos" })).toBeVisible();
  await expect(panel.getByText("No videos yet")).toBeVisible();
  await panel.getByRole("group", { name: "Show" }).getByRole("button", { name: "All" }).click();
  const clip = panel.locator(".igrid").getByRole("button", { name: "clip.mp4", exact: true });
  await expect(clip.locator(".vplay")).toBeVisible();
  await expect(clip.locator("video")).toHaveCount(1);
  // A clip ffprobe can't read (this one is a bare header) shows no length.
  await expect(clip.locator(".vlen")).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-videos-${page.viewportSize()!.width}.png` });
  await clip.click();
  await expect(page.getByRole("dialog", { name: "clip.mp4" }).locator(".viewer-media video")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "clip.mp4" })).toHaveCount(0);
  await noHorizontalScroll(page);
});


test("the Files panel's Videos: each clip's tile shows its length, read with its name, and none while unknown", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello clips");
  await expect(page.getByText("You said: hello clips")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/files`;
  // The lengths as lyricad lists them (its ffprobe and cache are daemon/test/files.test.ts's).
  const clip = (name: string, seconds?: number) => ({ name, path: `/workspace/videos/${name}`, kind: "file", size: 120, modified: "2026-11-01T10:00:00.000Z", source: "made", ...seconds === undefined ? {} : { seconds } });
  await page.route(`**${base}**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(base.length);
    if (path === "") return route.fulfill({ json: { roots: [{ path: "/workspace", writable: true, kind: "thread" }], dir: "/workspace", entries: [], more: false } });
    if (path === "/images") return route.fulfill({ json: [] });
    if (path === "/videos") return route.fulfill({ json: [clip("fox.mp4", 5.04), clip("walk.mp4", 62.4), clip("long.mp4", 3725), clip("new.mp4")] });
    return route.fulfill({ status: 404, json: { error: "not here" } });
  });
  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("tab", { name: "Videos" }).click();
  const grid = panel.locator(".igrid");
  await expect(grid.getByRole("button", { name: "fox.mp4, 0:05", exact: true }).locator(".vlen")).toHaveText("0:05");
  await expect(grid.getByRole("button", { name: "walk.mp4, 1:02", exact: true }).locator(".vlen")).toHaveText("1:02");
  await expect(grid.getByRole("button", { name: "long.mp4, 1:02:05", exact: true }).locator(".vlen")).toHaveText("1:02:05");
  await expect(grid.getByRole("button", { name: "new.mp4", exact: true }).locator(".vlen")).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-video-length-${page.viewportSize()!.width}.png` });
});


test("the Files panel's Images: Sort orders the grid by date or name, and Auto-name suggests names in a drawer that renames on Rename, keeping chosen names unless asked", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello images");
  await expect(page.getByText("You said: hello images")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/files`;
  // The thread's folder as lyricad lists it (the sandbox's part is the Files panel test's): two images whose names
  // sort the other way from their dates, and a rename that moves one. Auto-name's vision call is lyricad's
  // (daemon/test/auto-name.test.ts); here its answers are given, one image per ask.
  const at = (name: string, modified: string) => ({ name, path: `/workspace/uploads/${name}`, kind: "file", size: 120, modified, source: "uploaded" });
  // beach-trip.png's name looks chosen by a person: lyricad keeps it (`kept`) unless the drawer asks for every name.
  let images = [at("zebra.png", "2026-11-01T10:00:00.000Z"), at("apple.png", "2026-11-02T10:00:00.000Z"), at("beach-trip.png", "2026-11-03T10:00:00.000Z")];
  const renames: { from: string; to: string }[] = [], asked: string[] = [];
  await page.route(`**${base}**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(base.length);
    if (path === "") return route.fulfill({ json: { roots: [{ path: "/workspace", writable: true, kind: "thread" }], dir: url.searchParams.get("dir") ?? "/workspace", entries: [], more: false } });
    if (path === "/images") return route.fulfill({ json: images });
    if (path === "/videos") return route.fulfill({ json: [] });
    if (path === "/rename") {
      const m = route.request().postDataJSON() as { from: string; to: string };
      renames.push(m);
      images = images.map((i) => (i.path === m.from ? { ...i, path: m.to, name: m.to.slice(m.to.lastIndexOf("/") + 1) } : i));
      return route.fulfill({ json: { ok: true } });
    }
    if (path === "/auto-name") {
      const { paths: [p], all } = route.request().postDataJSON() as { paths: string[]; all?: boolean };
      asked.push(`${p}${all ? " all" : ""}`);
      return route.fulfill({ json: [p!.endsWith("zebra.png") ? { path: p, name: "striped-horse.png" }
        : p!.endsWith("beach-trip.png") ? (all ? { path: p, name: "beach-at-dusk.png" } : { path: p, name: "beach-trip.png", kept: true })
        : { path: p, error: "No model can look at images." }] });
    }
    return route.fulfill({ status: 404, json: { error: "not here" } });
  });
  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("tab", { name: "Images" }).click();
  const grid = panel.locator(".igrid");
  const names = () => grid.locator("button[data-path] .meta").allTextContents();
  const sort = panel.getByRole("combobox", { name: "Sort" });
  await expect(sort).toHaveValue("newest");
  await expect.poll(names).toEqual(["beach-trip.png", "apple.png", "zebra.png"]);
  // Every tile fills its column, however short its name.
  expect(new Set(await grid.locator("button[data-path] img").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)))).size).toBe(1);
  await sort.selectOption("oldest");
  await expect.poll(names).toEqual(["zebra.png", "apple.png", "beach-trip.png"]);
  await sort.selectOption("name");
  await expect.poll(names).toEqual(["apple.png", "beach-trip.png", "zebra.png"]);
  await sort.selectOption("oldest");
  // Kept in this browser: the grid opens again in the same order.
  await page.reload();
  await panel.getByRole("tab", { name: "Images" }).click();
  await expect(panel.getByRole("combobox", { name: "Sort" })).toHaveValue("oldest");
  await expect.poll(names).toEqual(["zebra.png", "apple.png", "beach-trip.png"]);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/images-sort-${page.viewportSize()!.width}.png` });

  await grid.getByRole("button", { name: "zebra.png", exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await grid.getByRole("button", { name: "apple.png", exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await grid.getByRole("button", { name: "beach-trip.png", exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await panel.getByRole("toolbar", { name: "Selection" }).getByRole("button", { name: "Actions for the selection" }).click();
  await page.getByRole("menu", { name: "File actions" }).getByRole("menuitem", { name: "Auto-name 3…" }).click();
  const drawer = page.getByRole("complementary", { name: "Auto-name" });
  const field = drawer.getByRole("textbox", { name: "New name for zebra.png" });
  await expect(field).toHaveValue("striped-horse.png");
  await expect(drawer.getByText("No model can look at images.")).toBeVisible();
  // A chosen name is kept, and Overwrite existing names starts unticked.
  const chosen = drawer.getByRole("checkbox", { name: "Overwrite existing names" });
  await expect(chosen).not.toBeChecked();
  await expect(drawer.getByText("Kept", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("status")).toContainText("1 to rename, 1 kept");
  expect(asked.sort()).toEqual(["/workspace/uploads/apple.png", "/workspace/uploads/beach-trip.png", "/workspace/uploads/zebra.png"]);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/auto-name-${page.viewportSize()!.width}.png` });
  // Ticked, the chosen name is asked for too; unticked again, it is kept as it was.
  await chosen.check();
  await expect(drawer.getByRole("textbox", { name: "New name for beach-trip.png" })).toHaveValue("beach-at-dusk.png");
  await expect(drawer.getByRole("status")).toContainText("2 to rename");
  expect(asked).toContain("/workspace/uploads/beach-trip.png all");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/auto-name-chosen-${page.viewportSize()!.width}.png` });
  await chosen.uncheck();
  await expect(drawer.getByText("Kept", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("status")).toContainText("1 to rename, 1 kept");
  // The name is the user's to change; nothing is renamed before Rename.
  await field.fill("zebra-photo.png");
  expect(renames).toEqual([]);
  await drawer.getByRole("button", { name: "Rename 1" }).click();
  await expect(drawer).toHaveCount(0);
  expect(renames).toEqual([{ from: "/workspace/uploads/zebra.png", to: "/workspace/uploads/zebra-photo.png" }]);
  // A rename keeps the file's date, so it keeps its place under Oldest.
  await expect.poll(names).toEqual(["zebra-photo.png", "apple.png", "beach-trip.png"]);
  await noHorizontalScroll(page);
});


test("Auto-name names a batch of 17 even when the page around its drawer renders again while the names are coming", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello batch");
  await expect(page.getByText("You said: hello batch")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/files`;
  const images = Array.from({ length: 17 }, (_, i) => ({ name: `IMG_${1000 + i}.png`, path: `/workspace/uploads/IMG_${1000 + i}.png`, kind: "file", size: 120, modified: `2026-11-01T10:${String(i).padStart(2, "0")}:00.000Z`, source: "uploaded" }));
  // The answers wait until the page has rendered again under the drawer, as a reload on window focus does.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let imageLists = 0;
  await page.route(`**${base}**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(base.length);
    if (path === "") return route.fulfill({ json: { roots: [{ path: "/workspace", writable: true, kind: "thread" }], dir: url.searchParams.get("dir") ?? "/workspace", entries: [], more: false } });
    if (path === "/images") { imageLists++; return route.fulfill({ json: images }); }
    if (path === "/videos") return route.fulfill({ json: [] });
    if (path === "/auto-name") {
      const { paths: [p] } = route.request().postDataJSON() as { paths: string[] };
      await gate;
      return route.fulfill({ json: [{ path: p, name: `named-${p!.slice(p!.lastIndexOf("_") + 1)}` }] });
    }
    return route.fulfill({ status: 404, json: { error: "not here" } });
  });
  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("tab", { name: "Images" }).click();
  const grid = panel.locator(".igrid");
  for (const i of images) await grid.getByRole("button", { name: i.name, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await panel.getByRole("toolbar", { name: "Selection" }).getByRole("button", { name: "Actions for the selection" }).click();
  await page.getByRole("menu", { name: "File actions" }).getByRole("menuitem", { name: "Auto-name 17…" }).click();
  const drawer = page.getByRole("complementary", { name: "Auto-name" });
  await expect(drawer.getByText("Looking…")).toHaveCount(17);
  const before = imageLists;
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await expect.poll(() => imageLists).toBeGreaterThan(before);
  release();
  await expect(drawer.getByText("Looking…")).toHaveCount(0);
  await expect(drawer.getByRole("textbox", { name: "New name for IMG_1016.png" })).toHaveValue("named-1016.png");
  await expect(drawer.getByRole("button", { name: "Rename 17" })).toBeEnabled();
});


test("the Files panel's keys: Ctrl+C and Ctrl+V copy the selection into the folder, a pasted screenshot uploads, and Delete asks first; on a phone the menu's Copy and Paste", async ({ page, baseURL, context }) => {
  needsSandbox();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello keys");
  await expect(page.getByText("You said: hello keys")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  // A red 2×2 PNG the browser can put on the system clipboard.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
  const trayPath = await page.evaluate(async ([path, b64]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return ((await r.json()) as { path: string }).path;
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=tray.png`, png] as const);
  const tray = trayPath.slice("/workspace/uploads/".length);
  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("tab", { name: "Images" }).click();
  const grid = panel.locator(".igrid");
  const tiles = grid.locator("button[data-path]");
  await expect(tiles).toHaveCount(1);
  if (phone(page)) {
    // No keyboard: Copy in a file's menu, Paste in a folder's.
    await grid.getByRole("button", { name: tray, exact: true }).click({ button: "right" });
    const menu = page.getByRole("menu", { name: "File actions" });
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-keys-copy-${page.viewportSize()!.width}.png` });
    await menu.locator("[data-key='C']").click();
    await panel.getByRole("tab", { name: "Files" }).click();
    await panel.getByRole("button", { name: "Thread folder", exact: true }).click({ button: "right" });
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-keys-paste-${page.viewportSize()!.width}.png` });
    await expect(menu.locator("[data-key='V']")).toHaveText(/^Paste/);
    await menu.locator("[data-key='V']").click();
    await expect(panel.locator(`button[data-path="/workspace/${tray}"]`)).toBeVisible();
    return;
  }
  // Ctrl+C copies the selection; Ctrl+V on Images pastes a copy beside its original, under a free name, and selects it.
  await grid.getByRole("button", { name: tray, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  const bar = panel.getByRole("toolbar", { name: "Selection" });
  await expect(bar).toContainText("1 selected");
  await page.keyboard.press("ControlOrMeta+c");
  await expect(bar).toContainText("Copied");
  // One image goes on the system clipboard as the image, with its path as text.
  await expect.poll(() => page.evaluate(async () => { const [item] = await navigator.clipboard.read(); return item?.types.slice().sort(); })).toEqual(["image/png", "text/plain"]);
  await page.keyboard.press("ControlOrMeta+v");
  await expect(tiles).toHaveCount(2);
  const copy = tiles.and(page.locator("[aria-pressed='true']"));
  await expect(copy).toHaveAttribute("data-path", `/workspace/uploads/${tray.replace(".png", "-2.png")}`);
  await expect(copy).toHaveAccessibleName(tray.replace(".png", "-2.png"));
  await expect.poll(() => copy.locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0)).toBe(true);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-keys-pasted-${page.viewportSize()!.width}.png` });
  // Delete asks first, then deletes the selection.
  await page.keyboard.press("Delete");
  const confirm = page.getByRole("dialog", { name: `Delete uploads/${tray.replace(".png", "-2.png")}?` });
  await expect(confirm).toContainText("is deleted for good");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-keys-delete-${page.viewportSize()!.width}.png` });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(tiles).toHaveCount(1);
  await expect(grid.getByRole("button", { name: tray, exact: true })).toBeVisible();
  // A screenshot pasted from outside Lyrica uploads, as a drop does.
  await grid.getByRole("button", { name: tray, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await page.evaluate((b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "image.png", { type: "image/png" }));
    document.querySelector(".igrid button")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  }, png);
  await expect(grid.getByRole("button", { name: "image.png", exact: true })).toBeVisible();
  // In the search box the keys are the text's: Backspace deletes a letter, not a file.
  await panel.getByRole("tab", { name: "Files" }).click();
  // The paste opened uploads/ in the tree, where the copy went.
  await expect(panel.getByRole("button", { name: "uploads", exact: true })).toHaveAttribute("aria-expanded", "true");
  await panel.getByRole("button", { name: tray, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await panel.getByRole("searchbox", { name: "Search files" }).fill("tr");
  await page.keyboard.press("Backspace");
  await expect(panel.getByRole("searchbox", { name: "Search files" })).toHaveValue("t");
  await expect(page.getByRole("dialog", { name: /^Delete / })).toHaveCount(0);
  await panel.getByRole("searchbox", { name: "Search files" }).fill("");
  // Across threads: a local-only thread's file pastes only into another local-only thread.
  const settings = (id: string) => `/api/u/${userId}/threads/general/${encodeURIComponent(id)}/settings`;
  const localOnly = (id: string) => page.evaluate(async (path) => { const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ localOnly: true }) }); if (!r.ok) throw new Error(`${path}: ${r.status}`); }, settings(id));
  await localOnly(threadId);
  await panel.getByRole("button", { name: tray, exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await expect(bar).toContainText("1 selected");
  await page.keyboard.press("ControlOrMeta+c");
  await expect(bar).toContainText("Copied");
  await newThread(page, "General");
  await send(page, "hello other");
  await expect(page.getByText("You said: hello other")).toBeVisible();
  const other = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  await page.getByRole("link", { name: "Files and images" }).click();
  await expect(panel.getByRole("button", { name: "Thread folder", exact: true })).toBeVisible();
  await panel.getByRole("tab", { name: "Files" }).click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(panel.getByRole("alert")).toHaveText("Files from a local-only thread can't be pasted into one that uses cloud models.");
  await localOnly(other);
  await panel.getByRole("tab", { name: "Files" }).click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(panel.locator(`button[data-path="/workspace/${tray}"]`)).toBeVisible();
});


test("the Files panel's Expand opens it large in a dialog over the conversation, its tabs working there; Close, Escape or the scrim puts it back in the panel", async ({ page, baseURL }) => {
  test.skip(phone(page), "the panel shows from 1180 px up; below it Files is the page");
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello dialog");
  await expect(page.getByText("You said: hello dialog")).toBeVisible();
  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = page.getByRole("complementary");
  await expect(panel.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
  // Expand in place of Open as a page; the address and the conversation stay.
  await expect(panel.getByRole("link", { name: "Open as a page" })).toHaveCount(0);
  await panel.getByRole("tab", { name: "Images" }).click();
  const before = location_of(page);
  await panel.getByRole("button", { name: "Expand" }).click();
  const big = page.getByRole("dialog", { name: /: files$/ });
  await expect(big).toBeVisible();
  expect(location_of(page)).toBe(before);
  await expect(page.locator(".app > main.main .msg.user", { hasText: "hello dialog" })).toBeAttached();
  // It opens on the tab the panel showed, and its tabs switch there.
  await expect(big.getByRole("heading", { level: 1, name: "Images" })).toBeVisible();
  await expect(big.getByRole("tab", { name: "Images" })).toHaveAttribute("aria-selected", "true");
  await big.getByRole("tab", { name: "Videos" }).click();
  await expect(big.getByRole("heading", { level: 1, name: "Videos" })).toBeVisible();
  await big.getByRole("tab", { name: "Files" }).click();
  await expect(big.getByLabel("Search files")).toBeVisible();
  // The dialog is nearly the window's size.
  const box = (await big.boundingBox())!;
  expect(box.width).toBeGreaterThan(page.viewportSize()!.width - 40);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/files-dialog-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(big).toHaveCount(0);
  // Back in the panel, on the tab the dialog showed.
  await expect(panel.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
  await panel.getByRole("button", { name: "Expand" }).click();
  await expect(big).toBeVisible();
  await big.getByRole("button", { name: "Close", exact: true }).click();
  await expect(big).toHaveCount(0);
  // A click on the scrim, outside the dialog, closes it too.
  await panel.getByRole("button", { name: "Expand" }).click();
  await expect(big).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(big).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Expand" })).toBeVisible();
  await noHorizontalScroll(page);
});


test("the file viewer: an image steps to the previous or next image of its list with the buttons and Left and Right", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello images");
  await expect(page.getByText("You said: hello images")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const upload = (name: string, b64: string) => page.evaluate(async ([path, b64]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return ((await r.json()) as { path: string }).path;
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=${encodeURIComponent(name)}`, b64] as const);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNJjFAAAiOQZ3YJ5p9QAAAABJRU5ErkJggg==";
  // Two images and a note in one folder: the note is skipped.
  const names = [await upload("a.png", png), await upload("b.png", png)].map((p) => p.slice("/workspace/uploads/".length)).sort();
  await upload("plan.md", Buffer.from("# The plan\n").toString("base64"));

  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("button", { name: "uploads", exact: true }).click();
  await panel.getByRole("button", { name: names[0], exact: true }).click();
  let viewer = page.getByRole("dialog", { name: names[0] });
  // The place stays beside the kind once the image's own pixels are read too.
  await expect(viewer.locator(".viewer-facts")).toContainText("Image 1 of 2 · 2×2 PNG");
  await expect(viewer.getByRole("button", { name: "Previous image" })).toBeDisabled();
  if (phone(page)) expect(await hitHeight(viewer.getByRole("button", { name: "Next image" }))).toBeGreaterThanOrEqual(44);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-steps-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("ArrowRight");
  viewer = page.getByRole("dialog", { name: names[1] });
  await expect(viewer.locator(".viewer-facts")).toContainText("Image 2 of 2");
  await expect(viewer.getByRole("button", { name: "Next image" })).toBeDisabled();
  await viewer.getByRole("button", { name: "Previous image" }).click();
  await expect(page.getByRole("dialog", { name: names[0] })).toBeVisible();
  // The clicked button keeps the focus, so the keys go on working.
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: names[1] })).toBeVisible();
  // With nothing in the viewer focused (Safari doesn't focus a clicked button), the keys still step.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("dialog", { name: names[0] })).toBeVisible();
  await page.keyboard.press("Escape");

  // A Markdown file has no steps.
  if (!phone(page)) await panel.getByRole("button", { name: "Expand" }).click();
  const files = phone(page) ? panel : page.getByRole("dialog", { name: /: files$/ });
  await files.getByRole("button", { name: "plan.md", exact: true }).click();
  const note = page.getByRole("dialog", { name: "plan.md" });
  await expect(note.getByRole("button", { name: "Next image" })).toHaveCount(0);
  if (phone(page)) return page.keyboard.press("Escape");
  // Escape closes the drawer in the thread beside, then the file, then the expanded Files, one at a time; a file
  // picker's own cancel closes none of them.
  await note.locator("input[type=file]").first().dispatchEvent("cancel", { bubbles: true });
  await note.getByRole("button", { name: "Thread settings" }).click();
  const drawer = page.getByRole("complementary", { name: "Thread settings" });
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(note).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await expect(files).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(files).toHaveCount(0);
});


test("the file viewer: a large image shows fitted to the window, and Actual size or a click shows its own pixels", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello large");
  await expect(page.getByText("You said: hello large")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  // A 3000×2000 photo-sized PNG drawn in the page, and a 2×2 one that fits anywhere.
  const upload = (name: string, w: number, h: number) => page.evaluate(async ([path, w, h]) => {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d")!, grad = g.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, "#3a6ea5"); grad.addColorStop(1, "#e0a458");
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
    const blob = await new Promise<Blob>((done) => c.toBlob((b) => done(b!), "image/png"));
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: blob });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return ((await r.json()) as { path: string }).path.slice("/workspace/uploads/".length);
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=${encodeURIComponent(name)}`, w, h] as const);
  const big = await upload("big.png", 3000, 2000);
  const small = await upload("small.png", 2, 2);

  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("button", { name: "uploads", exact: true }).click();
  await panel.getByRole("button", { name: big, exact: true }).click();
  const viewer = page.getByRole("dialog", { name: big });
  await expect(viewer.locator(".viewer-facts")).toContainText("3000×2000 PNG");
  const img = viewer.locator(".viewer-media img");
  const box = viewer.locator(".viewer-media");
  // Fitted: the whole picture inside the room it has, its shape kept, nothing to scroll.
  const fitted = async () => {
    const m = await box.evaluate((el) => ({ w: el.clientWidth, h: el.clientHeight, sw: el.scrollWidth, sh: el.scrollHeight }));
    const i = await img.boundingBox();
    expect(i!.width).toBeLessThanOrEqual(m.w);
    expect(i!.height).toBeLessThanOrEqual(m.h);
    expect(Math.abs(i!.width / i!.height - 1.5)).toBeLessThan(0.02);
    expect(m.sw).toBeLessThanOrEqual(m.w);
    expect(m.sh).toBeLessThanOrEqual(m.h);
  };
  await fitted();
  const actual = viewer.getByRole("button", { name: "Actual size" });
  await expect(actual).toHaveAttribute("aria-pressed", "false");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-fit-${page.viewportSize()!.width}.png` });
  // Actual size: its own pixels, the middle in view, scrolling both ways.
  await actual.click();
  await expect(actual).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.clientWidth)).toBe(3000);
  const scroll = await box.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop, sw: el.scrollWidth, cw: el.clientWidth }));
  expect(scroll.sw).toBeGreaterThan(scroll.cw);
  expect(scroll.x).toBeGreaterThan(0);
  expect(scroll.y).toBeGreaterThan(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-actual-${page.viewportSize()!.width}.png` });
  // A click on the picture goes back to fitted, and another shows its own pixels again.
  await img.click();
  await expect(actual).toHaveAttribute("aria-pressed", "false");
  await fitted();
  await img.click();
  await expect(actual).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  // A picture that fits already has nothing to switch.
  await panel.getByRole("button", { name: small, exact: true }).click();
  const smallViewer = page.getByRole("dialog", { name: small });
  await expect(smallViewer.locator(".viewer-facts")).toContainText("2×2 PNG");
  await expect(smallViewer.getByRole("button", { name: "Actual size" })).toHaveCount(0);
  await noHorizontalScroll(page);
});


test("the file viewer: a picture or clip says its resolution, format and length in the facts line, and nothing while unknown", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello facts");
  await expect(page.getByText("You said: hello facts")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const upload = (name: string, b64: string) => page.evaluate(async ([path, b64]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return ((await r.json()) as { path: string }).path;
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=${encodeURIComponent(name)}`, b64] as const);
  // A 320×200 PNG and a 64×48, 2 s WebM: what the viewer says must be what the files themselves are.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAUAAAADIAQMAAACjyqroAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAADUExURTpupdNETNIAAAAHdElNRQfqCxMPKBV1q1ZYAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTE5VDE1OjQwOjIxKzAwOjAwQp5v3wAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0xOVQxNTo0MDoyMSswMDowMPDD12MAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMTlUMTU6NDA6MjErMDA6MDBk1va8AAAAHklEQVRo3u3BAQ0AAADCoPdPbQ8HFAAAAAAAAADwYiAIAAFkack9AAAAAElFTkSuQmCC";
  const webm = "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";
  // An uploaded image is renamed (a random name, its extension kept), so the viewer opens under its saved name.
  const image = (await upload("wide.png", png)).slice("/workspace/uploads/".length);
  await upload("fox.webm", webm);
  await upload("note.txt", Buffer.from("hello\n").toString("base64"));

  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("button", { name: "uploads", exact: true }).click();
  const viewer = (name: string) => page.getByRole("dialog", { name });

  // The picture: its own pixels and its format, before size and time.
  await panel.getByRole("button", { name: image, exact: true }).click();
  const imageFacts = viewer(image).locator(".viewer-facts");
  await expect(imageFacts).toContainText("320×200 PNG");
  await expect(imageFacts).not.toContainText("0×0");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-facts-image-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");

  // The clip: pixels, format and its length, as the Videos tab's tiles show it.
  await panel.getByRole("button", { name: "fox.webm", exact: true }).click();
  const videoFacts = viewer("fox.webm").locator(".viewer-facts");
  await expect(videoFacts).toContainText("64×48 WebM");
  await expect(videoFacts).toContainText("0:02");
  await expect(videoFacts).not.toContainText("0×0");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-facts-video-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");

  // A text file keeps its facts line as it was: nothing to read from it.
  await panel.getByRole("button", { name: "note.txt", exact: true }).click();
  await expect(viewer("note.txt").locator(".viewer-facts")).toContainText("Text ·");
  await expect(viewer("note.txt").locator(".viewer-facts")).not.toContainText("×");
});


test("the file viewer: an HTML page runs in a sandbox that can't reach Lyrica, its console beneath, the thread beside", async ({ page, baseURL }) => {
  needsSandbox();
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "make a page");
  await expect(page.getByText("You said: make a page")).toBeVisible();
  const threadId = decodeURIComponent(location_of(page).split("/t/general/")[1]!.split("/")[0]!);
  const html = `<!doctype html><html><body><h1>Garden</h1><script>
console.warn("old three.js");
let reached; try { reached = parent.document.title; } catch { reached = "blocked"; }
console.log("parent: " + reached);
let cookie; try { cookie = document.cookie; } catch { cookie = "blocked"; }
console.log("cookie: " + cookie);
fetch("/api/u/${userId}/me").then((r) => console.log("api: " + r.status), () => console.log("api: refused"));
</script></body></html>`;
  await page.evaluate(async ([path, body]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=garden.html`, html] as const);
  const pdf = minimalPdf();
  await page.evaluate(async ([path, body]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
  }, [`/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/uploads?name=paper.pdf`, pdf] as const);

  await page.getByRole("link", { name: "Files and images" }).click();
  const panel = phone(page) ? page.locator(".files-page") : page.getByRole("complementary");
  await panel.getByRole("button", { name: "uploads", exact: true }).click();
  await panel.getByRole("button", { name: "garden.html", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: "garden.html" });
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "Garden" })).toBeVisible();
  const lines = viewer.getByRole("region", { name: "Console" }).locator("li");
  await expect(lines).toHaveText(["old three.js", "parent: blocked", "cookie: blocked", "api: refused"], { timeout: 15_000 });
  await expect(lines.first()).toHaveClass(/c-warn/);
  if (!phone(page)) {
    // Beside the file the thread has no Close panel of its own (the Thread toggle hides it): the viewer's Close ends its header, at the far right.
    const beside = viewer.getByRole("region", { name: "make a page" });
    await expect(beside.getByText("You said: make a page")).toBeVisible();
    await expect(beside.getByRole("button", { name: "Close panel" })).toHaveCount(0);
    await expect(beside.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(viewer.locator(".viewer-head").getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
    await viewer.getByRole("button", { name: "Thread", exact: true }).click();
    await expect(viewer.locator(".viewer-head").getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await viewer.getByRole("button", { name: "Thread", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Thread", exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-html-${page.viewportSize()!.width}.png` });
  // Source shows the page as text; Preview runs it again.
  await viewer.getByRole("button", { name: "Source" }).click();
  await expect(viewer.locator(".viewer-text")).toContainText("<h1>Garden</h1>");
  await viewer.getByRole("button", { name: "Preview" }).click();
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "Garden" })).toBeVisible();
  await noHorizontalScroll(page);
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(viewer).toHaveCount(0);

  // A real PDF loads in the frame as one (the headless browser here has no PDF viewer to show it with).
  const pdfAnswer = page.waitForResponse((r) => r.url().includes("/files/view?path=") && r.url().includes("paper.pdf"));
  await panel.getByRole("button", { name: "paper.pdf", exact: true }).click();
  const pdfViewer = page.getByRole("dialog", { name: "paper.pdf" });
  await expect(pdfViewer.locator(".viewer-facts")).toContainText("PDF");
  const answered = await pdfAnswer;
  expect(answered.status()).toBe(200);
  expect(answered.headers()["content-type"]).toBe("application/pdf");
  await page.keyboard.press("Escape");
  await expect(pdfViewer).toHaveCount(0);

  // With the thread's internet off the page runs nothing, and the viewer says so.
  await page.evaluate(async (path) => {
    const r = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ internet: false }) });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/settings`);
  await panel.getByRole("button", { name: "garden.html", exact: true }).click();
  await expect(viewer.getByText("Scripts don't run here: this thread's internet is off.")).toBeVisible();
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "Garden" })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(viewer.getByRole("region", { name: "Console" })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

/** A one-page PDF with a valid cross-reference table. */

function minimalPdf(): string {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return out + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}


test("the Export dialog shows how far its count is, and Export waits for it", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Beans go in the north bed");
  await expect(page.getByText("You said: Beans go in the north bed")).toBeVisible();
  // Hold the count part way, as a large project's is.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/export$/, async (route) => { await held; await route.continue(); });
  await page.route(/\/export\/counting$/, (route) => route.fulfill({ json: { done: 3, of: 14 } }));
  await page.getByRole("button", { name: "Thread actions" }).click();
  await page.getByRole("menuitem", { name: "Export" }).click();
  await page.getByRole("menuitem", { name: "Lyrica file…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("3 of 14 threads")).toBeVisible();
  await expect(dialog.getByRole("progressbar", { name: "Counting" })).toHaveAttribute("aria-valuenow", "21");
  await expect(dialog.getByRole("button", { name: "Export" })).toBeDisabled();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/export-counting-${page.viewportSize()!.width}.png` });
  release();
  await expect(dialog.getByRole("button", { name: "Export" })).toBeEnabled();
  await expect(dialog.getByRole("progressbar")).toHaveCount(0);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/export-counted-${page.viewportSize()!.width}.png` });
});


test("a thread exports as Markdown and as a Lyrica file, and the file imports as a second copy", async ({ page, baseURL }) => {
  needsSandbox();
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Tomatoes go in the south bed");
  await expect(page.getByText("You said: Tomatoes go in the south bed")).toBeVisible();
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}.png` }); };
  const text = async (d: Download) => { const chunks: Buffer[] = []; for await (const c of await d.createReadStream()) chunks.push(c as Buffer); return Buffer.concat(chunks); };
  const exportMenu = async () => {
    await page.getByRole("button", { name: "Thread actions" }).click();
    await page.getByRole("menuitem", { name: "Export" }).click();
  };

  // Its title is written after the reply: wait for it, so the file carries it.
  const rows = page.locator(".threads a", { hasText: "Tomatoes go in the south bed" });
  await expect(rows).toHaveCount(1);

  // Markdown saves at once: the conversation alone.
  await exportMenu();
  await shot("export-menu");
  const [md] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Markdown" }).click()]);
  expect(md.suggestedFilename()).toMatch(/\.md$/);
  expect((await text(md)).toString("utf8")).toContain("Tomatoes go in the south bed");

  // From the keyboard on a desktop, X opens Export and moves into it, so M is Markdown there, not Move to group.
  if (!phone(page)) {
    await page.getByRole("button", { name: "Thread actions" }).click();
    await page.keyboard.press("x");
    await expect(page.locator(".ctx-menu.flyout").getByRole("menuitem", { name: "Markdown" })).toBeFocused();
    const [again] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("m")]);
    expect(again.suggestedFilename()).toMatch(/\.md$/);
  }

  // The Lyrica file asks what goes in it first, and says it is plaintext.
  await exportMenu();
  await page.getByRole("menuitem", { name: "Lyrica file…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Exported conversations are plaintext.")).toBeVisible();
  const memories = dialog.getByRole("checkbox", { name: /^Memories/ });
  await expect(memories).toBeChecked();
  // Its count: the lines written from the thread, in mono.
  await expect(dialog.locator("label.check", { hasText: "Memories" }).locator(".num")).toHaveText(/^\d+ lines?$/);
  await expect(dialog.getByRole("checkbox", { name: /^Files/ })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "Child threads" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Export" })).toBeEnabled();
  await shot("export-dialog");
  const [file] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: "Export" }).click()]);
  expect(file.suggestedFilename()).toMatch(/\.lyrica$/);
  const bytes = await text(file);
  await expect(dialog).toHaveCount(0);

  // Import… is in the thread list's own menu; the dialog says what the file holds and that it is already here.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const choose = async () => {
    await page.locator(".threads").evaluate((el) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.bottom - 6 }));
    });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menu", { name: "Thread list menu" }).getByRole("menuitem", { name: "Import…" }).click()]);
    return chooser;
  };
  await (await choose()).setFiles({ name: file.suggestedFilename(), mimeType: "application/gzip", buffer: bytes });
  await expect(dialog.getByRole("heading", { name: /^Import .*Tomatoes go in the south bed\?$/ })).toBeVisible();
  await expect(dialog.locator(".import-facts")).toContainText(/^Thread · 2 messages · /);
  await expect(dialog.getByLabel("Pool")).toHaveValue("general");
  await expect(dialog.getByText("Already here. Importing adds a second copy.")).toBeVisible();
  await shot("import-dialog");
  await dialog.getByRole("button", { name: "Import" }).click();
  await expect(page.getByText("Imported", { exact: true })).toBeVisible();
  await expect(page.getByText("You said: Tomatoes go in the south bed")).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(rows).toHaveCount(2);

  // A file that isn't one is refused in a sentence, before anything is sent.
  await (await choose()).setFiles({ name: "notes.lyrica", mimeType: "application/gzip", buffer: Buffer.from("not a file") });
  await expect(dialog.getByRole("heading", { name: "notes.lyrica" })).toBeVisible();
  await expect(dialog.getByText("Not a Lyrica file.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Import" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();

  // A memory export opened here is read as one: the Memory page's own Import dialog.
  const memoryLines = [
    { t: "lyrica", format: 2, kind: "memory", pool: "general", root: "", whole: true, localOnly: false, exportedAt: "2026-12-15T10:00:00.000Z", user: "someone", version: "0", threads: 0, messages: 0, memories: 1, pages: 1, artifacts: 0, bytes: 0 },
    { t: "memories", count: 1, markdown: '---\nlyrica: memory 2\nkind: page\npool: general\nid: p:seed-tins\ntitle: "Seed tins"\n---\n\n- Seeds keep in tins.\n' },
  ].map((l) => `${JSON.stringify(l)}\n`).join("");
  const memoryFile = gzipSync(`${memoryLines}${JSON.stringify({ t: "end", lines: 2, sha256: createHash("sha256").update(memoryLines).digest("hex") })}\n`);
  await (await choose()).setFiles({ name: "General memory.lyrica", mimeType: "application/gzip", buffer: memoryFile });
  await expect(dialog.getByRole("heading", { name: "Import General memory?" })).toBeVisible();
  await expect(dialog.locator(".dfacts")).toHaveText("Memory · 1 page · 1 line · exported 15 Dec 2026");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  if (phone(page)) await page.getByRole("button", { name: "Hide threads" }).click();

  // A private thread asks before its Markdown is saved.
  await newThread(page, "Private");
  await send(page, "A quiet week");
  await expect(page.getByText("You said: A quiet week")).toBeVisible();
  await exportMenu();
  await page.getByRole("menuitem", { name: "Markdown" }).click();
  await expect(dialog.getByText("Exported conversations are plaintext.")).toBeVisible();
  const [mine] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: "Export" }).click()]);
  expect((await text(mine)).toString("utf8")).toContain("A quiet week");
});
