import { expect, test } from "@playwright/test";

test("usage inspection in an active conversation never posts a prompt", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const timestamp = "2026-12-08T12:00:00.000Z";
  const usage = {
    provider: "antigravity",
    context: { used: 860, size: 1000, quality: "observed" },
    observedAt: timestamp,
    history: [],
  };
  const session = {
    id: "usage-session",
    nativeSessionId: "usage-native",
    machineId: "QA",
    projectId: "project",
    runtimeId: "antigravity",
    status: "running",
    createdAt: timestamp,
    updatedAt: timestamp,
    activeTurnId: "active-turn",
  };
  let prompts = 0;
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) =>
      typeof input === "string" && input.endsWith("/usage-session/events")
        ? Promise.resolve(
            new Response(new ReadableStream(), {
              headers: { "content-type": "text/event-stream" },
            }),
          )
        : original(input, init);
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/prompts")) {
      prompts++;
      return route.fulfill({ status: 500 });
    }
    if (path.endsWith("/projects"))
      return route.fulfill({ json: { projects: [{ id: "project", displayName: "QA" }] } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes: [] } });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [session] } });
    if (path.endsWith("/usage"))
      return route.fulfill({
        json: [
          {
            id: "codex",
            name: "Codex",
            account: { state: "observed", limits: [{ label: "Weekly", remainingPercent: 12 }] },
          },
          {
            id: "antigravity",
            name: "Antigravity",
            account: {
              state: "observed",
              provider: "Google Antigravity",
              limits: [
                {
                  label: "Gemini Models · Five Hour Limit",
                  remainingPercent: 27,
                  windowMinutes: 300,
                },
              ],
            },
          },
          {
            id: "opencode",
            name: "OpenCode",
            account: { state: "unsupported", limits: [] },
            localActivity: {
              state: "observed",
              observedAt: timestamp,
              sessions: 9,
              tokens: { input: 1000 },
            },
          },
        ],
      });
    if (path.endsWith("/controls")) return route.fulfill({ json: { commands: [] } });
    if (path.endsWith("/snapshot"))
      return route.fulfill({
        json: {
          session,
          highWaterSequence: 1,
          oldestSequence: 1,
          snapshot: {
            session,
            activity: [],
            permissions: [],
            auditPermissions: [],
            finishedTurns: [],
            announcement: "",
            cloudHistorySequence: 0,
            usage,
          },
        },
      });
    return route.fulfill({ json: { session } });
  });
  await page.goto("/sessions/usage-session");
  const prompt = page.locator("#prompt");
  await prompt.fill("/usage all");
  await page.getByRole("button", { name: "Show usage" }).click();
  const panel = page.getByRole("dialog", { name: "Usage" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Codex" })).toBeVisible();
  await expect(panel.getByText("Weekly · 12% remaining")).toBeVisible();
  await expect(
    panel.getByText("Gemini Models · Five Hour Limit (5 hours) · 27% remaining"),
  ).toBeVisible();
  await expect(panel.getByRole("heading", { name: "OpenCode local activity" })).toBeVisible();
  await expect(panel.getByText("9 sessions")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
  const trigger = page.getByRole("button", { name: /context.*27% allowance/ });
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("heading", { name: "Context" })).toBeVisible();
  await expect(panel.getByText(/860.*1,000 tokens/)).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Account allowance" })).toBeVisible();
  await expect(panel.getByText(/Gemini Models.*27% remaining/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(prompts).toBe(0);
});
