import { expect, test } from "@playwright/test";

test("usage inspection in an active conversation never posts a prompt", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 570 });
  const timestamp = "2026-12-08T12:00:00.000Z";
  const usage = {
    provider: "antigravity",
    context: { used: 860, size: 1000, quality: "observed" },
    observedAt: timestamp,
    total: { total: 1400, input: 1200, output: 200 },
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
            id: "command-code-cloud",
            name: "Command Code Cloud",
            account: { state: "unsupported", limits: [] },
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
            activity: [
              {
                id: "failed-tool",
                kind: "tool",
                turnId: "active-turn",
                text: "Repository lookup",
                status: "failed",
              },
            ],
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
  await expect(panel.locator('[data-harness="codex"]').getByText("12% remaining")).toBeVisible();
  const commandCode = panel.locator('[data-harness="command-code"]');
  await expect(commandCode.getByRole("heading", { name: "Command Code Cloud" })).toBeVisible();
  await expect(commandCode.locator("progress")).toHaveCount(0);
  const antigravity = panel.locator('[data-harness="antigravity"]');
  await expect(antigravity.getByText("Gemini Models", { exact: true })).toBeVisible();
  await expect(antigravity.getByText("27% remaining")).toBeVisible();
  const opencode = panel.locator('[data-harness="opencode"]');
  await opencode.getByText("OpenCode local activity", { exact: true }).click();
  await expect(opencode.getByText("9 sessions")).toBeVisible();
  await panel.locator(".adaptive-panel-body").evaluate((body) => {
    body.scrollTop = 900;
  });
  await expect(panel.getByRole("button", { name: "Close usage" })).toBeInViewport();
  await panel.getByRole("button", { name: "Close usage" }).click();
  await expect(panel).toHaveCount(0);
  const trigger = page.getByRole("button", { name: /context.*27% allowance/ });
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("heading", { name: "Context window" })).toBeVisible();
  await expect(panel.getByText(/860.*1,000 tokens/)).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Account allowance" })).toBeVisible();
  await expect(panel.getByText("27% remaining")).toBeVisible();
  await panel.getByText("Token breakdown", { exact: true }).click();
  await expect(panel.getByText("1,200", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  const details = page.getByRole("dialog", { name: "Session details" });
  await page.getByRole("button", { name: "Session details" }).click();
  await details.getByText("View failed tool calls (1)").click();
  await details.getByRole("button", { name: "Latest · Repository lookup" }).click();
  await expect(details).toHaveCount(0);
  await expect(page.locator('[data-activity-id="failed-tool"]')).toBeFocused();
  await page.getByRole("button", { name: "Back to session details" }).click();
  await expect(details.getByRole("button", { name: "Latest · Repository lookup" })).toBeFocused();
  await details.getByRole("button", { name: "Close session details" }).click();
  await expect(page.getByRole("button", { name: "Back to session details" })).toBeFocused();
  expect(prompts).toBe(0);
});
