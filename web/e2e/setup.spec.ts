// The setup page (docs/daemon.md) against a lyricad with no self.db
// (e2e/serve.ts … setup), then the agent's name, Tailnet and Updates in Administration.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

/** Where e2e/serve.ts copies the one-time code (its setupCodeFile). */
const setupCodeFile = (port: number) => join(tmpdir(), `lyrica-e2e-setup-code-${port}`);

test.describe.configure({ mode: "serial" });

test("the setup page takes the code, the agent's name and the first administrator, skips Tailnet, pairs a host and adds a cloud endpoint, and lands signed in", async ({ page, baseURL }) => {
  const code = readFileSync(setupCodeFile(Number(new URL(baseURL!).port)), "utf8").trim();
  /** Screenshots for a pull request at desktop and phone width, only when SHOTS names a folder. */
  const shot = async (name: string) => {
    if (!process.env.SHOTS) return;
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.getByRole("form", { name: "Models" }).screenshot({ path: `${process.env.SHOTS}/${name}-${width}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Set up Lyrica" })).toBeVisible();
  // A wrong code is told as such, at the Create step; the passphrases must match first.
  await page.getByRole("textbox", { name: "Code" }).fill("AAAA-AAAA");
  await page.getByLabel("Passphrase", { exact: true }).fill("correct horse");
  const codeStep = page.getByRole("form", { name: "Code and passphrase" });
  await page.getByLabel("Repeat").fill("wrong horse");
  await codeStep.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("The passphrases don't match.")).toBeVisible();
  await page.getByLabel("Repeat").fill("correct horse");
  await codeStep.getByRole("button", { name: "Continue" }).click();
  // A done step keeps its button, secondary; the current step's is the primary.
  const nameStep = page.getByRole("form", { name: "Lyrica" });
  await nameStep.getByRole("textbox", { name: "Name", exact: true }).fill("Aria");
  await expect(codeStep.getByRole("button", { name: "Continue" })).not.toHaveClass(/primary/);
  await nameStep.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Login name").fill("ada");
  await page.getByLabel("Password").fill("pw");
  await page.getByRole("form", { name: "Administrator" }).getByRole("textbox", { name: "Name", exact: true }).fill("Ada");
  // A passphrase changed after Continue must still match Repeat.
  await page.getByLabel("Passphrase", { exact: true }).fill("correct hose");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("form", { name: "Administrator" }).getByRole("alert")).toHaveText("The passphrases don't match.");
  await page.getByLabel("Passphrase", { exact: true }).fill("correct horse");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByText("Wrong code.")).toBeVisible();
  await page.getByRole("textbox", { name: "Code" }).fill(code);
  await page.getByRole("button", { name: "Create" }).click();
  // Tailnet: Tailscale isn't installed here, so Skip.
  const tailnet = page.getByRole("form", { name: "Tailnet" });
  await expect(tailnet).toContainText("Not installed");
  await tailnet.getByRole("button", { name: "Skip" }).click();

  // Models: no host or endpoint answers here, so the server's replies are stood in for, as lyricad gives them.
  const models = page.getByRole("form", { name: "Models" });
  const set: string[] = [];
  await page.route("**/columns/*/chat", (r) => { set.push(`${r.request().url().split("/").at(-2)} ${(r.request().postDataJSON() as { model: { offeringId: string } }).model.offeringId}`); return r.fulfill({ json: {} }); });
  const offering = (id: string, modelId: string, extra = {}) => ({ id, modelId, label: modelId, manual: false, status: "listed", ...extra });
  const endpoint = (id: string, name: string, kind: string, api: string, list: unknown[], extra = {}) =>
    ({ id, name, kind, api, baseUrl: "", hasApiKey: false, shared: true, unencrypted: false, stale: false, models: list, ...extra });
  let hostBody: unknown;
  await page.route("**/hosts", (r) => { hostBody = r.request().postDataJSON(); return r.fulfill({ json: endpoint("ep-host", "studio", "local", "host", [offering("o-embed", "embed.gguf", { embedding: true }), offering("o-chat", "models/Qwen4-35B-A3B.gguf")], { addresses: ["192.168.1.40"], fingerprint: "SHA256:ab12cd34" }) }); });
  const cloud = (chat: boolean) => endpoint("ep-cloud", "OpenRouter", "cloud", "openai-compatible",
    chat ? [offering("o-cloud", "anthropic/claude-sonnet-5.5")] : [offering("o-vector", "vector", { embedding: true })]);
  await page.route("**/endpoints", (r) => r.fulfill({ json: cloud(false) }));
  await page.route("**/endpoints/ep-cloud/discover", (r) => r.fulfill({ json: cloud(true) }));
  await expect(models.getByRole("button", { name: "Model host" })).toHaveAttribute("aria-pressed", "true");
  await expect(models.locator(".model-actions button")).toHaveText(["Skip", "Pair"]);
  await shot("models-host");
  await models.getByLabel("Name").fill("studio");
  await models.getByLabel("Addresses").fill("192.168.1.40");
  await models.getByLabel("Pairing code").fill("K7QD2M9XW4RPA3TE");
  await models.getByRole("button", { name: "Pair" }).click();
  // A host's first chat model, not its embedding model, answers both kinds of thread while nothing else is added.
  const studio = models.getByRole("listitem").filter({ hasText: "studio" });
  await expect(studio).toContainText("General and Private");
  await expect(studio).toContainText("Qwen4 35B A3B");
  await expect(studio).toContainText("fingerprint SHA256:ab12cd34");
  expect(hostBody).toEqual({ name: "studio", addresses: ["192.168.1.40"], code: "K7QD2M9XW4RPA3TE", shared: true });
  expect(set).toEqual(["general o-chat", "private o-chat"]);
  await expect(models.locator(".model-actions button")).toHaveText(["Add another", "Continue"]);
  await shot("models-paired");
  // A cloud endpoint then takes General threads, and the host keeps Private ones.
  await models.getByRole("button", { name: "Add another" }).click();
  await models.getByRole("button", { name: "Cloud endpoint" }).click();
  await models.getByLabel("Name").fill("OpenRouter");
  await models.getByLabel("OpenAI-compatible URL").fill("https://openrouter.ai/api/v1");
  await models.getByRole("button", { name: "Add" }).click();
  const saved = models.getByRole("listitem").filter({ hasText: "OpenRouter" });
  await expect(saved).toContainText("No conversation model selected.");
  await expect(studio).toContainText("General and Private");
  await saved.getByRole("button", { name: "Read its models" }).click();
  await expect(studio).toContainText("Private");
  await expect(studio).not.toContainText("General");
  await expect(models.getByRole("listitem").filter({ hasText: "OpenRouter" })).toContainText(/General\s*anthropic\/claude-sonnet-5\.5/);
  expect(set).toEqual(["general o-chat", "private o-chat", "general o-cloud"]);
  await shot("models-two");
  // A second local model takes no threads from the first, nor General from the cloud one.
  await page.unroute("**/endpoints");
  await page.route("**/endpoints", (r) => r.fulfill({ json: endpoint("ep-lan", "lan-box", "local", "openai-compatible", [offering("o-lan", "llama-4-scout")]) }));
  await models.getByRole("button", { name: "Add another" }).click();
  await models.getByRole("button", { name: "Local endpoint" }).click();
  await models.getByLabel("Name").fill("lan-box");
  await models.getByLabel("OpenAI-compatible URL").fill("http://192.168.1.50:1234/v1");
  await models.getByRole("button", { name: "Add" }).click();
  await expect(models.getByRole("listitem").filter({ hasText: "lan-box" })).toContainText("Not in use");
  await expect(studio).toContainText("Private");
  expect(set).toEqual(["general o-chat", "private o-chat", "general o-cloud"]);
  // Use the real daemon for a saved endpoint with an initially empty model list.
  await page.unroute("**/endpoints");
  let ready = false;
  const local = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: ready ? [{ id: "office-chat", object: "model" }] : [] }));
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  try {
    await models.getByRole("button", { name: "Add another" }).click();
    await models.getByLabel("Name").fill("Office");
    await models.getByLabel("OpenAI-compatible URL").fill(`http://127.0.0.1:${(local.address() as AddressInfo).port}/v1`);
    await models.getByRole("button", { name: "Add" }).click();
    const office = models.getByRole("listitem").filter({ hasText: "Office" });
    await expect(office).toContainText("No conversation model selected.");
    await shot("models-empty");
    ready = true;
    await office.getByRole("button", { name: "Read its models" }).click();
    await expect(office).toContainText("office-chat");
    await expect(office).toContainText("Not in use");
    expect(set).toEqual(["general o-chat", "private o-chat", "general o-cloud"]);
  } finally {
    local.close();
  }
  await models.getByRole("button", { name: "Continue" }).click();
  await page.unrouteAll();
  const done = page.getByRole("region", { name: "Done" });
  await expect(done).toContainText("Administratorada");
  await done.getByRole("button", { name: "Start a chat" }).click();
  await expect(page.getByText("Switch user")).toBeAttached();
  // The agent's name is on the page, and stays after a reload.
  await expect(page.locator(".brand")).toHaveText("Aria");
  await page.reload();
  await expect(page.locator(".brand")).toHaveText("Aria");
  await expect(page).toHaveTitle("Aria");
});

test("Administration: the agent's name changes from Agent name, Tailnet says what's missing, and Updates says there is no updater", async ({ page }) => {
  // A new browser: the server is unlocked, so it goes straight to Log in.
  await page.goto("/");
  await page.getByLabel("Login name").fill("ada");
  await page.getByLabel("Password").fill("pw");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByText("Switch user")).toBeAttached();
  const userId = await page.evaluate(async () => ((await (await fetch("/api/state")).json()) as { users: { id: string }[] }).users[0]!.id);
  await page.goto(`/#/u/${userId}/admin/name`);
  const section = page.getByRole("region", { name: "Agent name" });
  const name = section.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue("Aria");
  await name.fill("Lyra");
  await section.locator(".wl").click();
  await expect(section.getByRole("tooltip")).toHaveText("Memories and threads written so far keep the old name.");
  await expect(section.getByRole("tooltip")).toBeVisible();
  await section.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".brand")).toHaveText("Lyra");
  await page.goto(`/#/u/${userId}/admin/tailnet`);
  await expect(page.getByRole("region", { name: "Tailnet" })).toContainText("Not installed");
  await page.goto(`/#/u/${userId}/admin/updates`);
  await expect(page.getByRole("region", { name: "Updates" })).toContainText("No updater is installed");
});

test("Administration: Change passphrase… says when the current one is wrong, then changes it and clears the fields", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Login name").fill("ada");
  await page.getByLabel("Password").fill("pw");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByText("Switch user")).toBeAttached();
  const userId = await page.evaluate(async () => ((await (await fetch("/api/state")).json()) as { users: { id: string }[] }).users[0]!.id);
  await page.goto(`/#/u/${userId}/admin/unlocked`);
  const section = page.getByRole("region", { name: "Start unlocked" });
  await section.getByRole("button", { name: "Change passphrase…" }).click();
  const change = section.getByRole("button", { name: "Change passphrase", exact: true });
  await section.getByLabel("Current passphrase").fill("not it");
  await section.getByLabel("New passphrase", { exact: true }).fill("battery staple");
  await section.getByLabel("New passphrase again").fill("battery stapler");
  await expect(change).toBeDisabled();
  await section.getByLabel("New passphrase again").fill("battery staple");
  await change.click();
  await expect(section.getByText("That isn't the current passphrase.")).toBeVisible();
  await section.getByLabel("Current passphrase").fill("correct horse");
  await change.click();
  await expect(section.getByRole("status")).toHaveText("Passphrase changed. Snapshots taken before now still open with the old one.");
  await section.getByRole("button", { name: "Change passphrase…" }).click();
  await expect(section.getByLabel("Current passphrase")).toHaveValue("");
  await expect(section.getByLabel("New passphrase", { exact: true })).toHaveValue("");
});
