import { expect, test } from "@playwright/test";

test("real host streams the fake ACP workflow and replays it after reload", async ({ page }) => {
  test.setTimeout(60_000);

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog.getByRole("button", { name: /Project Local repository/ })).toBeVisible();
  await dialog.getByRole("radio", { name: /Fake/ }).check();
  await dialog.getByRole("button", { name: /Start Fake/ }).click();

  await page.getByLabel("Message the agent").fill("inspect the first request");
  await page.getByRole("button", { name: "Send prompt" }).click();
  await expect(page.getByText("Fake response to: inspect the first request")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Session activity" }).getByText("Read project status"),
  ).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Read project status" })).toBeVisible();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(page.getByText("Turn completed")).toBeVisible();

  await page.reload();
  await expect(
    page
      .getByRole("region", { name: "Session activity" })
      .getByText("inspect the first request", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Fake response to: inspect the first request")).toBeVisible();
  await expect(page.getByText("Turn completed")).toBeVisible();

  await page.getByLabel("Message the agent").fill("inspect the second request");
  await page.getByRole("button", { name: "Send prompt" }).click();
  await expect(page.getByText("Fake response to: inspect the second request")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Read project status" })).toBeVisible();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(page.getByText("Turn completed")).toHaveCount(2);
});

test("real host cancels a fake ACP turn while permission is pending", async ({ page }) => {
  test.setTimeout(45_000);

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog.getByRole("button", { name: /Project Local repository/ })).toBeVisible();
  await dialog.getByRole("radio", { name: /Fake/ }).check();
  await dialog.getByRole("button", { name: /Start Fake/ }).click();
  await page.getByLabel("Message the agent").fill("cancel while permission is pending");
  await page.getByRole("button", { name: "Send prompt" }).click();

  await expect(page.getByRole("dialog", { name: "Read project status" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel this turn" }).click();
  await expect(page.getByText("Turn cancelled")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("dialog", { name: "Read project status" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
});

test("real host reports a crashed fake ACP process and clears the running turn", async ({
  page,
}) => {
  test.setTimeout(30_000);

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog.getByRole("button", { name: /Project Local repository/ })).toBeVisible();
  await dialog.getByRole("radio", { name: /Fake/ }).check();
  await dialog.getByRole("button", { name: /Start Fake/ }).click();
  await page.getByLabel("Message the agent").fill("crash");
  await page.getByRole("button", { name: "Send prompt" }).click();

  const failureMessage = "The runtime could not complete the prompt.";
  await expect(page.getByText(failureMessage)).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("article.event-error")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByText("failed", { exact: true })).toBeVisible();
});

test("a lost local prompt response reconciles the same request after reload", async ({ page }) => {
  test.setTimeout(60_000);
  const prompts: object[] = [];
  await page.route("**/api/v1/sessions/*/prompts", async (route) => {
    prompts.push(route.request().postDataJSON());
    if (prompts.length === 1) {
      const response = await route.fetch();
      expect(response.status()).toBe(202);
      await route.abort("failed");
    } else {
      await route.continue();
    }
  });

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog.getByRole("button", { name: /Project Local repository/ })).toBeVisible();
  await dialog.getByRole("radio", { name: /Fake/ }).check();
  await dialog.getByRole("button", { name: /Start Fake/ }).click();

  await page.getByLabel("Message the agent").fill("complete this local task once");
  await page.getByRole("button", { name: "Send prompt" }).click();
  await expect(page.getByRole("alert")).toContainText("Prompt delivery is unconfirmed");
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(page.getByText("Turn completed")).toHaveCount(1);

  await page.reload();
  await expect(page.getByText("Turn completed")).toHaveCount(1);
  await page.getByRole("button", { name: "Check submission" }).click();
  await expect(page.getByRole("button", { name: "Send prompt" })).toBeVisible();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toEqual({ ...prompts[0], reconcileOnly: true });
  await expect(page.getByText("Turn completed")).toHaveCount(1);
  await expect(page.getByLabel("Message the agent")).toBeEmpty();
});

test("a narrow phone shows verified update and rollback status", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/v1/updates", (route) =>
    route.fulfill({
      json: {
        schemaVersion: 1,
        installedRevision: "a".repeat(40),
        candidateRevision: "b".repeat(40),
        phase: "rolled-back",
        validation: "passed",
        updatedAt: "2026-12-05T17:00:00.000Z",
      },
    }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByText("Updates", { exact: true }).click();
  const section = page.getByRole("region", { name: "Updates and recovery" });
  await expect(section.getByText("Previous release restored")).toBeVisible();
  await expect(section.getByText("aaaaaaaaaaaa")).toBeVisible();
  await expect(section.getByText("bbbbbbbbbbbb")).toBeVisible();
  await expect(section.getByText("Passed", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
