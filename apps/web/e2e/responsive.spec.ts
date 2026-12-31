import { expect, test } from "@playwright/test";
import type { EventEnvelope } from "@remote-agent-console/contracts";

const project = { id: "ui-project", displayName: "Workspace fixture" };
const now = "2026-12-03T12:00:00.000Z";
const ids = ["codex", "command-code", "opencode", "antigravity"] as const;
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
  "![Before](D:/example/before.png)",
  "",
  "[Comparison](D:/example/compare.html)",
  "",
  "![blocked](https://external.invalid/tracker.png)",
  ...Array.from({ length: 12 }, (_, index) => [
    "",
    `Finding ${index + 1} from the fixture review. The transcript stays in place while display preferences change.`,
  ]).flat(),
].join("\n");

test("shows distinct runtime themes, preserves a draft and fits phone and desktop", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => localStorage.setItem("rac-persistent-cache", "1"));
  let hostOffline = false;
  const seen = new Set<string>();
  let showSessions = true;
  let finishOpen: () => void = () => {};
  const waitForIdentity = new Promise<void>((resolve) => {
    finishOpen = resolve;
  });
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    if (hostOffline) return route.abort("internetdisconnected");
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/projects") return route.fulfill({ json: { projects: [project] } });
    if (path === "/api/v1/runtimes") {
      return route.fulfill({
        json: {
          runtimes: ids.map((id, index) => ({
            id,
            displayName: ["Codex", "Command Code", "OpenCode", "Antigravity"][index],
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
    if (path === "/api/v1/sessions")
      return route.fulfill({ json: { sessions: showSessions ? sessions : [] } });
    const session = sessions.find((item) => path.includes(`/${item.id}`));
    if (!showSessions && session) await waitForIdentity;
    if (!session) return route.fulfill({ status: 404 });
    if (path.endsWith("/attachments") && route.request().method() === "POST") {
      return route.fulfill({
        json: {
          attachment: {
            id: "796e6757-08b3-4017-bb8a-7d9d4523af81",
            sessionId: session.id,
            projectId: project.id,
            displayName: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 13,
            sha256: "a".repeat(64),
            state: "draft",
            disposition: "embedded-context",
            createdAt: now,
          },
        },
      });
    }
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
  const platform = page.locator(".workspace[data-theme-scope=platform]");
  await expect(platform).toHaveCSS("background-color", "rgb(244, 248, 255)");
  await expect(page.getByRole("button", { name: "New session" })).toHaveCSS(
    "background-color",
    "rgb(23, 92, 211)",
  );
  await expect(platform.locator(".quiet-brand-mark")).toHaveAttribute(
    "src",
    "/icons/fieldwork-aurora.svg",
  );
  for (const name of ["Codex", "Command Code", "OpenCode", "Antigravity"]) {
    await expect(page.getByRole("button", { name: new RegExp(name) })).toBeVisible();
  }
  await screenshot("dashboard-320");
  await page.getByRole("button", { name: "New session" }).click();
  const launcher = page.getByRole("dialog", { name: "New session" });
  const chooser = launcher.locator(".qp-sheet-frame");
  const setup = launcher.locator(".qp-launch-configuration");
  await expect(chooser).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await launcher.getByRole("radio", { name: "OpenCode" }).check();
  await expect(setup).toHaveCSS("background-color", "rgb(37, 37, 55)");
  const task = launcher.getByRole("textbox", { name: "Task" });
  await task.fill("Keep this task while changing agents and projects.");
  await launcher.getByRole("radio", { name: "Antigravity" }).check();
  await expect(setup).toHaveAttribute("data-harness", "antigravity");
  await expect(setup).toHaveCSS("background-color", "rgb(251, 253, 255)");
  await launcher.getByRole("button", { name: /^Project/ }).click();
  await expect(chooser).toHaveAttribute("data-theme-scope", "platform");
  await launcher.getByRole("button", { name: "Workspace fixture" }).click();
  await expect(task).toHaveValue("Keep this task while changing agents and projects.");
  await launcher.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(page.locator("main.workspace")).toHaveAttribute("data-scheme", "dark");
  await expect(page.locator("main.workspace")).toHaveCSS("background-color", "rgb(21, 21, 34)");
  await expect(page.getByRole("heading", { name: "Review complete" })).toBeVisible();
  await expect(page.locator(".hljs-addition")).toHaveCount(1);
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByText("On PC", { exact: true })).toBeVisible();
  await expect(page.getByText("On PC · Check Files")).toBeVisible();
  await expect(page.locator(".markdown img")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Comparison" })).toHaveCount(0);
  expect(seen.has("external.invalid")).toBe(false);
  await expect(page.locator("pre")).toHaveCount(1);

  await page.setViewportSize({ width: 412, height: 915 });
  const composer = page.getByLabel("Message the agent");
  await composer.fill("Keep this draft while switching sessions.");
  await screenshot("opencode-cli-dark-412");
  await page.getByText("On PC · Check Files").scrollIntoViewIfNeeded();
  await screenshot("pc-references-412");
  const details = page.getByRole("button", { name: "Session details" });
  await details.focus();
  await page.keyboard.press("Enter");
  const inspector = page.getByRole("dialog", { name: "Session details" });
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveCSS("--background", "#151522");
  await expect(inspector).toHaveCSS("--action", "#c6b8ff");
  await inspector.getByText("Rename on this device", { exact: true }).click();
  await inspector.getByLabel("Session name on this device").fill("Workspace review");
  await inspector.getByRole("button", { name: "Save name" }).click();
  await inspector.getByRole("button", { name: "Pin session" }).click();
  await page.keyboard.press("Escape");
  await expect(details).toBeFocused();
  await expect(page.getByRole("heading", { name: "Workspace review", exact: true })).toBeVisible();
  const navigation = page.getByRole("button", { name: "Browse sessions" });
  await navigation.click();
  const drawer = page.getByRole("dialog", { name: "Browse sessions" });
  await expect(drawer).toHaveCSS("background-color", "rgb(244, 248, 255)");
  await expect(drawer).toHaveCSS("--action", "#175cd3");
  await drawer.getByRole("button", { name: "Search sessions" }).click();
  await drawer.getByRole("searchbox", { name: "Find a session" }).fill("Workspace review");
  await expect(drawer.getByRole("button", { name: /Workspace review/ })).toBeVisible();
  await expect(drawer.getByRole("button", { name: /Command Code/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(drawer.getByRole("button", { name: "Search sessions" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(navigation).toBeFocused();

  const transcript = page.getByRole("region", { name: "Session activity" });
  await page.locator('input[type="file"]').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Fixture notes"),
  });
  const attachment = page.getByRole("button", { name: "Remove notes.txt" });
  await expect(attachment).toBeVisible();
  await transcript.evaluate((node) => {
    node.scrollTop = 240;
  });
  await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(240);
  const latest = page.getByRole("button", { name: "Jump to latest" });
  await expect(latest).toBeVisible();
  expect((await latest.boundingBox())?.y).toBeGreaterThanOrEqual(
    await transcript.evaluate((node) => node.getBoundingClientRect().bottom),
  );
  await navigation.click();
  await drawer.getByRole("button", { name: "Settings", exact: true }).click();
  const liveSettings = page.getByRole("dialog", { name: "Settings" });
  await liveSettings.getByLabel("Color scheme").selectOption("light");
  await expect(page.locator(".adaptive-workspace")).toHaveAttribute("data-scheme", "light");
  await liveSettings.getByLabel("Color scheme").selectOption("system");
  await expect(page.locator(".adaptive-workspace")).toHaveAttribute("data-scheme", "dark");
  await liveSettings.getByRole("button", { name: "Close" }).click();
  await expect(attachment).toBeVisible();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");
  await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(240);
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: /Codex/ }).click();
  await expect(page.locator("main.workspace")).toHaveAttribute("data-scheme", "light");
  await expect(composer).toHaveValue("");
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");
  await expect.poll(() => transcript.evaluate((node) => node.scrollTop)).toBe(240);
  await page.evaluate(() => sessionStorage.removeItem("rac-draft:fixture-opencode"));
  await page.reload();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");

  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Color scheme").selectOption("light");
  await page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("button", { name: "Close" })
    .click();
  await page.getByRole("button", { name: /OpenCode/ }).click();
  await expect(page.locator("main.workspace")).toHaveAttribute("data-scheme", "light");
  for (const [width, height] of [
    [480, 830],
    [390, 720],
    [360, 510],
    [915, 412],
    [1280, 800],
    [1440, 900],
    [1024, 640],
    [768, 660],
    [320, 510],
  ]) {
    if (!width || !height) continue;
    await page.setViewportSize({ width, height });
    await screenshot(`opencode-light-${width}`);
    const box = await composer.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(height);
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await screenshot("opencode-enlarged-320");
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("region", { name: "Session activity" })).toBeInViewport({ ratio: 1 });
  const reflow = await page.locator(".adaptive-workspace").evaluate((element) => ({
    header: element.querySelector(".session-topbar")?.getBoundingClientRect().height ?? 0,
    transcript: element.querySelector(".activity")?.getBoundingClientRect().height ?? 0,
  }));
  expect(reflow.header).toBeLessThan(180);
  expect(reflow.transcript).toBeGreaterThan(65);
  expect(consoleErrors).toEqual([]);

  // The optional local transcript cache carries the authoritative identity across a host outage.
  hostOffline = true;
  await page.reload();
  const restored = page.locator(".adaptive-workspace");
  await expect(restored).toHaveAttribute("data-harness", "opencode");
  await expect(restored).toHaveCSS("background-color", "rgb(244, 244, 245)");
  await expect(page.getByRole("heading", { name: "Review complete" })).toBeVisible();
  await expect(composer).toHaveValue("Keep this draft while switching sessions.");
  hostOffline = false;

  // A direct link without a cached session stays neutral until its own snapshot arrives.
  showSessions = false;
  await page.goto("/sessions/fixture-antigravity");
  const workspace = page.locator(".adaptive-workspace");
  try {
    await expect(workspace).not.toHaveAttribute("data-harness", /.+/);
    await expect(workspace).toHaveCSS("background-color", "rgb(245, 247, 249)");
  } finally {
    finishOpen();
  }
  await expect(workspace).toHaveAttribute("data-harness", "antigravity");
  await expect(workspace).toHaveCSS("background-color", "rgb(242, 246, 255)");

  async function screenshot(label: string) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      await page.evaluate(() => innerWidth),
    );
    await page.screenshot({ path: testInfo.outputPath(`${label}.png`) });
  }
});

test("opens directly to display preferences and preserves saved choices", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => {
    if (!localStorage.getItem("rac-appearance")) {
      localStorage.setItem(
        "rac-appearance",
        JSON.stringify({
          mode: "custom",
          accents: { light: "#234567" },
          detail: "compact",
          timestamps: false,
          toolDurations: false,
          motion: { elapsed: false, animatedTools: false },
        }),
      );
    }
  });
  await page.route("**/api/v1/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1);
    return route.fulfill({ json: name === "updates" ? {} : { [name ?? ""]: [] } });
  });
  await page.setViewportSize({ width: 320, height: 510 });
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Settings", exact: true });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const scheme = dialog.getByLabel("Color scheme");
  const motion = dialog.getByRole("checkbox", { name: "Reduce motion" });
  const identity = dialog.getByRole("checkbox", { name: "Harness appearance" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(scheme).toBeInViewport();
  await expect(motion).toBeInViewport();
  await expect(dialog.getByText("Updates", { exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("settings-320.png"), animations: "disabled" });
  await expect(dialog.getByRole("combobox")).toHaveCount(1);
  await expect(identity).toBeChecked();
  await expect(dialog.locator(".qp-sheet-frame")).toHaveCSS("--accent", "#234567");
  await expect(dialog.getByText("Session defaults", { exact: true })).toHaveCount(0);
  await expect(scheme).toHaveValue("system");
  await expect(motion).not.toBeChecked();
  await scheme.selectOption("dark");
  await expect(dialog.locator(".qp-sheet-frame")).toHaveCSS("background-color", "rgb(14, 32, 65)");
  await motion.check();
  await identity.uncheck();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("rac-appearance") ?? "{}")),
  ).toMatchObject({
    mode: "custom",
    harnessAppearance: false,
    accents: { light: "#234567" },
    detail: "compact",
    timestamps: false,
    toolDurations: false,
    motion: { mode: "reduced", elapsed: false, animatedTools: false },
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.reload();
  await trigger.click();
  await expect(scheme).toHaveValue("dark");
  await expect(motion).toBeChecked();
  await expect(identity).not.toBeChecked();
  await dialog.getByRole("button", { name: "Reset appearance" }).click();
  await expect(scheme).toHaveValue("system");
  await expect(motion).not.toBeChecked();
  await expect(identity).toBeChecked();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("rac-appearance") ?? "{}")),
  ).toMatchObject({
    mode: "cli",
    detail: "balanced",
    timestamps: true,
    toolDurations: true,
    motion: { mode: "runtime", elapsed: true, animatedTools: true },
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({
    path: testInfo.outputPath("settings-desktop.png"),
    animations: "disabled",
  });
});
