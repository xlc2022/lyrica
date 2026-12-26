// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// A chat's messages: their menu, pins and reactions, runs of tool calls, code blocks, removing turns, child
// threads, the model badge, ask and plan modes, uploads and scrolling. Split from web-chat.spec.ts so that the
// two run side by side in CI (docs/ci.md). Tests run in order on this file's own lyricad per size.
import { expect, test } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, deleteThread, threadIdOf, hitHeight, noHorizontalScroll, needsSandbox } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

test("a message's menu regenerates, edits, deletes with Undo, and branches", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "first question");
  await expect(page.getByText("You said: first question")).toBeVisible();
  await send(page, "second question");
  await expect(page.getByText("You said: second question")).toBeVisible();
  const menu = (i: number) => page.getByRole("button", { name: "More actions" }).nth(i);
  // The second turn shows live before its stored copy loads; until then the agent's first reply looks like the last turn,
  // so Regenerate goes at once instead of waiting for Undo. Stored, every message has its menu.
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(4);

  // Regenerate with another model: the agent's first reply and what followed are replaced, after the Undo delay.
  await menu(1).click();
  await page.getByRole("menuitem", { name: "Regenerate with…" }).click();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/message-menu-${page.viewportSize()!.width}.png` });
  // The model that wrote the reply comes first; the search narrows the list.
  await expect(page.locator(".msg-menu .sub-item").first()).toContainText("cloud-model");
  await page.getByRole("searchbox", { name: "Search models" }).fill("local");
  await expect(page.getByRole("menuitem", { name: /cloud-model/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: /local-model/ }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect(page.getByText("from the fake local-model")).toBeVisible();
  await expect(page.getByText("second question")).toHaveCount(0);

  // Edit the question (a button in its row): it is sent again, as edited.
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await page.getByLabel("Edit your message").fill("an edited question");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("You said: an edited question")).toBeVisible();
  await expect(page.locator(".msg.user")).toHaveCount(1);

  // Delete waits for Undo; undone, nothing changes.
  await menu(1).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(page.getByText("You said: an edited question")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("You said: an edited question")).toBeVisible();

  // Branch from the agent's reply (a button in its row): the branch opens, with the conversation so far.
  let branches = 0;
  page.on("request", (r) => { if (r.url().endsWith("/branch")) branches++; });
  await page.getByRole("button", { name: "Branch", exact: true }).nth(1).dblclick();
  await expect(page.getByRole("heading", { level: 1, name: /\(branch\)$/ })).toBeVisible();
  // A double click makes one, and its row shows in the sidebar under its parent's.
  expect(branches).toBe(1);
  await expect(page.locator(".children a.thread[aria-current='page']")).toBeAttached();
  await expect(page.getByText("Branched from")).toBeVisible();
  await expect(page.getByText("You said: an edited question")).toBeVisible();
  // A branch has its own mode, and its picker changes it.
  await page.locator(".mode-picker > button").click();
  await page.keyboard.press("1");
  await expect(page.locator(".mode-picker > button")).toContainText("Ask");
  await noHorizontalScroll(page);
});

test("an edit keeps its text until it is sent: past Cancel on the confirmation, and past Undo", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "first question");
  await expect(page.getByText("You said: first question")).toBeVisible();
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(2);
  // A pinned message is confirmed before it goes.
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(page.locator(".msg.user .who").getByText("pinned", { exact: true })).toBeVisible();
  const box = page.getByLabel("Edit your message");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await box.fill("a carefully rewritten question");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const confirm = page.getByRole("group", { name: "Remove messages" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(box).toHaveValue("a carefully rewritten question");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("You said: a carefully rewritten question")).toBeVisible();
  await expect(box).toHaveCount(0);

  // Before the last turn an edit waits for Undo, which brings the editor back.
  await send(page, "second question");
  await expect(page.getByText("You said: second question")).toBeVisible();
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(4);
  await page.getByRole("button", { name: "Edit", exact: true }).first().click();
  await box.fill("changed again");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(box).toHaveValue("changed again");
  await expect(page.getByText("You said: second question")).toBeVisible();
});

test("a message sent while Undo is offered stays, and the deleted turn goes", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "an old question");
  await expect(page.getByText("You said: an old question")).toBeVisible();
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(2);
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await send(page, "my new message");
  await expect(page.getByText("You said: my new message")).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("You said: my new message")).toBeVisible();
  await expect(page.locator(".msg.user .body")).toHaveText(["my new message"]);
});

test("a turn deleted just before the page is reloaded stays deleted, and /compact doesn't take it into the summary", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const say = async (text: string) => { await send(page, text); await expect(page.getByText(`You said: ${text}`)).toBeVisible(); await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0); };
  const remove = async () => {
    await page.getByRole("button", { name: "More actions" }).last().click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  };
  await say("the first words");
  await say("the second words");
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(4);
  await remove();
  await page.reload();
  await expect(page.getByText("You said: the first words")).toBeVisible();
  await expect(page.getByText("the second words")).toHaveCount(0);

  await say("the third words");
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(4);
  await remove();
  // The deletion reaches lyricad before the compaction asks for its summary.
  const order: string[] = [];
  page.on("request", (r) => { const m = r.method() === "POST" && /\/(rewind|compact)$/.exec(r.url()); if (m) order.push(m[1]!); });
  // One that fails gives its line back above what was typed meanwhile.
  let fail = () => {};
  const held = new Promise<void>((r) => { fail = r; });
  await page.route("**/compact", async (route) => { await held; await route.abort(); });
  await send(page, "/compact the plan");
  const box = page.getByLabel("Message", { exact: true });
  await expect(box).toHaveValue("");
  await box.fill("typed meanwhile");
  await expect.poll(() => order).toEqual(["rewind", "compact"]);
  fail();
  await expect(box).toHaveValue("/compact the plan\n\ntyped meanwhile");
});

test("a second view shows the message that started a turn at once, and a delete asked for in the first can't take what it hadn't shown", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "first question");
  await expect(page.getByText("You said: first question")).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByText("You said: first question")).toBeVisible();

  // Deleted here, but the page hears nothing more: a phone gone to sleep. The thread goes on in the other view.
  let wake!: () => void;
  const asleep = new Promise<void>((r) => { wake = r; });
  await page.route("**/rewind", async (route) => { if (!route.request().postDataJSON().preview) await asleep; return route.fallback(); });
  await page.getByRole("button", { name: "More actions" }).last().click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await send(other, "think slowly: second question");
  const asked = (p: typeof page) => p.locator(".msg.user", { hasText: "second question" });
  await expect(asked(other)).toHaveCount(1);
  await expect(other.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0); // the delete went out, and waits
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(asked(page)).toHaveCount(1);
  await expect(page.getByText("You said: think slowly: second question")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  wake();
  await expect(page.getByText("This thread has newer messages, so nothing was removed.")).toBeVisible();
  await other.reload();
  for (const p of [page, other]) {
    await expect(p.locator(".msg.user", { hasText: "first question" })).toHaveCount(1);
    await expect(asked(p)).toHaveCount(1);
  }
  await other.close();
});

test("a turn longer than a page of messages stays whole once it ends", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello first");
  await expect(page.getByText("You said: hello first")).toBeVisible();
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(2);
  await send(page, "recall: 40");
  await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(4, { timeout: 30_000 });
  await expect(page.locator(".msg.user .body")).toHaveText(["hello first", "recall: 40"]);
  await expect(page.locator(".tool-run")).toContainText("40 tool calls");
});

test("the last message's menu opens upward, within the chat", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  for (let i = 0; i < 5; i++) {
    await send(page, `Question ${i}: A short question for the last reply`);
    await expect(page.getByText(`You said: Question ${i}: A short question for the last reply`)).toBeVisible();
  }
  // Every turn's menu is there once stored, so the last one is the bottom turn's.
  await expect(page.locator(".turn .msg-menu")).toHaveCount(5);
  await page.locator(".scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = page.locator(".turn .msg-menu").last();
  await last.getByRole("button", { name: "More actions" }).click();
  const menu = last.getByRole("menu");
  await expect(menu).toBeVisible();
  const fits = () => page.evaluate(() => {
    const scroll = document.querySelector(".scroll")!.getBoundingClientRect();
    const button = [...document.querySelectorAll(".turn .msg-menu > button")].at(-1)!.getBoundingClientRect();
    const menu = [...document.querySelectorAll(".turn .msg-menu > .menu")].at(-1)!.getBoundingClientRect();
    return menu.top >= Math.max(0, scroll.top) && menu.bottom <= scroll.bottom && menu.bottom < button.top;
  });
  await expect.poll(fits).toBe(true);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/message-menu-bottom-${page.viewportSize()!.width}.png` });
  // Regenerate with… grows the menu; it still fits, scrolling inside.
  await menu.getByRole("menuitem", { name: "Regenerate with…" }).click();
  await expect(menu.getByRole("searchbox", { name: "Search models" })).toBeVisible();
  await expect.poll(fits).toBe(true);
});

test("a run of tool calls folds into one marker that opens to a scrolling box, and a message's actions sit under it", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "recall: 4");
  await expect(page.getByText("You said: recall: 4")).toBeVisible();
  const run = page.locator(".marker.tool-run");
  await expect(run).toHaveCount(1);
  await expect(run).toContainText("4 tool calls");
  await expect(run).not.toContainText("running");
  // The calls' own markers stay out of the conversation until the run opens; the agent's reply keeps its name line, the run has none.
  await expect(page.locator(".marker", { hasText: "recall" })).toHaveCount(0);
  await expect(page.locator(".turn.quiet")).toHaveCount(0);
  await run.getByRole("button", { name: /tool calls/ }).click();
  // The box holds each call's own marker: the tool-call markers, not the recall results a call can bring into the same run.
  const calls = run.locator(".run-body .marker[data-type='tool']");
  await expect(calls).toHaveCount(4);
  await expect(calls.first()).toContainText("recall");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/tool-run-${page.viewportSize()!.width}.png` });
  // The action rows: the person's (Copy, Edit, Branch, React, More actions) and the agent's (Copy, Regenerate, Branch, Read aloud, React, More actions).
  const rows = page.getByRole("group", { name: "Message actions" });
  await expect(rows).toHaveCount(2);
  await expect(rows.first().getByRole("button")).toHaveText(["", "", "", "", ""]);
  await expect(rows.first().getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect(rows.last().getByRole("button", { name: "Regenerate", exact: true })).toBeVisible();
  await expect(rows.last().getByRole("button", { name: "Read aloud" })).toBeVisible();
  await rows.last().getByRole("button", { name: "Copy", exact: true }).hover();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/message-actions-${page.viewportSize()!.width}.png` });
});

test("conversation pills share the left edge of Show reasoning", async ({ page, baseURL }) => {
  const wide = !phone(page);
  if (wide) await page.setViewportSize({ width: 1600, height: 900 });
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  const tid = threadIdOf(page.url());
  const think = { type: "thinking", text: "Check the build first." };
  const text = (text: string) => ({ type: "text", text });
  const bash = (toolCallId: string, command: string) => ({ type: "tool", name: "bash", toolCallId, args: { command }, result: "done" });
  const messages = [
    { parts: [think, text("The build is ready to check.")] },
    { role: "user", from: { kind: "watching" }, parts: [text("Checked for build updates.")] },
    { parts: [bash("status", "git status"), { type: "recall", ids: ["l:build"], pages: 1 }] },
    { role: "notice", parts: [text("Build update received.")] },
    { parts: [bash("wait", "sleep 1 && echo done")] },
    { parts: [text("The build passed.")] },
  ].map((m, i) => ({ id: `e:${tid}#${i + 1}`, n: i + 1, role: "assistant", createdAt: "2026-10-30T04:00:00Z", ...m }));
  await page.route(`**/api/u/${userId}/threads/general/${encodeURIComponent(tid)}/messages`, (route) => route.fulfill({ json: { messages, hasMore: false } }));
  await page.reload();
  const pills = [/^Show reasoning$/, /^Checked the other threads/, /git status/, /^Recalled 1 page$/, /^1 tool call$/]
    .map((name) => page.getByRole("button", { name }));
  for (const pill of pills) await expect(pill).toBeVisible();
  // At 150% zoom the two character widths no longer round to the same pixel on desktop Chromium.
  if (wide) await page.addStyleTag({ content: "body { zoom: 1.5; }" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const left = (pill: typeof pills[number]) => pill.evaluate((el) => el.getBoundingClientRect().left);
  const start = await left(pills[0]!);
  for (const pill of pills.slice(1)) expect(await left(pill), await pill.innerText()).toBe(start);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) {
    await page.locator(".scroll").evaluate((el) => { el.scrollTop = 0; });
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/aligned-pills-${page.viewportSize()!.width}.png` });
  }
});

test("Recalled opens to the pages and their lines, and Remembered in a page opens to the line, Open page and Undo", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  const tid = threadIdOf(page.url());
  const messages = [
    { parts: [{ type: "recall", ids: ["l:kettle1", `e:${tid}#1`], pages: 1, words: true }, { type: "text", text: "The kettle is copper." }] },
    { parts: [{ type: "remember", ids: ["l:kettle2"] }, { type: "text", text: "Noted." }] },
  ].map((m, i) => ({ id: `e:${tid}#${i + 1}`, n: i + 1, role: "assistant", createdAt: "2026-12-15T04:00:00Z", ...m }));
  await page.route(`**/api/u/${userId}/threads/general/${encodeURIComponent(tid)}/messages`, (route) => route.fulfill({ json: { messages, hasMore: false } }));
  const marked = [
    { id: "l:kettle1", kind: "line", page: "p:kettle", title: "Kettle", text: "The kettle is copper." },
    { id: `e:${tid}#1`, kind: "entry", title: "Kettle talk", text: "Which kettle?" },
    { id: "l:kettle2", kind: "line", page: "p:kettle", title: "Kettle", text: "The kettle whistles." },
  ];
  let deleted = "";
  await page.route(`**/api/u/${userId}/memory/general/marked?*`, (route) => {
    const ids = new URL(route.request().url()).searchParams.get("ids")!.split(",");
    return route.fulfill({ json: marked.filter((m) => ids.includes(m.id) && m.id !== deleted) });
  });
  await page.route(`**/api/u/${userId}/memory/general/l%3Akettle2`, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    deleted = "l:kettle2";
    return route.fulfill({ json: {} });
  });
  await page.reload();
  const recalled = page.getByRole("button", { name: "Recalled 1 page and 1 thread · by words only" });
  await expect(recalled).toBeVisible();
  await expect(recalled.locator(".warn")).toHaveText(" · by words only");
  await recalled.click();
  const list = page.locator(".marker[data-type=recall] .recalled");
  await expect(list.getByRole("link", { name: "Kettle", exact: true })).toHaveAttribute("href", /memory\/general\/p%3Akettle$|memory\/general\/p:kettle$/);
  await expect(list.getByRole("link", { name: "The kettle is copper." })).toBeVisible();
  await expect(list.getByRole("link", { name: "Kettle talk" })).toBeVisible();

  const remembered = page.getByRole("button", { name: "Remembered in Kettle" });
  await remembered.click();
  const body = page.locator(".marker[data-type=remember] .marker-body");
  await expect(body).toContainText("The kettle whistles.");
  await expect(body.getByRole("link", { name: "Open page" })).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/thread-markers-${page.viewportSize()!.width}.png` });
  await body.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: "Undone" })).toBeVisible();
  expect(deleted).toBe("l:kettle2");
});

test("the agent's waiting (sleeps that only echo, reads of a thread, a refused read) folds into one run, and a sleep that printed more stays out", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Watch the build");
  await expect(page.getByText("You said: Watch the build")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  let n = 0;
  const at = () => `2026-10-25T04:00:${String(n).padStart(2, "0")}Z`;
  const user = (text: string) => ({ id: `e:${threadId}#${++n}`, n, role: "user", createdAt: at(), parts: [{ type: "text", text }] });
  const agentMessage = (...parts: unknown[]) => ({ id: `e:${threadId}#${++n}`, n, role: "assistant", model: "fake", createdAt: at(), parts });
  const think = { type: "thinking", text: "The child is still working." };
  const bash = (id: string, command: string, result: string) => ({ type: "tool", toolCallId: id, name: "bash", args: { command }, result, isError: false });
  const read = (id: string, result: string, isError = false) => ({ type: "tool", toolCallId: id, name: "threads", args: { action: "read", id: threadId }, result, isError });
  const messages = [
    user("Watch the build"),
    agentMessage(think, bash("s1", "sleep 60 && echo \"done\"", "done")),
    agentMessage(think, read("r1", "Working.")),
    agentMessage(think, bash("s2", "sleep 120 && echo \"done\"", "done")),
    agentMessage(think, read("r2", "You already read this thread twice with these arguments.", true)),
    agentMessage({ type: "text", text: "The build passed." }),
    user("Check the log"),
    agentMessage(bash("s3", "sleep 1; echo done; tail -1 build.log", "done\nok: 412 tests")),
    agentMessage({ type: "text", text: "All 412 passed." }),
  ];
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: { hasMore: false, messages } }));
  await page.reload();
  await expect(page.getByText("All 412 passed.")).toBeVisible();
  const run = page.locator(".marker.tool-run");
  await expect(run).toHaveCount(1);
  await expect(run).toContainText("4 tool calls");
  // The guard turning a read away is about the agent's waiting: the run isn't failed, and no card shows outside it.
  await expect(run).not.toContainText("failed");
  await expect(page.locator(".threads-card")).toHaveCount(0);
  await expect(page.locator(".marker", { hasText: "sleep 60" })).toHaveCount(0);
  // Only the agent's answer has a name line before the person's next message.
  await expect(page.locator(".turn .who-name").filter({ hasText: "fake" })).toHaveCount(2);
  await expect(page.locator(".turn.quiet .marker", { hasText: "tail -1 build.log" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/waiting-closed-${page.viewportSize()!.width}.png` });
  await run.getByRole("button", { name: /tool calls/ }).click();
  await expect(run.locator(".run-body .marker[data-type='tool']")).toHaveCount(2);
  await expect(run.locator(".run-body .threads-card")).toHaveCount(2);
  await expect(run.locator(".run-body .threads-card .status[data-state='failed']")).toHaveCount(0);
  await expect(run.locator(".run-body .threads-card p.muted")).toContainText("You already read this thread");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/waiting-open-${page.viewportSize()!.width}.png` });
});

test("a run with failed calls counts them after its own count", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Build it");
  await expect(page.getByText("You said: Build it")).toBeVisible();
  const threadId = threadIdOf(page.url());
  const base = `/api/u/${userId}/threads/general/${encodeURIComponent(threadId)}`;
  let n = 0;
  const at = () => `2026-10-30T04:00:${String(n).padStart(2, "0")}Z`;
  const bash = (id: string, command: string, result: string, isError = false) => ({ type: "tool", toolCallId: id, name: "bash", args: { command }, result, isError });
  const agentMessage = (...parts: unknown[]) => ({ id: `e:${threadId}#${++n}`, n, role: "assistant", model: "fake", createdAt: at(), parts });
  const messages = [
    { id: `e:${threadId}#${++n}`, n, role: "user", createdAt: at(), parts: [{ type: "text", text: "Build it" }] },
    agentMessage(bash("b1", "npm install", "added 12 packages")),
    agentMessage(bash("b2", "npm run build", "error TS2304", true)),
    agentMessage(bash("b3", "npm test", "1 failed", true)),
    agentMessage(bash("b4", "git status", "clean")),
    agentMessage({ type: "text", text: "Two steps failed." }),
  ];
  await page.route(`**${base}/messages`, (route) => route.fulfill({ json: { hasMore: false, messages } }));
  await page.reload();
  await expect(page.getByText("Two steps failed.")).toBeVisible();
  const run = page.locator(".marker.tool-run");
  // The count of failed calls, not the word alone, which read as if every call failed.
  await expect(run.getByRole("button")).toHaveText("4 tool calls · 2 failed");
  await expect(run.locator(".state[data-state='failed']")).toHaveText("2 failed");
  if (process.env.SCREENSHOTS) {
    await run.screenshot({ path: `${process.env.SCREENSHOTS}/tool-run-failed-${page.viewportSize()!.width}.png` });
    // Opened, with each call open: the calls and their outputs lay out in the conversation's one scroll.
    await run.getByRole("button", { name: /tool calls/ }).click();
    for (const name of [/npm install/, /npm run build/, /npm test/, /git status/]) await run.getByRole("button", { name }).click();
    await page.screenshot({ path: `${process.env.SCREENSHOTS}/tool-run-open-${page.viewportSize()!.width}.png`, fullPage: true });
  }
});

test("an open run of tool calls flows in the conversation's own scroll, which follows the agent's newest call", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "recall: 24 slowly");
  const run = page.locator(".marker.tool-run");
  // Opened once the page sits at its end, so what follows is the conversation's own following, not the press's.
  const scroll = page.locator(".scroll").first();
  const fromBottom = () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await run.getByRole("button", { name: /tool calls running/ }).click();
  const box = run.locator(".run-body");
  const calls = run.locator(".run-body .marker[data-type='tool']");
  await expect.poll(() => calls.count()).toBeGreaterThan(6);
  // No box of its own: the calls lay out at full height in the conversation (a scroll inside a scroll clipped them).
  expect(await box.evaluate((el) => getComputedStyle(el).overflowY)).toBe("visible");
  expect(await box.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  // Back at the end, the conversation follows the newest call.
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const back = await calls.count();
  await expect.poll(() => calls.count()).toBeGreaterThan(back + 1);
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  await expect(calls.last()).toBeInViewport();
});

test("a code block in the agent's reply shows its language and Copy, which copies its text and reads Copied, then Copy failed where the clipboard refuses", async ({ page, baseURL, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await enter(page, baseURL!);
  await newThread(page, "General");
  // The fake model answers "reply: <markdown>" with the markdown as written; its echo would put the fence mid-line.
  const fence = "```";
  const code = `const wide = [${Array.from({ length: 24 }, (_, i) => `"item-${i}"`).join(", ")}];\nconsole.log(wide.length);`;
  await send(page, ["reply: Try this:", "", `${fence}ts`, code, fence, "", "Then `npm test` again."].join("\n"));
  // The agent's stored copy has replaced the live one once its menu is there.
  await expect(page.locator("section.turn").getByRole("button", { name: "More actions" })).toBeAttached();
  const block = page.locator(".code-block");
  await expect(block).toHaveCount(1);
  await expect(block.locator(".code-lang")).toHaveText("ts");
  // Inline code has no strip.
  await expect(page.locator(".turn :not(pre) > code", { hasText: "npm test" })).toBeVisible();

  const copy = block.getByRole("button", { name: "Copy code" });
  await expect(copy).toHaveText("Copy");
  if (phone(page)) {
    const box = (await copy.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
  // A long line scrolls inside the block, never the page, and the strip stays where it is.
  const pre = block.locator("pre");
  expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const before = await copy.boundingBox();
  await pre.evaluate((el) => { el.scrollLeft = 200; });
  expect(await pre.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await copy.boundingBox()).toEqual(before);
  await noHorizontalScroll(page);
  await pre.evaluate((el) => { el.scrollLeft = 0; });

  // With SCREENSHOTS set, light and dark copies for the UI review.
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  await shot("code-block");

  await copy.click();
  const copied = block.getByRole("button", { name: "Copied" });
  await expect(copied).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await shot("code-block-copied");
  // No toast, and the label goes back.
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(copy).toHaveText("Copy");

  // Where the clipboard refuses, the label says so, and nothing else changes.
  await page.evaluate(() => { Object.defineProperty(navigator.clipboard, "writeText", { value: () => Promise.reject(new Error("denied")) }); });
  await copy.click();
  await expect(block.getByRole("button", { name: "Copy failed" })).toHaveText("Copy failed");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await expect(copy).toHaveText("Copy");
});

test("a pinned message shows in the header's Pinned popover, and unpinning removes it", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "the gate code is 4417");
  await expect(page.getByText("You said: the gate code is 4417")).toBeVisible();
  const menu = (i: number) => page.getByRole("button", { name: "More actions" }).nth(i);

  await menu(0).click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(page.locator(".msg.user .who").getByText("pinned", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^1 pinned/ }).click();
  const popover = page.getByRole("dialog", { name: "Pinned" });
  await expect(popover.getByText("the gate code is 4417")).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/pinned-${page.viewportSize()!.width}.png` });
  await popover.getByRole("button").first().click();
  await expect(popover).toHaveCount(0);

  await menu(0).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect(page.getByRole("button", { name: /pinned/ })).toHaveCount(0);
  await expect(page.locator(".msg.user .who").getByText("pinned", { exact: true })).toHaveCount(0);
});

test("a pin in the panel's thread goes to its own message, not to the conversation's of the same number", async ({ page, baseURL }) => {
  test.skip(phone(page), "the panel shows from 1180 px up");
  await enter(page, baseURL!);
  const threads: string[] = [];
  for (const word of ["alpha", "beta"]) {
    await newThread(page, "General");
    await expect.poll(() => page.url()).not.toContain(threads[0] ?? "nothing yet");
    await send(page, `${word} one`);
    await expect(page.getByText(`You said: ${word} one`)).toBeVisible();
    await expect(page.getByRole("button", { name: "More actions" })).toHaveCount(2);
    threads.push(threadIdOf(page.url()));
  }
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("button", { name: /^1 pinned/ })).toBeVisible();
  await page.goto(page.url().replace(/#.*/, (hash) => hash.replace(encodeURIComponent(threads[1]!), `${encodeURIComponent(threads[0]!)}/panel/t/general/${encodeURIComponent(threads[1]!)}`)));
  const panel = page.locator(".panel");
  await expect(panel.getByText("You said: beta one")).toBeVisible();
  await expect(page.locator("main").getByText("You said: alpha one")).toBeVisible();
  await panel.getByRole("button", { name: /^1 pinned/ }).click();
  await panel.getByRole("dialog", { name: "Pinned" }).getByRole("button").first().click();
  await expect(panel.locator(".msg.user.flash")).toContainText("beta one");
  await expect(page.locator("main .flash")).toHaveCount(0);
});

test("text typed while a new thread opens goes into the new thread's box", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "alpha one");
  await expect(page.getByText("You said: alpha one")).toBeVisible();
  const first = page.url();
  // A slow connection: the page being left stays up, and its box takes keys, until the server answers.
  await page.route("**/threads", async (route) => { if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 600)); await route.continue(); });
  const box = page.getByLabel("Message", { exact: true });

  // /new, and typing on without a pause. Enter (a new line on a phone) sends nothing to the old thread before it opens.
  await box.fill("/new");
  await box.press("Enter");
  await page.keyboard.type("hello");
  if (!phone(page)) await page.keyboard.press("Enter");
  await page.keyboard.type(" from the keyboard", { delay: 60 });
  await expect(page).not.toHaveURL(first);
  await expect(box).toHaveValue("hello from the keyboard");
  await expect(box).toBeFocused();
  const second = page.url();
  await page.goto(first);
  await expect(page.locator(".msg.user")).toHaveCount(1);
  await page.reload();
  await expect(page.getByText("You said: alpha one")).toBeVisible();
  await expect(box).toHaveValue("");

  // From the home box, whose own text is dropped on leaving.
  await page.goto(first.replace(/\/t\/.*/, ""));
  await page.getByPlaceholder("Start a new thread…").waitFor();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.getByRole("button", { name: "New thread" }).click();
  await page.getByRole("group", { name: "New thread in" }).getByRole("button", { name: "General" }).click();
  await box.focus();
  await page.keyboard.type("water the basil", { delay: 60 });
  await expect(page).toHaveURL(/\/t\//);
  await expect(box).toHaveValue("water the basil");
  expect(page.url()).not.toBe(second);

  // An unsent draft in the thread being left stays there.
  await page.goto(first);
  await expect(page.getByText("You said: alpha one")).toBeVisible();
  await box.fill("still thinking");
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.getByRole("button", { name: "New thread" }).click();
  await page.getByRole("group", { name: "New thread in" }).getByRole("button", { name: "General" }).click();
  await expect(page).not.toHaveURL(first);
  await expect(box).toHaveValue("");
  await page.goto(first);
  await expect(box).toHaveValue("still thinking");
});

test("a message that fails after its thread or Home was left keeps its text, and Home doesn't pull the person back", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const box = page.getByLabel("Message", { exact: true });
  const first = page.url();
  const home = first.replace(/\/t\/.*/, "");
  const leaveFor = (url: string) => page.evaluate((h) => { location.hash = h; }, new URL(url).hash);
  let answer!: () => void;
  const hold = async (how: "abort" | "continue") => {
    const held = new Promise<void>((r) => { answer = r; });
    await page.unroute("**/messages");
    await page.route("**/messages", async (route) => { if (route.request().method() !== "POST") return route.fallback(); await held; await route[how](); });
  };

  // From a thread: the text waits in its box, saved.
  await hold("abort");
  await send(page, "typed in one go");
  await expect(box).toHaveValue("");
  await leaveFor(home);
  await expect(page.getByPlaceholder("Start a new thread…")).toBeVisible();
  answer();
  const toast = page.locator(".toast");
  await expect(toast).toContainText("not sent");
  await toast.getByRole("button").click();
  await leaveFor(first);
  await expect(box).toHaveValue("typed in one go");
  await page.reload();
  await expect(box).toHaveValue("typed in one go");

  // From Home: a failure leaves the text in the new thread; a send that goes through leaves the person where they are.
  for (const how of ["abort", "continue"] as const) {
    await leaveFor(home);
    await expect(page.getByPlaceholder("Start a new thread…")).toBeVisible();
    await hold(how);
    const posted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/messages"));
    await send(page, `from home, ${how}`);
    const thread = /threads\/(?:general)\/([^/]+)\/messages/.exec((await posted).url())![1]!;
    await leaveFor(first);
    await expect(page.getByRole("heading", { level: 1, name: "New thread" })).toBeVisible();
    answer();
    if (how === "abort") {
      await expect(toast).toContainText("not sent");
      await toast.getByRole("button").click();
      await leaveFor(first.replace(/\/t\/.*/, `/t/general/${thread}`));
      await expect(box).toHaveValue("from home, abort");
    } else {
      await page.waitForResponse((r) => r.url().endsWith("/messages") && r.request().method() === "POST");
      await page.waitForTimeout(300);
      expect(page.url()).toBe(first);
    }
  }
});

test("More emoji says when its list doesn't load, as in a page left open across an update, and the conversation stays", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello emoji");
  await expect(page.getByText("You said: hello emoji")).toBeVisible();
  await page.route("**/assets/EmojiPicker*", (route) => route.fulfill({ status: 404 }));
  const reply = page.locator(".turn").last();
  await reply.hover();
  await reply.getByRole("button", { name: "React", exact: true }).click();
  await page.getByRole("button", { name: "More emoji" }).click();
  const failed = page.getByRole("alert").filter({ hasText: "The emoji list didn't load." });
  await expect(failed).toBeVisible();
  if (phone(page)) expect(await hitHeight(failed.getByRole("button", { name: "Reload" }))).toBeGreaterThanOrEqual(44);
  await expect(page.getByText("You said: hello emoji")).toBeVisible();
});

test("logging in again after the login was lost keeps the page that was open", async ({ page, baseURL, context }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "keep this page");
  await expect(page.getByText("You said: keep this page")).toBeVisible();
  const at = page.url();
  // A restart forgets every login, as this browser forgets its own here.
  await context.clearCookies();
  await page.reload();
  await page.getByLabel("Login name").fill("ada");
  await page.getByLabel("Password").fill("pw");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByText("You said: keep this page")).toBeVisible();
  expect(page.url()).toBe(at);
});

test("a login page left open across an update loads the new build once the login is done", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  let updated = false;
  await page.route("**/api/state", async (route) => {
    if (updated) return route.fallback();
    const state = await (await route.fetch()).json() as object;
    await route.fulfill({ json: { ...state, users: [], build: "0lder00" } });
  });
  await page.reload();
  await page.getByLabel("Login name").fill("ada");
  await page.getByLabel("Password").fill("pw");
  await page.evaluate(() => { (window as unknown as { old?: boolean }).old = true; });
  updated = true;
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForFunction(() => !(window as unknown as { old?: boolean }).old);
  await expect(page.getByText("Switch user")).toBeAttached();
});

test("a reaction from the quick row shows as a chip, the full picker opens, and pressing the chip takes it off", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "I got the job!");
  await expect(page.getByText("You said: I got the job!")).toBeVisible();

  // The agent's reply: the quick row, tada.
  await page.getByRole("button", { name: "React", exact: true }).nth(1).click();
  await page.getByRole("button", { name: "React with tada" }).click();
  const chip = page.locator(".turn .reaction");
  await expect(chip).toHaveText(/🎉\s*1/);
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(chip).toHaveAttribute("title", "You reacted with 🎉");
  // Stored: still there after a reload.
  await page.reload();
  await expect(page.locator(".turn .reaction")).toHaveText(/🎉\s*1/);

  // The full picker, from More emoji, with its search box.
  await page.getByRole("button", { name: "React", exact: true }).first().click();
  await page.getByRole("button", { name: "More emoji" }).click();
  const picker = page.locator("emoji-picker");
  await expect(picker).toBeVisible();
  await expect(picker.locator("input[type=search]")).toBeVisible({ timeout: 15_000 });
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/reactions-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);

  await page.locator(".turn .reaction").click();
  await expect(page.locator(".turn .reaction")).toHaveCount(0);
});

test("removing turns that did things asks first, with what goes", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "the shed key is under the pot");
  await expect(page.getByText("You said: the shed key is under the pot")).toBeVisible();
  const menu = (i: number) => page.getByRole("button", { name: "More actions" }).nth(i);
  await menu(0).click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(page.locator(".msg.user .who").getByText("Pinned")).toBeVisible();

  // Deleting the turn takes the pin, so it asks; Cancel keeps everything.
  await menu(1).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("group", { name: "Remove messages" });
  await expect(confirm).toContainText("Remove 2 messages? 1 is pinned.");
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/removal-${page.viewportSize()!.width}.png` });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText("the shed key is under the pot", { exact: true })).toBeVisible();

  await menu(1).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("the shed key is under the pot", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /pinned/ })).toHaveCount(0, { timeout: 15_000 });
});

test("deleting the turn that started a child thread lists the thread, ticked, and deletes it with the turn", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "start: Shed list");
  await expect(page.getByText("Started it.")).toBeVisible();
  await expect(page.locator(".threads-card")).toContainText("Child thread: Shed list");
  // The child answers and ends, and its last reply comes back as its report. Until that notice is stored the
  // thread is busy and Delete is disabled, so a click landing as it arrives would do nothing.
  await expect(page.getByText(/ended without a report/)).toBeVisible();
  const menus = page.getByRole("button", { name: "More actions" });
  await menus.last().click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("group", { name: "Remove messages" });
  const item = confirm.getByRole("checkbox", { name: "Delete thread Shed list" });
  await expect(item).toBeChecked();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/removal-threads-${page.viewportSize()!.width}.png` });
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("start: Shed list", { exact: true })).toHaveCount(0);
  const listed = async () => ((await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/threads`)) as { title?: string }[]).filter((t) => t.title === "Shed list");
  await expect.poll(listed).toEqual([]);
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await expect(page.locator(".side").getByText("Shed list", { exact: true })).toHaveCount(0, { timeout: 15_000 });
});

test("a child thread nests under its parent, opens from its card, and goes with its parent when asked", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  // A slow thread list: Delete…, opened before the list counts the new child, counts it once it does,
  // rather than keep the thread as it was listed when the menu opened.
  await page.route(/\/threads$/, async (r) => { if (r.request().method() === "GET") await new Promise((d) => setTimeout(d, 3000)); await r.continue(); });
  await send(page, "start: Seed list");
  await expect(page.getByText("Started it.")).toBeVisible();
  const early = await deleteThread(page);
  await expect(early.getByLabel("Also delete its child thread")).toBeChecked();
  await early.getByRole("button", { name: "Cancel" }).click();
  // Lists still held by the slow route may be on their way; the menu already counted the child from an earlier one.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const card = page.locator(".threads-card");
  await expect(card).toContainText("Child thread: Seed list");
  await card.getByRole("link", { name: "Open" }).click();
  // On a wide screen the child opens in the panel beside its parent; on a phone it is the page.
  const view = phone(page) ? page : page.getByRole("complementary", { name: "Seed list" });
  await expect(view.getByRole("heading", { level: 1, name: "Seed list" })).toBeVisible();
  await expect(view.getByText("Child thread of")).toBeVisible();
  // What the parent sent is one line until tapped.
  await expect(view.getByText("Work on Seed list.", { exact: true })).toHaveCount(0);
  await view.getByRole("button", { name: /^Message received from/ }).click();
  await expect(view.locator(".msg.user .who").getByText("· from")).toBeVisible();
  await expect(view.getByText("Work on Seed list.", { exact: true })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/child-${page.viewportSize()!.width}.png` });
  await view.getByText("Child thread of").getByRole("link").click();
  if (!phone(page)) await expect(page.getByRole("complementary", { name: "Seed list" })).toHaveCount(0);

  const dialog = await deleteThread(page);
  await expect(dialog.getByLabel("Also delete its child thread")).toBeChecked();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  // On a failure the message says whether the server still lists the child, or only the sidebar does.
  const listed = async () => ((await page.evaluate(async (path) => (await fetch(path)).json(), `/api/u/${userId}/threads`)) as { title?: string; state?: string; parent?: string }[])
    .filter((t) => t.title === "Seed list");
  await expect(page.locator(".side").getByText("Seed list")).toHaveCount(0).catch(async (e: Error) => { throw new Error(`${e.message}\nThe server lists: ${JSON.stringify(await listed())}`); });
  await noHorizontalScroll(page);
});

test("deleting a thread shows its steps while it runs, and can't be closed until it ends", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "Something to delete");
  await expect(page.getByText("You said: Something to delete")).toBeVisible();
  // The delete is held until the test lets it go, and the server says it is on its second step, taking three threads.
  let release = () => {};
  const held = new Promise<void>((go) => { release = go; });
  await page.route(/\/threads\/general\/[^/]+$/, async (r) => { if (r.request().method() === "DELETE") await held; await r.continue(); });
  await page.route(/\/deleting$/, (r) => r.fulfill({ json: { step: "messages", threads: 3 } }));
  const dialog = await deleteThread(page);
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  const working = page.getByRole("dialog", { name: /^Deleting / });
  await expect(working.locator("li[aria-current=step]")).toHaveText("Deleting messages and memories");
  await expect(working.locator("li.done")).toHaveText("Stopping its work");
  await expect(working.getByText("3 threads")).toBeVisible();
  await expect(working.getByRole("button")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(working).toBeVisible();
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/delete-progress-${page.viewportSize()!.width}.png` });
  release();
  await expect(working).toHaveCount(0);
  await expect(page.getByText("You said: Something to delete")).toHaveCount(0);
});

test("a message to a child thread, and a read of it, are headed by its title, cut to one line, and by \"a forgotten thread\" once it is gone", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await newThread(page, "General");
  const title = "Seed bed by the south wall, where the morning sun reaches first, the frost lifts early and the wind from the hill never quite gets in";
  await send(page, `start: ${title}`);
  await expect(page.getByText("Started it.")).toBeVisible();
  await send(page, `tell ${title}: Water it twice.`);
  await expect(page.getByText("Sent it.")).toBeVisible();
  const card = page.locator(".threads-card").filter({ hasText: "Water it twice." });
  const head = card.locator(".sub-head b");
  await expect(head).toHaveText(`Message to ${title}`);
  await expect(head).toHaveAttribute("title", `Message to ${title}`);
  await send(page, `read ${title}`);
  await expect(page.getByText("Read it.")).toBeVisible();
  const readHead = page.locator(".threads-card .sub-head b").filter({ hasText: /^Read / });
  await expect(readHead).toHaveText(`Read ${title}`);
  // One line, cut with an ellipsis, and Open still beside it. On a failure the message says how the head was laid out.
  // Measured again while the list has just replaced the head: the stored turn takes the live one's place after
  // "Sent it.", and a detached element measures 0 with no computed style, which read as "not cut".
  let cut: Record<string, unknown> = {};
  await expect(async () => {
    cut = await head.evaluate((el) => {
      const s = getComputedStyle(el), hidden = el.closest("[hidden], details:not([open])");
      return { connected: el.isConnected, cut: el.scrollWidth > el.clientWidth, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, className: el.className, whiteSpace: s.whiteSpace,
        width: s.width, height: el.getBoundingClientRect().height, card: el.closest(".threads-card")?.getBoundingClientRect().width, hidden: !!hidden, html: el.parentElement?.outerHTML.slice(0, 600) };
    });
    expect(cut.connected, JSON.stringify(cut)).toBe(true);
  }).toPass({ timeout: 5000 });
  expect(cut.cut, JSON.stringify(cut)).toBe(true);
  const open = card.getByRole("link", { name: "Open" });
  await expect(open).toBeVisible();
  // Measured in one step: the list can redraw the card between two boundingBox calls, and a detached element has none.
  expect(await card.evaluate((el) => {
    const middle = (e: Element) => { const r = e.getBoundingClientRect(); return r.y + r.height / 2; };
    return Math.abs(middle(el.querySelector(".sub-head b")!) - middle(el.querySelector(".sub-head a[href]")!));
  })).toBeLessThan(4);
  await noHorizontalScroll(page);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/message-to-thread-${page.viewportSize()!.width}.png` });

  // Forgotten, the card says so and has nothing to open.
  const parentUrl = page.url();
  const childId = threadIdOf((await open.getAttribute("href"))!);
  await page.goto(`/#/u/${userId}/t/general/${encodeURIComponent(childId)}`);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await (await deleteThread(page)).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toHaveCount(0);
  await page.goto(parentUrl);
  await page.reload();
  await expect(head).toHaveText("Message to a forgotten thread");
  await expect(readHead).toHaveText("Read a forgotten thread");
  await expect(head).not.toHaveAttribute("title");
  await expect(card.getByRole("link", { name: "Open" })).toHaveCount(0);
  // Forget the parent too, so later tests' recall doesn't find these words.
  await (await deleteThread(page)).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).not.toHaveURL(parentUrl);
});

test("a long message from the parent shows its first lines and Show more", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "start long: Long plan");
  await expect(page.getByText("Started it.")).toBeVisible();
  await page.locator(".threads-card").getByRole("link", { name: "Open" }).click();
  const view = phone(page) ? page : page.getByRole("complementary", { name: "Long plan" });
  await expect(view.getByRole("heading", { level: 1, name: "Long plan" })).toBeVisible();
  await view.getByRole("button", { name: /^Message received from/ }).click();
  const block = view.locator(".from-thread .body"); // the agent's reply echoes the task, so look in the block
  await expect(block.getByText("Step 1 of the plan for Long plan.")).toBeVisible();
  const last = block.getByText("Step 30 of the plan for Long plan.");
  await expect(last).not.toBeInViewport();
  await view.getByRole("button", { name: "Show more" }).click();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expect(view.getByRole("button", { name: "Show less" })).toBeVisible();
  await noHorizontalScroll(page);
});

test("the model badge shows the current model, and a change takes effect", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const badge = page.getByRole("button", { name: /^Model:/ });
  await expect(badge).toContainText("cloud-model");
  await expect(badge).toContainText(/cloud/i);
  await badge.click();
  // The search box takes focus and narrows the list by model and endpoint; Enter picks the first match.
  const search = page.getByRole("dialog").getByRole("searchbox", { name: "Search models" });
  await expect(search).toBeFocused();
  await search.fill("no such model");
  await expect(page.getByRole("dialog")).toContainText("No models match.");
  await search.fill("gpu local");
  await expect(page.getByRole("dialog").getByRole("button", { name: "cloud-model" })).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("button", { name: "local-model" })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/model-search-${page.viewportSize()!.width}.png` });
  await search.press("Enter");
  await expect(badge).toContainText("local-model");
  await expect(badge).toContainText("gpu");
  await send(page, "Which model?");
  await expect(page.getByText("from the fake local-model")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /^Model:/ })).toContainText("local-model");
});

test("\"/\" in the message box lists the commands, and each works a control that is already there", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const message = page.getByLabel("Message", { exact: true });
  const menu = page.getByRole("listbox", { name: "Commands" });
  // SHOTS=<dir> keeps pictures for a pull request.
  const shot = async (name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${phone(page) ? 390 : 1280}.png` }); };
  await message.fill("/");
  await expect(menu.getByRole("option")).toHaveCount(8); // no Context before the first turn
  await expect(message).toHaveAttribute("aria-expanded", "true");
  await shot("commands");
  // A short window (a phone with its keyboard up): the menu scrolls, and Up from the first row brings the last into sight.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 480 });
  await message.press("ArrowUp");
  await expect(menu.getByRole("option", { name: /^\/new/ })).toBeInViewport();
  await expect(menu.getByRole("option", { name: /^\/new/ })).toHaveAttribute("aria-selected", "true");
  await shot("commands-short");
  await message.press("ArrowDown");
  await expect(menu.getByRole("option").first()).toBeInViewport();
  await page.setViewportSize(size);
  // "/" and Enter never compact: picking /compact waits for what to keep.
  await message.press("Enter");
  await expect(message).toHaveValue("/compact ");
  await message.fill("/");
  await message.pressSequentially("th");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await message.press("Tab");
  await expect(message).toHaveValue("/thinking ");
  const levels = page.getByRole("listbox", { name: "Thinking" });
  await expect(levels.getByRole("option").first()).toHaveText(/Default/);
  await shot("commands-thinking");
  await message.press("Escape");
  await expect(levels).toHaveCount(0);
  // A line that names no command goes to the agent as a message.
  await send(page, "/usr/bin is missing");
  await expect(page.getByText("You said: /usr/bin is missing")).toBeVisible();
  await expect(menu).toHaveCount(0);

  // /mode with a choice changes the mode word under the box, and nothing is sent.
  await message.fill("/mode ");
  await page.getByRole("listbox", { name: "Mode" }).getByRole("option", { name: /^Ask/ }).click();
  await expect(page.locator(".mode-picker")).toContainText("Ask");
  await expect(message).toHaveValue("");
  await message.fill("/mode auto");
  await message.press("Enter");
  await expect(page.locator(".mode-picker")).toContainText("Auto");
  // /model opens the header's picker.  /rename names the thread.
  await message.fill("/model");
  await message.press("Enter");
  await expect(page.getByRole("dialog", { name: /^Model for/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await send(page, "/rename Garden plans");
  await expect(page.getByRole("heading", { level: 1, name: "Garden plans" })).toBeVisible();
  // /compact asks lyricad to compact; Send runs a command line as Enter does (a phone's Enter is a new line).
  const compacted = page.waitForResponse((r) => r.url().endsWith("/compact") && r.request().method() === "POST");
  await send(page, "/compact keep the garden plan");
  expect((await compacted).status()).toBe(200);
  await expect(message).toHaveValue("");
  await shot("commands-compacted");
  await noHorizontalScroll(page);
});

test("private and local-only threads offer only local models", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "Private");
  await expect(page.locator(".tfacts .k").first()).toHaveText(/private/i);
  await page.getByRole("button", { name: /^Model:/ }).click();
  let picker = page.getByRole("dialog");
  await expect(picker.getByRole("button", { name: "local-model" })).toBeVisible();
  await expect(picker.getByRole("button", { name: "cloud-model" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await newThread(page, "General");
  // Both new threads are headed "New thread": wait for the general one, or the drawer opens on the private one and closes as it goes.
  await expect(page.locator(".tfacts .k").first()).toHaveText(/general/i);
  const drawer = await openSettings(page);
  await drawer.getByLabel("Local-only").click();
  await expect(drawer.getByLabel("Local-only")).toBeChecked();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: /^Model:/ })).toContainText("local-model");
  await page.getByRole("button", { name: /^Model:/ }).click();
  picker = page.getByRole("dialog");
  await expect(picker.getByRole("button", { name: "local-model" })).toBeVisible();
  await expect(picker.getByRole("button", { name: "cloud-model" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Turning it off asks first; Cancel leaves it on.
  await openSettings(page);
  await drawer.getByLabel("Local-only").click();
  const off = page.getByRole("dialog", { name: "Turn off Local-only?" });
  await expect(off).toContainText("Cloud models will be able to read this whole thread");
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/local-only-off-${page.viewportSize()!.width}.png` });
  await off.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer.getByLabel("Local-only")).toBeChecked();
  await drawer.getByLabel("Local-only").click();
  await off.getByRole("button", { name: "Turn off" }).click();
  await expect(drawer.getByLabel("Local-only")).not.toBeChecked();
});

test("a thread making a clip after its turn pulses its sidebar row until the clip ends", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "hello");
  const row = page.locator(".side a.thread[aria-current='page']");
  await expect(row).not.toHaveClass(/\bworking\b/);
  // The daemon marks a thread whose clip is still being made; the list is the only source the row reads.
  let making = true;
  const id = threadIdOf(page.url());
  await page.route(/\/threads$/, async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    const list = await (await r.fetch()).json() as { id: string; making?: true }[];
    await r.fulfill({ json: list.map((t) => (t.id === id && making ? { ...t, making: true } : t)) });
  });
  await page.reload();
  await expect(row).toHaveClass(/\bworking\b/);
  await expect(row.locator(".sr-only", { hasText: "working" })).toHaveCount(1);
  making = false;
  await page.reload();
  await expect(row).not.toHaveClass(/\bworking\b/);
  // The list is re-read on every event; a read still in flight would fail the next test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Allow bypass adds Bypass permissions, where nothing asks, and taking it off moves the thread to Auto", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/permissions`);
  const allow = page.getByLabel("Allow bypass");
  await expect(allow).not.toBeChecked();
  await expect(page.getByRole("combobox", { name: "Mode", exact: true }).getByRole("option")).toHaveCount(4);
  await allow.click();
  await expect(allow).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Mode", exact: true }).getByRole("option")).toHaveCount(5);
  await noHorizontalScroll(page);
  await newThread(page, "General");
  await page.locator(".mode-picker").getByRole("button").click();
  const items = page.getByRole("menu", { name: "Mode" }).getByRole("menuitemradio");
  await expect(items).toHaveCount(5);
  await expect(items.last()).toContainText("Commands and file changes never ask.");
  await page.keyboard.press("5");
  await expect(page.locator(".mode-picker")).toContainText("Bypass permissions");
  await noHorizontalScroll(page);
  await send(page, "run: echo bypassed");
  await expect(page.getByText("The command finished.")).toBeVisible();
  await expect(page.getByRole("group", { name: "Allow bash?" })).toHaveCount(0);
  const thread = page.url();
  await page.goto(`/#/u/${userId}/settings/permissions`);
  await page.getByLabel("Allow bypass").click();
  await expect(page.getByRole("combobox", { name: "Mode", exact: true }).getByRole("option")).toHaveCount(4);
  await page.goto(thread);
  await expect(page.locator(".mode-picker")).toContainText("Auto");
});

test("Settings → Permissions: the user's own command rules start empty, save once and come back after a reload", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  const shot = async (name: string) => { if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/permissions-${name}-${page.viewportSize()!.width}.png`, fullPage: true }); };
  await page.goto(`/#/u/${userId}/settings/permissions`);
  const rules = page.getByRole("form", { name: "Command rules" });
  await expect(rules.getByText("No rules: commands ask as the mode says.")).toBeVisible();
  await shot("empty");
  await rules.getByRole("button", { name: "Add rule" }).click();
  await rules.getByLabel("Command prefix").last().fill("git push");
  await rules.getByRole("group", { name: "Decision for git push" }).getByRole("button", { name: "Forbid" }).click();
  await rules.getByRole("button", { name: "Add rule" }).click();
  await rules.getByLabel("Command prefix").last().fill("npm publish");
  await rules.getByRole("button", { name: "Save" }).click();
  await expect(rules.getByRole("status")).toHaveText("Saved.");
  await noHorizontalScroll(page);
  await shot("rules");
  await page.reload();
  await expect(page.getByRole("form", { name: "Command rules" }).getByLabel("Command prefix")).toHaveCount(2);
  await expect(page.getByRole("form", { name: "Command rules" }).getByRole("group", { name: "Decision for git push" }).getByRole("button", { name: "Forbid" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("form", { name: "Command rules" }).getByRole("group", { name: "Decision for npm publish" }).getByRole("button", { name: "Ask" })).toHaveAttribute("aria-pressed", "true");
  // Network keeps only the two pools; Fallback's default is in Models → Tasks.
  await page.goto(`/#/u/${userId}/settings/network`);
  await expect(page.getByLabel("Allow bypass")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Mode", exact: true })).toHaveCount(0);
  await page.goto(`/#/u/${userId}/models/tasks`);
  await expect(page.getByRole("checkbox", { name: "Fallback" })).toBeChecked();
  await shot("tasks");
});

test("a branch's mode menus leave modes looser than its parent's disabled, saying why", async ({ page, baseURL }) => {
  const userId = await enter(page, baseURL!);
  await page.goto(`/#/u/${userId}/settings/permissions`);
  await page.getByLabel("Allow bypass").click();
  await expect(page.getByLabel("Allow bypass")).toBeChecked();
  await newThread(page, "General");
  await send(page, "a question");
  await page.getByRole("button", { name: "Branch", exact: true }).nth(1).click();
  await expect(page.getByText("Branched from")).toBeVisible();
  await page.locator(".mode-picker > button").click();
  const bypass = page.getByRole("menu", { name: "Mode" }).getByRole("menuitemradio").last();
  await expect(bypass).toBeDisabled();
  await expect(bypass).toContainText("The parent thread is in Auto.");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/branch-mode-${phone(page) ? 390 : 1280}.png` });
  // Its number key does nothing.
  await page.keyboard.press("5");
  await expect(page.locator(".mode-picker > button")).toContainText("Auto");
  await page.keyboard.press("Escape");
  // The drawer's Mode select says why in view, since a disabled option's tooltip never shows on a phone.
  const drawer = await openSettings(page);
  await expect(drawer.getByText("The parent thread is in Auto.")).toBeVisible();
  await drawer.getByText("The parent thread is in Auto.").scrollIntoViewIfNeeded();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/branch-mode-drawer-${phone(page) ? 390 : 1280}.png` });
  await page.goto(`/#/u/${userId}/settings/permissions`);
  await page.getByLabel("Allow bypass").click();
  await expect(page.getByLabel("Allow bypass")).not.toBeChecked();
});

test("in an ask mode, a command can be allowed, and denying it stops the tool", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // The mode picker beside the message box, with each mode's number key.
  await page.locator(".mode-picker").getByRole("button").click();
  await expect(page.getByRole("menu", { name: "Mode" }).getByRole("menuitemradio")).toHaveCount(4);
  await page.keyboard.press("2");
  await expect(page.locator(".mode-picker")).toContainText("Accept edits");
  const drawer = await openSettings(page);
  await expect(drawer.getByRole("combobox", { name: /^Mode/ })).toHaveValue("acceptEdits");
  await drawer.getByRole("button", { name: "Close" }).click();

  await send(page, "run: echo allowed");
  const prompt = page.getByRole("group", { name: "Allow bash?" });
  await expect(prompt).toContainText("echo allowed");
  // While the turn waits, the thread's sidebar row pulses its pool dot; it rests once the turn ends.
  const row = page.locator(".side a.thread[aria-current='page']");
  await expect(row).toHaveClass(/\bworking\b/);
  await prompt.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByText("The command finished.")).toBeVisible();
  await expect(row).not.toHaveClass(/\bworking\b/);
  await page.locator(".marker", { hasText: "echo allowed" }).getByRole("button").click();
  await expect(page.locator(".marker", { hasText: "echo allowed" })).not.toContainText("Not approved");

  await send(page, "run: echo denied");
  await page.getByRole("group", { name: "Allow bash?" }).getByRole("button", { name: "Deny" }).click();
  const marker = page.locator(".marker", { hasText: "echo denied" });
  await expect(marker).toContainText("failed");
  await marker.getByRole("button").click();
  await expect(marker).toContainText("Not approved");
});

test("Plan mode: Shift+Tab gets there, the plan shows as a card, and going ahead switches the mode", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  const message = page.getByLabel("Message", { exact: true });
  await message.focus();
  // Auto, then Ask, Accept edits, Plan.
  await expect(page.locator(".mode-picker")).toContainText("Auto");
  for (let i = 0; i < 3; i++) await message.press("Shift+Tab");
  await expect(page.locator(".mode-picker")).toContainText("Plan");
  // With SCREENSHOTS set, light and dark copies for the UI review.
  const shot = async (name: string) => {
    if (!process.env.SCREENSHOTS) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}-${page.viewportSize()!.width}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: null });
  };
  await page.locator(".mode-picker > button").click();
  await shot("mode-menu");
  await page.keyboard.press("Escape");

  for (const said of ["What's in the logs?", "And the config?"]) {
    await send(page, said);
    await expect(page.getByText(`You said: ${said}`)).toBeVisible();
  }
  await send(page, "plan: Check the logs, then fix the config");
  const card = page.getByRole("group", { name: "Lyrica's plan" });
  await expect(card).toContainText("Check the logs, then fix the config");
  await shot("plan-card");
  // Scrolled out of view, the plan is named in a bar at the top that jumps back to it.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 420 });
  const bar = page.getByRole("button", { name: "Plan waiting for your answer" });
  await page.locator(".scroll").first().evaluate((el) => { el.scrollTop = 0; });
  await expect(bar).toBeVisible();
  await shot("pending-bar");
  await bar.click();
  await expect(card).toBeInViewport();
  await expect(bar).toHaveCount(0);
  await page.setViewportSize(size);
  await card.getByRole("button", { name: /^Go ahead in/ }).click();
  await shot("go-ahead-menu");
  await card.getByRole("menu", { name: "Go ahead in" }).getByRole("menuitem", { name: /^Accept edits/ }).click();
  await expect(page.getByText("On it.")).toBeVisible();
  await expect(page.locator(".mode-picker")).toContainText("Accept edits");

  // The "+" menu's switches turn tools off for this thread.
  await page.getByRole("button", { name: "Attach or switch tools" }).click();
  const menu = page.getByRole("menu", { name: "Attach and tools" });
  await shot("tools-menu");
  await menu.getByLabel("Web search").click();
  await expect(menu.getByLabel("Web search")).not.toBeChecked();
  await page.keyboard.press("Escape");
  const drawer = await openSettings(page);
  await expect(drawer.getByLabel("Web search")).not.toBeChecked();
});

test("an uploaded file's path goes into the message", async ({ page, baseURL }) => {
  needsSandbox();
  await enter(page, baseURL!);
  await newThread(page, "General");
  await page.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello file") });
  const box = page.getByLabel("Message", { exact: true });
  await expect(box).toHaveValue(/notes\.txt/);
  const path = (await box.inputValue()).trim();
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".msg.user").getByText(path)).toBeVisible();
});

test("a thread opens at its latest message, even when the space above the conversation grows while it loads or content grows after", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, `reply: ${Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the long thread, which keeps going past one line on the way down.`).join("\n\n")}`);
  await expect(page.getByText(/^Line 30 of the long thread/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  await newThread(page, "General");
  // The messages come late, and meanwhile the header grows (badges wrapping, the parent's line arriving): the conversation's box shrinks before there is anything to scroll.
  await page.route(/\/messages$/, async (r) => { await new Promise((d) => setTimeout(d, 800)); await r.continue(); });
  await page.route(/\/events$/, async (r) => { await new Promise((d) => setTimeout(d, 2000)); await r.continue(); });
  if (phone(page)) await page.getByRole("button", { name: "Show threads" }).click();
  await page.locator(".side").getByRole("link", { name: /Line 1 of the long thread/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("New thread");
  await expect(page.locator(".scroll .msg")).toHaveCount(0);
  await page.locator(".thread-head").evaluate((el) => { el.style.paddingBottom = "160px"; });
  const scroll = page.locator(".scroll").first();
  const fromBottom = () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(page.getByText(/^Line 30 of the long thread/)).toBeAttached();
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  // Content that grows after it opened (a picture loading, a diagram drawn) keeps it at the bottom.
  await page.locator(".scroll .msg").last().evaluate((el) => { el.style.paddingBottom = "400px"; });
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // Something the reader opens at the foot (a run of tool calls) is followed down, its header still in view.
  await page.locator(".scroll .msg").last().evaluate((el) => { el.style.paddingBottom = ""; });
  await send(page, "recall: 6");
  await expect(page.getByText("You said: recall: 6")).toBeVisible();
  // The agent's turn has finished laying out (its actions row, the facts line) before the marker is measured.
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  await expect(page.getByRole("group", { name: "Message actions" }).last()).toBeVisible();
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  const marker = page.locator(".marker.tool-run").last().getByRole("button", { name: /tool calls/ });
  await marker.click();
  await expect(page.locator(".marker.tool-run").last().locator(".run-body .marker[data-type='tool']")).toHaveCount(6);
  await page.waitForTimeout(300);
  // Down to the bottom, or, where the run and what follows it are taller than the view (a short phone), as far as
  // keeps its header at the top.
  await expect.poll(async () => (await fromBottom()) <= 2
    || Math.abs((await marker.evaluate((b) => b.getBoundingClientRect().top - b.closest(".scroll")!.getBoundingClientRect().top))) <= 2).toBe(true);
  await expect(marker).toBeInViewport();
});

test("opening a run of calls whose header sits part way above the view leaves the conversation where it was", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, "recall: 8");
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  await send(page, `reply: ${Array.from({ length: 24 }, (_, i) => `Line ${i + 1} of the long thread, which keeps going past one line on the way down.`).join("\n\n")}`);
  // The agent's reply in full first: Stop isn't shown yet the moment Send is pressed.
  await expect(page.locator(".msg.agent").getByText("Line 24 of the long thread")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  const run = page.locator(".marker.tool-run").getByRole("button", { name: /tool calls/ });
  for (const open of ["true", "false"]) {
    // Its top 10 px out of view: the browser's own scroll anchoring would hold a line below it in place and carry the
    // view down past it (#986).
    await run.evaluate((b) => { const s = b.closest(".scroll")!; s.scrollTop += b.getBoundingClientRect().top - s.getBoundingClientRect().top + 10; });
    await page.waitForTimeout(200);
    // Where the header was when the reader pressed it: Playwright's click scrolls it into view first, as the reader's own scroll might.
    await run.evaluate((b) => { b.addEventListener("pointerdown", () => { (window as unknown as { at: number }).at = b.getBoundingClientRect().top; }, { once: true }); });
    await run.click();
    await expect(run).toHaveAttribute("aria-expanded", open);
    await page.waitForTimeout(400);
    const at = await page.evaluate(() => (window as unknown as { at: number }).at);
    expect(Math.abs((await run.evaluate((b) => b.getBoundingClientRect().top)) - at)).toBeLessThanOrEqual(2);
  }
});

test("two messages sent one after the other reach the agent in the order they were sent", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  // The first send's request held on its way: the second may not overtake it.
  let first = true;
  await page.route(/\/messages$/, async (r) => {
    if (r.request().method() === "POST" && first) { first = false; await new Promise((d) => setTimeout(d, 600)); }
    await r.continue();
  });
  await send(page, "The first one.");
  await send(page, "The second one.");
  await expect(page.locator(".msg.agent")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  await expect(page.locator(".msg.user .body")).toHaveText(["The first one.", "The second one."]);
});

test("typing while the agent's reply streams leaves the conversation where it is, and opening a run of calls at the bottom follows it down", async ({ page, baseURL }) => {
  await enter(page, baseURL!);
  await newThread(page, "General");
  await send(page, `reply: ${Array.from({ length: 24 }, (_, i) => `Line ${i + 1} of the long thread, which keeps going past one line on the way down.`).join("\n\n")}`);
  // The agent's reply in full first: Stop isn't shown yet the moment Send is pressed.
  await expect(page.locator(".msg.agent").getByText("Line 24 of the long thread")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden();
  const scroll = page.locator(".scroll").first();
  const fromBottom = () => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  // Every move of the conversation up and away from the bottom while the person types, by whatever cause (#986). The tail
  // shrinking a little moves it up too, but leaves it at the bottom.
  await scroll.evaluate((el) => {
    const w = window as unknown as { off: number[]; last: number };
    w.off = []; w.last = el.scrollTop;
    el.addEventListener("scroll", () => {
      const d = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (el.scrollTop < w.last - 1 && d > 2) w.off.push(Math.round(d));
      w.last = el.scrollTop;
    });
  });
  await send(page, "recall: 24 slowly");
  await expect(page.locator(".marker.tool-run").getByRole("button", { name: /tool calls running/ })).toBeVisible();
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  const box = page.getByLabel("Message", { exact: true });
  await box.click();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.type("a few words typed while the agent works ", { delay: 15 });
    await page.keyboard.press("Shift+Enter");
  }
  expect(await page.evaluate(() => (window as unknown as { off: number[] }).off)).toEqual([]);
  await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  // Opening the run at the tail while it streams: the view follows it down, its header still in view (#986).
  const marker = page.locator(".marker.tool-run").getByRole("button", { name: /tool calls running/ });
  await marker.click();
  await expect(page.locator(".marker.tool-run .run-body")).toBeVisible();
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(150);
    await expect(marker).toBeInViewport();
  }
  // Its calls flow in the conversation. Where they outgrow the view (a phone), it went down only as far as keeps the
  // header in view, and the calls that come after land below, where Jump to latest goes; from there, or where they
  // fit, the view follows them.
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect.poll(async () => (await fromBottom()) <= 2 || (await jump.isVisible())).toBe(true);
  if (await jump.isVisible()) await jump.click();
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
  await expect(page.locator(".marker.tool-run .run-body .marker[data-type='tool']").last()).toBeInViewport();
  await expect(page.getByRole("button", { name: "Stop" })).toBeHidden({ timeout: 20_000 });
  await expect.poll(fromBottom).toBeLessThanOrEqual(2);
});
