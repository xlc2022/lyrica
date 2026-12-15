// The setup page (docs/daemon.md) against a lyricad with no self.db
// (e2e/serve.ts … setup), then the agent's name, Tailnet and Updates in Administration.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

/** Where e2e/serve.ts copies the one-time code (its setupCodeFile). */
const setupCodeFile = (port: number) => join(tmpdir(), `lyrica-e2e-setup-code-${port}`);

test.describe.configure({ mode: "serial" });

test("the setup page takes the code, the agent's name and the first administrator, skips Tailnet and Models, and lands signed in", async ({ page, baseURL }) => {
  const code = readFileSync(setupCodeFile(Number(new URL(baseURL!).port)), "utf8").trim();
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
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByText("Wrong code.")).toBeVisible();
  await page.getByRole("textbox", { name: "Code" }).fill(code);
  await page.getByRole("button", { name: "Create" }).click();
  // Tailnet: Tailscale isn't installed here, so Skip; Models: Skip.
  const tailnet = page.getByRole("form", { name: "Tailnet" });
  await expect(tailnet).toContainText("Not installed");
  await tailnet.getByRole("button", { name: "Skip" }).click();
  await page.getByRole("form", { name: "Models" }).getByRole("button", { name: "Skip" }).click();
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
