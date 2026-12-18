// The web UI against a real lyricad (e2e/serve.ts) and a fake model server, at phone and desktop sizes.
// Speech, the home page, the sidebar, projects, the split view, files, sharing and sleep.
// Tests run in order on this file's own lyricad per size.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, test, type Download, type Locator, type Page } from "@playwright/test";
import { phone, enter, newThread, send, openSettings, openProjectSettings, togglePrivate, location_of, threadIdOf, sendTo, hitHeight, noHorizontalScroll, needsSandbox } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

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

  // With the speech server down, a clip's failure shows in the error line, and the mic and Read aloud are then disabled with the reason.
  const models = `http://127.0.0.1:${Number(new URL(baseURL!).port) + 10}`;
  await request.post(`${models}/speech/down`);
  try {
    await page.getByRole("button", { name: "Dictate" }).click();
    await expect(message).toHaveAttribute("placeholder", "Listening…");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Stop and transcribe" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /be reached now/ })).toBeVisible({ timeout: 15_000 });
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
  }
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/viewer-markdown-${page.viewportSize()!.width}.png` });
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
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
  await panel.getByRole("button", { name: "plan.md", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "plan.md" }).getByRole("button", { name: "Next image" })).toHaveCount(0);
  await page.keyboard.press("Escape");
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
  const webm = "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAABKBEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggElTbuMU6uEHFO7a1OsghJr7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjIuMTIuMTAzV0GNTGF2ZjYyLjEyLjEwM0SJiECfQAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYg3e/1V3JyVvpyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBQLqBMJqBAlWwhFW5gQESVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjIuMTIuMTAzc3PWY8CLY8WIN3v9Vdyclb5nyKFFo4dFTkNPREVSRIeUTGF2YzYyLjI4LjEwMyBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAyLjAwMDAwMDAwMAAfQ7Z1UL/ngQCjRFqBAACAUBoAnQEqQAAwAABHCIWFiIWEiAICAnW6JO1+F/hb+r3wE0h+NfYn9WcsX4T/l/5Gf0v2AfwB7AH9Af43+D3AB/SH+v/xrhAf7t/VesB9AH9d/Rk/p390+AH9U/81/d/gB/i38i+f/SAezL+sfht0GnrXk6PtH46aJT+a/jZlmXyL+xfkBowGvQ/xn2A/CrmRePv+B/PfgB/g/8k/wn5S/3L//8oD+h3FDXkVnmASaSI3wNa7Zx721QzDSk9anyJc160+ZX3ND54F0B3v8WMHDLPQwkkM/reVG+1MAP7/8W4Dwb+VwbjfWHAKROuzNnUkavYsYOAV3MxITRMSnNc1QIAZUPQszydIB1QHkV5Gi4H/x0ujKgywP9sxdMIyVegX+MprkeIfLmhd4XNOKkz2qBC1FA6Iuyv0rO9tOxET+txH9G5GmVfc1bFqOB8SlZ+c6EtIvlIK8rECM1ylFed/4IH/29VS9bZzinPDl2V8i26shPmM9vDGlNAxT//55vXUGi++oAuGKriIRpnh6f4VdZMBkDXQ+biNYF074RzexZvt34doCf+/TIeI6bf7FsDSbuMC9QVf9NXnnOzBfObkjLSsjmNYsdqcd+98VQWihsX0nX/hpbaGfD/+NGWay+/9WMOh/5a6qfPOXCEkOJWUpdILq5GrczsfotA9NgbGkV2y/yI4Vco/cn9BFvwGaLJoZp38u4U5/crEAf/1Ur//2Lc6ou8IlWCrB4pcHMVSQAN2Q8AA3ZDwAJwaCb1BWTh+0WptrOQI5JDNArACFaAAEK0AKM/+XRg3+6nSYfmX/+lbcnR9J5ChJK/7ENRA/cQjv8YshX62/JvxyX5cRJNY08pLuShXYtyBlMscw/lA52mRqLR6/CdMabrE///WX9F7PILMWBsVRGxtkeQ4VPPsyR58wxPPdvUurmd/gGy9d//7aHdQR3OREQRu+KFgUCbZQb37sVnfzwAtGzJOad+SGngIuevsMh9zGx95S+hsCG1x0q7/4HOrU8mj8JvkVnWvw43//Q5VBURjC3+02QzlMhAIzZvvEkmVMGArlaqiGb2/YX9mPXgD3ZKxPq8snGOBrbsP4h6DdAOHNFeflHL2vzCOBam9vsNq1xNtqeYEFr44NX3O09R/7QaedVjwLer5Sft2FqT0htnL/sbXrXDqImapdtMFDiHdHKl5qFa3IGIc1qVEV+QLDc6yXYJkoOCYYkqhxHAqiFdjSTIiTLASoP73qZj43iKWV0iTft5yKBHOshmFc3/UYQOtPwqbZuVA0IiCLhwJmCAP/ZX4/+w3wSR93K033dg3AB8/tzi4tOxqjP4G/v2F3PI2XDJUNIFPsBUn//6/CuaHwbF2pGWUPMQhr/rNlTbJs4P+cQrH9iXlO1UAoW7N+DWnxlvgxxoLdpkt6DRHgQo1TNLW4OgwqCun0ED+oeQt6mv6X0bZmiOM2gMXLio9EW6pae0t9zUK/+5WUmAAo0GDgQDIABEHAAYQEAAenxVqP6O7/wv/mV+//+L/QH7AfH/3f/2ybu0/+fXGX4P2B+U9YMmnlgD6ujgllxgJ5QgAacUZFW4ZXuYAQaIQAACbPPPAAAAUQSMAA78pP4+bVOjdMbS4HVxQ+/j3FXmAa6xfYn7n8g5jU482hgAAAA//4JmNAd7nfKCBPxXpHGyBLNADUJ/8f/R2zM3+6GxDjLBvm/lkZf6ZL4mB5DQ6I4e9GfniPsSzbUi+jnYKo80MhAswbXoN1nAAAAApRFRQ3Kreno3Y7QLy4AAv9C4lyuDIee7SP7mxr2oifQ6lAxTeBDD0j9kXq3QyqNASuQkdH6A0fk/DX4tryY2xnhVXBpW/Vo47bUAAAAC961L4Pv823lx8xpwChgh/0GGCuxhpn8FGzwqotl9BDN1riyVPKJOBs0p/b+VsPYtGXcW2ljxAFh6ngA5hv6ksDRxIeSQNaWETUDyQed4HColWJDnlCaa607n5ji2/zIukVUUNsorKIekhl1AAo0FtgQGQAPECAAAQEAAYA9QI4APvkU+sAGXR+QqRP0AABhCtAd+d8/I9sN5LC2c+mSI7lPGAPlwgJlcyQ1dGhVyWAfpYOY1LuKAAAAB//maj+I8Mc4K4UddOKJnJDHrbzoT/323yG/vP0TPEi0PBcoLP+iaTf/9bp/9HnPn+mf//oUv/Nj1/3/7/4GN++Ze+91LmlF2ozlYu3L/2AdJ8XHZYdk1VoHJH9KdTTljCpTBiZgD3K8L/h/n6KRsVoq+Akm4Ai/mdSXp/cfy7ZvKGn+O79bkQXyXdNbMmdMqqiblIrw8lsvpj6ONCslDfAcYe2G2A2HUexaMu4AAAAC+3ObzYR8TNqpEtUDehWO8sxBs7xkhvSY24vn3Br9Gb1pg9MArLha/yFnx4jYejyMCeB6587O0C3ae5x4mAAADRk2ZqFTBu0CLZf3GeKwKLtBaTZepJ4NAbIi6RK0eBUyXLeaN4+XcfCecBfNjTtmGsAACjQWiBAlgAsQQAABAQABrMF/AVkBh4QX7Pya/FN8gEJoi2cmATrzMphXO5LFlAAAYQgwHfna6cByB1fdi7NG83DR6TrGvaSZHmNS7inKUK8SqAAAAB/92pIebS/H7p6tShH90hOd5pADF5rD//7v9dQb/E5lmJnud1hzEJIp2u3qJB+91y9mD1UZy1o4j+W5q9xWBXT9+hFSIAAAANqYWmREalpGjijXUeeRRmbA3hEmcjiJNZ00mIeDP2QEW6+/wbzcOidV0Xv9L//fcP2fT/8Yv/jEb/30TfW/+JLf/4lEcz//L9PYwtf+V49D/8NVe/kpbf+I2fp+dgFsFpP/cEvGToc4jtohmK9WTtEs6NHW+NnqpFHCv/atMKmt98B0ywHAYgH/imVD6UIaO9H9aEEGa54pgdAAAAANf3+Sxtd/96nAiit8jGoG8DQHYTEaFAHny4AavJIcj8YSGytwgj/LthwwaryeUpwACjQVWBAyAAcQQAABAQABgFMO2BY0l/6PSrpQbsQd8in1gAy6RcjilVX+UKfAAGEK0B31/64gYvDwdgvvRW781m/51I1BoaU6dwFR+ER30rzY4fR/MAAAAPyGHmYTSZftQDqjEHp5/4PxUGTbrepYu+f//wmXKwxNh9BoUOSgZ50xpg0YucLLq11MP1n2PK6qwDnr6/I7URjb0GImU09N6G9wt79FgAAAAN6VKpDLD4sfSGuloI7n1iksDMmMPVKLRW0sgmXpgtWzC5eKmIFthfhf/HoSDgjGTRfhGUuj15IyXHtja+Xp5OFG3Pnq7gAAAKgY8+c0yYIcMzNvvAzNRDjtlDhh3LkZL4bUsbCmTVBGkH5uy2ulDemIDp5SyjDib7sFMnVZXabCwnbe56/wBmqAAAAHEY6+yFa/1+apwhkeDdpoP0I/28pxk2YjoTf7Cp6ZMwRCjgAKNBSYED6AARAwAAEBAAGAdACM9g3v5yIJ/YADJhe+0x0cAGEIMB0I0qGp69t75/f3IKBPKDHYipAzuT87HwjskNGYYC/AAAAAZpb5QSFVn/Oxw22SIO0qq5wcZPCuEj/5//93+vFx9PMpCrPkT87JUt5uXBiaG1QXsrW5rJmDJ3Gv8SS9wptSrELqc+LO8XSQAAAAOE5oDs1EOTPBrpnpd5SLydHY268VE4w3aIBADpZI1iF+DrYLkqzrPB7Zq1QlRU4TlHWDuuncc+6ozDEIYXp4+i1htAAAAAYa7ZKm4CYnW39QO0ftAFKJbkMs3Lr83pXl9MGHP3UU7ggi8ITki6xB5xqdREcSwTR5ZUYV5X0zibzDjQqnLOdqi8Pg7eAhDwAAAAG/xmlE9ENtcCAuOCFtYqgZ8B1svj8QheJgHrCAEqTSDyI4NGEgAAo0FWgQSwALEDAAAQEAAYB0Mz4AS5ZnIgn9gAMmF77TGrWrrMj3wABhCtAd55xl4irSQI2MPVHqo+EdjYluLLNeXZzqYAAAAA/9mAkTFl95GfXzl3QYjMqeZMf//xWYmjms8IhvU7cLcWdwNWasCyEfUZP/JI17zWfc/ANRJnrVaxtJn7ICg7mrWXvwVzsRKAKdd5WdgAAAAYntAiA5oZ/X+bDugoa9ycUCFWRn3UBeKhIWYM1WAKJ0T0GjJYvwjGPJUZddGcATkQObv7dMa5uxeE36/reTExDqWEAAAACPsSRMzuyt4Hvg0/FoaDmXsLg3pUqkEelvACk/bTaNOSGVr/Kc8Ypg4fN/xeNFsCeBnsb3af66dhEzkMNkp46GKDy8AAAALXHxXe5TSkOhp2efz7cAs8/7aMAvizonsfJLwEZPT7OL8be8By7bsL2abuHsTl03RThAAAo0FSgQV4ADEDAAIQEBRgDlzQnIzbyQBOvOrrf/hbyewklIAGEIMB3nmiKYFlj71sV7lc/OxetvdCrOg04F2gEDAAAAB/uel1uN6VrAuIyL9Ica71q1///CbRrqQ0lr1rajUOlmvjfHQjB8ty3F4qyx/5tmgqEj03AOIEpTf51xn7e93Jhp/fDC//4hnhNVgAAAADC4eeRwj1EQReyBF44UleUkZmHrDxw2bSyVamNMg9OP5kWe0mD7ovwrBuxJ1nohMYu4dXIbQxjaQxF5YvvyghKHt9GPAZdsAAAACPlkZUgb/E5lho6/POcJpfgG9LDvywf/u2IFQCbCb4QGJ2pm66Nur9I6wdhcs9KMh7+Lw/HGIvLVgAAAAIKDeQQqoX51JBpC+W6awKisvjxAEetSi7kSQPjefotfGwY1k6WS9gdDtEP7LQCwRCmWeEUWvBpUSaAACjQUqBBkAAcQMAARAQABgF6BUkkJbk08sATgLGSnglHHrYr1AABhCtAd6yp5zmzfBUx4mwEgpnZ1owSZ6050Dnr4AAAAP/5P+wtFwRR3sTZHlHTqiWdK010tD//mJM2kL44DVKVdYucfpuAbkcFvh2Ik1YxRzkvVW+/T/Hyp4RnIT78mjo4l4c7F5QvGefhJNMMXgAAAAEZz5gaQmpZ86XOIdDjlAAiVYeEQxB10ZRBqZx4XMTL5ebSmzqrICTi/IRp+Zb0WwmNKUTa3hIkTwMxJDP1oQAAAAECUlJnh8b/E5lj/VpGjs8HT3yv654AITiRAoHfN9YfoT/usLeCPcCHBFoW3xFPgsHwdvCOe9wKAV2dWQAAAIEKCdwL69nwVgbEtfRMMutA1U5SMA7/v+GLeaRztiFDOcj4LxUirhxdxt4MULY/8emDGGEQACjQVyBBwgAsQIAARAQABgAIjAr9+gNb9n/kQV+6+IABhCDAd4PhterK5X1/1BHJ4ePuemloLtP9T8Wq6YjylZOHGwAAAAA//3UPIHTTyNMbZrsR3hJapuixrqQ93C//uu5cU2TAlKsI94VOy7Y244A2R5a/ZqJl/7///+SYz/9Rptbz66f/8hfjonQf/+k14/+E7fxjNUf6KCXvosqP9EELf/2lh/7+TX9ojd3+z9K2TVxT4I5T7qtchI51rRdOv9PsrGDNVgN6VKpTH90Wa6YqvAxCIzkFf8GypZuFDpmDbKACdb7A8QN07tUIHB8/kbJAAAAC84dwzZjby6bB0LS3+pMYs9MUgqwkwFN96SgeCfbLxOAi9SYrQda32Q+xe4A4CugMs9NubIeliFT5PwwoBXofOAAAAC11PIEEk0pyVQQKJnp8ehiG6ynmzRdsvXxt/1YK2p+M8sFz2faAAAcU7trkbuPs4EAt4r3gQHxggGm8IED";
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
