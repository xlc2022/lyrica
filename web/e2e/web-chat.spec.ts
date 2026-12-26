// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// Chats: a thread's replies and their counts, routines, the sidebar, skills, images and clips, dictation and Read aloud.
// Tests run in order on this file's own lyricad per size. web-messages.spec.ts has a message's menu and actions,
// tool-call runs, child threads, models and modes; web-workspace.spec.ts has the rest of a chat's UI.
import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, threadIdOf, noHorizontalScroll } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

test("unlock, log in, start a thread, and see a streamed reply that survives a reload", async ({ page, baseURL }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Unlock Lyrica" })).toBeVisible();
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Hello there");
  await expect(page.locator(".msg.user").getByText("Hello there")).toBeVisible();
  await expect(page.getByText("You said: Hello there")).toBeVisible();
  await expect(page.getByText("in a few pieces.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("in a few pieces.")).toBeVisible();
  await expect(page.locator(".msg.user").getByText("Hello there")).toBeVisible();
  await noHorizontalScroll(page);
});

test("the request's counts take the dots' place while the prompt is read and the agent thinks, and leave with the reply's words", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // SHOTS=<dir> keeps a picture of each line, for a pull request.
  const shot = async (name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${phone(page) ? 390 : 1280}.png` }); };
  const line = page.locator(".call-stats");
  await send(page, "prefill slowly: hello");
  await expect(line).toHaveText(/^Reading [\d,]+ of 2,212 new · [\d,.]+ tok\/s$/);
  await expect(line).toHaveAttribute("title", /48\.2k prompt tokens, 46\.0k from cache/);
  await shot("call-stats-reading");
  await expect(line).toHaveText(/^Thinking · \d+ tokens · 38\.4 tok\/s$/);
  await shot("call-stats-thinking");
  await expect(page.getByText("You said: prefill slowly")).toBeVisible();
  await expect(line).toHaveCount(0);
  // A server that says nothing: the prompt's estimate with a clock, then the output Lyrica counts.
  await send(page, "wait slowly: hello");
  await expect(line).toHaveText(/^Prompt [\d,.k]+ · \d+ s$/);
  await shot("call-stats-prompt");
  await expect(line).toHaveText(/^Thinking · ≈\d+ tokens$/);
  await shot("call-stats-counted");
  await expect(page.getByText("You said: wait slowly")).toBeVisible();
  await expect(line).toHaveCount(0);
  await noHorizontalScroll(page);
});

test("a tool call's arguments fill in as the agent writes them, before it runs", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "write slowly: notes.md");
  const marker = page.locator(".marker[data-type=tool]").filter({ hasText: "write" });
  // The path shows in the summary as soon as it is written, while the call is still being written.
  await expect(marker.getByRole("button", { name: "write notes.md running" })).toBeVisible();
  await marker.getByRole("button").click();
  // The file's text shows as the file, here Markdown rendered, not as one escaped string.
  await expect(marker.locator(".marker-body .read-text")).toContainText("Line 1 of the notes.");
  await expect(marker.locator(".marker-body .read-text")).not.toContainText("Line 12 of the notes.");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/tool-args-${phone(page) ? 390 : 1280}.png` });
  await expect(marker.locator(".marker-body .read-text")).toContainText("Line 12 of the notes.");
  // It then runs with the whole of them (and fails here, where the test lyricad mounts no workspace).
  await expect(marker.getByRole("button", { name: /^write notes\.md (done|failed)$/ })).toBeVisible();
  await noHorizontalScroll(page);
});

test("under a closed run of tool calls, the request's counts show while the agent reads and thinks", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "recall: 3 then prefill slowly");
  const run = page.locator(".marker.tool-run");
  await expect(run.getByRole("button", { name: /tool calls running/ })).toHaveAttribute("aria-expanded", "false");
  const line = run.locator(".run-call .call-stats");
  await expect(line).toHaveText(/^Reading [\d,]+ of 2,212 new · [\d,.]+ tok\/s$/);
  await expect(line).toHaveText(/^Thinking · \d+ tokens · 38\.4 tok\/s$/);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/call-stats-run-${phone(page) ? 390 : 1280}.png` });
  await expect(page.getByText("You said: recall: 3")).toBeVisible();
  await expect(page.locator(".call-stats")).toHaveCount(0);
  await noHorizontalScroll(page);
});

test("a project chat's Routine fact holds its threads' routines, each linked to its thread", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  const seeded = await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/routines-fixture`, { data: { userId, project: true } });
  expect(seeded.ok()).toBe(true);
  const { threadId, projectId } = await seeded.json() as { threadId: string; projectId: string };
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(projectId)}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Garden");
  await page.getByRole("button", { name: /^Routine / }).click();
  const pop = page.getByRole("dialog", { name: "Routines", exact: true });
  await expect(pop.locator(".routine-item")).toHaveCount(3);
  await expect(pop.getByRole("link", { name: "Garden checks" }).first()).toHaveAttribute("href", new RegExp(encodeURIComponent(threadId)));
  await expect(pop).not.toContainText("Execution-only");
  await noHorizontalScroll(page);
  // Remove reaches the thread's own routine from here; the fact goes with the last (and the next test starts with none).
  for (let n = 3; n > 0; n--) {
    await pop.locator(".routine-item").first().getByRole("button", { name: /^Remove routine/ }).click();
    if (n > 1) await expect(pop.locator(".routine-item")).toHaveCount(n - 1);
  }
  await expect(page.getByRole("button", { name: /^Routine / })).toHaveCount(0);
});

test("routine titles explain their purpose on focus and touch without exposing instructions", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  const seeded = await request.post(`http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/routines-fixture`, { data: { userId } });
  expect(seeded.ok()).toBe(true);
  const { threadId } = await seeded.json() as { threadId: string };
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(threadId)}`);
  const fact = page.getByRole("button", { name: /^Routine / });
  await fact.click();
  const pop = page.getByRole("dialog", { name: "Routines", exact: true });
  await expect(pop.locator(".routine-title").first()).toContainText("Watering review");
  await expect(pop).not.toContainText("Execution-only");
  const title = pop.locator(".routine-title").first();
  if (phone(page)) await title.tap();
  else {
    await title.hover();
    await expect(title.getByRole("tooltip")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(title.getByRole("tooltip")).toBeHidden();
    await expect(pop).toBeVisible();
    await page.mouse.move(0, 0);
    await title.focus();
  }
  await expect(title.getByRole("tooltip")).toBeVisible();
  await expect(title.getByRole("tooltip")).toHaveText("Reviews the watering plan for the garden.");
  await page.keyboard.press("Escape");
  await expect(title.getByRole("tooltip")).toBeHidden();
  await expect(pop).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pop).toBeHidden();
  await fact.click();
  const legacy = pop.locator(".routine-title").last();
  await legacy.click();
  await expect(legacy).toContainText(/^Routine \d+/);
  await expect(legacy).not.toContainText("Garden checks");
  await expect(legacy.getByRole("tooltip")).toHaveText("Runs the saved instructions in a new thread.");
  await noHorizontalScroll(page);
  await page.goto(`/#/u/${userId}/settings/routines`);
  const rows = page.locator(".routine-item");
  await expect(rows).toHaveCount(3);
  await expect(rows.first().getByRole("link", { name: "Garden checks" })).toBeVisible();
  const longTitle = rows.nth(1).locator(".routine-title");
  await longTitle.click();
  const tip = longTitle.getByRole("tooltip");
  await expect(tip).toBeVisible();
  const bounds = await tip.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await noHorizontalScroll(page);
  await page.keyboard.press("Escape");
  await rows.nth(1).getByRole("button", { name: "Resume", exact: true }).click();
  await expect(rows.nth(1).getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await rows.nth(1).getByRole("button", { name: "Pause", exact: true }).click();
  await expect(rows.nth(1).getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await rows.last().getByRole("button", { name: /^Remove routine \d+$/ }).click();
  await expect(rows).toHaveCount(2);
});

test("a reply that lands while scrolled up shows a jump-to-latest control that takes the person down to the bottom", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // A reply long enough to scroll the conversation, so scrolling up means something.
  await send(page, `reply: ${Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1} of the reply, which keeps going past one line on the way down.`).join("\n\n")}`);
  const scroll = page.locator(".scroll").first();
  const stop = page.getByRole("button", { name: "Stop" });
  // In the message and in its reply. Stop itself can come and go between two looks.
  await expect(page.getByText("Paragraph 20 of the reply")).toHaveCount(2);
  await expect(stop).toBeHidden();
  await page.locator(".scroll").first().evaluate((el) => { el.scrollTop = 0; });
  // Deliver a message while scrolled up; its reply lands below the fold.
  await send(page, "Hello there");
  await expect(page.getByText("You said: Hello there")).toBeVisible();
  const jump = page.getByRole("button", { name: "Jump to latest" });
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  await expect(jump).toBeInViewport();
  await shot("jump-to-latest");
  await jump.click();
  // Ends at the bottom, where the control is gone.
  await expect.poll(async () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  await shot("jump-to-latest-bottom");
  await noHorizontalScroll(page);
});

test("the sidebar's right edge drags wider or narrower, moves with the keyboard, and keeps its width; a phone's slide-over has none", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  const divider = page.getByRole("separator", { name: "Sidebar width" });
  if (phone(page)) {
    await expect(divider).toBeHidden();
    return;
  }
  const side = page.getByRole("complementary", { name: "Threads" });
  await expect(divider).toHaveAttribute("aria-valuenow", "248");
  await divider.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(divider).toHaveAttribute("aria-valuenow", "288");
  expect(Math.round((await side.boundingBox())!.width)).toBe(288);
  await page.reload();
  await expect(divider).toHaveAttribute("aria-valuenow", "288");
  // Dragging left past the minimum stops there; Home goes there too, End to the widest.
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2);
  await page.mouse.up();
  await expect(divider).toHaveAttribute("aria-valuenow", "200");
  expect(Math.round((await side.boundingBox())!.width)).toBe(200);
  await divider.focus();
  await page.keyboard.press("End");
  await expect(divider).toHaveAttribute("aria-valuenow", "440");
  await page.keyboard.press("Home");
  await expect(divider).toHaveAttribute("aria-valuenow", "200");
  await page.evaluate(() => localStorage.removeItem("lyrica.sidebar-width"));
  await page.reload();
  await expect(divider).toHaveAttribute("aria-valuenow", "248");
  await noHorizontalScroll(page);
});

test("Settings → Codex shows Codex's own sign-in and then Signed in", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const base = `/api/u/${userId}/codex`;
  // The real route needs the mounted home (FUSE); fake Codex's state here.
  let state: { installed: boolean; signedIn: boolean; signIn?: { url: string; code: string } } = { installed: true, signedIn: false };
  await page.route(`**${base}`, async (route) => {
    if (route.request().method() === "DELETE") state = { installed: true, signedIn: false };
    await route.fulfill({ json: state });
  });
  await page.route(`**${base}/sign-in`, async (route) => {
    state = { installed: true, signedIn: false, signIn: { url: "https://auth.openai.com/codex/device", code: "ABCD-12345" } };
    await route.fulfill({ json: state });
  });
  await page.goto(`/#/u/${userId}/settings/codex`);
  await expect(page.getByRole("link", { name: "Codex", exact: true })).toHaveAttribute("aria-current", "page");
  const section = page.getByRole("region", { name: "Codex" });
  await expect(section.getByText("Requests go to OpenAI.")).toBeVisible();
  await section.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(section.getByRole("status")).toHaveText("Waiting for Codex");
  await expect(section.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toHaveAttribute("target", "_blank");
  await expect(section.locator("code")).toHaveText("ABCD-12345");
  state = { installed: true, signedIn: true };
  await expect(section.getByText("Signed in")).toBeVisible({ timeout: 10_000 });
  await section.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).last().click();
  await expect(section.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await noHorizontalScroll(page);
});

test("the agent's saved skill waits on a card until Approve, then shows in Settings → Skills, where Add skill and Remove work, and a declined one doesn't", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  // Private, so its words stay out of later General threads' automatic recall on this server.
  await newThread(page, "Private");
  // The turn's stored copy replaces the live one, remounting the card, while Approve's answer is still on its way (seen in CI):
  // both are held back here so that order always happens, and the card must still end up approved.
  await page.route(/\/messages(\?|$)/, async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue().catch(() => {}); });
  await page.route("**/approve", async (route) => { await new Promise((r) => setTimeout(r, 3000)); await route.continue().catch(() => {}); });
  await send(page, "skill: render-check | Before saying a scene renders. | 1. Take a screenshot.");
  await expect(page.getByText("Saved it.")).toBeVisible();
  const card = page.getByRole("group", { name: "Skill render-check" });
  await expect(card).toHaveAttribute("data-pending", "Skill");
  await expect(card.locator(".skill-body")).toHaveCount(0);
  await card.getByRole("button", { name: "Steps" }).click();
  await expect(card.getByRole("button", { name: "Steps" })).toHaveAttribute("aria-expanded", "true");
  await expect(card.locator(".skill-body")).toHaveText("1. Take a screenshot.");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card.getByText("Saved to skills")).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // A declined one says so on its card and stays out of Settings.
  await send(page, "skill: tidy-logs | When logs pile up. | 1. Delete old ones.");
  const declined = page.getByRole("group", { name: "Skill tidy-logs" });
  await declined.getByRole("button", { name: "Decline" }).click();
  await expect(declined.getByText("Declined")).toBeVisible();

  await page.goto(`/#/u/${userId}/settings/skills`);
  const section = page.getByRole("region", { name: "Skills" });
  await expect(section.getByRole("heading", { name: "Skills" })).toHaveAttribute("title", /^Procedures for recurring jobs\./);
  await expect(section.locator(".skill")).toHaveCount(1);
  await expect(section.locator(".skill").first()).toContainText("render-check");
  await section.getByRole("button", { name: "Add skill" }).click();
  await section.getByLabel("Name").fill("Release Notes");
  await expect(section.getByText(/A name is lowercase letters/)).toBeVisible();
  await expect(section.getByRole("button", { name: "Save" })).toBeDisabled();
  await section.getByLabel("Name").fill("release-notes");
  await section.getByLabel("When to use it").fill("When writing a release's notes.");
  await section.getByLabel("Steps").fill("List what changed, newest first.");
  await section.getByRole("button", { name: "Save" }).click();
  await expect(section.locator(".skill")).toHaveCount(2);
  await expect(section.locator(".skill").first()).toContainText("Yours");
  // Export all downloads both as one file, and importing it again finds them already here.
  await section.getByRole("button", { name: "More skill actions" }).click();
  const saving = page.waitForEvent("download");
  await section.getByRole("menuitem", { name: "Export all" }).click();
  const file = await saving;
  expect(file.suggestedFilename()).toMatch(/^lyrica-skills-.*\.md$/);
  await section.getByRole("button", { name: "More skill actions" }).click();
  await section.getByRole("menuitem", { name: "Import…" }).click();
  await section.locator("form.import-skills input[type=file]").setInputFiles(await file.path());
  await section.locator("form.import-skills").getByRole("button", { name: "Import" }).click();
  await expect(section.getByRole("status")).toHaveText("Nothing new to import · 2 already here");
  await section.getByRole("button", { name: "Done" }).click();
  await section.locator(".skill").first().getByRole("button", { name: "Remove" }).click();
  await section.getByRole("group", { name: "Remove" }).getByRole("button", { name: "Remove" }).click();
  await expect(section.locator(".skill")).toHaveCount(1);
  await noHorizontalScroll(page);
});

test("a message waiting behind the agent's turn has Steer now while the agent works, and it sends it into the turn", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Plan the garden");
  await expect(page.getByText("You said: Plan the garden")).toBeVisible();
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`;
  let busy = true;
  const steered: string[] = [];
  await page.route(`**${base}/events`, (route) => route.fulfill({ contentType: "text/event-stream",
    body: `event: hello\ndata: ${JSON.stringify({ type: "hello", busy, queued: [{ id: "q1", text: "Use the blue tiles instead" }], permissions: [] })}\n\n` }));
  await page.route(`**${base}/queue/*/steer`, (route) => { steered.push(`${new URL(route.request().url()).pathname} ${route.request().postDataJSON().id}`); return route.fulfill({ json: { ok: true } }); });
  await page.reload();
  const waiting = page.locator(".msg.user.queued");
  await expect(waiting).toContainText("Use the blue tiles instead");
  const steer = waiting.getByRole("button", { name: "Steer now" });
  await expect(steer).toHaveAttribute("title", /turn after the current step, not when the turn ends\.$/);
  // Only the waiting parts fade: the link stays full strength.
  expect(await steer.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/steer-now-${page.viewportSize()!.width}.png` });
  await steer.click();
  await expect.poll(() => steered).toEqual([`${base}/queue/0/steer q1`]);
  // With no turn running, the message just waits: nothing to steer.
  busy = false;
  await page.reload();
  await expect(page.locator(".msg.user.queued")).toContainText("Use the blue tiles instead");
  await expect(page.getByRole("button", { name: "Steer now" })).toHaveCount(0);
});

test("Stop puts the waiting message back in the box without sending it, each time", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const box = page.getByLabel("Message", { exact: true });
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  for (const n of [1, 2]) {
    await send(page, `think slowly: ${n}`);
    await expect(stop).toBeVisible();
    await send(page, "keep this");
    await expect(page.locator(".msg.user.queued")).toContainText("keep this");
    await stop.click();
    await expect(box).toHaveValue("keep this");
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(n);
    await expect(box).toHaveValue("keep this");
    await expect(page.locator(".msg.user", { hasText: "keep this" })).toHaveCount(0);
    await box.fill("");
  }
});

test("Stop answers what was still waiting: another view doesn't show it as sent, and a Stop that fails leaves it waiting", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const box = page.getByLabel("Message", { exact: true });
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await send(page, "think slowly: tulips");
  await expect(stop).toBeVisible();
  await send(page, "and roses");
  const waiting = page.locator(".msg.user.queued", { hasText: "and roses" });
  await expect(waiting).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.locator(".msg.user.queued", { hasText: "and roses" })).toBeVisible();
  await page.route("**/stop", (route) => route.abort(), { times: 1 });
  await stop.click();
  await expect(page.locator(".error").first()).toBeVisible();
  await expect(waiting).toBeVisible();
  await expect(box).toHaveValue("");
  await stop.click();
  await expect(box).toHaveValue("and roses");
  await expect(waiting).toHaveCount(0);
  await expect(other.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(other.locator(".msg.user", { hasText: "and roses" })).toHaveCount(0);
  await other.close();
});

test("a send that fails comes back above what was typed meanwhile", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  let fail = () => {};
  const held = new Promise<void>((r) => { fail = r; });
  await page.route("**/messages", async (route) => { if (route.request().method() !== "POST") return route.fallback(); await held; await route.abort(); });
  await send(page, "message one");
  const box = page.getByLabel("Message", { exact: true });
  await expect(box).toHaveValue("");
  await box.fill("typed meanwhile");
  fail();
  await expect(box).toHaveValue("message one\n\ntyped meanwhile");
});

test("the microphone stops when the thread is left before the browser allows it", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await page.evaluate(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const w = window as unknown as { allow: () => void; asked: number; track?: MediaStreamTrack };
    w.asked = 0;
    const allowed = new Promise<void>((r) => { w.allow = r; });
    navigator.mediaDevices.getUserMedia = async (c) => { w.asked++; await allowed; const s = await real(c); w.track = s.getTracks()[0]; return s; };
  });
  const mic = page.getByRole("button", { name: "Dictate" });
  await mic.click();
  await mic.click();
  expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1);
  await page.evaluate(() => { location.hash = location.hash.replace(/\/t\/.*/, ""); });
  await expect(mic).toBeVisible(); // the home box's own
  await page.evaluate(() => (window as unknown as { allow: () => void }).allow());
  await expect.poll(() => page.evaluate(() => (window as unknown as { track?: MediaStreamTrack }).track?.readyState)).toBe("ended");
});

test("a message waiting behind the agent's turn can be edited where it waits", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Plan the garden");
  await expect(page.getByText("You said: Plan the garden")).toBeVisible();
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`;
  const edits: string[] = [];
  await page.route(`**${base}/events`, (route) => route.fulfill({ contentType: "text/event-stream",
    body: `event: hello\ndata: ${JSON.stringify({ type: "hello", busy: true, queued: [{ id: "q1", text: "Use the blue tiles instead" }], permissions: [] })}\n\n` }));
  await page.route(`**${base}/queue/*`, (route) => { edits.push(`${route.request().method()} ${new URL(route.request().url()).pathname} ${JSON.stringify(route.request().postDataJSON())}`); return route.fulfill({ json: { ok: true } }); });
  await page.reload();
  const waiting = page.locator(".msg.user.queued");
  await expect(waiting).toContainText("Use the blue tiles instead");
  const edit = waiting.getByRole("button", { name: "Edit", exact: true });
  await expect(edit).toHaveAttribute("title", /Keeps its place in the queue/);
  // Only the waiting parts fade: the link stays full strength.
  expect(await edit.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/edit-queued-${page.viewportSize()!.width}.png` });
  await edit.click();
  const box = waiting.locator(".edit-box textarea");
  await expect(box).toHaveValue("Use the blue tiles instead");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/edit-queued-open-${page.viewportSize()!.width}.png` });
  await box.fill("Use the red tiles instead");
  await waiting.getByRole("button", { name: "Save" }).click();
  // The ID says which message: the save carries it, and the row keeps waiting until the queue event answers.
  await expect.poll(() => edits).toEqual([`PUT ${base}/queue/0 {"text":"Use the red tiles instead","id":"q1"}`]);
  await expect(waiting.locator(".edit-box")).toHaveCount(0);
  await expect(waiting).toContainText("Use the blue tiles instead");
});

test("a waiting message sent while it is being edited leaves the edited text in the message box", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "think slowly: the garden");
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await send(page, "Use the blue tiles");
  const waiting = page.locator(".msg.user.queued");
  await waiting.getByRole("button", { name: "Edit", exact: true }).click();
  await waiting.locator(".edit-box textarea").fill("Use the red tiles");
  // The turn ends and takes the message as it was.
  await expect(page.getByText("You said: Use the blue tiles")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("Use the red tiles");
  await expect(page.getByRole("alert").filter({ hasText: "left the queue before its edit was saved" })).toBeVisible();
  await noHorizontalScroll(page);
});

test("Delete on a message waiting behind the agent's turn removes only that row or reports that it went", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Plan the garden");
  await expect(page.getByText("You said: Plan the garden")).toBeVisible();
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`;
  const first = { id: "q1", text: "Use the blue tiles" }, second = { id: "q2", text: "Add lavender" };
  const generated = { id: "q3", text: "Opening the conversation", generated: true };
  const hello = (queued: (typeof first | typeof generated)[]) => ({ type: "hello", busy: true, queued, permissions: [], making: [] });
  const requests: string[] = [];
  let deleted!: () => void;
  const queueChanged = new Promise<void>((resolve) => { deleted = resolve; });
  let opened = false;
  await page.route(`**${base}/events`, async (route) => {
    // Send the deletion event on the next connection, once the request has been accepted.
    const firstConnection = !opened;
    opened = true;
    if (!firstConnection) await queueChanged;
    const remaining = [first, generated];
    const events = firstConnection ? [hello([first, second, generated])] : [{ type: "queue", queued: remaining, deleted: true }, hello(remaining)];
    await route.fulfill({ contentType: "text/event-stream", body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") });
  });
  await page.route(`**${base}/queue/*`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(`${route.request().method()} ${path}`);
    if (path.endsWith("/q1")) return route.fulfill({ status: 409, json: { error: "Message no longer waiting. Nothing was deleted." } });
    await route.fulfill({ json: { ok: true } });
    deleted();
  });
  await page.reload();
  const waiting = page.locator(".msg.user.queued");
  const remove = (text: string) => waiting.filter({ hasText: text }).getByRole("button", { name: "Delete", exact: true });
  await expect(remove(first.text)).toHaveAttribute("title", "Removes the waiting message unsent.");
  await expect(waiting).toHaveCount(3);
  await expect(remove(generated.text)).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/delete-queued-${page.viewportSize()!.width}.png` });
  await remove(first.text).click();
  await expect(page.getByRole("alert").filter({ hasText: "Message no longer waiting. Nothing was deleted." })).toBeVisible();
  await expect(waiting).toHaveCount(3);
  await remove(second.text).click();
  await expect(waiting).toHaveCount(2);
  await expect(waiting.filter({ hasText: generated.text })).toHaveCount(1);
  await expect(page.getByText(first.text, { exact: true })).toHaveCount(1);
  await expect(page.getByText(second.text, { exact: true })).toHaveCount(0);
  expect(requests).toEqual([`DELETE ${base}/queue/q1`, `DELETE ${base}/queue/q2`]);
});

/** A solid square PNG of one colour, so each attempt looks different in a screenshot. */
function solidPng(r: number, g: number, b: number, size = 96): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data]))); return Buffer.concat([head, data, tail]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

test("the agent's rejected attempts fold into one closed group, and its pick shows last on its own", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "A lantern by a pond");
  await expect(page.getByText("You said: A lantern by a pond")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const at = (c: string) => `/workspace/images/${c.repeat(8)}-0000-0000-0000-000000000000.png`;
  const [a, b, c] = [at("a"), at("b"), at("c")];
  const colours: Record<string, Buffer> = { a: solidPng(200, 80, 60), b: solidPng(70, 120, 200), c: solidPng(60, 160, 90) };
  const make = (id: string, path: string) => [
    { type: "tool", toolCallId: id, name: "image", args: { action: "create", tier: "fast", prompt: "A lantern by a pond" }, result: path, isError: false },
    { type: "image", paths: [path], model: "box/Z-Image", tier: "fast" },
  ];
  const reject = (id: string, path: string) => ({ type: "tool", toolCallId: id, name: "image", args: { action: "reject", images: [path] }, result: "Rejected", isError: false });
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [
      { id: `e:${threadId}#0`, n: 0, role: "user", createdAt: "2026-10-26T12:00:00Z", parts: [{ type: "text", text: "A lantern by a pond" }] },
      { id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-26T12:00:01Z", parts: make("m1", a) },
      { id: `e:${threadId}#2`, n: 2, role: "assistant", createdAt: "2026-10-26T12:00:02Z", parts: [reject("r1", a), ...make("m2", b)] },
      { id: `e:${threadId}#3`, n: 3, role: "assistant", createdAt: "2026-10-26T12:00:03Z", parts: [reject("r2", b), ...make("m3", c), { type: "text", text: "The third one has the lantern's glow on the water." }] },
    ], hasMore: false,
  } }));
  await page.route(`**${base}/files/thumb?*`, (route) => route.fulfill({ status: 404 }));
  await page.route(`**${base}/file?*`, (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    route.fulfill({ contentType: "image/png", body: colours[path.split("/").at(-1)![0]!] ?? colours.a });
  });
  await page.reload();
  const group = page.getByRole("button", { name: "2 rejected" });
  await expect(group).toHaveAttribute("aria-expanded", "false");
  // Only the last attempt shows full size; the rejects, and the turns that made and set them aside, are folded away.
  await expect(page.locator(".turn .message-image")).toHaveCount(1);
  await expect(page.getByRole("img", { name: c.split("/").at(-1)! })).toBeVisible();
  // The last message's reject of the second attempt folds too; its making call, image and words stay.
  await expect(page.getByRole("button", { name: "Rejecting an image" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Making an image" })).toHaveCount(1);
  await expect(page.getByText("The third one has the lantern's glow on the water.")).toBeVisible();
  // Closed, the marker stands for the folded messages: it has the first one's id and names them all.
  await expect(page.locator("#m-1.rejected-run")).toHaveAttribute("data-folds", "1 2 3");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ fullPage: true, path: `${process.env.SCREENSHOTS}/rejects-closed-${page.viewportSize()!.width}.png` });
  await group.click();
  await expect(group).toHaveAttribute("aria-expanded", "true");
  const rejected = page.locator(".rejected-body img");
  await expect(rejected).toHaveCount(2);
  await expect(rejected.first()).toHaveAttribute("src", `${base}/file?path=${encodeURIComponent(a.replace("/images/", "/images/rejected/"))}`);
  // Open, the fold shows the two turns that made the rejects and the last message's reject, with their markers, and no third image.
  await expect(page.locator(".rejected-turns .turn")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Making an image" })).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Rejecting an image" })).toHaveCount(2);
  await expect(page.locator(".rejected-turns .message-image")).toHaveCount(0);
  await expect(page.locator("#m-1")).toHaveCount(1);
  await expect(page.locator(".rejected-turns #m-1")).toHaveCount(1);
  await expect(page.locator("#m-3")).toHaveCount(1);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ fullPage: true, path: `${process.env.SCREENSHOTS}/rejects-open-${page.viewportSize()!.width}.png` });
});

test("a clip the agent made shows its poster and facts, and plays in the browser's player", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "A fox in the snow");
  await expect(page.getByText("You said: A fox in the snow")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const path = "/workspace/videos/fox.mp4";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-28T04:00:00Z", parts: [
      { type: "tool", toolCallId: "fox", name: "image", args: { action: "video", prompt: "A fox in the snow" }, result: path, isError: false },
      { type: "video", path, model: "shared.box/Wan 2.2 TI2V 5B", width: 1280, height: 704, duration: 5.04, audio: true },
    ] }, { id: `e:${threadId}#2`, n: 2, role: "assistant", createdAt: "2026-10-28T04:10:00Z", parts: [
      { type: "tool", toolCallId: "cat", name: "image", args: { action: "video", prompt: "A cat on a roof" }, result: "Making the clip in the background; it takes minutes.", isError: false },
      { type: "text", text: "It's on its way." },
    ] }, { id: `e:${threadId}#3`, n: 3, role: "notice", createdAt: "2026-10-28T04:20:00Z", parts: [
      { type: "delegation", text: "The clip failed: the host ran out of memory.", status: "clip-failed" },
    ] }, { id: `e:${threadId}#4`, n: 4, role: "assistant", createdAt: "2026-10-28T04:30:00Z", parts: [
      { type: "tool", toolCallId: "owl:made", name: "image", args: { action: "animate", image: "/workspace/uploads/owl.png", prompt: "The owl turns its head" }, result: "The clip is ready. Made with Clip on box.", isError: false },
      { type: "video", path: "/workspace/videos/owl.mp4", model: "shared.box/Wan 2.2 TI2V 5B", width: 704, height: 704, duration: 5.04, audio: false },
    ] }], hasMore: false,
  } }));
  await page.route(`**${base}/files/thumb?*`, (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.route(`**${base}/file?*`, (route) => route.fulfill({ contentType: "video/mp4", body: Buffer.alloc(0) }));
  await page.reload();
  // A clip still being made in the background: its call only started it.
  await expect(page.getByText("Making a clip started", { exact: true })).toBeVisible();
  // One that failed there is a notice headed Clip, failed, with the reason.
  const failed = page.locator(".subagent.delivered[data-status='clip-failed']");
  await expect(failed.locator("b")).toHaveText("Clip");
  await expect(failed).toContainText("failed");
  await expect(failed).toContainText("The clip failed: the host ran out of memory.");
  // One made in the background keeps its call's marker above it, which opens to the prompt it was made from.
  const owl = page.getByRole("button", { name: "Animating an image done" });
  await owl.click();
  await expect(owl).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".marker-body .tool-args").first()).toContainText("The owl turns its head");
  await expect(page.getByRole("button", { name: "Play owl.mp4" })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) { await owl.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SCREENSHOTS}/clip-call-${page.viewportSize()!.width}.png` }); }
  await owl.click();
  const play = page.getByRole("button", { name: "Play fox.mp4" });
  await expect(play).toBeVisible();
  await expect(page.getByText("Made with box/Wan 2.2 TI2V 5B · 5.0 s · sound", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clip actions for fox.mp4" }).click();
  await expect(page.getByRole("menuitem", { name: "Download" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete…" })).toBeVisible();
  await page.keyboard.press("Escape");
  if (process.env.SCREENSHOTS) await page.screenshot({ fullPage: true, path: `${process.env.SCREENSHOTS}/clip-${page.viewportSize()!.width}.png` });
  await play.click();
  await expect(page.getByLabel("fox.mp4", { exact: true })).toHaveAttribute("src", `${base}/file?path=${encodeURIComponent(path)}`);
  await expect(play).toHaveCount(0);
});

test("an image or clip being made shows a card at its shape with how far it has got, until it arrives", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "A garden at dusk");
  await expect(page.getByText("You said: A garden at dusk")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-29T04:00:00Z", parts: [
      { type: "tool", toolCallId: "garden", name: "image", args: { action: "create", tier: "quality", prompt: "A garden at dusk", aspectRatio: "16:9" } },
    ] }, { id: `e:${threadId}#2`, n: 2, role: "assistant", createdAt: "2026-10-29T04:01:00Z", parts: [
      { type: "tool", toolCallId: "cat", name: "image", args: { action: "video", prompt: "A cat on a roof" }, result: "Making the clip in the background; it takes minutes.", isError: false },
      { type: "text", text: "It's on its way." },
    ] }, { id: `e:${threadId}#3`, n: 3, role: "assistant", createdAt: "2026-10-29T04:02:00Z", parts: [
      { type: "tool", toolCallId: "pond", name: "image", args: { action: "create", tier: "fast", prompt: "A pond", count: 16 } },
    ] }], hasMore: false,
  } }));
  let making: object[] = [
    { toolCallId: "garden", startedAt: ago(75), progress: 0.95, stage: "decoding" },
    { toolCallId: "cat", startedAt: ago(200), queued: true },
    { toolCallId: "pond", startedAt: ago(83) },
  ];
  await page.route(`**${base}/events`, (route) => route.fulfill({ contentType: "text/event-stream",
    body: `event: hello\ndata: ${JSON.stringify({ type: "hello", busy: true, queued: [], permissions: [], making })}\n\n` }));
  await page.reload();
  const garden = page.getByRole("progressbar", { name: "Making an image" }).first();
  // Past sampling, the stage stands beside the percent.
  await expect(garden).toHaveAttribute("aria-valuenow", "95");
  await expect(garden).toHaveAttribute("aria-valuetext", "95%, decoding");
  await expect(garden).toContainText("95% · Decoding");
  // At the shape asked for, at most 420 px wide and 320 px tall.
  const box = (await garden.boundingBox())!;
  expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.02);
  expect(box.width).toBeLessThanOrEqual(422);
  // A clip waiting for the host's GPU says so; one with no progress counts the time since it started.
  await expect(page.getByRole("progressbar", { name: "Making a clip" })).toContainText("Waiting");
  const pond = page.locator(".making-cards").nth(2);
  await expect(pond.locator(".making")).toHaveCount(16);
  await expect(pond.getByRole("progressbar")).toHaveText(/^1:2\d$/);
  // With many cards, the pill sits on the last, which stays in view at the chat's end.
  await expect(pond.locator(".making").last()).toHaveAttribute("role", "progressbar");
  await expect(pond.locator(".making").first()).not.toHaveAttribute("role", "progressbar");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) {
    await garden.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/making-top-${page.viewportSize()!.width}.png` });
    await pond.locator(".making").last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/making-${page.viewportSize()!.width}.png` });
  }
  // Once nothing is being made, the cards go.
  making = [];
  await page.reload();
  await expect(page.getByText("It's on its way.")).toBeVisible();
  await expect(page.locator(".making")).toHaveCount(0);
});

test("several images from one call make a grid, with the facts line once and a ⋯ on each", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Sixteen gardens");
  await expect(page.getByText("You said: Sixteen gardens")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const paths = Array.from({ length: 16 }, (_, i) => `/workspace/images/garden-${i + 1}.png`);
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-12T12:00:00Z", parts: [
      { type: "tool", toolCallId: "gardens", name: "image", args: { action: "create", tier: "fast", prompt: "A garden", count: 16 }, result: paths.join(", "), isError: false },
      { type: "image", paths, model: "box/Z-Image", tier: "fast" },
    ] }], hasMore: false,
  } }));
  // Each image a colour of its own, so the grid's order shows.
  await page.route(`**${base}/file?*`, (route) => {
    const n = Number(/garden-(\d+)/.exec(decodeURIComponent(route.request().url()))![1]);
    // A portrait batch, 9:16: each cell takes the image's own shape, with no bars beside it.
    const [w, h] = [576, 1024];
    return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="hsl(${n * 22},45%,60%)"/></svg>` });
  });
  await page.route(`**${base}/files/thumb?*`, (route) => route.fulfill({ status: 404 }));
  await page.reload();
  const grid = page.locator(".image-grid");
  await expect(grid.locator(".message-image")).toHaveCount(16);
  // The facts line is said once, under the grid; each image keeps its own ⋯.
  await expect(page.getByText("Made with box/Z-Image · fast", { exact: true })).toHaveCount(1);
  await expect(grid.getByRole("button", { name: /^Image actions for garden-\d+\.png$/ })).toHaveCount(16);
  // Measured once the first row's images have loaded (each falls back from the missing thumbnail first).
  await expect.poll(() => grid.locator("img").evaluateAll((imgs) => imgs.slice(0, 4).every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  // Side by side in columns that fill the message's width, each whole at its own shape, its ⋯ over its top-right corner.
  // Every box is read in one pass: the chat is still scrolling down to its end, so boxes read one call apart can
  // come from different scroll positions.
  const { box, images, menu } = await grid.evaluate((g) => {
    const rect = (e: Element) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
    return {
      box: rect(g),
      images: [...g.querySelectorAll(".message-image > button.inline-img")].map(rect),
      menu: rect(g.querySelector('.message-image [aria-label="Image actions for garden-1.png"]')!),
    };
  });
  const [first, second] = [images[0]!, images[1]!];
  const perRow = Math.round(box.width / (first.width + 8));
  const last = images[perRow - 1]!;
  expect(Math.abs(first.y - second.y)).toBeLessThan(1);
  expect(perRow).toBeGreaterThanOrEqual(2);
  expect(first.width).toBeLessThanOrEqual(box.width / 2);
  expect(Math.abs(last.x + last.width - (box.x + box.width))).toBeLessThan(2);
  expect(Math.abs(first.width / first.height - 9 / 16)).toBeLessThan(0.03);
  expect(menu.y).toBeLessThan(first.y + 16);
  expect(menu.x + menu.width).toBeLessThanOrEqual(first.x + first.width);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) {
    await grid.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/image-grid-${page.viewportSize()!.width}.png` });
  }
});

test("an image tool result shows inline, opens large, starts an edit with Images enabled, and deletes after asking", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "An imaginary garden");
  await expect(page.getByText("You said: An imaginary garden")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const path = "/workspace/images/garden.png";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-12T12:00:00Z", parts: [
      { type: "tool", toolCallId: "garden", name: "image", args: { action: "create", tier: "fast", prompt: "A garden" }, result: path, isError: false },
      { type: "image", paths: [path], model: "box/Z-Image", tier: "fast" },
      { type: "tool", toolCallId: "edit", name: "image", args: { action: "edit", image: path, instruction: "Add a pond" }, result: "The image host is offline.", isError: true },
      { type: "tool", toolCallId: "upscale", name: "image", args: { action: "upscale", image: path }, result: path, isError: false },
    ] }], hasMore: false,
  } }));
  await page.route(`**${base}/files/thumb?*`, (route) => route.fulfill({ status: 404 }));
  await page.route(`**${base}/file?*`, (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.evaluate(async (base) => {
    const r = await fetch(`${base}/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ images: false }) });
    if (!r.ok) throw new Error(`Settings: ${r.status}`);
  }, base);
  await page.reload();
  const image = page.getByRole("button", { name: "garden.png", exact: true });
  await expect(image).toBeVisible();
  await expect(image.getByRole("img", { name: "garden.png" })).toHaveAttribute("src", `${base}/file?path=${encodeURIComponent(path)}`);
  await expect(page.getByText("Made with box/Z-Image · fast", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Making an image · fast\b/ })).toBeVisible();
  const editing = page.getByRole("button", { name: /^Editing an image\b/ });
  // The state word follows the label a plain space apart, not the pill's wider flex gap.
  await expect(editing).toHaveText("Editing an image failed");
  await editing.click();
  await expect(page.locator(".tool-error")).toHaveText("The image host is offline.");
  await expect(page.getByRole("button", { name: "Upscaling an image" })).toBeVisible();
  await image.click();
  const lightbox = page.getByRole("dialog", { name: "garden.png" });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator(".fname")).toHaveText("garden.png");
  await expect(lightbox.getByRole("img")).toHaveAttribute("src", `${base}/file?path=${encodeURIComponent(path)}`);
  // The image says its own pixels and its format once it has loaded, as the Files panel's viewer does.
  await expect(lightbox.locator(".lb-facts")).toHaveText("1×1 PNG");
  // Download and Copy path are buttons in its header, not behind a menu; Copy path reads Copied once it copies.
  await expect(lightbox.getByRole("button", { name: "Download", exact: true })).toBeVisible();
  await expect(lightbox.getByRole("button", { name: "Image actions", exact: true })).toHaveCount(0);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await lightbox.getByRole("button", { name: "Copy path", exact: true }).click();
  await expect(lightbox.getByRole("button", { name: /^(Copied|Copy failed)$/ })).toBeVisible();
  await lightbox.getByRole("button", { name: "Close", exact: true }).click();
  await expect(lightbox).toBeHidden();
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  const tools = page.getByRole("menu", { name: "Attach and tools" });
  await expect(tools.getByRole("checkbox", { name: "Images", exact: true })).not.toBeChecked();
  await expect(tools.locator("label", { hasText: "Images" })).toHaveAttribute("title", "Image creation and editing in this thread.");
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  await page.getByRole("button", { name: "Image actions for garden.png" }).click();
  await expect(page.getByRole("menuitem", { name: "Show in Files" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Edit…", exact: true }).click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(`Edit ${path}: `);
  await expect(page.getByLabel("Message", { exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  await expect(tools.getByRole("checkbox", { name: "Images", exact: true })).toBeChecked();
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  // Delete… asks first; Cancel keeps it, Delete removes the file and leaves a line in its place.
  let deleted: unknown;
  await page.route(`**${base}/files/delete`, async (route) => { deleted = route.request().postDataJSON(); await route.fulfill({ json: { ok: true } }); });
  await page.getByRole("button", { name: "Image actions for garden.png" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete garden.png?" });
  await expect(confirm.getByText("garden.png is deleted for good. This can't be undone.")).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(image).toBeVisible();
  expect(deleted).toBeUndefined();
  await page.getByRole("button", { name: "Image actions for garden.png" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("dialog", { name: "Delete garden.png?" }).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("No longer in Files")).toBeVisible();
  await expect(image).toBeHidden();
  expect(deleted).toEqual({ paths: [path] });
  await noHorizontalScroll(page);
});

test("an image a command made, named by a link in the agent's words, shows its thumbnail under the paragraph and opens large", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Upscale it 8x");
  await expect(page.getByText("You said: Upscale it 8x")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const path = "/workspace/images/ecee7342-8x.png";
  const png = solidPng(200, 80, 60);
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-11-09T01:20:00Z", parts: [
      { type: "tool", toolCallId: "up", name: "bash", args: { command: "cd /workspace/images && magick 531ac8cd.png -resize 800% ecee7342-8x.png" }, result: "", isError: false },
      { type: "text", text: `Done — [ecee7342-8x.png](${path}), 7295×9216, 46 MB. The source is /workspace/images/531ac8cd.png.` },
    ] }], hasMore: false,
  } }));
  // The thumbnail is the server's small copy, never the 46 MB file; the lightbox shows the file itself.
  const asked: string[] = [];
  await page.route(`**${base}/files/thumb?*`, (route) => { asked.push(new URL(route.request().url()).searchParams.get("path") ?? ""); return route.fulfill({ contentType: "image/png", body: png }); });
  await page.route(`**${base}/files/content?*`, (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.reload();
  const words = page.locator(".turn .prose p", { hasText: "Done —" });
  await expect(words).toContainText("Done — ecee7342-8x.png, 7295×9216, 46 MB.");
  await expect(words.getByRole("link", { name: "ecee7342-8x.png" })).toBeVisible();
  const thumbs = page.locator(".turn .linked-images .inline-img");
  await expect(thumbs).toHaveCount(2);
  const eight = page.getByRole("button", { name: "ecee7342-8x.png, open large" });
  await expect(eight).toBeVisible();
  await expect(eight.getByRole("img")).toHaveAttribute("src", `${base}/files/thumb?path=${encodeURIComponent(path)}`);
  expect(asked).toContain(path);
  if (process.env.SCREENSHOTS) await page.screenshot({ fullPage: true, path: `${process.env.SCREENSHOTS}/linked-image-${page.viewportSize()!.width}.png` });
  await eight.click();
  const lightbox = page.getByRole("dialog", { name: "ecee7342-8x.png" });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByRole("img")).toHaveAttribute("src", `${base}/files/content?path=${encodeURIComponent(path)}`);
  await lightbox.getByRole("button", { name: "Close", exact: true }).click();
  await expect(lightbox).toBeHidden();
  await noHorizontalScroll(page);
});

test("a tool call's arguments read as code, Markdown, a diff or a list, not as JSON", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Show my calls");
  await expect(page.getByText("You said: Show my calls")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const script = "#!/bin/bash\nset -uo pipefail\nprintf '=== Processes ===\\n'\nps -eo user,pid,comm\npython3 - <<'PY'\nimport os, json\nfor p in sorted(os.listdir('/proc')):\n    if p.isdigit():\n        print(json.dumps({'pid': int(p)}))\nPY\necho done";
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-11-17T04:00:00Z", parts: [
      { type: "tool", toolCallId: "w-sh", name: "write", args: { path: "/workspace/audit.sh", content: script }, result: "Successfully wrote to /workspace/audit.sh", isError: false },
      { type: "tool", toolCallId: "w-md", name: "write", args: { path: "/workspace/plan.md", content: "# Cleanup\n\nFree **40 GiB**.\n\n- Prune images\n- Remove old quants" }, result: "Successfully wrote to /workspace/plan.md", isError: false },
      { type: "tool", toolCallId: "e-ts", name: "edit", args: { path: "/workspace/a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] }, result: "Successfully replaced 1 block(s) in /workspace/a.ts.", isError: false },
      { type: "tool", toolCallId: "m-1", name: "mcp__forgejo__create_issue", args: { repo: "lyrica", title: "Dictation stops on Firefox", draft: false, labels: ["bug", "web"], body: "Recording ends after **30 s**.\n\n- Firefox\n- Linux" }, result: "Created issue #212", isError: false },
    ] }], hasMore: false,
  } }));
  await page.reload();
  const run = page.locator(".marker.tool-run");
  await run.getByRole("button", { name: /tool calls/ }).click();
  for (const name of [/audit\.sh/, /plan\.md/, /a\.ts/, /create_issue/]) await run.getByRole("button", { name }).click();
  const calls = run.locator(".run-body > .marker");
  // The script keeps its lines, coloured as Bash with its heredoc as Python, under the file's name and Copy.
  const sh = calls.nth(0);
  await expect(sh.locator("pre.read-body")).toHaveText(script);
  await expect(sh.getByRole("link", { name: "audit.sh" })).toBeVisible();
  await expect(sh.locator(".hljs-built_in, .hljs-keyword").first()).toBeVisible();
  await expect(sh.locator(".heredoc .hljs-keyword").first()).toHaveText(/import|for|if/);
  await expect(sh.locator(".tool-facts")).toHaveText(/^Wrote [\d,]+ bytes$/);
  await expect(sh.getByText('"content"')).toHaveCount(0);
  // Markdown renders; the edit is a diff; any other call is a list of names and values.
  await expect(calls.nth(1).getByRole("heading", { name: "Cleanup" })).toBeVisible();
  await expect(calls.nth(2).locator(".cline.del")).toContainText("const a = 1;");
  await expect(calls.nth(2).locator(".cline.ins mark")).toHaveText("2;");
  await expect(calls.nth(2).locator(".tool-facts")).toHaveText("Edited 1 place");
  const mcp = calls.nth(3).locator(".tool-args");
  await expect(mcp.locator("dt")).toHaveText(["repo", "title", "draft", "labels", "body"]);
  await expect(mcp.locator("dd").nth(3)).toHaveText("bug, web");
  await expect(mcp.locator("strong")).toHaveText("30 s");
  if (process.env.SCREENSHOTS) {
    for (const [i, name] of ["script", "markdown", "edit", "mcp"].entries()) await calls.nth(i).screenshot({ path: `${process.env.SCREENSHOTS}/tool-args-${name}-${page.viewportSize()!.width}.png` });
  }
  await noHorizontalScroll(page);
});

test("a read call's card lays out the file it read: code keeps its indentation, Markdown renders, an image shows small", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Look at my files");
  await expect(page.getByText("You said: Look at my files")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  const code = "export function add(a: number, b: number) {\n    if (a < 0) {\n        return b;\n    }\n    return a + b;\n}";
  const md = "# Plan\n\n- **Build** the page\n- Test it";
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='640' height='360'><rect width='640' height='360' fill='#2b6cb0'/><circle cx='320' cy='180' r='120' fill='#f3f5f5'/></svg>";
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-10-12T12:00:00Z", parts: [
      { type: "tool", toolCallId: "r-code", name: "read", args: { path: "src/add.ts" }, result: `${code}\n\n[Showing lines 1-6 of 90. Use offset=7 to continue.]`, isError: false },
      { type: "tool", toolCallId: "r-md", name: "read", args: { path: "/workspace/plan.md" }, result: md, isError: false },
      { type: "tool", toolCallId: "r-png", name: "read", args: { path: "/workspace/view2/final_z.png" }, result: "Read image file [image/png]", isError: false },
      { type: "tool", toolCallId: "r-gone", name: "read", args: { path: "/workspace/old.png" }, result: "Read image file [image/png]", isError: false },
    ] }], hasMore: false,
  } }));
  await page.route(`**${base}/files/thumb?*`, (route) => route.fulfill({ status: 404 }));
  await page.route(`**${base}/files/content?*`, (route) => new URL(route.request().url()).searchParams.get("path") === "/workspace/old.png"
    ? route.fulfill({ status: 404, json: { error: "/workspace/old.png is not a file" } })
    : route.fulfill({ contentType: "image/svg+xml", body: svg }));
  await page.reload();
  const run = page.locator(".marker.tool-run");
  await run.getByRole("button", { name: /tool calls/ }).click();
  for (const name of [/src\/add\.ts/, /plan\.md/, /final_z\.png/, /old\.png/]) await run.getByRole("button", { name }).click();
  // Code keeps its lines and indentation, with pi's note under it and the file's name linking into Files.
  const read = run.locator(".read-text");
  await expect(read.nth(0).locator("pre")).toHaveText(code);
  expect(await read.nth(0).locator("pre").evaluate((e) => getComputedStyle(e).whiteSpace)).toBe("pre");
  await expect(read.nth(0).locator(".read-note")).toHaveText("Showing lines 1-6 of 90");
  await expect(read.nth(0).locator(".read-note .num")).toHaveText(["1", "6", "90"]);
  await expect(read.nth(0).getByRole("link", { name: "add.ts" })).toBeVisible();
  await expect(read.nth(1).getByRole("heading", { name: "Plan" })).toBeVisible();
  await expect(read.nth(1).locator("strong")).toHaveText("Build");
  const image = run.getByRole("button", { name: "final_z.png", exact: true });
  await expect(image.getByRole("img")).toHaveAttribute("src", `${base}/files/content?path=${encodeURIComponent("/workspace/view2/final_z.png")}`);
  await expect(run.getByText("No longer in Files")).toBeVisible();
  if (process.env.SCREENSHOTS) {
    const calls = run.locator(".run-body > .marker");
    for (const [i, name] of ["code", "markdown", "image"].entries()) await calls.nth(i).screenshot({ path: `${process.env.SCREENSHOTS}/read-${name}-${page.viewportSize()!.width}.png` });
  }
  await image.click();
  await expect(page.getByRole("dialog", { name: "final_z.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await noHorizontalScroll(page);
});

test("a model with no known context window asks for it under the message, and the reply starts once it is saved", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const api = (method: string, path: string, data?: unknown) => page.evaluate(async ({ method, path, data }) => {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  }, { method, path, data });
  const u = `/api/u/${userId}`;
  const before = await api("GET", `${u}/presets`);
  const ep = await api("POST", `${u}/endpoints`, { name: "bare", kind: "local", baseUrl: `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}/bare/v1` });
  await api("PUT", `${u}/columns/general/chat`, { model: { offeringId: ep.models[0].id } });
  // SHOTS=<dir> keeps a picture of each state, for a pull request.
  const shot = async (name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${phone(page) ? 390 : 1280}.png` }); };
  try {
    await newThread(page, "General");
    await send(page, "Can you tidy up the README intro?");
    const card = page.getByRole("region", { name: "How long is bare-model's context window?" });
    await expect(card).toBeVisible();
    await expect(page.locator(".msg.user.queued").getByText("Can you tidy up the README intro?")).toBeVisible();
    const field = card.getByLabel("Context window");
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    // Typed and clamped to the most it takes.
    await field.fill("99999999");
    await field.blur();
    await expect(field).toHaveValue("10000000");
    // Not now leaves a line saying why it waits; Set it brings the card back.
    await card.getByRole("button", { name: "Not now" }).click();
    await expect(page.getByText("Not sent: bare-model's context window is unknown.")).toBeVisible();
    await expect(card).toHaveCount(0);
    await shot("context-not-now");
    await page.getByRole("button", { name: "Set it" }).click();
    await card.getByLabel("Context window").fill("262144");
    await shot("context-question");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("You said: Can you tidy up the README intro?")).toBeVisible();
    await expect(card).toHaveCount(0);
    await shot("context-answered");
    const settings = await api("GET", `${u}/offerings/${ep.models[0].id}/settings`);
    expect(settings.contextWindow).toEqual({ value: 262_144, source: "hand" });
    await noHorizontalScroll(page);
  } finally {
    const prior = before.columns.general.entries.chat;
    await api("PUT", `${u}/columns/general/chat`, prior === undefined ? { models: null } : Array.isArray(prior) ? { models: prior } : prior);
    await api("DELETE", `${u}/endpoints/${ep.id}`);
  }
});


test("with Read aloud while agent writes on, a reply can be read aloud as it streams, and the agent's stored copy takes the reading over", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  // Off by default: a reply being written has no Read aloud.
  await newThread(page, "General");
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Say this slowly");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("You said: Say this slowly")).toBeVisible();
  // The reply being written is the one turn with no stored time yet.
  await expect(page.locator(".turn").filter({ hasNot: page.locator(".who time") }).getByRole("button", { name: "Read aloud" })).toHaveCount(0);
  await expect(page.getByText("in a few pieces.")).toBeVisible({ timeout: 15_000 });

  // The setting is under Speech in Settings, Appearance.
  await page.goto(`/#/u/${encodeURIComponent(userId)}/settings/appearance`);
  const live = page.getByLabel("Read aloud while agent writes");
  await expect(live).not.toBeChecked();
  await live.click();
  await expect(live).toBeChecked();
  await shot("read-aloud-live-setting");
  await page.reload();
  await expect(page.getByLabel("Read aloud while agent writes")).toBeChecked();

  // On: Read aloud appears on the reply being written and follows it; the stored copy then owns the reading.
  await page.goBack();
  await page.goBack();
  await expect(message).toBeVisible();
  await message.fill("Say this slowly too");
  await page.getByRole("button", { name: "Send" }).click();
  const writing = page.locator(".turn").filter({ hasNot: page.locator(".who time") });
  await expect(writing.getByRole("button", { name: "Read aloud" })).toBeEnabled();
  await writing.getByRole("button", { name: "Read aloud" }).click();
  await expect(writing.getByRole("button", { name: "Stop reading" })).toBeVisible();
  await shot("read-aloud-live");
  await expect(page.getByText("You said: Say this slowly too. This reply comes from the fake cloud-model, in a few pieces.")).toBeVisible({ timeout: 20_000 });
  const stored = page.locator(".turn").last();
  await expect(stored).not.toContainText("Lyrica is thinking");
  // The reading goes on past the end of the text; the stored copy's button is the one to stop it.
  const button = stored.getByRole("button", { name: /Stop reading|Read aloud/ });
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-label")) === "Stop reading") {
    await button.click();
    await expect(stored.getByRole("button", { name: "Read aloud" })).toBeVisible();
  }
  await expect(page.locator(".turn").getByRole("button", { name: "Stop reading" })).toHaveCount(0, { timeout: 15_000 });
  await noHorizontalScroll(page);
});


test("dictation goes in at the caret, Read aloud plays the agent's reply, and a speech server that is down disables both", async ({ page, baseURL, request }) => {
  const userId = await enter(page, baseURL!);
  // The test before may have left Read aloud while agent writes on for this user.
  await page.evaluate((u) => fetch(`/api/u/${encodeURIComponent(u)}/presets`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ readAloudLive: false }) }), userId);
  await newThread(page, "General");
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  const message = page.getByLabel("Message", { exact: true });
  // With no General Dictation list, Dictation is the Private column's model, even in a cloud-profile thread.
  const mic = page.getByRole("button", { name: "Dictate" });
  await expect(mic).toBeEnabled();
  // Dictation and Read aloud selects in the drawer's Models, offering only models that transcribe or speak; a cloud pick is this thread's.
  let drawer = await openSettings(page);
  await drawer.getByRole("group", { name: "Images and speech" }).locator("summary").click();
  const dictation = drawer.getByRole("combobox", { name: "Dictation" });
  await expect(dictation.locator("option")).toHaveText(["Preset (local · whisper · speech)", "cloud · whisper · openai", "local · whisper · speech"]);
  await expect(drawer.getByLabel("Voice to cloud")).toHaveCount(0);
  // A cloud pick is the consent: no dialog.
  await dictation.selectOption({ label: "cloud · whisper · openai" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(dictation.locator("option:checked")).toHaveText("cloud · whisper · openai");
  await shot("dictation-select");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(mic).toBeEnabled();

  // Recording: the placeholder says so, and the time runs beside the mic. Escape throws the clip away.
  await mic.click();
  await expect(message).toHaveAttribute("placeholder", "Listening…");
  await expect(page.locator(".mic .elapsed")).toHaveText(/0:0[1-9]/);
  await shot("recording");
  await message.press("Escape");
  await expect(mic).toBeEnabled();
  await expect(message).toHaveValue("");
  // Enter in the box stops and transcribes; the text lands at the caret.
  await message.fill("Please note:");
  await mic.click();
  await expect(message).toHaveAttribute("placeholder", "Listening…");
  await page.waitForTimeout(500);
  await message.press("Enter");
  await expect(page.getByRole("button", { name: "Transcribing" })).toBeDisabled();
  await shot("transcribing");
  await expect(message).toHaveValue("Please note: hello from the fake", { timeout: 15_000 });
  await expect(mic).toBeEnabled();

  // Read aloud on the agent's reply is Stop reading while it plays, then comes back.
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("in a few pieces.")).toBeVisible();
  // The agent's stored copy, once it has finished (its time appears when it is stored): the one Read aloud on the page.
  await expect(page.locator(".turn .who time")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Read aloud" }).click();
  const stop = page.getByRole("button", { name: "Stop reading" });
  await expect(stop).toBeVisible();
  await shot("read-aloud");
  await expect(page.getByRole("button", { name: "Read aloud" })).toBeVisible({ timeout: 15_000 });
  await noHorizontalScroll(page);

  // On Home, what is typed while a clip is transcribed stays, with the speech at the caret.
  const thread = page.url();
  await page.evaluate((h) => { location.hash = h; }, new URL(thread.replace(/\/t\/.*/, "")).hash);
  const home = page.getByPlaceholder("Start a new thread…");
  await home.fill("Note");
  await mic.click();
  await expect(page.locator(".mic .elapsed")).toBeVisible();
  await page.waitForTimeout(500);
  let heard!: () => void;
  const held = new Promise<void>((r) => { heard = r; });
  await page.route("**/transcribe*", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Stop and transcribe" }).click();
  await expect(page.getByRole("button", { name: "Transcribing" })).toBeDisabled();
  await page.locator(".home-box textarea").pressSequentially(" for later:");
  heard();
  await expect(page.locator(".home-box textarea")).toHaveValue("Note for later: hello from the fake", { timeout: 15_000 });
  await page.unroute("**/transcribe*");
  await page.goto(thread);

  // With the speech server down, a clip's failure shows above the box and the clip is kept to try again, and the mic and Read aloud are then disabled with the reason.
  const models = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  await request.post(`${models}/speech/down`);
  try {
    await page.getByRole("button", { name: "Dictate" }).click();
    await expect(message).toHaveAttribute("placeholder", "Listening…");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Stop and transcribe" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /be reached now/ })).toBeVisible({ timeout: 15_000 });
    await shot("dictation-failed");
    await noHorizontalScroll(page);
    await message.fill("");
    await page.route("**/transcribe*", (route) => route.fulfill({ json: { text: "the same clip" } }));
    await page.getByRole("button", { name: "Transcribe again" }).click();
    await expect(message).toHaveValue("the same clip");
    await expect(page.getByRole("button", { name: "Transcribe again" })).toHaveCount(0);
    await page.unroute("**/transcribe*");
    await message.fill("");
    await page.reload();
    await expect(mic).toBeDisabled();
    await expect(mic).toHaveAttribute("title", /be reached now/);
    await expect(page.getByRole("button", { name: "Read aloud" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Read aloud" })).toHaveAttribute("title", /be reached now/);
    await shot("speech-down");
    await noHorizontalScroll(page);
    // The thread's own choice held.
    drawer = await openSettings(page);
    await drawer.getByRole("group", { name: "Images and speech" }).locator("summary").click();
    const picked = drawer.getByRole("combobox", { name: "Dictation" });
    await expect(picked.locator("option:checked")).toHaveText("cloud · whisper · openai");
    await picked.selectOption({ index: 0 });
    await expect(picked.locator("option:checked")).toHaveText("Preset (local · whisper · speech)");
  } finally {
    await request.post(`${models}/speech/up`);
  }
});


test("a speaking model's Settings drawer sets its voice and clamps its speed; General Dictation follows Private until set", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${encodeURIComponent(userId)}/models/tasks`);
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();
  // General Dictation with no list of its own shows and uses the Private column's model.
  await expect(page.locator('tr[data-task="speech.transcribe"] [data-col="Private threads"]')).toContainText("whisper");
  await expect(page.locator('tr[data-task="speech.transcribe"] [data-col="General threads"]')).toContainText("whisper");
  await expect(page.locator('tr[data-task="speech.transcribe"] [data-col="General threads"]')).toContainText("= Private");
  if (process.env.SCREENSHOTS) await page.locator('tr[data-task="speech.transcribe"]').screenshot({ path: `${process.env.SCREENSHOTS}/tasks-dictation-${page.viewportSize()!.width}.png` });
  await expect(page.locator('tr[data-task="speech.speak"] [data-col="Private threads"]')).toContainText("kokoro");
  await expect(page.locator('tr[data-task="speech.speak"] [data-col="General threads"]')).toContainText("kokoro");
  // Read aloud's picker offers only models that speak: kokoro on speech is already in the list, so nothing else is left.
  await page.locator('tr[data-task="speech.speak"] [data-col="Private threads"]').click();
  const tasks = page.getByRole("complementary", { name: "Edit Read aloud" });
  await tasks.getByRole("button", { name: "Add…" }).click();
  await expect(tasks.getByText("No models match.")).toBeVisible();
  await tasks.getByRole("button", { name: "Close" }).click();

  // The speech endpoint's models, under Models → Hosts and endpoints.
  await page.goto(`/#/u/${encodeURIComponent(userId)}/models/hosts`);
  await page.locator("li.ep-row").filter({ hasText: /^speech/ }).getByRole("button", { name: /models$/ }).click();
  // whisper's name marks it for Dictation.
  await expect(page.locator('ul[aria-label="speech models"] li').filter({ hasText: "whisper" }).locator(".pill", { hasText: "dictation" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.locator('ul[aria-label="speech models"]').screenshot({ path: `${process.env.SCREENSHOTS}/model-list-dictation-${page.viewportSize()!.width}.png` });
  await page.getByRole("button", { name: "kokoro settings" }).first().click();
  const drawer = page.getByRole("complementary", { name: "kokoro settings" });
  await drawer.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const english = drawer.getByLabel("English");
  await expect(english).toHaveValue("");
  await english.selectOption("af_heart");
  await expect(drawer.getByRole("group", { name: /^Voice/ })).toContainText("yours");
  const speed = drawer.getByRole("spinbutton");
  await speed.fill("9");
  await speed.press("Enter");
  await expect(speed).toHaveValue("4");
  await expect(drawer.getByRole("group", { name: /^Speed/ })).toContainText("yours");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/voice-drawer-${page.viewportSize()!.width}.png` });
  // Reset takes each section back to the shared or default value.
  await drawer.getByRole("group", { name: /^Speed/ }).getByRole("button", { name: "Reset" }).click();
  await expect(speed).toHaveValue("");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toHaveCount(0);
});


test("the thread drawer's Read aloud has a Settings link opening the voice drawer of the column's model, or of the thread's pick; Escape closes that drawer first", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  // The dictation test leaves the speech server marked down for a while, so nothing answers Read aloud: reading its models again says it is up.
  await page.evaluate(async (base) => {
    const eps = await (await fetch(`${base}/endpoints`)).json() as { id: string; name: string }[];
    for (const ep of eps.filter((e) => e.name === "speech" || e.name === "openai")) await fetch(`${base}/endpoints/${ep.id}/discover`, { method: "POST", headers: { "content-type": "application/json" } });
  }, `/api/u/${encodeURIComponent(userId)}`);
  await newThread(page, "General");
  const drawer = await openSettings(page);
  await drawer.getByRole("group", { name: "Images and speech" }).locator("summary").click();
  const read = drawer.getByRole("combobox", { name: "Read aloud", exact: true });
  const valueOf = (label: string) => read.evaluate((el: HTMLSelectElement, label) => [...el.options].find((o) => o.text === label)?.value, label);
  const cloud = await valueOf("cloud · kokoro · openai");
  const local = await valueOf("local · kokoro · speech");
  expect(cloud && local && cloud !== local).toBeTruthy();
  const link = drawer.getByRole("button", { name: "kokoro settings" });
  const voice = page.getByRole("complementary", { name: "kokoro settings" });
  const opened = () => page.waitForRequest((r) => /\/offerings\/[^/]+\/settings$/.test(r.url())).then((r) => decodeURIComponent(r.url().split("/offerings/")[1]!.split("/")[0]!));

  // Nothing picked: the General column's model, kokoro on the cloud endpoint.
  await expect(read).toHaveValue("");
  let asked = opened();
  await link.click();
  expect(await asked).toBe(cloud);
  await voice.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await expect(voice.getByLabel("English")).toBeVisible();
  await noHorizontalScroll(page);
  await page.keyboard.press("Escape");
  await expect(voice).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(link).toBeFocused();

  // The thread's own pick: the link follows it.
  await read.selectOption(local!);
  await expect(read).toHaveValue(local!);
  const media = drawer.getByRole("group", { name: "Images and speech" }).locator("summary");
  await media.press("Enter");
  await expect(read).toBeHidden();
  await media.press("Space");
  await expect(read).toHaveValue(local!);
  asked = opened();
  await link.click();
  expect(await asked).toBe(local);
  await voice.getByRole("button", { name: "Close" }).click();
  await expect(voice).toHaveCount(0);
  await read.selectOption("");
  await expect(read).toHaveValue("");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toHaveCount(0);
});


test("Read aloud's Voice select lists every voice that speaks all its model's languages, and one on another model switches Read aloud to it; a model with a voice per language has a select per language", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const base = `/api/u/${encodeURIComponent(userId)}`;
  // Two more endpoints on the fake speech server, their kokoro given voices that speak English and Mandarin alike, as Qwen3-TTS's do.
  const ids = await page.evaluate(async (base) => {
    const json = { "content-type": "application/json" };
    const eps = await (await fetch(`${base}/endpoints`)).json() as { id: string; name: string; baseUrl: string }[];
    const speech = eps.find((e) => e.name === "speech")!;
    await fetch(`${base}/endpoints/${speech.id}/discover`, { method: "POST", headers: json });
    const made: Record<string, string> = {};
    for (const [name, voices] of [["customvoice", ["Sohee", "Ryan"]], ["clone", ["Friend"]]] as const) {
      const ep = await (await fetch(`${base}/endpoints`, { method: "POST", headers: json, body: JSON.stringify({ name, kind: "local", baseUrl: speech.baseUrl }) })).json() as { id: string };
      const found = await (await fetch(`${base}/endpoints/${ep.id}/discover`, { method: "POST", headers: json })).json() as { models: { id: string; modelId: string }[] };
      const kokoro = found.models.find((m) => m.modelId === "kokoro")!.id;
      await fetch(`${base}/offerings/${kokoro}`, { method: "PATCH", headers: json, body: JSON.stringify({ speak: { voices: voices.flatMap((id) => [{ id, language: "en" }, { id, language: "zh" }]) } }) });
      made[name] = ep.id;
    }
    return made;
  }, base);
  try {
    await newThread(page, "General");
    const drawer = await openSettings(page);
    await drawer.getByRole("group", { name: "Images and speech" }).locator("summary").click();
    const read = drawer.getByRole("combobox", { name: "Read aloud", exact: true });
    const voice = drawer.getByRole("combobox", { name: "Voice", exact: true });
    await read.selectOption({ label: "local · kokoro · customvoice" });
    // One select: this model's voices first, then the other model's, each group named as in Read aloud.
    await expect(voice.locator("optgroup").first()).toHaveAttribute("label", "kokoro · customvoice");
    await expect(voice.locator("optgroup").nth(1)).toHaveAttribute("label", "kokoro · clone");
    await expect(voice.locator("option")).toHaveText(["Default", "Sohee", "Ryan", "Friend"]);
    await expect(drawer.getByRole("combobox", { name: "English", exact: true })).toHaveCount(0);
    await voice.selectOption({ label: "Ryan" });
    await expect(voice.locator("option:checked")).toHaveText("Ryan");
    await expect(read.locator("option:checked")).toHaveText("local · kokoro · customvoice");
    // Friend lives on the other model: picking it switches Read aloud there.
    await voice.selectOption({ label: "Friend" });
    await expect(read.locator("option:checked")).toHaveText("local · kokoro · clone");
    await expect(voice.locator("option:checked")).toHaveText("Friend");
    await expect(voice.locator("optgroup").first()).toHaveAttribute("label", "kokoro · clone");
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await voice.evaluate((el) => el.scrollIntoView({ block: "center" }));
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/voice-select-${page.viewportSize()!.width}.png` });
    // Back to the model whose voices speak one language each: a select per language, named for it.
    await read.selectOption({ label: "local · kokoro · speech" });
    await expect(voice).toHaveCount(0);
    await expect(drawer.getByRole("combobox", { name: "English", exact: true })).toBeVisible();
    await expect(drawer.getByRole("combobox", { name: "Mandarin", exact: true })).toBeVisible();
    await read.selectOption("");
    await drawer.getByRole("button", { name: "Close" }).click();
  } finally {
    await page.evaluate(async ([base, ids]) => {
      for (const id of Object.values(ids)) await fetch(`${base}/endpoints/${id}`, { method: "DELETE" });
    }, [base, ids] as const);
  }
});

test("the live browser scales input to the page, asks before sending a form and resumes the turn", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Read the page");
  await expect(page.getByText("You said: Read the page")).toBeVisible();
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`;
  const origin = "https://shop.example";
  const p = { requestId: "test", toolCallId: "browse", tool: "browse", browserSite: origin, args: {}, askedAt: new Date().toISOString() };
  const image = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 1280; c.height = 720;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = "#333";
    ctx.font = "32px sans-serif";
    ctx.fillText("Sign in", 580, 360);
    return c.toDataURL("image/jpeg").split(",")[1];
  });
  let resumed = false, form = false, held = false;
  let acknowledge!: () => void;
  const receipt = new Promise<void>((resolve) => { acknowledge = resolve; });
  let hold: Promise<void> | undefined;
  const events: { kind: string; x: number; y: number; text: string; allow?: boolean }[] = [];
  await page.route(`**${base}/events`, (route) => route.fulfill({ contentType: "text/event-stream",
    body: `event: hello\ndata: ${JSON.stringify({ type: "hello", busy: !resumed, queued: [], permissions: resumed ? [] : [p], making: [] })}\n\n` }));
  await page.route(`**${base}/permissions/test/browser`, async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "resume") {
      resumed = true;
      return route.fulfill({ json: { ok: true } });
    }
    for (const ev of body.events) {
      events.push(ev);
      if (ev.key === "Enter") form = true;
      if (ev.kind === "form") {
        form = false;
        await receipt;
      }
    }
    if (hold) { held = true; await hold; }
    return route.fulfill({ json: { origin, width: 1280, height: 720, image, post: form ? { method: "POST", id: 5, origin } : undefined } });
  });
  await page.reload();
  await page.getByRole("button", { name: "Open browser" }).click();
  const drawer = page.getByRole("dialog", { name: origin });
  const screen = drawer.locator("canvas");
  await expect(screen).toBeVisible();
  await noHorizontalScroll(page);
  if (phone(page)) await screen.tap();
  else await screen.click();
  await expect.poll(() => events.length).toBeGreaterThan(0);
  expect(events[0]?.kind).toBe(phone(page) ? "click" : "down");
  expect(Math.abs(events[0]!.x - 640)).toBeLessThan(5);
  expect(Math.abs(events[0]!.y - 360)).toBeLessThan(5);
  await drawer.getByRole("button", { name: "Zoom" }).click();
  expect((await screen.boundingBox())!.width).toBeGreaterThanOrEqual(1280);
  await drawer.getByRole("button", { name: "Fit" }).click();
  await drawer.getByRole("button", { name: "Keyboard" }).click();
  await page.keyboard.insertText("hello");
  // A phone's keyboard or an input method makes a word first: only the finished word goes, once.
  const cdp = await page.context().newCDPSession(page);
  const typed = () => events.filter((e) => e.kind === "text").map((e) => e.text);
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.insertText", { text: "你" });
  await expect.poll(typed).toEqual(["hello", "你"]);
  // Pressing a button ends a word still being made, before the button's own key.
  await cdp.send("Input.imeSetComposition", { text: "wor", selectionStart: 3, selectionEnd: 3 });
  await drawer.getByRole("button", { name: "Enter" }).click();
  const resume = drawer.getByRole("button", { name: "Resume" });
  await expect(drawer.getByText("Send this form", { exact: false })).toBeVisible();
  expect(typed()).toEqual(["hello", "你", "wor"]);
  await expect(resume).toBeDisabled();
  // Presses made while a frame is on its way outlast that frame, which still shows the form; the last press counts.
  let release!: () => void;
  hold = new Promise((resolve) => { release = resolve; });
  await expect.poll(() => held).toBe(true);
  await drawer.getByRole("button", { name: "Don’t send" }).click();
  await drawer.getByRole("button", { name: "Send form" }).click();
  hold = undefined;
  release();
  // The decision has left the queue. A late cancellation can no longer change it.
  await expect.poll(() => events.some((e) => e.kind === "form")).toBe(true);
  await expect(drawer.getByRole("button", { name: "Don’t send" })).toBeDisabled();
  await expect(drawer.getByRole("button", { name: "Send form" })).toBeDisabled();
  await expect(resume).toBeDisabled();
  await noHorizontalScroll(page);
  acknowledge();
  await expect(resume).toBeEnabled();
  expect(events.filter((e) => e.kind === "form").map((e) => e.allow)).toEqual([true]);
  await resume.click();
  await expect.poll(() => resumed).toBe(true);
  await expect(drawer).toHaveCount(0);
});

test("a card for a tool other than bash lists every argument, so a page bundle shows the file it reads and the one it writes", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Bundle the page");
  await expect(page.getByText("You said: Bundle the page")).toBeVisible();
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`;
  const p = { requestId: "bundle", toolCallId: "bundle", tool: "page", args: { action: "bundle", path: "/shared/site/index.html", out: "/shared/site/index.single.html" }, askedAt: new Date().toISOString() };
  await page.route(`**${base}/events`, (route) => route.fulfill({ contentType: "text/event-stream",
    body: `event: hello\ndata: ${JSON.stringify({ type: "hello", busy: true, queued: [], permissions: [p], making: [] })}\n\n` }));
  await page.reload();
  const card = page.locator(".permission");
  await expect(card).toContainText("bundle");
  await expect(card).toContainText("/shared/site/index.html");
  await expect(card).toContainText("/shared/site/index.single.html");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bundle-${page.viewportSize()!.width}.png` });
});
