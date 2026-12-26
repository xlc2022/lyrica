// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// Around a chat's messages: the composer and header, search, memory, settings, accounts, machines and users,
// project threads and subagents, and the sources and pictures a reply links to. Split from web-chat.spec.ts so
// that the two run side by side in CI (docs/ci.md). Tests run in order on this file's own lyricad per size.
import { expect, test, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, togglePrivate, threadIdOf, sendTo, hitHeight, noHorizontalScroll, needsSandbox } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

test("the composer's draft survives a reload, goes once sent, and stays with its thread", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const box = page.getByLabel("Message", { exact: true });
  const draftCall = (method: string) => page.waitForResponse((r) => r.url().endsWith("/draft") && r.request().method() === method);
  const saved = draftCall("PUT");
  await box.fill("Half a thought");
  await saved;
  let loaded = draftCall("GET");
  await page.reload();
  await loaded;
  await expect(box).toHaveValue("Half a thought");

  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("You said: Half a thought")).toBeVisible();
  loaded = draftCall("GET");
  await page.reload();
  await loaded;
  await expect(page.locator(".msg.user").getByText("Half a thought")).toBeVisible();
  await expect(box).toHaveValue("");

  // Another thread's box starts empty, and the first thread's text isn't written into it.
  await box.fill("Only for the first thread");
  await draftCall("PUT");
  loaded = draftCall("GET");
  await newThread(page, "General");
  await loaded;
  await expect(box).toHaveValue("");
  loaded = draftCall("GET");
  await page.reload();
  await loaded;
  await expect(box).toHaveValue("");
});

test("a file attached from the Files page goes under the unsent draft", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  const box = page.getByLabel("Message", { exact: true });
  const saved = page.waitForResponse((r) => r.url().endsWith("/draft") && r.request().method() === "PUT");
  await box.fill("A long note");
  await saved;
  // What Attach to message leaves for the thread where the Files page has no box beside it, as on a phone.
  await page.evaluate((req) => sessionStorage.setItem("lyrica.attach", JSON.stringify(req)),
    { base: `/api/u/${encodeURIComponent(userId)}/threads/general/${encodeURIComponent(threadIdOf(page.url()))}`, paths: ["/workspace/photo.txt"] });
  await page.reload();
  await expect(box).toHaveValue("A long note\n/workspace/photo.txt\n");
});

test("after a reply the header's Context shows the percent, and its popover lists the parts", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const facts = page.locator(".thread-head .tfacts");
  await expect(facts.getByRole("button", { name: /^Context/ })).toHaveCount(0);
  await send(page, "How full is it");
  await expect(page.getByText("You said: How full is it")).toBeVisible();
  // From the stream's context event, without a reload.
  const meter = facts.getByRole("button", { name: /^Context \d+%$/ });
  await expect(meter).toBeVisible();
  await expect(meter.locator(".num")).toHaveCSS("font-family", /Plex Mono|monospace/);
  await meter.click();
  const popover = page.getByRole("dialog", { name: "Context" });
  for (const name of ["Conversation", "Free"]) {
    const row = popover.getByRole("listitem").filter({ hasText: new RegExp(`^${name}`) });
    await expect(row.locator(".num")).toHaveText(/^[\d,]+$/);
  }
  await expect(popover.getByText(/^Measured /)).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/context-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);

  // Near the window's right edge, as in a side panel, the popover slides left to stay inside it.
  if (!phone(page)) {
    await meter.evaluate((el) => Object.assign(el.parentElement!.style, { position: "fixed", right: "20px", top: "120px" }));
    await meter.click();
    const box = (await popover.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(16);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width - 16 + 0.5);
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/context-edge-${page.viewportSize()!.width}.png` });
    await page.keyboard.press("Escape");

    // In a pane narrower than the popover, as in the panel beside a chat, it overlaps the pane to its left rather than being cut.
    await meter.evaluate((el) => {
      el.parentElement!.removeAttribute("style");
      Object.assign(el.closest<HTMLElement>(".main")!.style, { width: "260px", justifySelf: "end" });
    });
    await meter.click();
    const wide = (await popover.boundingBox())!;
    const main = (await page.locator(".main").filter({ has: meter }).boundingBox())!;
    expect(wide.x).toBeLessThan(main.x);
    expect(await popover.evaluate((el, x) => el.contains(document.elementFromPoint(x, el.getBoundingClientRect().top + 12)), wide.x + 4)).toBe(true);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/context-overlap-${page.viewportSize()!.width}.png` });
    await page.keyboard.press("Escape");
  }
});

test("the agent's compaction card and the stored marker open to the summary, closed until tapped", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  // Private, so the general threads of later tests don't recall these messages.
  await newThread(page, "Private");
  await send(page, "Plant the tomatoes first");
  await expect(page.getByText("You said: Plant the tomatoes first")).toBeVisible();
  // Over the 20k tokens Pi keeps, so the first exchange is compacted.
  await send(page, `Notes on the beds. ${"The beds are by the fence. ".repeat(4500)}`);
  await expect(page.getByText("You said: Notes on the beds.")).toBeVisible();
  // Long enough (400 characters) to be the agent's own summary rather than notes for Pi's own.
  const summary = `We are planning the garden. ${"The tomatoes go in the sunny bed by the fence, and the beans follow. ".repeat(7)}Open question: when to water.`;
  await send(page, `compact: ${summary}`);
  await expect(page.getByText("Compacting.")).toBeVisible();
  const card = page.locator(".compaction");
  const head = card.getByRole("button", { name: "Compaction" });
  await expect(head).toHaveAttribute("aria-expanded", "false");
  await expect(card.getByText("Open question: when to water.")).toHaveCount(0);
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByText("Open question: when to water.")).toBeVisible();
  // The stored compaction, once the messages reload after the turn.
  const marker = page.locator('.marker[data-type="compacted"] > button');
  await expect(marker).toHaveText(/^Compacted · \S+/);
  await expect(marker).toHaveAttribute("aria-expanded", "false");
  await expect(marker.locator(".num").first()).toHaveCSS("font-family", /Plex Mono|monospace/);
  await marker.click();
  await expect(page.locator('.marker[data-type="compacted"] .marker-body')).toContainText("Open question: when to water.");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/compaction-${page.viewportSize()!.width}.png`, fullPage: true });
});

test("a thread's checklist: Checklist and its count after Context, a popover of the steps with their marks that a new list redraws in place, the child's card in its parent, and Checklists off in Appearance hides it", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "start: Seed tray");
  await expect(page.getByText("Started it.")).toBeVisible();
  const parentUrl = page.url();
  const card = page.locator(".threads-card");
  const childId = threadIdOf((await card.getByRole("link", { name: "Open" }).getAttribute("href"))!);
  const childUrl = `/#/u/${userId}/t/general/${encodeURIComponent(childId)}`;
  await expect(card.locator(".tcard-count")).toHaveCount(0);

  // In the child: the agent's checklist arrives on the stream and shows after Context, its count in mono; its call is a marker, not a card.
  await page.goto(childUrl);
  await expect(page.getByRole("heading", { level: 1, name: "Seed tray" })).toBeVisible();
  const facts = page.locator(".thread-head .tfacts");
  const fact = facts.getByRole("button", { name: /^Checklist/ });
  await expect(fact).toHaveCount(0);
  await send(page, "steps: done Fill the tray; doing Sow the seeds; todo Label the rows");
  await expect(page.getByText("Checklist set.")).toBeVisible();
  await expect(fact).toHaveText(/^Checklist 1 of 3/);
  await expect(fact.locator(".num")).toHaveText(["1", "3"]);
  await expect(fact.locator(".num").first()).toHaveCSS("font-family", /Plex Mono|monospace/);
  await expect(facts.getByRole("button", { name: /^Context/ })).toBeVisible();
  const words = await facts.evaluate((el) => [...el.querySelectorAll("button")].map((b) => b.textContent!.trim().split(" ")[0]));
  expect(words.indexOf("Checklist")).toBe(words.indexOf("Context") + 1);
  await expect(page.locator(".threads-card")).toHaveCount(0);
  if (phone(page)) expect(await hitHeight(fact)).toBeGreaterThanOrEqual(44);

  // The popover: the steps in order, each a mark in mono (hidden from screen readers, which read its word) and its text.
  await fact.click();
  const pop = page.getByRole("dialog", { name: "Checklist" });
  const items = pop.getByRole("listitem");
  const marks = items.locator(".step-mark");
  await expect(marks).toHaveText(["✓", "✱", "○"]);
  await expect(marks.first()).toHaveAttribute("aria-hidden", "true");
  await expect(marks.first()).toHaveCSS("font-family", /Plex Mono|monospace/);
  await expect(items.locator(".sr-only")).toHaveText(["Done", "Doing", "To do"]);
  await expect(items).toContainText(["Fill the tray", "Sow the seeds", "Label the rows"]);
  // Done muted, the doing mark in the accent, to do in the normal colour: three colours.
  expect(new Set(await marks.evaluateAll((els) => els.map((el) => getComputedStyle(el).color))).size).toBe(3);
  await expect(pop.getByRole("button")).toHaveCount(0);
  await expect(pop.getByRole("heading")).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/checklist-facts-${page.viewportSize()!.width}.png` });

  // A new list (as from another tab) redraws the fact and the open popover in place.
  await sendTo(page, userId, childId, "steps: done Fill the tray; done Sow the seeds; doing Label the rows");
  await expect(marks).toHaveText(["✓", "✓", "✱"]);
  await expect(fact).toHaveText(/^Checklist 2 of 3/);
  await expect(pop).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await page.reload();
  await expect(fact).toHaveText(/^Checklist 2 of 3/);

  // The child's card in its parent: the count opens the same popover, and the step under way is its first line.
  await page.goto(parentUrl);
  const count = card.getByRole("button", { name: "Checklist, 2 of 3 steps done" });
  await expect(count).toHaveAttribute("title", "Checklist");
  await expect(count.locator(".num")).toHaveText(["2", "3"]);
  await expect(card.locator(".tcard-step")).toContainText("Label the rows");
  await expect(card.locator(".tcard-step .step-mark")).toHaveText("✱");
  if (phone(page)) expect(await hitHeight(count)).toBeGreaterThanOrEqual(44);
  await count.click();
  await expect(pop.getByRole("listitem")).toHaveCount(3);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/checklist-child-card-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  // The sidebar rows show nothing.
  await expect(page.locator(".side").getByText("2 of 3")).toHaveCount(0);

  // Checklists off in Appearance: no thread shows one. On again, the stored list is back.
  await page.goto(`/#/u/${userId}/settings/appearance`);
  const on = page.getByRole("checkbox", { name: "Checklists" });
  await expect(on).toBeChecked();
  await expect(page.locator("label.switch").filter({ has: on })).toHaveAttribute("title", "Off: no thread shows a checklist and the agent isn't offered one.");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/checklist-switch-${page.viewportSize()!.width}.png` });
  // It saves at once: the box follows the saved setting.
  await on.click();
  await expect(on).not.toBeChecked();
  await page.goto(parentUrl);
  await expect(page.getByText("Child thread: Seed tray")).toBeVisible();
  await expect(card.locator(".tcard-count, .tcard-step")).toHaveCount(0);
  await page.goto(childUrl);
  await expect(page.getByRole("heading", { level: 1, name: "Seed tray" })).toBeVisible();
  await expect(fact).toHaveCount(0);
  await page.goto(`/#/u/${userId}/settings/appearance`);
  await on.click();
  await expect(on).toBeChecked();
  await page.goto(childUrl);
  await expect(fact).toHaveText(/^Checklist 2 of 3/);
});

test("coming back to a thread while the agent reasons shows the reasoning from its start", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // "think slowly:" reasons a sentence every 300 ms for about 4 s before the reply.
  await send(page, "think slowly: about the kettle");
  const reasoning = page.getByRole("button", { name: "Show reasoning" });
  await reasoning.click();
  await expect(page.locator(".thought")).toContainText("Step 2 of my reasoning.");
  const thread = page.url();

  // The person opens another page, and comes back while the reasoning goes on.
  const side = page.getByRole("complementary", { name: "Threads" });
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await side.getByRole("link", { name: /^Notifications/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();
  await page.waitForTimeout(700);
  await page.goto(thread);
  await page.getByRole("button", { name: "Show reasoning" }).click();
  const thought = page.locator(".thought");
  await expect(thought).toContainText("Step 5 of my reasoning.");
  // From its first sentence, not from where the person came back, and only once.
  await expect(thought).toHaveText(/^Step 1 of my reasoning\. Step 2 of my reasoning\. /);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/reasoning-back-${page.viewportSize()!.width}.png` });
  expect((await thought.textContent())!.match(/Step 1 of/g)).toHaveLength(1);
  // The stored reply keeps the whole reasoning too, still open: the stored copy replacing the live one doesn't close it.
  await expect(page.getByText("You said: think slowly")).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide reasoning" })).toBeVisible();
  await expect(page.locator(".thought")).toHaveText(/^Step 1 of my reasoning\. [\s\S]*Step 12 of my reasoning\.\s*$/);

  // The next reply reasons in the same words, and stays closed: only the reasoning the person opened is open, stored too.
  await send(page, "think slowly: about the tea");
  const next = page.getByRole("region", { name: /^Lyrica/ }).filter({ hasText: "You said: think slowly: about the tea" });
  await expect(next.locator(".who time")).toBeVisible({ timeout: 15_000 });
  await expect(next.getByRole("button", { name: "Show reasoning" })).toBeVisible();
  await expect(page.locator(".thought")).toHaveCount(1);
});

test("open reasoning wraps inside its box, long paths and unbroken lines too", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "think wide: about the downloads");
  await expect(page.getByText("in a few pieces.")).toBeVisible();
  await page.getByRole("button", { name: "Show reasoning" }).click();
  const body = page.locator(".marker[data-type=thinking] .marker-body");
  await expect(body.locator(".thought")).toContainText('"download_1"');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/reasoning-${phone(page) ? 390 : 1280}.png` });
  // Nothing in the box reaches past its right edge.
  const past = (el: Element) => Math.max(...[...el.querySelectorAll("*")].map((c) => c.getBoundingClientRect().right)) - el.getBoundingClientRect().right;
  expect(await body.evaluate(past)).toBeLessThanOrEqual(0);
  await noHorizontalScroll(page);

  // A tool call's open marker keeps a long address inside its box too.
  const path = Array.from({ length: 12 }, (_, i) => `part_${i}`).join("/");
  await send(page, `fetch: http://127.0.0.1:9/${path}`);
  await expect(page.getByText("Read them.")).toBeVisible();
  const tool = page.locator(".marker[data-type=tool]").filter({ hasText: "web_fetch" });
  await tool.getByRole("button").click();
  await expect(tool.locator(".marker-body")).toContainText("part_11");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/tool-${phone(page) ? 390 : 1280}.png` });
  expect(await tool.locator(".marker-body").evaluate(past)).toBeLessThanOrEqual(0);
  await noHorizontalScroll(page);
});

test("each message shows when it was sent in mono after its name, the agent's reply once it is stored, and on a phone the header line stays on one line", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // "slowly" keeps the agent's reply streaming for about 6 s, long enough to look at it.
  await send(page, "What time is it, slowly, and take your time over the answer, because there is no hurry today and the roast still needs an hour in the oven before anyone sits down");
  await expect(page.getByText("You said: What time")).toBeVisible();
  // While the agent's reply streams it is the only turn and has no time yet (the writing dots show only after a non-text part); read in one go, so the turn can't end in between.
  expect(await page.evaluate(() => {
    const turns = [...document.querySelectorAll(".turn")];
    return turns.length > 0 && turns.every((t) => !t.querySelector(".who time"));
  })).toBe(true);

  const mine = page.locator(".msg.user .who");
  const agentWho = page.locator(".turn .who");
  // Stored: both header lines have a time after the name, the agent's after the model, in mono, with the whole date as its tooltip.
  for (const who of [mine, agentWho]) {
    const time = who.locator("time");
    await expect(time).toHaveText(/^\d\d:\d\d$/);
    await expect(time).toHaveClass(/\bnum\b/);
    await expect(time).toHaveCSS("font-family", /Plex Mono|monospace/);
    await expect(time).toHaveAttribute("datetime", /^\d{4}-\d\d-\d\dT/);
    await expect(time).toHaveAttribute("title", /\d{4}.*\d\d:\d\d$/);
  }
  await expect(mine).toHaveText(/^[^·]+ · \d\d:\d\d$/);
  await expect(agentWho).toHaveText(/^Lyrica · cloud-model · \d\d:\d\d$/);

  // Nothing wraps on a phone: the name and the time are on one row, today's time and another day's, the widest.
  // Polled, because the header reflows while the agent's stored reply and the mono font come in; a line that stays wrapped still fails.
  const oneLine = async () => {
    if (!phone(page)) return;
    for (const who of [mine, agentWho]) {
      await expect.poll(async () => {
        const [time, line] = await Promise.all([who.locator("time").boundingBox(), who.boundingBox()]);
        return !!time && !!line && Math.abs(time.y - line.y) < time.height && line.height < time.height * 2;
      }).toBe(true);
    }
  };
  await oneLine();
  await noHorizontalScroll(page);
  await page.clock.setFixedTime(new Date(Date.now() + 3 * 864e5));
  await page.reload();
  for (const who of [mine, agentWho]) await expect(who.locator("time")).toHaveText(/^(\d{1,2} [A-Z][a-z]{2}|[A-Z][a-z]{2} \d{1,2}) \d\d:\d\d$/);
  await oneLine();
  await noHorizontalScroll(page);
});

test("Search finds messages by a rare word, marks it, and a hit opens its thread at that message", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const word = `quillwort${Date.now() % 100_000}`;
  await send(page, `The ${word} key is under the blue pot.`);
  await expect(page.getByText(`You said: The ${word} key`)).toBeVisible();
  await send(page, `And the ${word} gate code is 4417.`);
  await expect(page.getByText(`You said: And the ${word} gate`)).toBeVisible();
  // Somewhere else, so the hit has a thread to open.
  await newThread(page, "General");

  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  const side = page.getByRole("complementary", { name: "Threads" });
  await side.getByText("Search", { exact: true }).click();
  const box = side.getByRole("searchbox", { name: "Search titles and messages" });
  await expect(box).toHaveAttribute("placeholder", "Search titles and messages");
  await box.fill(word);
  // The agent's two replies and the user's two messages, newest first: three, then "1 more in this thread".
  const hits = side.locator(".hit");
  await expect(hits).toHaveCount(3);
  await expect(hits.first().locator("mark")).toHaveText(word);
  await expect(hits.first().locator(".when")).toHaveCSS("font-family", /Plex Mono|monospace/);
  await side.getByRole("button", { name: "1 more in this thread" }).click();
  await expect(hits).toHaveCount(4);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/search-${page.viewportSize()!.width}.png` });

  // Escape clears the query, and the list is back; a word nobody wrote matches nothing.
  await box.press("Escape");
  await expect(box).toHaveValue("");
  await expect(hits).toHaveCount(0);
  await box.fill(`${word}x nowhere`);
  await expect(side.getByText("Nothing matches.")).toBeVisible();
  await box.fill(word);
  await side.getByRole("button", { name: "1 more in this thread" }).click();

  // The user's first message opens its thread there, the message briefly marked.
  const first = hits.filter({ has: page.locator(".by", { hasText: /^you$/ }) }).filter({ hasText: "under the blue pot" });
  await expect(first).toHaveCount(1);
  await first.click();
  const landed = page.locator(".msg.user.flash");
  await expect(landed).toContainText(`The ${word} key is under the blue pot.`);
  await expect(landed).toBeInViewport();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();

  // The Sort menu's Hidden says what it leaves out.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(side.locator(".showing label").filter({ hasText: "Hidden" })).toHaveAttribute("title", "Hidden threads are left out of the list and of search.");
});

test("Search closes when another page is opened, a second page of one area too, clears its query, and opens again for the next search", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General"); // one titled "New thread", for the search that follows
  const side = page.getByRole("complementary", { name: "Threads" });
  const box = side.getByRole("searchbox", { name: "Search titles and messages" });
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();

  // Opened, and used for a word nobody wrote.
  await side.getByText("Search", { exact: true }).click();
  await box.fill("nowhere at all");
  await expect(side.getByText("Nothing matches.")).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/search-open-${page.viewportSize()!.width}.png` });

  // Another page closes the field and clears its query, so the list there is the list again.
  await side.getByRole("link", { name: /^Notifications/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(box).toBeHidden();
  await expect(side.getByText("Nothing matches.")).toHaveCount(0);
  if (process.env.SCREENSHOTS) {
    // The drawer slides in, so the capture waits for it to settle.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/search-closed-${page.viewportSize()!.width}.png` });
  }

  // It opens again, and searches: the field is closed by leaving, not by using it once.
  await side.getByText("Search", { exact: true }).click();
  await expect(box).toBeVisible();
  await box.fill("New thread");
  await expect(side.locator(".thread").first()).toBeVisible();
  await expect(side.getByText("Nothing matches.")).toHaveCount(0);
  await noHorizontalScroll(page);

  // A second page of one area closes it too: Models and its pages are one route kind.
  if (phone(page)) await side.getByRole("button", { name: "Hide threads" }).click();
  await page.goto(`/#/u/${userId}/models`);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await side.getByText("Search", { exact: true }).click();
  await box.fill("nowhere at all");
  await expect(side.getByText("Nothing matches.")).toBeVisible();
  if (phone(page)) await side.getByRole("button", { name: "Hide threads" }).click();
  await page.getByRole("navigation", { name: "Models pages" }).getByRole("link", { name: "Hosts and endpoints" }).click();
  await expect(page).toHaveURL(/\/models\/hosts$/);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(box).toBeHidden();
  await expect(side.getByText("Nothing matches.")).toHaveCount(0);
});

/** Adds a page from the Memory screen, a line at a time, and waits for each line to show. */
async function addPage(page: Page, userId: string, title: string, lines: string, pool?: "private"): Promise<string> {
  await page.goto(`/#/u/${userId}/memory${pool ? `/${pool}` : ""}`);
  if (pool) await expect(page.getByRole("group", { name: "Scope" }).getByRole("button", { name: "Private" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "New page" }).click();
  const form = page.locator("form.new-page");
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Summary").fill("A fixture page.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  const article = page.locator("article.mem-item");
  await expect(article.getByRole("heading", { name: title })).toBeVisible();
  for (const line of lines.split("\n")) {
    await article.getByRole("button", { name: "Add line" }).click();
    await article.getByLabel("New line").fill(line);
    await article.getByRole("button", { name: "Add", exact: true }).click();
    await expect(article.getByRole("list", { name: "Lines" })).toContainText(line.slice(0, 20));
  }
  return page.url();
}

test("the Memory page: the scope's counts, Pages, WAKE and Journal, and Sort by Last changed or Title", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await addPage(page, userId, "Fixture kettle b", "The kettle whistles.");
  await addPage(page, userId, "Fixture kettle a", "The kettle is copper.");
  await page.goto(`/#/u/${userId}/memory`);
  await expect(page.locator(".head")).toContainText(/\d+ pages? · \d+ lines?/);
  const scope = page.getByRole("group", { name: "Scope" });
  await expect(scope.getByRole("button")).toHaveText(["General", "Private", "Projects"]);
  await expect(scope.getByRole("button", { name: "General" })).toHaveAttribute("aria-pressed", "true");
  const layers = page.getByRole("group", { name: "Layer" });
  await expect(layers.getByRole("button")).toHaveText(["Pages", "WAKE", "Journal"]);
  const sort = page.getByRole("combobox", { name: "Sort" });
  await expect(sort).toHaveValue("changed");
  await expect(sort.locator("option")).toHaveText(["Last changed", "Title"]);
  // Other tests' pages share this lyricad: only the two added here are compared.
  const rows = page.getByRole("region", { name: "Browse memory" }).locator(".mem-list a", { hasText: "Fixture kettle" });
  await expect(rows.first()).toContainText("Fixture kettle a");
  await sort.selectOption("title");
  await expect(rows.first()).toContainText("Fixture kettle a");
  await expect(rows.nth(1)).toContainText("Fixture kettle b");
  // WAKE is one text: no order to pick.
  await layers.getByRole("button", { name: "WAKE" }).click();
  await expect(sort).toHaveCount(0);
  // The memory actions are General's or Private's: Export… and Import….
  await page.getByRole("button", { name: "Memory actions" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Export…", "Import…"]);
  await noHorizontalScroll(page);
});

test("a line can be added, edited, restored from its History and deleted", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/memory-${name}-${page.viewportSize()!.width}.png` }); };
  await addPage(page, userId, "Backups", "The backup job on node 2 runs at night.");
  const article = page.locator("article.mem-item");
  const line = article.locator(".ln", { hasText: "backup job" });
  // A line the user wrote says so, and the page's facts count it against the cap.
  await expect(line.locator(".yours")).toHaveAttribute("title", "Own line. Never changed by the agent or sleep.");
  await expect(article.locator(".tfacts")).toContainText(/1 line.*\d+ of [\d,]+ characters/);

  await line.getByRole("button", { name: "Line actions" }).click();
  await line.getByRole("menuitem", { name: "Edit" }).click();
  const box = article.getByLabel("Line", { exact: true });
  await expect(article.locator(".lnedit .num")).toHaveText(/^\d+ of [\d,]+$/);
  await box.fill("The backup job on node 2 runs at noon.");
  await article.getByRole("button", { name: "Save" }).click();
  await expect(line).toContainText("runs at noon");

  // Enter saves a new line once, however often it is pressed, and leaves an input method's own Enter alone.
  await article.getByRole("button", { name: "Add line" }).click();
  const added = article.getByLabel("New line", { exact: true });
  await added.fill("Node 3 has no backups.");
  await added.dispatchEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
  await expect(added).toBeVisible();
  let pressed = () => {};
  const twice = new Promise<void>((r) => { pressed = r; });
  await page.route("**/lines", async (route) => { await twice; await route.fallback(); });
  await added.press("Enter");
  await added.press("Enter");
  pressed();
  await expect(added).toHaveCount(0);
  await expect(article.locator(".ln", { hasText: "Node 3" })).toHaveCount(1);
  await article.locator(".ln", { hasText: "Node 3" }).getByRole("button", { name: "Line actions" }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(article.locator(".ln", { hasText: "Node 3" })).toHaveCount(0);

  // Its earlier words wait in History, newest first, with the changed words marked.
  await line.getByRole("button", { name: /^History 2$/ }).click();
  const history = line.getByLabel("History");
  await expect(history.locator("details").first().locator("ins")).toHaveText("noon.");
  await history.locator("details").nth(1).locator("summary").click();
  await shot("history");
  await history.getByRole("button", { name: "Restore" }).click();
  await expect(line.locator(".tx")).toContainText("runs at night");

  await line.getByRole("button", { name: "Line actions" }).click();
  await line.getByRole("menuitem", { name: "Delete…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Delete this line?");
  await expect(dialog).toContainText("“The backup job on node 2 runs at night.”");
  // A line the user added has no source messages to exclude.
  await expect(dialog).not.toContainText("source messages");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(article.getByText("No lines yet.")).toBeVisible();
  await shot("page");
  await noHorizontalScroll(page);
});

test("a deleted page leaves the list at once, from this tab or another", async ({ page, baseURL, context }) => {
  const userId = await enter(page, baseURL!);
  await addPage(page, userId, "Fern pots", "Fern pots go on the north sill.");
  const other = await addPage(page, userId, "Quince jam", "Quince jam wants more lemon.");
  await page.goto(`/#/u/${userId}/memory`);
  const list = page.getByRole("region", { name: "Browse memory" }).locator(".mem-list");
  await expect(list.getByText("Fern pots")).toBeVisible();
  await expect(list.getByText("Quince jam")).toBeVisible();

  // Deleted from its own page: gone from the list.
  await list.getByText("Fern pots").click();
  const article = page.locator("article.mem-item");
  await article.getByRole("button", { name: "Delete…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(list.getByText("Fern pots")).toHaveCount(0);
  await expect(list.getByText("Quince jam")).toBeVisible();

  // Deleted in another tab: this tab's list follows, and the reading pane says so.
  await list.getByText("Quince jam").click();
  await expect(article).toContainText("more lemon");
  const tab = await context.newPage();
  await tab.goto(other);
  await tab.locator("article.mem-item").getByRole("button", { name: "Delete…" }).click();
  await tab.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(tab.locator("article.mem-item")).toHaveCount(0);
  await tab.close();
  await expect(page.locator(".mem-read").getByText("Deleted.")).toBeVisible();
  // A phone shows the list or the page, not both.
  if (phone(page)) await page.getByRole("link", { name: "Memory", exact: true }).click();
  await expect(list.getByText("Quince jam")).toHaveCount(0);
  await noHorizontalScroll(page);
});

test("General memory exports as a Lyrica file of pages and imports back, adding only the lines a same-title page lacks", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await addPage(page, userId, "Marigold seeds", "Marigold seeds keep in a tin.");
  await page.goto(`/#/u/${userId}/memory`);
  await page.getByRole("button", { name: "Memory actions" }).click();
  await page.getByRole("menuitem", { name: "Export…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading")).toHaveText("Export General memory?");
  await expect(dialog).toContainText("Please note exported memory is plaintext.");
  await expect(dialog.locator(".dfacts")).toHaveText(/^\d+ pages? · \d+ lines?$/);
  const saving = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export" }).click();
  const file = await saving;
  expect(file.suggestedFilename()).toMatch(/^General memory .*\.lyrica$/);
  const path = await file.path();

  await page.getByLabel("Memory file").setInputFiles(path);
  const importing = page.getByRole("dialog");
  await expect(importing.getByRole("heading")).toHaveText("Import General memory?");
  await expect(importing.locator(".dfacts")).toContainText(/^Memory · \d+ pages? · \d+ lines?/);
  await expect(importing).toContainText("A page with the same title gets the lines it doesn't have yet. Nothing is deleted.");
  await importing.getByRole("button", { name: "Import" }).click();
  await expect(page.getByRole("status")).toContainText("Nothing new");
  await expect(page.getByRole("status")).toContainText("already here");
  await page.getByRole("button", { name: "Done" }).click();
  await noHorizontalScroll(page);
});

test("turning Show private off hides an open private thread and private memory", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const memoryUrl = await addPage(page, userId, "Garden", "A private line about the garden.", "private");

  await newThread(page, "Private");
  await send(page, "A private hello");
  await expect(page.getByText("You said: A private hello")).toBeVisible();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await togglePrivate(page);
  if (phone(page)) await page.locator(".scrim").first().click({ position: { x: 370, y: 400 } });
  await expect(page.getByRole("heading", { name: "Private is hidden" })).toBeVisible();
  await expect(page.getByText("A private hello")).toHaveCount(0);

  await page.goto(memoryUrl);
  await expect(page.getByText("Private hidden.")).toBeVisible();
  await expect(page.getByText("about the garden")).toHaveCount(0);
  await page.goto(`/#/u/${userId}/memory`);
  await page.getByRole("searchbox", { name: "Search memory" }).fill("garden");
  await expect(page.getByRole("region", { name: "Browse memory" }).getByText("0 lines")).toBeVisible();
  await expect(page.getByText("about the garden")).toHaveCount(0);

  // Leave the filters as the other tests expect them.
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await togglePrivate(page);
});

test("Machines lists none, and Add machine reaches a machine before anything is saved", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/machines`);
  const section = page.getByRole("region", { name: "Machines", exact: true });
  await expect(section).toContainText("None yet.");
  await section.getByRole("link", { name: "Add machine" }).click();
  await expect(page).toHaveURL(new RegExp(`#/u/${userId}/settings/machines/new$`));
  await expect(page.getByRole("heading", { level: 2, name: "Add machine" })).toBeVisible();
  // Until the machine is reached, the Key, Test and Fingerprint steps don't show, and nothing is saved.
  await expect(page.getByRole("button", { name: "SSH" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Copy" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Name" }).fill("nowhere");
  // The account has its own box, starting as the agent's; an address pasted whole fills it from its account part.
  const user = page.getByRole("textbox", { name: "User" });
  await expect(user).toHaveValue("lyrica");
  await page.getByRole("textbox", { name: "Address" }).fill("sam@nowhere.invalid");
  await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue("nowhere.invalid");
  await expect(user).toHaveValue("sam");
  await user.fill("lyrica");
  const probed = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/machines/probe"));
  await page.getByRole("button", { name: "Next" }).click();
  expect((await probed).postDataJSON()).toMatchObject({ kind: "ssh", name: "nowhere", address: "lyrica@nowhere.invalid" });
  // The key and its setup commands come even when the host can't be resolved; Test says why.
  await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(page.getByText("/etc/ssh/authorized_keys").first()).toBeVisible();
  // The agent's account is made first where the machine doesn't have it.
  await expect(page.locator("pre.setup").first()).toContainText("sudo useradd --create-home --shell /bin/bash --password '*' lyrica");
  // Its long lines wrap, so nothing is hidden past the block's edge.
  const setup = page.locator("pre.setup");
  expect(await setup.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // The optional sudo rights are commands of their own, each with its Copy, so pasting the setup never grants them.
  await expect(setup).not.toContainText("NOPASSWD");
  await expect(page.getByRole("button", { name: "Copy sudo, everything" })).toBeVisible();
  await expect(page.locator(".machine-sudo pre")).toHaveCount(2);
  await expect(page.locator(".machine-sudo pre").first()).toContainText("NOPASSWD: ALL");
  // Sudo with a password: SSH refuses the password, which is set at the person's own prompt.
  await expect(page.getByRole("button", { name: "Copy sudo, with password" })).toBeVisible();
  await expect(page.locator(".machine-sudo pre").nth(1)).toContainText("PasswordAuthentication no");
  await expect(page.locator(".machine-sudo pre").nth(1)).toContainText("passwd lyrica");
  // Exact commands: a box per command, checked as typed, and one command adding every line once all pass.
  const exact = page.locator(".exact-sudo");
  await expect(exact.getByRole("button", { name: "Copy sudo, exact commands" })).toBeDisabled();
  await exact.getByRole("textbox", { name: "Command 1" }).fill("/usr/bin/systemctl restart nginx");
  await exact.getByRole("button", { name: "Add command" }).click();
  await exact.getByRole("textbox", { name: "Command 2" }).fill("bash -c id");
  await expect(exact.getByText("The program must be an absolute path such as /usr/bin/systemctl.")).toBeVisible();
  if (process.env.SCREENSHOTS) await exact.screenshot({ path: `${process.env.SCREENSHOTS}/sudo-refused-${page.viewportSize()!.width}.png` });
  await expect(exact.getByRole("button", { name: "Copy sudo, exact commands" })).toBeDisabled();
  await exact.getByRole("textbox", { name: "Command 2" }).fill("/usr/bin/apt-get update");
  await expect(exact.getByText("Reaches root anyway: a package can run any script as root.")).toBeVisible();
  await expect(exact.getByRole("button", { name: "Copy sudo, exact commands" })).toBeEnabled();
  await expect(exact.locator("pre")).toContainText("'lyrica ALL=(root) NOPASSWD: /usr/bin/systemctl restart nginx' 'lyrica ALL=(root) NOPASSWD: /usr/bin/apt-get update'");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/add-machine-${page.viewportSize()!.width}.png`, fullPage: true });
  await page.getByRole("button", { name: "Test" }).click();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(0);
  await noHorizontalScroll(page);
  await page.getByRole("link", { name: "Machines", exact: true }).first().click();
  await expect(page.getByRole("region", { name: "Machines", exact: true })).toContainText("None yet.");
});

test("Add machine on NixOS gives a module for the configuration, a rebuild, and sudo as extraRules", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/machines/new`);
  await page.getByRole("textbox", { name: "Name" }).fill("nix");
  await page.getByRole("textbox", { name: "Address" }).fill("nix.invalid");
  await page.getByRole("combobox", { name: "System" }).selectOption("nixos");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/add-machine-system-${page.viewportSize()!.width}.png` });
  const probed = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/machines/probe"));
  await page.getByRole("button", { name: "Next" }).click();
  expect((await probed).postDataJSON()).toMatchObject({ address: "lyrica@nix.invalid", nixos: true });
  const blocks = page.locator(".setup-block");
  await expect(blocks.nth(0)).toContainText("Configuration");
  await expect(blocks.nth(0)).toContainText("users.users.lyrica = {");
  await expect(blocks.nth(0)).toContainText("AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u");
  await expect(blocks.nth(1)).toContainText("sudo nixos-rebuild switch");
  await expect(page.getByRole("button", { name: "Copy rebuild" })).toBeVisible();
  await expect(page.locator(".machine-sudo pre").first()).toContainText('commands = [ { command = "ALL"; options = [ "NOPASSWD" ]; } ];');
  const exact = page.locator(".exact-sudo");
  await exact.getByRole("textbox", { name: "Command 1" }).fill("/run/current-system/sw/bin/systemctl restart nginx");
  await expect(exact.locator("pre")).toContainText('{ command = "/run/current-system/sw/bin/systemctl restart nginx"; options = [ "NOPASSWD" ]; }');
  // Each sudo block is a module of its own, so any of them can go in the configuration's imports together.
  await expect(exact.locator("pre")).toContainText("# A file of its own, added to the configuration's imports");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) { await exact.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SCREENSHOTS}/add-machine-nixos-sudo-${page.viewportSize()!.width}.png` }); }
  if (process.env.SCREENSHOTS) { await blocks.nth(0).scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SCREENSHOTS}/add-machine-nixos-${page.viewportSize()!.width}.png` }); }
});

test("A private machine refused for going off network is confirmed from its row, and then has nothing left to confirm", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const vault = { name: "vault", kind: "ssh", address: "lyrica@vault.example", root: null, pool: "private", limit: "ask", keyLine: "", hostKey: `SHA256:${"A".repeat(43)}`, lastUsed: null };
  let accepted = false;
  await page.route("**/machines", (r) => r.request().method() === "GET"
    ? r.fulfill({ json: [accepted ? { ...vault, offNetwork: true } : { ...vault, offNetwork: false, state: { kind: "offNetwork", since: new Date().toISOString() } }] }) : r.fallback());
  await page.route("**/machines/vault/confirm-off-network", (r) => { accepted = true; return r.fulfill({ json: { ...vault, offNetwork: true } }); });
  await page.goto(`/#/u/${userId}/settings/machines`);
  const row = page.getByRole("region", { name: "Machines", exact: true }).locator(".machine-row");
  await expect(row).toContainText("Off network");
  await row.getByRole("button", { name: "Actions for vault" }).click();
  await page.getByRole("menuitem", { name: "Use anyway" }).click();
  const dialog = page.getByRole("dialog", { name: "Outside your network" });
  await expect(dialog).toContainText("Use it anyway?");
  await dialog.getByRole("button", { name: "Use anyway" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => accepted).toBe(true);
  // Accepted, it still says Off network, and Use anyway is gone: it would do nothing.
  await expect(row).toContainText("Off network");
  await row.getByRole("button", { name: "Actions for vault" }).click();
  await expect(page.getByRole("menuitem", { name: "Replace key" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Use anyway" })).toHaveCount(0);
  // Edit opens the drawer: the address without its account, which is fixed, and saving puts the account back in front.
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const drawer = page.getByRole("complementary", { name: "vault" });
  await expect(drawer.getByRole("textbox", { name: "User" })).toHaveValue("lyrica");
  await expect(drawer.getByRole("textbox", { name: "User" })).not.toBeEditable();
  await expect(drawer).toContainText("Fixed once added.");
  // A change elsewhere draws the page again; the field keeps the focus.
  const listed = page.waitForResponse((r) => r.request().method() === "GET" && /\/threads(\?|$)/.test(r.url()));
  await drawer.getByRole("textbox", { name: "Address" }).fill("10.0.0.9");
  await page.evaluate(async () => {
    const id = ((await (await fetch("/api/state")).json()) as { users: { id: string }[] }).users[0]!.id;
    await fetch(`/api/u/${id}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general" }) });
  });
  await listed;
  await page.waitForTimeout(300);
  await page.keyboard.type(":2222");
  await expect(drawer.getByRole("textbox", { name: "Address" })).toHaveValue("10.0.0.9:2222");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/drawer-${page.viewportSize()!.width}.png` });
  const saved = page.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith("/machines/vault"));
  await page.route("**/machines/vault", (r) => r.request().method() === "PATCH" ? r.fulfill({ json: { ...vault, address: "lyrica@10.0.0.9:2222", offNetwork: true } }) : r.fallback());
  await drawer.getByRole("button", { name: "Save" }).click();
  expect((await saved).postDataJSON()).toEqual({ address: "lyrica@10.0.0.9:2222" });
});

test("Remove machine offers what the agent left there as optional commands, and removes without running them", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const box = { name: "box", kind: "ssh", address: "lyrica@box.lan", root: null, pool: "general", limit: "ask", keyLine: `restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"x".repeat(43)}`, hostKey: `SHA256:${"A".repeat(43)}`, offNetwork: false, lastUsed: null };
  let removed = false;
  await page.route("**/machines", (r) => r.request().method() === "GET" ? r.fulfill({ json: removed ? [] : [box] }) : r.fallback());
  await page.route("**/machines/box", (r) => { if (r.request().method() !== "DELETE") return r.fallback(); removed = true; return r.fulfill({ status: 204 }); });
  await page.goto(`/#/u/${userId}/settings/machines`);
  const section = page.getByRole("region", { name: "Machines", exact: true });
  await section.getByRole("button", { name: "Actions for box" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove machine" });
  // The agent's key, its sudo lines and its account, each a block with its own Copy.
  const cleanup = dialog.getByRole("region", { name: "Clean up box" });
  await expect(cleanup.locator("pre")).toHaveCount(3);
  await expect(cleanup.locator("pre").nth(0)).toContainText("/etc/ssh/authorized_keys/lyrica");
  await expect(cleanup.locator("pre").nth(1)).toContainText("/etc/sudoers.d/lyrica");
  await expect(cleanup.locator("pre").nth(2)).toContainText("userdel --remove lyrica");
  await expect(cleanup.getByRole("button", { name: "Copy account" })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/remove-machine-${page.viewportSize()!.width}.png` });
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(section).toContainText("None yet.");
  expect(removed).toBe(true);
});

test("Add machine for a Proxmox offers the user's own Proxmox user, with its warnings and its own setup", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/machines/new`);
  await page.getByRole("button", { name: "Proxmox" }).click();
  // The agent's own account is the default: no User field, no warnings.
  await expect(page.getByLabel("Account")).toHaveValue("agent");
  await expect(page.getByRole("textbox", { name: "User" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Name" }).fill("pve");
  await page.getByRole("textbox", { name: "Address" }).fill("https://127.0.0.1:1");
  await page.getByLabel("Account").selectOption("mine");
  // Mine: what a token on the user's own Proxmox user means, and Next waits for the user it is on.
  const warnings = page.getByRole("list", { name: "A token on your own user" });
  await expect(warnings.getByRole("listitem")).toHaveCount(3);
  await expect(warnings).toContainText("--privsep 1");
  await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
  await page.getByRole("textbox", { name: "User" }).fill("root@pam");
  const probed = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/machines/probe"));
  await page.getByRole("button", { name: "Next" }).click();
  expect((await probed).postDataJSON()).toEqual({ kind: "proxmox", name: "pve", address: "https://127.0.0.1:1", asUser: true, user: "root@pam" });
  // The setup makes no user: a separated token on theirs.
  const token = page.getByRole("region", { name: "Token" });
  await expect(token.getByText("pveum user token add root@pam lyrica --privsep 1")).toBeVisible();
  await expect(token.getByText("pveum user add")).toHaveCount(0);
  await expect(token.getByLabel("Token")).toHaveAttribute("placeholder", "root@pam!lyrica=…");
  await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(0);
  await noHorizontalScroll(page);
});

test("Replace key tries the machine as saved and shows what it answered", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  // A machine nothing listens for: port 1 refuses, and that answer is what the page must show.
  await page.evaluate(async (userId) => {
    const call = async (path: string, body: unknown) => (await fetch(`/api/u/${userId}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ draft: unknown }>;
    const probe = await call("/machines/probe", { name: "garden-pi", address: "pi@127.0.0.1:1" });
    await call("/machines", { name: "garden-pi", address: "pi@127.0.0.1:1", pool: "general", draft: probe.draft, hostKey: `SHA256:${"A".repeat(43)}` });
  }, userId);
  await page.goto(`/#/u/${userId}/settings/machines`);
  await page.getByRole("region", { name: "Machines", exact: true }).getByRole("button", { name: "Actions for garden-pi" }).click();
  const probed = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/machines/probe"));
  await page.getByRole("menuitem", { name: "Replace key" }).click();
  // The probe names the machine as saved, not the page's empty form, and tries the agent's own key rather than a new one.
  expect((await probed).postDataJSON()).toEqual({ kind: "ssh", name: "garden-pi", address: "pi@127.0.0.1:1", replace: true });
  await expect(page.getByRole("heading", { level: 2, name: "Replace key" })).toBeVisible();
  await expect(page.getByText("garden-pi · pi@127.0.0.1:1")).toBeVisible();
  // Nothing answers on port 1, so the Fingerprint step shows the problem and Confirm waits.
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm" })).toBeDisabled();
  await noHorizontalScroll(page);
});

test("Replace key shows the agent's key setup again when the machine answers but refuses the login", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.evaluate(async (userId) => {
    const call = async (path: string, body: unknown) => (await fetch(`/api/u/${userId}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ draft: unknown }>;
    const probe = await call("/machines/probe", { name: "garden-pi", address: "pi@127.0.0.1:1" });
    await call("/machines", { name: "garden-pi", address: "pi@127.0.0.1:1", pool: "general", draft: probe.draft, hostKey: `SHA256:${"A".repeat(43)}` });
  }, userId);
  // A reinstalled machine: it shows a host key, but the agent's key isn't in its keys file any more.
  const probes: { replace?: boolean; draft?: string }[] = [];
  await page.route(/\/api\/u\/[^/]+\/machines\/probe$/, async (route) => {
    const body = route.request().postDataJSON() as { replace?: boolean; draft?: string };
    probes.push(body);
    const fingerprint = `SHA256:${"B".repeat(43)}`;
    if (body.replace) {
      await route.fulfill({ json: { setup: "# 1. The agent's key, in a file only root can change, beside any key already there\ntouch /etc/ssh/authorized_keys/pi\ngrep -qxF -- 'restrict ssh-ed25519 AAAA' /etc/ssh/authorized_keys/pi || printf '%s\\n' 'restrict ssh-ed25519 AAAA' >> /etc/ssh/authorized_keys/pi", fingerprint, login: false, problem: "All configured authentication methods failed", offNetwork: false } });
      return;
    }
    // New key pair: a fresh draft, which logs in once its line is on the machine (the Test step).
    await route.fulfill({ json: { draft: "d1", keyLine: "restrict ssh-ed25519 NEWKEY", setup: "# 1. The agent's key\nprintf '%s\\n' 'restrict ssh-ed25519 NEWKEY' >> /etc/ssh/authorized_keys/pi", fingerprint, login: body.draft === "d1", ...(body.draft === "d1" ? {} : { problem: "All configured authentication methods failed" }), offNetwork: false } });
  });
  await page.goto(`/#/u/${userId}/settings/machines`);
  await page.getByRole("region", { name: "Machines", exact: true }).getByRole("button", { name: "Actions for garden-pi" }).click();
  await page.getByRole("menuitem", { name: "Replace key" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Replace key" })).toBeVisible();
  // The Key step comes back with the setup for the agent's existing key, Copy and Test; the Fingerprint step says why the login failed, and Confirm still works for the host key alone.
  const key = page.getByRole("region", { name: "Key" });
  await expect(key.getByText("is no longer accepted there")).toBeVisible();
  await expect(key.getByText("/etc/ssh/authorized_keys/pi").first()).toBeVisible();
  await expect(key.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect(page.getByRole("alert").first()).toHaveText(/authentication methods failed/);
  await expect(page.getByRole("button", { name: "Confirm" })).toBeEnabled();
  await key.getByRole("button", { name: "Test" }).click();
  await expect.poll(() => probes.length).toBe(2);
  expect(probes[1]).toEqual({ kind: "ssh", name: "garden-pi", address: "pi@127.0.0.1:1", replace: true });
  await noHorizontalScroll(page);
  // New key pair: a fresh pair for the machine as saved, then the Key, Test and Fingerprint steps as when adding it; Confirm saves the pair.
  await page.getByRole("button", { name: "New key pair" }).click();
  await expect.poll(() => probes.length).toBe(3);
  expect(probes[2]).toEqual({ kind: "ssh", name: "garden-pi", address: "pi@127.0.0.1:1" });
  await expect(page.getByRole("heading", { level: 2, name: "Replace key" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New key pair" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Confirm" })).toHaveCount(0);
  await expect(page.getByText("ssh-ed25519 NEWKEY")).toBeVisible();
  await page.getByRole("button", { name: "Copy" }).click();
  await page.getByRole("button", { name: "Test" }).click();
  await expect.poll(() => probes.length).toBe(4);
  expect(probes[3]).toEqual({ kind: "ssh", name: "garden-pi", address: "pi@127.0.0.1:1", draft: "d1" });
  await expect(page.getByText("Logged in")).toBeVisible();
  const saved = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/machines/garden-pi/key"));
  await page.getByRole("button", { name: "Confirm" }).click();
  expect((await saved).postDataJSON()).toEqual({ hostKey: `SHA256:${"B".repeat(43)}`, draft: "d1" });
  await noHorizontalScroll(page);
});

test("Git accounts lists none, and Add account checks the token with the host before anything is saved", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/git`);
  const section = page.getByRole("region", { name: "Git accounts", exact: true });
  await expect(section).toContainText("None yet.");
  await section.getByRole("button", { name: "Add account" }).click();
  const drawer = page.getByRole("complementary", { name: "Add account" });
  const add = drawer.getByRole("button", { name: "Add account" });
  // A short viewport (for example, with the phone keyboard up) scrolls the fields alone.
  const size = page.viewportSize()!;
  await page.setViewportSize({ ...size, height: 420 });
  await expect(add).toBeInViewport({ ratio: 1 });
  await drawer.getByLabel("Token").scrollIntoViewIfNeeded();
  await expect(drawer.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
  await expect(add).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(size);
  // A GitHub account is general only.
  await expect(drawer.getByLabel("Kind")).toHaveValue("github");
  await expect(drawer.getByLabel("Host")).toHaveValue("github.com");
  await expect(drawer.locator(".field-fact")).toHaveText(/^General/);
  await expect(drawer.locator(".field-fact")).toHaveAttribute("title", /A GitHub account is general/);
  await drawer.getByLabel("Kind").selectOption("gitea");
  await expect(drawer.getByLabel("Pool")).toBeEnabled();
  await expect(add).toBeDisabled();
  await drawer.getByLabel("Name", { exact: true }).fill("forge");
  // Nothing listens on port 2 (9 is one fetch never calls).
  await drawer.getByLabel("Host").fill("127.0.0.1:2");
  await drawer.getByLabel("Account", { exact: true }).fill("lyrica");
  await drawer.getByLabel("Token").fill("not-a-real-token");
  await add.click();
  // The reason names the cause, and the host keeps its case.
  await expect(drawer.getByRole("alert")).toHaveText("127.0.0.1:2 refused the connection on port 2.");
  await expect(drawer.getByRole("alert")).toBeInViewport();
  await noHorizontalScroll(page);
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(section).toContainText("None yet.");
});

test("Git accounts show their state, and a thread's Repositories adds from what each account can see", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const since = new Date(Date.now() - 3 * 3600_000).toISOString();
  // Away is a private account refused because its host left the network, until its Use anyway is confirmed.
  const away = { name: "Away", kind: "gitea", host: "git.example", account: "lyrica", pool: "private" };
  let accepted = false;
  await page.route("**/git-accounts", (r) => r.request().method() === "GET" ? r.fulfill({ json: [
    { name: "lyrica-bot", kind: "github", host: "github.com", account: "lyrica-bot", pool: "general", offNetwork: true, state: { kind: "signedIn", since } },
    { name: "Forge", kind: "forgejo", host: "git.lan", account: "lyrica", pool: "private", offNetwork: false, state: { kind: "unreachable", since } },
    accepted ? { ...away, offNetwork: true } : { ...away, offNetwork: false, state: { kind: "offNetwork", since } },
  ] }) : r.fallback());
  await page.route("**/git-accounts/Away/confirm-off-network", (r) => { accepted = true; return r.fulfill({ json: { ...away, offNetwork: true } }); });
  await page.route("**/git-accounts/*/repositories*", (r) => r.fulfill({ json: [{ name: "lyrica-bot/scratch", account: "lyrica-bot" }] }));
  await page.goto(`/#/u/${userId}/settings/git`);
  const section = page.getByRole("region", { name: "Git accounts", exact: true });
  await expect(section.locator(".machine-row").first()).toContainText("github.com · general · GitHub · lyrica-bot");
  await expect(section.locator(".machine-row").first()).toContainText("Signed in");
  await expect(section.locator(".machine-row").nth(1)).toContainText("Unreachable 3 h");
  await section.getByRole("button", { name: /^lyrica-bot/ }).click();
  const drawer = page.getByRole("complementary", { name: "lyrica-bot" });
  await drawer.getByRole("button", { name: "Actions for lyrica-bot" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove “lyrica-bot”?" });
  await expect(dialog).toContainText("leave every project and thread");
  await dialog.getByRole("button", { name: "Keep" }).click();
  await drawer.getByRole("button", { name: "Close" }).click();
  // The refused account says Off network, and its ⋯ is where that is confirmed; once accepted the row still says so, with nothing left to confirm.
  await expect(section.locator(".machine-row").nth(2)).toContainText("Off network");
  await section.getByRole("button", { name: /^Away/ }).click();
  const awayDrawer = page.getByRole("complementary", { name: "Away" });
  await awayDrawer.getByRole("button", { name: "Actions for Away" }).click();
  await page.getByRole("menuitem", { name: "Use anyway" }).click();
  const outside = page.getByRole("dialog", { name: "Use a host outside your network?" });
  await expect(outside).toContainText("Away's host is outside your network, so a private thread's code would leave it.");
  await outside.getByRole("button", { name: "Use anyway" }).click();
  await expect(outside).toHaveCount(0);
  await expect.poll(() => accepted).toBe(true);
  await expect(section.locator(".machine-row").nth(2)).toContainText("Off network");
  // Replace token waits for other edits to be saved, since it tests the token against the saved host.
  await awayDrawer.getByLabel("Host").fill("git.lan");
  await awayDrawer.getByRole("button", { name: "Actions for Away" }).click();
  await expect(page.getByRole("menuitem", { name: "Replace token" })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("menuitem", { name: "Replace token" })).toContainText("Save the other changes first");
  await page.keyboard.press("Escape");
  await awayDrawer.getByLabel("Host").fill("git.example");
  await awayDrawer.getByRole("button", { name: "Actions for Away" }).click();
  await expect(page.getByRole("menuitem", { name: "Replace token" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Use anyway" })).toHaveCount(0);
  // Escape backs out one level and returns focus to the menu trigger.
  await page.keyboard.press("Escape");
  await expect(awayDrawer.getByRole("menu")).toHaveCount(0);
  await expect(awayDrawer.getByRole("button", { name: "Actions for Away" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(awayDrawer).toHaveCount(0);

  await newThread(page, "General");
  await send(page, "Hello");
  await expect(page.getByText("You said: Hello")).toBeVisible(); // the reply's end no longer moves the focus
  const settings = await openSettings(page);
  const repos = settings.getByRole("group", { name: "Repositories" });
  await repos.locator("summary").click();
  await repos.getByRole("button", { name: "Add repository" }).click();
  const pick = page.getByRole("dialog", { name: "Add repository" });
  await expect(pick.getByPlaceholder("Search, or paste a URL")).toBeFocused();
  await expect(pick.getByRole("group", { name: "lyrica-bot" })).toContainText("lyrica-bot/scratch");
  // Enter before the search answers adds nothing: what is listed answers the last one.
  let answer = () => {};
  const held = new Promise<void>((done) => { answer = done; });
  await page.route("**/git-accounts/lyrica-bot/repositories?q=notes", async (r) => { await held; await r.fulfill({ json: [{ name: "lyrica-bot/notes", account: "lyrica-bot" }] }); });
  await pick.getByPlaceholder("Search, or paste a URL").fill("notes");
  await page.keyboard.press("Enter");
  await expect(pick).toBeVisible();
  answer();
  await expect(pick.getByRole("group", { name: "lyrica-bot" })).toContainText("lyrica-bot/notes");
  await expect(repos.getByRole("button", { name: "Remove lyrica-bot/scratch" })).toHaveCount(0);
  // A private account isn't offered in a general thread.
  await expect(pick.getByRole("group", { name: "Forge" })).toHaveCount(0);
  await pick.getByPlaceholder("Search, or paste a URL").fill("https://github.com/xlc2022/lyrica.git");
  await expect(pick.getByRole("button", { name: "xlc2022/lyrica" })).toBeVisible();
  await expect(pick.getByRole("link", { name: "Git accounts ›" })).toBeVisible();
  await noHorizontalScroll(page);
});

test("MCP servers: one is checked before it's saved, granted in a thread's drawer, and a call that writes asks on a card", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const url = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 30}/mcp`;
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  await page.goto(`/#/u/${userId}/settings/mcp`);
  const section = page.getByRole("region", { name: "MCP servers", exact: true });
  await expect(section).toContainText("None yet.");
  await section.getByRole("button", { name: "Add server" }).click();
  const adding = page.getByRole("complementary", { name: "Add server" });
  await adding.getByLabel("Name", { exact: true }).fill("My house");
  await adding.getByLabel("URL").fill("http://127.0.0.1:9/mcp");
  // With a URL, Command is disabled and shows no example that could pass for a value.
  await expect(adding.getByLabel("Command")).toBeDisabled();
  await expect(adding.getByLabel("Command")).not.toHaveAttribute("placeholder");
  // The name is checked first, and its error says a space is the problem.
  await adding.getByRole("button", { name: "Add server" }).click();
  await expect(adding.getByRole("alert")).toContainText("with no spaces");
  await shot("mcp-name");
  await adding.getByLabel("Name", { exact: true }).fill("house");
  await adding.getByRole("button", { name: "Add server" }).click();
  // Nothing answers there, so nothing is saved.
  await expect(adding.getByRole("alert")).toContainText("didn't answer");
  await adding.getByLabel("URL").fill(url);
  await adding.getByRole("button", { name: "Add server" }).click();
  const row = section.locator(".machine-row", { hasText: "house" });
  await expect(row).toContainText(`${new URL(url).host} · general · 2 tools`);
  await expect(row).toContainText("Online");
  await noHorizontalScroll(page);
  await shot("mcp-settings");
  await section.getByRole("button", { name: /^house/ }).click();
  const drawer = page.getByRole("complementary", { name: "house" });
  await expect(drawer.getByLabel("URL")).toHaveValue(url);
  await expect(drawer.getByLabel("Token")).toHaveCount(0);
  // A call budget: empty is no limit; with one, the row shows today's calls against it.
  await expect(drawer.getByLabel("Calls per day")).toHaveValue("");
  await drawer.getByLabel("Calls per day").fill("4000");
  await drawer.getByLabel("Calls per minute").fill("20");
  // Allow bypass shows only while Settings → Permissions' Allow bypass is on.
  await expect(drawer.getByLabel("Allow bypass")).toHaveCount(0);
  await shot("mcp-drawer");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(row).toContainText("0 of 4,000 today");
  await page.goto(`/#/u/${userId}/settings/permissions`);
  await page.getByLabel("Allow bypass").click();
  await expect(page.getByLabel("Allow bypass")).toBeChecked();
  await page.goto(`/#/u/${userId}/settings/mcp`);
  await section.getByRole("button", { name: /^house/ }).click();
  const bypass = drawer.getByLabel("Allow bypass");
  await expect(bypass).not.toBeChecked();
  // Turning it on asks first, naming the server; Save keeps it, and the row says so.
  await bypass.click();
  const warn = page.getByRole("dialog", { name: "Allow bypass for “house”?" });
  await expect(warn).toContainText("in subagents too");
  await shot("mcp-bypass-confirm");
  await warn.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(bypass).toBeChecked();
  await shot("mcp-bypass");
  await drawer.getByRole("button", { name: "Save" }).click();
  await expect(drawer).toHaveCount(0);
  await expect(row).toContainText("0 of 4,000 today · bypass");

  await newThread(page, "General");
  await send(page, "Hello");
  await expect(page.getByText("You said: Hello")).toBeVisible();
  const settings = await openSettings(page);
  const servers = settings.getByRole("group", { name: "MCP servers" });
  await servers.locator("summary").click();
  await servers.getByRole("button", { name: "Add server" }).click();
  const pick = page.getByRole("dialog", { name: "Add server" });
  await expect(pick.getByRole("button", { name: /house/ })).toBeVisible();
  await expect(pick.getByRole("link", { name: "MCP servers ›" })).toBeVisible();
  await noHorizontalScroll(page);
  await shot("mcp-thread");
  await pick.getByRole("button", { name: /house/ }).click();
  await expect(servers.locator(".folder", { hasText: "house" })).toBeVisible();
  await expect(page.locator(".tfacts")).toContainText("house");
  await settings.getByRole("button", { name: "Close" }).click();

  await send(page, "mcp: turn_on");
  const card = page.getByRole("group", { name: "Allow house's turn_on?" });
  await expect(card).toContainText("light.kitchen");
  await noHorizontalScroll(page);
  await shot("mcp-approval");
  await card.getByRole("button", { name: "Allow in this thread" }).click();
  const marker = page.locator(".marker", { hasText: "turn_on" });
  await expect(marker).toContainText("house");
  await expect(marker).toContainText("done");
});

test("an administrator sees how Lyrica is reached", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/admin/web`);
  const section = page.getByRole("region", { name: "Web access", exact: true });
  await expect(section.getByLabel("Only this machine")).toBeChecked();
  await expect(section.getByRole("region", { name: "Web access status" })).toContainText("Only on this machine");
  await section.getByLabel("Built-in Caddy").check();
  await expect(section.getByLabel("DNS provider")).toBeVisible();
  // Off while Tailnet is off: the server's ts.net name beside the hostname is a choice.
  await expect(section.getByLabel("Tailnet name", { exact: true })).not.toBeChecked();
  await section.getByLabel("A proxy elsewhere").check();
  await expect(section.getByLabel("Proxy addresses")).toBeVisible();
  // Each named mode says where its DNS record goes.
  await expect(section.getByText("Its DNS record should point at the proxy.")).toBeVisible();
  await section.getByLabel("Built-in Caddy").check();
  await expect(section.getByText("Its DNS record should point at one of the addresses under Serve on, or at the server's tailnet address")).toBeVisible();
  await noHorizontalScroll(page);

  const status = section.getByRole("region", { name: "Web access status" });
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    // The card is what changed, and the page scrolls inside its own column.
    await status.evaluate((el) => el.scrollIntoView({ block: "start" }));
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  // A healthy certificate read at the address the server serves on while the name points at another
  // device: both facts are on the card, so a good certificate can't hide a wrong address.
  const answer = (dns: unknown) => page.route("**/admin/web-access/status", (r) => r.fulfill({ json: {
    mode: "builtin", name: "lyrica.example.net",
    caddy: { answers: true, configured: true, applied: true },
    certificate: { address: "192.168.1.5", issuer: "Let's Encrypt, YE2", subject: "lyrica.example.net", notAfter: "2027-02-09T10:11:12.000Z" },
    dns,
  } }));
  await answer({ addresses: ["100.91.57.112"], served: false });
  await section.getByRole("button", { name: "Check again" }).click();
  await expect(status).toContainText("(read at 192.168.1.5)");
  await expect(status).toContainText("100.91.57.112");
  await expect(status).toContainText("isn't one of the addresses under Serve on");
  await noHorizontalScroll(page);
  await shot("web-access-points-elsewhere");
  await page.unroute("**/admin/web-access/status");
  // The server's own tailnet address: forwarded to Caddy on loopback, beside its ts.net name or not.
  await answer({ addresses: ["100.101.102.103"], served: true, tailnet: "forwarded" });
  await section.getByRole("button", { name: "Check again" }).click();
  await expect(status).toContainText("tailnet address");
  await expect(status).not.toContainText("isn't one of the addresses under Serve on");
  await noHorizontalScroll(page);
  await shot("web-access-tailnet-address");
  await page.unroute("**/admin/web-access/status");
  await answer({ addresses: ["192.168.1.5"], served: true });
  await section.getByRole("button", { name: "Check again" }).click();
  await expect(status).not.toContainText("isn't one of the addresses");
  await shot("web-access-served");
});

test("switching Web access away from Direct says which addresses stop answering", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const direct = { addresses: ["192.168.1.5"], port: 7340, fingerprint: "AB:CD", pem: "" };
  let puts = 0;
  await page.route("**/admin/web-access", async (r) => {
    if (r.request().method() === "PUT") { puts++; return r.fulfill({ status: 500, json: { error: "not in this test" } }); }
    const real = await (await r.fetch()).json();
    await r.fulfill({ json: { ...real, mode: "direct", direct, tailnet: null } });
  });
  await page.route("**/admin/web-access/status", (r) => r.fulfill({ json: {
    mode: "direct", name: "", direct: { listening: ["192.168.1.5"], port: 7340, fingerprint: "AB:CD" },
  } }));
  await page.route("**/admin/tailnet", (r) => r.fulfill({ json: { state: "connected", dnsName: "lyrica.example.ts.net" } }));
  await page.goto(`/#/u/${userId}/admin/web`);
  const section = page.getByRole("region", { name: "Web access", exact: true });
  await expect(section.getByRole("radio", { name: /^Direct/ })).toBeChecked();
  await section.getByRole("radio", { name: /^Tailnet/ }).check();
  // The ts.net name shows before Tailnet is saved.
  await expect(section.getByRole("definition").filter({ hasText: "https://lyrica.example.ts.net" })).toBeVisible();
  await section.getByRole("button", { name: "Apply" }).click();
  const dialog = page.getByRole("dialog", { name: "Switch to Tailnet?" });
  await expect(dialog).toContainText("This will turn off Direct once https://lyrica.example.ts.net answers. https://192.168.1.5:7340 will then stop answering.");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/web-access-leave-direct-${page.viewportSize()!.width}.png` });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(puts).toBe(0);
  // Only this machine stops every address too; nothing is sent before Switch.
  await section.getByLabel("Only this machine").check();
  await section.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog", { name: "Switch to Only this machine?" })).toContainText("This will turn off Direct. https://192.168.1.5:7340 will stop answering.");
  await page.getByRole("dialog").getByRole("button", { name: "Switch" }).click();
  await expect.poll(() => puts).toBe(1);
});

test("linked users share a browser; logging in as anyone else signs this browser out first", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const admin = (path: string, data: unknown) => page.evaluate(async ([path, data]) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    if (!r.ok && r.status !== 400) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  }, [`/api/u/${userId}/admin/users`, data] as const);
  const pronouns = { subj: "she", obj: "her", poss: "her", possPro: "hers", refl: "herself" };
  await admin("", { login: "lark", password: "pw-lark", displayName: "Lark", pronouns, admin: false });
  await admin("", { login: "sam", password: "pw-sam", displayName: "Sam", pronouns, admin: false });

  // Link Lark to Ada from Settings.
  await page.goto(`/#/u/${userId}/settings/personas`);
  const links = page.getByRole("region", { name: "Your personas" });
  await links.getByLabel("Your password").fill("pw");
  await links.getByLabel("Its login name").fill("lark");
  await links.getByLabel("Its password").fill("pw-lark");
  await links.getByRole("button", { name: "Link separate persona" }).click();
  await expect(links.getByText("Lark", { exact: true })).toBeVisible();

  const logInAs = async (login: string, password: string) => {
    if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
    await page.getByRole("button", { name: /Switch user/ }).click();
    await page.getByRole("menuitem", { name: "Log in as another user…" }).click();
    await expect(page.getByRole("heading", { name: "Log in as another user" })).toBeVisible();
    await page.getByLabel("Login name", { exact: true }).fill(login);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page.getByText("Switch user")).toBeAttached();
  };

  // A linked user joins Ada on this browser.
  await logInAs("lark", "pw-lark");
  await expect(page.getByText("Signed out the previous user")).toHaveCount(0);
  expect((await page.evaluate(() => fetch("/api/state").then((r) => r.json())) as { users: unknown[] }).users).toHaveLength(2);

  // Anyone else replaces them both, without naming them.
  await logInAs("sam", "pw-sam");
  await expect(page.getByRole("status").filter({ hasText: "Signed out the previous user on this browser." })).toBeVisible();
  const state = await page.evaluate(() => fetch("/api/state").then((r) => r.json())) as { users: { login: string }[] };
  expect(state.users.map((x) => x.login)).toEqual(["sam"]);
});

test("a thread can override and restore the model copy's refusal ablation default", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  let value: boolean | null = null;
  await page.route(/\/threads\/general\/[^/]+\/settings(\?.*)?$/, async (route) => {
    if (route.request().method() === "PATCH") value = route.request().postDataJSON().ablate;
    const response = await route.fetch({ method: "GET", postData: undefined });
    await route.fulfill({ response, json: { ...await response.json(), ablate: { value, default: true } } });
  });
  await newThread(page, "General");
  const drawer = await openSettings(page);
  const choice = drawer.getByLabel("Refusal ablation", { exact: true });
  await expect(choice).toBeChecked();
  await choice.click();
  await expect(choice).not.toBeChecked();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/maya-thread-${page.viewportSize()!.width}.png`, scale: "css" });
  await drawer.getByRole("button", { name: "Restore defaults" }).click();
  await drawer.getByRole("menuitem", { name: /^Refusal ablation/ }).click();
  await expect(choice).toBeChecked();
  expect(value).toBeNull();
});

test("Fallback follows its default again from the drawer's Restore defaults menu", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const drawer = await openSettings(page);
  const fallback = drawer.getByLabel("Fallback", { exact: true });
  await expect(fallback).toBeChecked();
  await fallback.click();
  await expect(fallback).not.toBeChecked();
  const back = drawer.getByRole("button", { name: "Restore defaults" });
  if (process.env.SCREENSHOTS) {
    await fallback.scrollIntoViewIfNeeded();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/fallback-off-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  }
  await back.click();
  await drawer.getByRole("menuitem", { name: /^Fallback/ }).click();
  await expect(fallback).toBeChecked();
  await expect(back).toHaveCount(0);
});

test("Restore preset clears every model pick together and leaves the preset, Fallback and network alone", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const drawer = await openSettings(page);
  const restore = drawer.getByRole("button", { name: "Restore defaults" });
  await expect(restore).toHaveCount(0);
  const preset = drawer.getByRole("combobox", { name: "Preset", exact: true });
  await expect(preset.locator("option").nth(1)).toBeAttached();
  const [selected] = await preset.selectOption({ index: 1 });
  const chat = drawer.getByRole("combobox", { name: "Conversation", exact: true });
  await chat.selectOption({ index: 1 });
  const helpers = drawer.getByRole("group", { name: "Helpers" });
  await helpers.locator("summary").click();
  const titles = helpers.getByRole("combobox", { name: "Titles", exact: true });
  await titles.selectOption({ index: 1 });
  await helpers.locator("summary").click();
  const internet = drawer.getByLabel("Internet", { exact: true });
  await internet.click();
  await expect(internet).not.toBeChecked();
  const fallback = drawer.getByLabel("Fallback", { exact: true });
  await fallback.click();
  await expect(fallback).not.toBeChecked();
  await restore.click();
  await expect(drawer.getByRole("menuitem", { name: /^Restore preset/ })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/restore-${page.viewportSize()!.width}.png`, scale: "css" });
  await page.keyboard.press("Escape");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("menu")).toHaveCount(0);
  await restore.click();
  const request = page.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith("/settings"));
  await drawer.getByRole("menuitem", { name: /^Restore preset/ }).click();
  expect((await request).postDataJSON()).toEqual({ models: { chat: null, title: null } });
  await expect(chat).toHaveValue("");
  await helpers.locator("summary").click();
  await expect(titles).toHaveValue("");
  await expect(preset).toHaveValue(selected!);
  await expect(internet).not.toBeChecked();
  await expect(fallback).not.toBeChecked();
  await restore.click();
  await expect(drawer.getByRole("menuitem", { name: /^Restore preset/ })).toHaveCount(0);
  await expect(drawer.getByRole("menuitem", { name: /^Internet/ })).toBeVisible();
});

// The changes view (docs/ux.md §6): the daemon's git reads need a sandbox, so the routes are answered here with a
// branch as a thread would have it; what the badge and the dialog make of them is the real UI.
test("a project thread's chips: its checklist's count, its pull request with Draft and the checks' dot and its subagents, in the threads list's rows and on its card", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const project = await page.evaluate(async (userId) => {
    const res = await fetch(`/api/u/${userId}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: "general", project: true, title: "Herb garden" }) });
    return (await res.json()) as { id: string };
  }, userId);
  // The overview as the daemon would send it once the forge watcher polled a pull request and a delegate call ran: the fake model does neither.
  const pull = { repo: "garden/controller", number: 430, head: "f50fa8601e5b4c9d8a3f2e1d0c9b8a7f6e5d4c3b", url: "https://github.com/garden/controller/pull/430", draft: true, checks: [{ name: "tests", result: "passed" }, { name: "typecheck", result: null }] };
  const steps = [{ text: "Read the brief", state: "done" }, { text: "Write the plan", state: "doing" }, { text: "Check it", state: "todo" }];
  await page.route("**/overview", async (route) => {
    // The page reloads the overview on its own; one still in flight when the test ends must not fail it.
    try {
      const json = await (await route.fetch()).json() as { threads: object[] };
      await route.fulfill({ json: { ...json, threads: json.threads.map((t) => ({ ...t, title: "Plan the herb beds and the watering", steps, pull, subagents: 2 })) } });
    } catch { await route.continue().catch(() => {}); }
  });
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);
  await page.getByRole("button", { name: "Make a plan", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Plan" })).toBeVisible();
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(project.id)}`);
  const card = page.locator(".tcard").filter({ has: page.locator(".tcard-title", { hasText: "Plan" }) });
  await expect(card).toBeVisible();
  // On the card the checklist keeps its own button, the pull request is a link to it, and the subagents are counted.
  await expect(card.locator(".tcard-count .link")).toHaveText("1 of 3");
  await expect(card.locator(".tchips .chip")).toHaveCount(2);
  const link = card.locator("a.chip.pull");
  await expect(link).toHaveText("#430 Draft, checks running");
  await expect(link).toHaveAccessibleName("Pull request #430, draft, checks running");
  await expect(link.locator(".draft")).toBeVisible();
  await expect(link).toHaveAttribute("href", pull.url);
  await expect(link).toHaveAttribute("title", "Pull request #430 on garden/controller\ntests: passed\ntypecheck: running");
  await expect(link.locator(".dot")).toHaveClass(/away/);
  await expect(card.locator(".chip").filter({ hasText: "2" })).toHaveAttribute("title", "2 subagents working");
  await expect(card.locator(".chip .num").first()).toHaveCSS("font-family", /Plex Mono|monospace/);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/chips-card-${page.viewportSize()!.width}.png` });
  // In the rows (the popover on a phone, the panel beside the chat from the split width) all three are plain, the row itself being the link.
  await page.getByRole("button", { name: /^Threads/ }).click();
  const row = page.locator(phone(page) ? ".threads-pop .thread-item" : ".threads-list .thread-item").first();
  await expect(row.locator(".chip")).toHaveCount(3);
  await expect(row.locator(".chip").nth(0)).toHaveText("1 of 3 steps done");
  await expect(row.locator(".chip").nth(1)).toHaveText("Pull request #430 Draft, checks running");
  await expect(row.locator(".chip").nth(2)).toHaveText("2 subagents");
  await expect(row.locator("a, button")).toHaveCount(0);
  // Both lists are narrow: the chips go under the title rather than cutting it to a letter. The title may still end in an
  // ellipsis beside a long state word, so what's checked is that it keeps most of the row.
  await expect(row.locator(".title")).toHaveText("Plan the herb beds and the watering");
  // Measured in one go on an attached row: the plan's thread moving between the popover's state groups (Working to Idle as
  // its turn ends) remounts its row, and three separate measurements could straddle that and read a detached one.
  let box: { connected: boolean; row: number; title: DOMRect; chips: DOMRect } | undefined;
  await expect(async () => {
    box = await row.evaluate((el) => ({ connected: el.isConnected, row: el.getBoundingClientRect().width, title: el.querySelector(".title")!.getBoundingClientRect().toJSON(), chips: el.querySelector(".tchips")!.getBoundingClientRect().toJSON() }));
    expect(box.connected).toBe(true);
  }).toPass({ timeout: 5000 });
  expect(box!.title.width, JSON.stringify(box)).toBeGreaterThan(box!.row / 2);
  expect(box!.chips.y, JSON.stringify(box)).toBeGreaterThan(box!.title.y + box!.title.height - 1);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/chips-rows-${page.viewportSize()!.width}.png` });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a thread's branch shows as a badge that opens the changes view: files, commits, folds, side by side", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const file = (path: string, kind: "added" | "modified" | "deleted" | "renamed", added: number, removed: number, oldPath?: string) => ({ path, kind, added, removed, ...(oldPath ? { oldPath } : {}) });
  const commits = [
    { hash: "f50fa8601e5b4c9d8a3f2e1d0c9b8a7f6e5d4c3b", subject: "Usage: Total's own tooltip; one doc line", author: "Lyrica", at: "2026-10-22T01:58:00Z" },
    { hash: "52b5268a1e5b4c9d8a3f2e1d0c9b8a7f6e5d4c3b", subject: "Measure subagents' turns, so their speed counts", author: "Lyrica", at: "2026-10-22T01:40:00Z" },
  ];
  const files = [file("DESIGN.md", "modified", 2, 2), file("core/src/models/index.ts", "modified", 32, 18), file("daemon/src/api.ts", "modified", 8, 3), file("docs/models.md", "renamed", 0, 0, "docs/model.md"), file("web/src/Usage.tsx", "added", 8, 0)];
  const changes = { repositories: [{ name: "garden/controller", path: "/workspace/repos/controller", branch: "lyrica/endpoint-tokens-per-second", base: "origin/main", commits, uncommitted: true, files,
    pull: { repo: "garden/controller", number: 430, head: commits[0]!.hash, url: "https://github.com/garden/controller/pull/430", checks: [{ name: "tests", result: "passed" }, { name: "typecheck", result: null }] } }] };
  const long = Array.from({ length: 60 }, (_, i) => `line ${i + 1}: ${i % 3 ? "const value = compute(i);" : "// a comment"}`);
  const sides: Record<string, { before?: string; after?: string }> = {
    "DESIGN.md": { before: "# Design\n\nTokens follows Checklist once a thread has a counted turn. Its\npopover sums every request's reads and outputs\nby model.\n", after: "# Design\n\nTokens follows Checklist once a thread has a counted turn. Its\npopover sums every request's reads as input and\nits outputs as output, by model.\n" },
    "core/src/models/index.ts": { before: long.join("\n") + "\n", after: long.map((l, i) => (i === 29 ? "line 30: const value = measure(i, { gpu: true });" : l)).join("\n") + "\n" },
    "daemon/src/api.ts": { before: "export interface UsageRow { threadId: string; tokens: number }\n", after: "export interface UsageRow { threadId: string; tokens: number; input: number; output: number }\n" },
    "docs/models.md": { before: "# Models\n", after: "# Models\n" },
    "web/src/Usage.tsx": { after: "export function Totals() {\n  return null;\n}\n" },
  };
  const batches: number[] = [];
  await page.route("**/changes", (route) => route.fulfill({ json: changes }));
  await page.route("**/changes/commit?*", (route) => route.fulfill({ json: { files: files.slice(1, 3) } }));
  await page.route("**/changes/files?*", (route) => {
    const url = new URL(route.request().url());
    const list = JSON.parse(url.searchParams.get("files") ?? "[]") as { path: string }[];
    batches.push(list.length);
    route.fulfill({ json: { sides: list.map((f) => sides[f.path] ?? {}) } });
  });
  await newThread(page, "General");
  await send(page, "Show me the branch");
  const badge = page.locator("button.badge.changes");
  await expect(badge).toContainText("#430");
  await expect(badge).toHaveAttribute("title", "Changes in garden/controller: lyrica/endpoint-tokens-per-second");
  await expect(badge).toContainText("+50");
  await expect(badge).toContainText("−23");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/badge-${page.viewportSize()!.width}.png` });
  await badge.click();
  const dialog = page.getByRole("dialog", { name: "Changes in garden/controller" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("origin/main → lyrica/endpoint-tokens-per-second")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "#430" })).toHaveAttribute("href", "https://github.com/garden/controller/pull/430");
  const side = dialog.getByRole("navigation", { name: "Files and commits" });
  await expect(side.getByRole("button")).toHaveCount(5 + 2 + commits.length);
  await expect(side.getByRole("button", { name: /^All changes/ })).toHaveAttribute("aria-pressed", "true");
  // The changed words are marked inside the changed lines, and a renamed file says where it was.
  await expect(dialog.locator(".cline.ins mark.ins").first()).toContainText("as input");
  await expect(dialog.getByText("docs/model.md → docs/models.md")).toBeVisible();
  await expect(dialog.getByText("No differences in the text.")).toBeVisible();
  // The five open files' sides came in one batch, and every card is past Loading.
  await expect(dialog.locator(".cnote", { hasText: "Loading…" })).toHaveCount(0);
  expect(new Set(batches)).toEqual(new Set([5]));
  // A long unchanged stretch folds, and a press shows twenty more lines of it.
  const fold = dialog.getByRole("button", { name: "26 unmodified lines" });
  await expect(fold).toBeVisible();
  await expect(dialog.getByRole("button", { name: "27 unmodified lines" })).toBeVisible();
  await fold.click();
  await expect(dialog.getByRole("button", { name: "6 unmodified lines" })).toBeVisible();
  await dialog.getByRole("button", { name: "6 unmodified lines" }).click();
  await expect(dialog.getByRole("button", { name: "6 unmodified lines" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "27 unmodified lines" })).toBeVisible();
  // One text line high: the numbers sit beside their code.
  expect(await dialog.locator(".cline.same").first().evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(24);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/unified-${page.viewportSize()!.width}.png` });
  const view = dialog.getByRole("group", { name: "View" });
  if (phone(page)) {
    await expect(view).toBeHidden();
  } else {
    await view.getByRole("button", { name: "Side by side" }).click();
    await expect(dialog.locator(".dr").first()).toBeVisible();
    await expect(dialog.locator(".dr .cline.del mark.del").first()).toContainText("outputs");
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/split-${page.viewportSize()!.width}.png` });
    await view.getByRole("button", { name: "Unified" }).click();
  }
  // The agent edits a file on show: its new lines replace the old ones once the turn ends, the dialog still open.
  sides["daemon/src/api.ts"] = { before: sides["daemon/src/api.ts"]!.before, after: "export interface UsageRow { threadId: string; tokens: number; cached: number }\n" };
  await sendTo(page, userId, threadIdOf(page.url()), "Change it again");
  await expect(dialog.locator(".cline.ins", { hasText: "cached: number" })).toBeVisible();
  // One commit shows its own files; the heading names it.
  await side.getByRole("button", { name: /Measure subagents/ }).click();
  await expect(dialog.locator(".cfile")).toHaveCount(2);
  await expect(dialog.getByText("Measure subagents' turns, so their speed counts").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await noHorizontalScroll(page);
});

// The subagents drawer (docs/ux.md §6): the fake model never delegates, so the thread's runs are answered here as the daemon
// would send them; the header's button and the drawer's rows are the real UI.
test("a thread's subagents open in a drawer from the header: working ones first, each row a link to its thread", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Hello there");
  await expect(page.getByText("in a few pieces.")).toBeVisible();
  const header = page.locator(".thread-head .head-actions");
  await expect(header.getByRole("button", { name: /^Subagents/ })).toHaveCount(0);
  const run = (thread: string, role: string, status: string, minutes: number, title = "") => ({
    run: `run-${thread}`, thread, role, title, model: "cloud/cloud-model", background: false, status,
    inputTokens: 12000, outputTokens: 800, startedAt: new Date(Date.now() - minutes * 60_000).toISOString(), endedAt: status === "running" ? null : new Date().toISOString(),
  });
  const runs = [run("sub-c", "reviewer", "failed", 1, "Check the restore script"), run("sub-b", "coder", "running", 5, "Fix the pool scripts"), run("sub-a", "researcher", "finished", 9)];
  await page.route("**/subagents", (route) => route.fulfill({ json: { runs, usage: { inputTokens: 36000, outputTokens: 2400 } } }));
  await page.reload();
  const button = header.getByRole("button", { name: "Subagents 3" });
  await expect(button).toBeVisible();
  await expect(button.locator(".num")).toHaveCSS("font-family", /Plex Mono|monospace/);
  await button.click();
  const drawer = page.getByRole("complementary", { name: "Subagents" });
  await expect(drawer).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(drawer.locator("p.sub-facts")).toHaveText("3 subagents · 1 working · 38k tokens");
  const rows = drawer.locator(".sub-row");
  await expect(rows).toHaveCount(3);
  // The one still working leads; the rest stay newest first.
  await expect(rows.locator(".role")).toHaveText(["coder", "reviewer", "researcher"]);
  // Each one's title follows its role, so two of the same role tell apart; one without a title shows its role alone.
  await expect(rows.locator(".sub-name")).toHaveText(["coder – Fix the pool scripts", "reviewer – Check the restore script", "researcher"]);
  await expect(rows.locator(".tstate")).toHaveText(["Working", "Failed", "Done"]);
  await expect(rows.first()).toHaveAttribute("href", /\/t\/general\/sub-b$/);
  await expect(rows.first().locator(".sub-facts")).toContainText("cloud-model");
  await expect(rows.first().locator(".sub-facts")).toContainText("13k tokens");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/subagents-drawer-${page.viewportSize()!.width}.png` });
  // One drawer at a time: Settings takes its place, and Escape closes whichever is open.
  if (!phone(page)) {
    await page.getByRole("button", { name: "Thread settings" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "Thread settings" })).toBeVisible();
    await page.keyboard.press("Escape");
    await button.click();
  }
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the pages the agent read show under its reply as Sources, each opening in a new tab", async ({ page, baseURL }) => {
  needsSandbox(true);
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Hello there");
  await expect(page.getByText("You said: Hello there")).toBeVisible();
  // The agent's fetches run in the thread's sandbox: the fake's pages are on this machine, so the thread needs local services.
  const thread = threadIdOf(page.url());
  await page.evaluate(async (path) => {
    await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ services: true }) });
  }, `/api/u/${userId}/threads/general/${encodeURIComponent(thread)}/settings`);
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  await send(page, `fetch: ${fake}/page/moths-at-night, ${fake}/page/a-luna-moth-diary-of-seven-short-days-and-nights, ${fake}/page/moths-at-night`);
  await expect(page.getByText("Read them.")).toBeVisible();
  // Under the agent's words, in the turn that read them.
  const sources = page.locator(".turn").filter({ hasText: "Read them." }).getByRole("list", { name: "Sources" });
  await expect(sources.getByRole("link")).toHaveCount(2);
  const first = sources.getByRole("link").first();
  await expect(first).toHaveAttribute("href", `${fake}/page/moths-at-night`);
  await expect(first).toHaveAttribute("target", "_blank");
  await expect(first).toHaveAttribute("rel", "noopener noreferrer");
  await expect(first).toHaveAttribute("title", `Moths At Night\n${fake}/page/moths-at-night`);
  await expect(first).toContainText("Moths At Night");
  await expect(first).toContainText("127.0.0.1");
  // The reply before has none.
  await expect(page.locator(".turn").filter({ hasText: "You said: Hello there" }).locator(".sources")).toHaveCount(0);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/sources-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  }
});

test("a source read from the offline copy of Wikipedia opens in the app: the article in a viewer, a picture large", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  const kiwix = (address: string) => page.evaluate(async ([path, a]) => {
    await fetch(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kiwix: a }) });
  }, [`/api/u/${userId}/admin/web-search`, address] as const);
  await kiwix(`${fake}/kiwix`);
  try {
    await newThread(page, "General");
    const lute = `${fake}/kiwix/content/wikipedia_en_all_nopic_2026-06/I/Lute.png`;
    await send(page, `fetch: https://en.wikipedia.org/wiki/Lute, ${lute}`);
    await expect(page.getByText("Read them.")).toBeVisible();
    const sources = page.locator(".turn").filter({ hasText: "Read them." }).getByRole("list", { name: "Sources" });
    // The agent's marker says the offline copy answered, not wikipedia.org. Once its calls fold into a run, the run opens to show it.
    const marker = page.locator(".marker[data-type='tool']").filter({ hasText: "web_fetch https://en.wikipedia.org/wiki/Lute" });
    await expect(async () => {
      const closed = page.locator(".marker.tool-run > button[aria-expanded='false']");
      if (await closed.count()) await closed.first().click();
      await expect(marker).toContainText("from Offline Wikipedia", { timeout: 1000 });
    }).toPass();
    // Both read from the offline copy: buttons that open in the app, not links.
    await expect(sources.getByRole("link")).toHaveCount(0);
    const article = sources.getByRole("button").first();
    const picture = sources.getByRole("button").nth(1);
    await expect(article).toHaveText("LuteOffline Wikipedia");
    await expect(article).toHaveAttribute("title", "Lute\nhttps://en.wikipedia.org/wiki/Lute");
    await expect(picture).toHaveAttribute("title", `Lute\n${lute}`);
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/offline-sources-${page.viewportSize()!.width}.png` });
    await article.click();
    const viewer = page.getByRole("dialog", { name: "Lute" });
    await expect(viewer.getByRole("heading", { name: "Lute", level: 1 })).toBeVisible();
    await expect(viewer.getByText("Offline Wikipedia · 2026-06")).toBeVisible();
    await expect(viewer.getByText(/A lute is any plucked string instrument/).first()).toBeVisible();
    await expect(viewer.getByRole("link", { name: "en.wikipedia.org" })).toHaveAttribute("href", "https://en.wikipedia.org/wiki/Lute");
    // Its picture, through lyricad, opens large over it.
    const shown = viewer.getByRole("button", { name: "A Renaissance lute, open large" });
    await expect.poll(() => shown.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/offline-source-${page.viewportSize()!.width}.png` });
    await viewer.getByRole("button", { name: "Close" }).click();
    await expect(viewer).toHaveCount(0);
    await picture.click();
    const box = page.getByRole("dialog", { name: "Lute.png" });
    await expect.poll(() => box.locator(".lb-img img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
    await box.getByRole("button", { name: "Close" }).click();
  } finally {
    await kiwix("");
  }
});

test("the agent's pictures stay put while its reply streams and after it, so the page neither flashes nor jumps", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  const kiwix = (address: string) => page.evaluate(async ([path, a]) => {
    await fetch(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kiwix: a }) });
  }, [`/api/u/${userId}/admin/web-search`, address] as const);
  await kiwix(`${fake}/kiwix`);
  try {
    await newThread(page, "General");
    const lute = `${fake}/kiwix/content/wikipedia_en_all_nopic_2026-06/I/Lute.png`;
    // "slowly" paces the fake model's pieces, so the reply is still streaming well after the picture shows.
    await send(page, ["reply: ### Lute", "", `![A Renaissance lute](${lute})`, "", "It came to Europe slowly, through Spain and Sicily, carried by traders and by musicians.", "", "Players tuned it in courses of paired strings."].join("\n"));
    const picture = page.getByRole("button", { name: "A Renaissance lute, open large" });
    await expect(picture).toBeVisible();
    // A mark on the element: a remount (which reloaded the picture and showed its link for a moment) drops it.
    const mark = () => picture.locator("img").evaluate((img) => { (img as HTMLImageElement & { kept?: boolean }).kept = true; });
    const kept = () => picture.locator("img").evaluate((img) => Boolean((img as HTMLImageElement & { kept?: boolean }).kept));
    await mark();
    const agentMessage = page.locator(".msg.agent");
    await expect(agentMessage.getByText("carried by traders", { exact: false })).toBeVisible();
    expect(await kept()).toBe(true);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/streaming-picture-${page.viewportSize()!.width}.png` });
    await expect(agentMessage.getByText("Players tuned it in courses of paired strings.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
    // The stored copy replaces the live reply (a new element, by design) a moment after Stop goes: wait for it, its
    // section numbered, before marking, or the swap lands after the mark and reads as a remount.
    await expect(page.locator("section.turn", { has: picture })).toHaveAttribute("id", /^m-/);
    // Once the turn is done, scrolling re-renders the thread; the picture still stays the same element.
    await mark();
    await picture.hover();
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, i % 2 ? 200 : -200); await page.waitForTimeout(50); }
    expect(await kept()).toBe(true);
    await expect(page.getByRole("link", { name: "A Renaissance lute" })).toHaveCount(0);
  } finally {
    await kiwix("");
  }
});

test("a picture of the offline copy of Wikipedia shows in the agent's reply through lyricad; another remote image stays a link", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const fake = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  const kiwix = (address: string) => page.evaluate(async ([path, a]) => {
    await fetch(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kiwix: a }) });
  }, [`/api/u/${userId}/admin/web-search`, address] as const);
  await kiwix(`${fake}/kiwix`);
  try {
    await newThread(page, "General");
    const lute = `${fake}/kiwix/content/wikipedia_en_all_nopic_2026-06/I/Lute.png`;
    await send(page, ["reply: ### Lute", "", `![A Renaissance lute](${lute})`, "", "*A Renaissance lute, from the offline copy.*", "", "![A lute online](https://upload.example.invalid/Lute.png)", "", "The lute came to Europe through Spain."].join("\n"));
    await expect(page.locator(".msg.agent").getByText("The lute came to Europe through Spain.")).toBeVisible();
    const msg = page.locator(".prose").filter({ hasText: "The lute came to Europe through Spain." });
    const picture = msg.getByRole("button", { name: "A Renaissance lute, open large" });
    await expect(picture).toBeVisible();
    await expect(picture.locator("img")).toHaveAttribute("src", `/api/u/${userId}/web/picture?url=${encodeURIComponent(lute)}`);
    await expect.poll(() => picture.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
    // An image from anywhere else is never asked for: a link with its alt text, as before.
    await expect(msg.getByRole("link", { name: "A lute online" })).toHaveAttribute("href", "https://upload.example.invalid/Lute.png");
    await expect(msg.getByRole("link", { name: "A Renaissance lute" })).toHaveCount(0);
    await noHorizontalScroll(page);
    if (process.env.SCREENSHOTS) {
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: `${process.env.SCREENSHOTS}/offline-picture-${page.viewportSize()!.width}-${colorScheme}.png` });
      }
      await page.emulateMedia({ colorScheme: null });
    }
    await picture.click();
    const box = page.getByRole("dialog", { name: "Lute.png" });
    await expect(box).toBeVisible();
    await expect.poll(() => box.locator(".lb-img img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/offline-picture-large-${page.viewportSize()!.width}.png` });
    await box.getByRole("button", { name: "Close" }).click();
  } finally {
    await kiwix("");
  }
});

test("artifacts: import a page on the Files panel's Artifacts tab, open it in the viewer, add and restore versions, and open one from the agent's reply card", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const html = (word: string) => Buffer.from(`<!doctype html><title>Picker</title><body><h1>${word}</h1><script>console.log("ran ${word}")</script></body>`);
  // The thread's Files panel has an Artifacts tab, empty at first.
  await newThread(page, "General");
  await send(page, "Make the picker");
  await expect(page.getByText("You said: Make the picker")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const chat = page.url();
  await page.goto(`${chat}/files`);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await expect(page.getByText("No artifacts yet.")).toBeVisible();

  // Import makes version 1 and opens it: the page runs in the sandboxed frame, with its console under it.
  await page.getByLabel("Import files").setInputFiles({ name: "status-picker.html", mimeType: "text/html", buffer: html("One") });
  const viewer = page.locator("dialog.viewer");
  await expect(viewer.locator(".artifact-heading")).toHaveText("status picker");
  await expect(viewer.locator(".viewer-facts")).toContainText("HTML · Version 1");
  const frame = viewer.locator("iframe.viewer-frame");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-popups");
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "One" })).toBeVisible();
  await expect(viewer.locator(".viewer-console-lines")).toContainText("ran One");

  // A second version, then the first again as a third; the picker shows any of them.
  await viewer.getByLabel("Add version").setInputFiles({ name: "picker-2.html", mimeType: "text/html", buffer: html("Two") });
  const version = viewer.getByLabel("Version", { exact: true });
  await expect(version).toHaveValue("2");
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "Two" })).toBeVisible();
  await version.selectOption("1");
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "One" })).toBeVisible();
  await viewer.getByRole("button", { name: "Artifact actions" }).click();
  await viewer.getByRole("menuitem", { name: "Restore this version" }).click();
  await expect(version).toHaveValue("3");
  await expect(version.locator("option")).toHaveCount(3);

  // Rename where the title is, and find it in the list.
  await viewer.getByRole("button", { name: "Artifact actions" }).click();
  await viewer.getByRole("menuitem", { name: "Rename…" }).click();
  await viewer.getByLabel("Title").fill("Status model picker");
  await viewer.getByLabel("Title").press("Enter");
  await expect(viewer.locator(".artifact-heading")).toHaveText("Status model picker");
  await viewer.getByRole("button", { name: "Close" }).click();
  const row = page.locator(".artifact-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Status model picker");
  await expect(row).toContainText("HTML · Version 3");
  await noHorizontalScroll(page);
  const id = (await row.getAttribute("data-artifact"))!;

  // The agent's reply card names the version its call made and opens that one.
  await page.route(`**/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}/messages`, (route) => route.fulfill({ json: {
    messages: [{ id: `e:${threadId}#1`, n: 1, role: "assistant", createdAt: "2026-11-11T12:00:00Z", parts: [
      { type: "tool", toolCallId: "p1", name: "page", args: { action: "publish", path: "picker.html" }, result: "Published.", isError: false },
      { type: "artifact", id, title: "Status model picker", kind: "html", version: 2 },
      { type: "text", text: "Here is the picker." },
    ] }], hasMore: false,
  } }));
  await page.goto(chat);
  const card = page.locator(".artifact-card").last();
  await expect(card).toContainText("Status model picker");
  await expect(card).toContainText("HTML · Version 2");
  await card.getByRole("button", { name: "Open Status model picker" }).click();
  await expect(viewer.getByLabel("Version", { exact: true })).toHaveValue("2");
  await expect(viewer.frameLocator("iframe.viewer-frame").getByRole("heading", { name: "Two" })).toBeVisible();

  // Delete takes every version, after a confirmation.
  await viewer.getByRole("button", { name: "Artifact actions" }).click();
  await viewer.getByRole("menuitem", { name: "Delete…" }).click();
  await expect(page.getByRole("heading", { name: "Delete Status model picker?" })).toBeVisible();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(viewer).toHaveCount(0);
  expect(await page.evaluate(async ([u, t]) => (await (await fetch(`/api/u/${u}/artifacts/general?thread=${encodeURIComponent(t!)}`)).json() as unknown[]).length, [userId, threadId])).toBe(0);
});

// Command output (docs/ux.md §6, "Command output" and "Background jobs"): the whole output in a bash row, and named jobs
// in the Jobs dropdown on the facts line, streaming while they run.
test("a command's whole output scrolls in its row, and a named background job streams in the Jobs dropdown with search and Sort", async ({ page, baseURL }) => {
  needsSandbox();
  await enter(page, baseURL!);
  await newThread(page, "General");
  // 3,000 lines: more than the tool's result holds, all of it kept.
  await send(page, "run: seq -f 'line %g' 1 3000");
  await expect(page.getByText("The command finished.")).toBeVisible();
  await page.locator(".marker[data-type='tool']").getByRole("button", { name: /bash/ }).click();
  const out = page.locator(".marker-body .command-output");
  const box = out.getByRole("region").or(out.locator("pre.read-body"));
  await expect(box).toContainText("line 1\n");
  await expect(box).toContainText("line 3000");
  await expect(out.locator(".read-note")).toHaveText("Exited with code 0");
  expect(await box.evaluate((el) => el.scrollHeight > el.clientHeight && el.clientHeight <= 320)).toBe(true);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/command-output-${page.viewportSize()!.width}.png` });
  // Expand opens the same output large in a dialog, with Copy; Escape puts it back.
  await out.getByRole("button", { name: "Expand output" }).click();
  const big = page.getByRole("dialog", { name: "Output" });
  await expect(big.locator("pre.read-body")).toContainText("line 3000");
  await expect(big.locator(".read-note")).toHaveText("Exited with code 0");
  await expect(big.getByRole("button", { name: "Copy output" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/output-dialog-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(big).toHaveCount(0);

  await send(page, "background: Count to forty | for i in $(seq 1 40); do echo tick $i; sleep 0.25; done");
  const jobs = page.locator(".tfacts").getByRole("button", { name: /^Jobs/ });
  await expect(jobs).toContainText("Jobs 1");
  await jobs.click();
  const pop = page.getByRole("dialog", { name: "Background jobs" });
  const card = pop.locator(".job-card").first();
  await expect(card).toContainText("Count to forty");
  await expect(card).toContainText("Running");
  await card.locator(".job-head").click();
  const live = card.locator("pre.read-body");
  await expect(live).toContainText("tick 3");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/jobs-running-${page.viewportSize()!.width}.png` });
  // Expanded while it runs, it keeps streaming.
  await card.getByRole("button", { name: "Expand output" }).click();
  const bigJob = page.getByRole("dialog", { name: "Count to forty" });
  await expect(bigJob.locator("pre.read-body")).toContainText("tick 8");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/output-dialog-running-${page.viewportSize()!.width}.png` });
  await bigJob.getByRole("button", { name: "Close" }).click();
  await expect(bigJob).toHaveCount(0);
  await expect(pop).toBeVisible();
  // It streams: later lines arrive without reopening, and the end shows once it ends.
  await expect(live).toContainText("tick 40", { timeout: 20_000 });
  await expect(card).toContainText("Exited");
  await expect(card.locator(".read-note")).toHaveText("Exited with code 0");
  // Search covers the output; Sort is kept in this browser.
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("tick 17");
  await expect(pop.locator(".job-card")).toHaveCount(1);
  // /…/ reads as a regular expression, * or ? as a wildcard.
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("/^tick 3[0-9]$/");
  await expect(pop.locator(".job-card")).toHaveCount(1);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/jobs-regex-${page.viewportSize()!.width}.png` });
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("tick 3?");
  await expect(pop.locator(".job-card")).toHaveCount(1);
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("/(?<=tick )1/");
  await expect(pop.getByRole("alert")).toContainText("lookaround and backreferences aren't supported");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/jobs-regex-error-${page.viewportSize()!.width}.png` });
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("no such line");
  await expect(pop.getByText("No job matches.")).toBeVisible();
  await pop.getByRole("searchbox", { name: "Search jobs" }).fill("");
  await pop.getByRole("combobox", { name: "Sort" }).selectOption("longest");
  await expect(pop.locator(".job-card")).toHaveCount(1);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/jobs-done-${page.viewportSize()!.width}.png` });
  // Its notice in the chat keeps the output closed; opened, it is the whole kept output, as in its card.
  await page.keyboard.press("Escape");
  const notice = page.locator(".job-notice").filter({ hasText: "Count to forty" });
  await expect(notice.getByRole("button", { name: "Output" })).toHaveAttribute("aria-expanded", "false");
  await expect(notice.locator(".command-output")).toHaveCount(0);
  await notice.getByRole("button", { name: "Output" }).scrollIntoViewIfNeeded();
  if (process.env.SCREENSHOTS) await notice.screenshot({ path: `${process.env.SCREENSHOTS}/job-notice-closed-${page.viewportSize()!.width}.png` });
  await notice.getByRole("button", { name: "Output" }).click();
  await expect(notice.locator(".command-output pre.read-body")).toContainText("tick 1\n");
  await expect(notice.locator(".command-output pre.read-body")).toContainText("tick 40");
  // Each line stays whole (a table stays a table), the box scrolling sideways instead.
  expect(await notice.locator(".command-output pre.read-body").evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await notice.screenshot({ path: `${process.env.SCREENSHOTS}/job-notice-open-${page.viewportSize()!.width}.png` });
});

test("turning Internet off while a command runs asks what becomes of it: Cancel, Keep running or Stop", async ({ page, baseURL }) => {
  needsSandbox(true);
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "background: Count the seeds | for i in $(seq 1 400); do echo seed $i; sleep 0.25; done");
  await expect(page.locator(".tfacts").getByRole("button", { name: /^Jobs/ })).toContainText("Jobs 1");
  const drawer = await openSettings(page);
  const internet = drawer.getByLabel("Internet", { exact: true });
  await expect(internet).toBeChecked();
  const ask = page.getByRole("dialog", { name: "Stop 1 running command?" });

  await internet.click();
  await expect(ask).toContainText("The running command keeps Internet access until it ends.");
  await expect(ask.getByRole("listitem")).toContainText("Count the seeds");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await expect(internet).toBeChecked();
  await expect(internet).toBeFocused();

  await internet.click();
  await ask.getByRole("button", { name: "Keep running" }).click();
  await expect(internet).not.toBeChecked();
  // Widening asks nothing.
  await internet.click();
  await expect(internet).toBeChecked();

  await internet.click();
  await ask.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(internet).not.toBeChecked();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.locator(".job-notice").filter({ hasText: "Count the seeds" })).toContainText("Internet was turned off");
});

test("Uploads and Page reader: a pool's defaults sit under Internet, and a thread can change them and go back to the default", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}.png` }); };
  await page.goto(`/#/u/${userId}/settings/network`);
  const general = page.getByRole("group", { name: "General threads" });
  await expect(general.getByLabel("Uploads")).toBeChecked();
  await general.getByLabel("Uploads").click();
  await expect(general.getByLabel("Uploads")).not.toBeChecked();
  // With internet off, there is nothing to send, so the switch rests.
  await expect(page.getByRole("group", { name: "Private threads" }).getByLabel("Uploads")).toBeDisabled();
  // Mullvad rests until an administrator sets it up, and says so.
  await expect(general.getByLabel("Mullvad")).toBeDisabled();
  await expect(general.locator("label.switch", { hasText: "Mullvad" })).toHaveAttribute("title", /Needs Mullvad set up in Administration\./);
  // Page reader is off by default, and its default can be turned on.
  await expect(general.getByLabel("Page reader")).not.toBeChecked();
  await general.getByLabel("Page reader").click();
  await expect(general.getByLabel("Page reader")).toBeChecked();
  await noHorizontalScroll(page);
  await shot("uploads-settings");
  await page.reload();
  await expect(general.getByLabel("Uploads")).not.toBeChecked();
  await expect(general.getByLabel("Page reader")).toBeChecked();

  await newThread(page, "General");
  await send(page, "Hello");
  await expect(page.getByText("You said: Hello")).toBeVisible();
  const settings = await openSettings(page);
  const uploads = settings.getByLabel("Uploads");
  await expect(uploads).not.toBeChecked();
  await uploads.click();
  await expect(uploads).toBeChecked();
  await noHorizontalScroll(page);
  await uploads.scrollIntoViewIfNeeded();
  await shot("uploads-thread");
  const restore = settings.getByRole("button", { name: "Restore defaults" });
  await restore.click();
  await settings.getByRole("menuitem", { name: /^Uploads/ }).click();
  await expect(uploads).not.toBeChecked();
  const reader = settings.getByLabel("Page reader");
  await expect(reader).toBeChecked();
  await reader.click();
  await expect(reader).not.toBeChecked();
  await restore.click();
  await settings.getByRole("menuitem", { name: /^Page reader/ }).click();
  await expect(reader).toBeChecked();
});
