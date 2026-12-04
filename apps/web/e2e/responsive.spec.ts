import { expect, test } from "@playwright/test";
import type { EventEnvelope } from "@remote-agent-console/contracts";

const project = { id: "ui-project", displayName: "Workspace fixture" };
const now = "2026-12-03T12:00:00.000Z";
const ids = ["codex", "command-code", "opencode"] as const;
const capabilities = {
  sessions: { create: true, resume: false, list: false },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: false, effort: false },
  modes: false,
  plans: false,
  commands: false,
  images: false,
  files: false,
};
const sessions = ids.map((id) => ({
  id: `fixture-${id}`,
  machineId: "Windows fixture",
  projectId: project.id,
  runtimeId: id,
  status: "idle",
  createdAt: now,
  updatedAt: now,
  activeTurnId: null,
}));
const markdown = [
  "## Review complete",
  "",
  "- Checked the workspace.",
  "- Ran the local suite.",
  "",
  "| Check | Result |",
  "| :-- | :-- |",
  "| Unit tests | Passed |",
  "",
  "\x60\x60\x60diff",
  "- const value = oldValue;",
  `+ const value = ${"newValue".repeat(70)};`,
  "\x60\x60\x60",
  "",
  "![blocked](https://external.invalid/tracker.png)",
].join("\n");

test("shows distinct runtime themes, preserves a draft and fits phone and desktop", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  const seen = new Set<string>();
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/projects") return route.fulfill({ json: { projects: [project] } });
    if (path === "/api/v1/runtimes") {
      return route.fulfill({
        json: {
          runtimes: ids.map((id, index) => ({
            id,
            displayName: ["Codex", "Command Code", "OpenCode"][index],
            installed: true,
            version: "1.0.0",
            authentication: "authenticated",
            capabilities,
            ...(id === "opencode"
              ? {
                  appearance: {
                    preferred: "dark",
                    dark: {
                      background: "#151522",
                      surface: "#252537",
                      accent: "#c6b8ff",
                      text: "#cfcfea",
                    },
                  },
                }
              : {}),
          })),
        },
      });
    }
    if (path === "/api/v1/sessions") return route.fulfill({ json: { sessions } });
    const session = sessions.find((item) => path.includes(`/${item.id}`));
    if (!session) return route.fulfill({ status: 404 });
    if (!path.endsWith("/events")) return route.fulfill({ json: { session } });
    const last = Number(route.request().headers()["last-event-id"] ?? 0);
    const eventBase = {
      timestamp: now,
      machineId: session.machineId,
      sessionId: session.id,
    };
    const events: EventEnvelope[] = [
      {
        ...eventBase,
        eventId: "fixture-prompt",
        sequence: 1,
        eventType: "message.user",
        payload: {
          turnId: "fixture-turn",
          text: "Review the workspace and show the proposed edit.",
        },
      },
      {
        ...eventBase,
        eventId: "fixture-tool",
        sequence: 2,
        eventType: "tool.updated",
        payload: {
          turnId: "fixture-turn",
          toolCallId: "fixture-tool",
          title: "Review workspace status",
          status: "completed",
        },
      },
      {
        ...eventBase,
        eventId: "fixture-answer",
        sequence: 3,
        eventType: "message.delta",
        payload: { turnId: "fixture-turn", text: markdown },
      },
      {
        ...eventBase,
        eventId: "fixture-end",
        sequence: 4,
        eventType: "turn.completed",
        payload: { turnId: "fixture-turn" },
      },
    ];
    return route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: events
        .filter((event) => event.sequence > last)
        .map((event) => `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(""),
    });
  });
  page.on("request", (request) => seen.add(new URL(request.url()).hostname));

  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your sessions" })).toBeVisible();
  for (const name of ["Codex", "Command Code", "OpenCode"]) {
    await expect(page.getByRole("button", { name: new RegExp(name) })).toBeVisible();
  }
  await screenshot("dashboard-320");

  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(page.locator("main.workspace")).toHaveAttribute("data-scheme", "dark");
  await expect(page.locator("main.workspace")).toHaveCSS("background-color", "rgb(21, 21, 34)");
  await expect(page.getByRole("heading", { name: "Review complete" })).toBeVisible();
  await expect(page.locator(".hljs-addition")).toHaveCount(1);
  await expect(page.getByRole("table")).toBeVisible();
  expect(seen.has("external.invalid")).toBe(false);
  await expect(page.locator("pre")).toHaveCount(1);

  await page.setViewportSize({ width: 412, height: 915 });
  const composer = page.getByLabel("Message the agent");
  await composer.fill("Keep this draft while switching sessions.");
  await screenshot("opencode-cli-dark-412");
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: /^Codex\s/ }).click();
  await expect(page.locator("main.workspace")).toHaveAttribute("data-scheme", "light");
  await expect(composer).toHaveValue("");
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");
  await page.reload();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");

  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: "Appearance" }).click();
  await page.getByLabel("Session theme").selectOption("default");
  await page.getByLabel("Color scheme").selectOption("light");
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(page.locator("main.workspace")).toHaveCSS("background-color", "rgb(245, 247, 246)");
  for (const [width, height] of [
    [480, 830],
    [915, 412],
    [1280, 800],
  ]) {
    if (!width || !height) continue;
    await page.setViewportSize({ width, height });
    await screenshot(`opencode-light-${width}`);
    const box = await composer.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(height);
  }
  expect(consoleErrors).toEqual([]);

  async function screenshot(label: string) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      await page.evaluate(() => innerWidth),
    );
    await page.screenshot({ path: testInfo.outputPath(`${label}.png`) });
  }
});
