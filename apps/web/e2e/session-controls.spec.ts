import { expect, test } from "@playwright/test";
import { expectedConfigurationRevisionHeader } from "@remote-agent-console/contracts";

test("full access confirmation expires when the attachment configuration changes", async ({
  page,
}) => {
  const session = {
    id: "authority",
    nativeSessionId: "native-authority",
    machineId: "QA",
    projectId: "project",
    runtimeId: "codex",
    status: "idle",
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
    activeTurnId: null,
  };
  let configuration = "a".repeat(64);
  let mode = "read-only";
  const writes: string[] = [];
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) =>
      typeof input === "string" && input.endsWith("/authority/events")
        ? Promise.resolve(
            new Response(new ReadableStream(), {
              headers: { "content-type": "text/event-stream" },
            }),
          )
        : original(input, init);
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/projects"))
      return route.fulfill({ json: { projects: [{ id: "project", displayName: "QA" }] } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes: [] } });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [session] } });
    if (path.endsWith("/controls")) {
      if (request.method() === "PUT") {
        writes.push(request.headers()[expectedConfigurationRevisionHeader] ?? "");
        mode = request.postDataJSON().value;
      }
      return route.fulfill({
        json: {
          commands: [],
          configurationRevision: configuration,
          mode: {
            current: mode,
            revision: 0,
            choices: [
              { value: "read-only", label: "Read-only" },
              { value: "full", label: "Full access" },
            ],
          },
        },
      });
    }
    return route.fulfill({ json: { session } });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/sessions/authority");
  await page.getByRole("button", { name: "Permissions: Read-only" }).click();
  const panel = page.getByRole("dialog", { name: "Permissions" });
  await expect(panel).toHaveCSS("--accent", "#bba5f9");
  await expect(panel).toHaveCSS("--background", "#121327");
  const full = panel.getByRole("button", { name: "Full access", exact: true });
  await full.click();
  const confirm = panel.getByRole("button", { name: "Confirm full access" });
  await expect(confirm).toBeEnabled();
  configuration = "b".repeat(64);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(confirm).toBeDisabled();
  expect(writes).toHaveLength(0);
  await full.click();
  await confirm.click();
  await expect(page.getByRole("button", { name: "Permissions: Full access" })).toBeVisible();
  expect(writes).toEqual([configuration]);
});

test("shows confirmed model and effort and inserts an advertised slash command", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && input.endsWith("/sessions/controls-fixture/events")) {
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                window.addEventListener("fieldwork-test-frame", (event) => {
                  const frame = (event as CustomEvent<string>).detail;
                  controller.enqueue(new TextEncoder().encode(frame));
                });
              },
            }),
            {
              headers: { "content-type": "text/event-stream" },
            },
          ),
        );
      }
      return fetchOriginal(input, init);
    };
  });
  const session = {
    id: "controls-fixture",
    machineId: "Windows",
    projectId: "workspace",
    runtimeId: "opencode",
    status: "idle",
    createdAt: "2026-12-03T12:00:00Z",
    updatedAt: "2026-12-03T12:00:00Z",
    activeTurnId: null,
    nativeSessionId: "fixture-native",
    nativeOrigin: "created",
  };
  let rejectMode: (() => void) | undefined;
  let modeAttempts = 0;
  const effortWrites: string[] = [];
  let releaseModel: (() => void) | undefined;
  const modelRequest = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  const modeRequest = new Promise<void>((resolve) => {
    rejectMode = resolve;
  });
  const controls = {
    configurationRevision: "a".repeat(64),
    collaboration: {
      revision: 0,
      choices: [
        { value: "plan", label: "Plan" },
        { value: "default", label: "Default" },
      ],
    },
    mode: {
      current: "build",
      choices: [
        { value: "build", label: "Build" },
        { value: "plan", label: "Plan" },
      ],
      revision: 0,
    },
    model: {
      current: "provider/fast",
      choices: [
        { value: "provider/fast", label: "Fast model" },
        ...Array.from({ length: 65 }, (_, index) => ({
          value: `provider/example-${index}`,
          label: `Example model ${index}`,
        })),
        { value: "provider/deep", label: "Deep model" },
      ],
    },
    effort: {
      current: "Inherited",
      choices: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
        { value: "fast", label: "Fast variant" },
      ],
    },
    commands: [{ name: "compact", description: "Compact this conversation" }],
  };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/projects"))
      return route.fulfill({ json: { projects: [{ id: "workspace", displayName: "Workspace" }] } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes: [] } });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [session] } });
    if (path.endsWith("/controls-fixture")) return route.fulfill({ json: { session } });
    if (path.endsWith("/model-catalog")) {
      return route.fulfill({
        json: {
          source: "CLI",
          observedAt: new Date().toISOString(),
          choices: [{ value: "provider/new", label: "New model" }],
        },
      });
    }
    if (path.endsWith("/controls")) {
      if (request.method() === "PUT") {
        const input = request.postDataJSON() as {
          kind: "model" | "effort" | "mode";
          value: string;
          expectedRevision?: number;
        };
        if (input.kind === "mode") {
          expect(input.expectedRevision).toBe(controls.mode.revision);
          modeAttempts += 1;
          if (modeAttempts === 1) {
            await modeRequest;
            return route.fulfill({
              status: 502,
              json: { error: { code: "runtime_error", message: "Could not apply the mode." } },
            });
          }
          controls.mode.revision += 1;
        }
        if (input.kind === "effort") effortWrites.push(input.value);
        if (input.kind === "model") await modelRequest;
        if (
          input.kind === "model" &&
          input.value === "provider/deep" &&
          !controls.effort.choices.some(({ value }) => value === "default")
        ) {
          controls.effort.choices.push({ value: "default", label: "Default" });
        }
        controls[input.kind].current = input.value;
      }
      return route.fulfill({ json: controls });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/sessions/controls-fixture");
  await page.getByRole("button", { name: /Fast model.*Inherited/i }).click();
  const settings = page.getByRole("dialog", { name: "Model and effort" });
  await expect(settings.getByLabel("Find a model")).toHaveCount(0);
  const effort = settings.getByRole("slider", { name: "Reasoning effort" });
  await expect(effort).toHaveAttribute("aria-valuetext", "Inherited");
  await expect(settings.locator(".liquid-thumb")).toHaveCount(0);
  expect(effortWrites).toEqual([]);
  for (const width of [320, 360, 412]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 915 });
    await expect
      .poll(() => settings.evaluate((node) => node.scrollWidth - node.clientWidth))
      .toBe(0);
    await expect
      .poll(() =>
        page
          .locator(".session-tools-bar .compact-choice > span:first-child")
          .evaluateAll(
            (labels) =>
              labels.length === 2 &&
              labels.every((label) => label.scrollWidth <= label.clientWidth),
          ),
      )
      .toBe(true);
  }
  await settings.getByRole("button", { name: "Fast variant" }).click();
  await expect(effort).toHaveAttribute("aria-valuetext", "Fast variant");
  await effort.press("Home");
  await expect(effort).toHaveAttribute("aria-valuetext", "Low");
  expect(effortWrites.splice(0)).toEqual(["fast", "low"]);
  await page.screenshot({
    path: testInfo.outputPath("adaptive-liquid-412.png"),
    animations: "disabled",
  });
  await expect(settings.locator(".liquid-thumb")).toHaveCSS("transition-duration", "0.28s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(settings.locator(".liquid-thumb")).toHaveCSS("transition-duration", "0s");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const rail = await settings.locator(".liquid-rail").boundingBox();
  if (!rail) throw new Error("Reasoning track is missing");
  const y = rail.y + rail.height / 2;
  await page.mouse.move(rail.x, y);
  await page.mouse.down();
  await page.mouse.move(rail.x + rail.width, y, { steps: 8 });
  await expect(settings.locator(".effort-caption strong")).toHaveText("High");
  expect(effortWrites).toEqual([]);
  await effort.dispatchEvent("pointercancel");
  await page.mouse.up();
  await expect(effort).toHaveAttribute("aria-valuetext", "Low");
  expect(effortWrites).toEqual([]);
  await page.mouse.move(rail.x, y);
  await page.mouse.down();
  await page.mouse.move(rail.x + rail.width, y, { steps: 8 });
  await page.mouse.up();
  await expect(effort).toHaveAttribute("aria-valuetext", "High");
  expect(effortWrites).toEqual(["high"]);
  await effort.focus();
  await page.keyboard.press("Home");
  await expect(effort).toHaveAttribute("aria-valuetext", "Low");
  await expect(effort).toBeFocused();
  await page.keyboard.press("End");
  await expect(effort).toHaveAttribute("aria-valuetext", "High");
  expect(effortWrites).toEqual(["high", "low", "high"]);
  const touch = await page.context().newCDPSession(page);
  try {
    const point = (x: number) => [{ x, y }];
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: point(rail.x + rail.width),
    });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(rail.x) });
    await expect(settings.locator(".effort-caption strong")).toHaveText("Low");
    expect(effortWrites).toEqual(["high", "low", "high"]);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(effort).toHaveAttribute("aria-valuetext", "Low");
    expect(effortWrites).toEqual(["high", "low", "high", "low"]);
  } finally {
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await touch.detach();
  }
  await effort.press("End");
  await expect(effort).toHaveAttribute("aria-valuetext", "High");
  await settings.getByRole("button", { name: /Fast model/ }).click();
  const catalog = page.getByRole("dialog", { name: "Choose model" });
  await expect(catalog.getByText(/New model available in the CLI/)).toBeVisible();
  await expect(catalog.getByRole("button", { name: "New model" })).toHaveCount(0);
  controls.model.choices.push({ value: "provider/new", label: "New model" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await catalog.getByLabel("Find a model").fill("provider/new");
  await expect(catalog.getByRole("button", { name: "New model" })).toBeVisible();
  await expect(catalog.getByText(/New model available in the CLI/)).toHaveCount(0);
  await catalog.getByLabel("Find a model").fill("");
  await catalog.getByRole("button", { name: /^Show more models/ }).click();
  await expect(catalog.getByRole("button", { name: "Deep model", exact: true })).toBeAttached();
  await catalog.getByLabel("Find a model").fill("provider/deep");
  await page.screenshot({
    path: testInfo.outputPath("model-catalog-412.png"),
    animations: "disabled",
  });
  await catalog.getByRole("button", { name: /Deep model/ }).click();
  await expect(catalog.getByRole("status")).toContainText("Applying session setting");
  await catalog.getByRole("button", { name: "Close session controls" }).click();
  await page.getByRole("button", { name: "Commands", exact: true }).click();
  const commands = page.getByRole("dialog", { name: "Slash commands" });
  await commands.getByLabel("Find a command").fill("compact");
  releaseModel?.();
  await expect(page.getByRole("button", { name: /Deep model.*High/i })).toBeVisible();
  await expect(commands.getByLabel("Find a command")).toHaveValue("compact");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Deep model.*High/i }).click();
  await expect(settings.getByRole("button", { name: /Deep model/ })).toBeVisible();
  await expect(effort).toHaveAttribute("aria-valuetext", "High");
  await settings.getByRole("button", { name: "Default", exact: true }).click();
  await expect(effort).toHaveCount(1);
  await expect(settings.locator(".liquid-control")).toHaveAttribute("data-neutral", "true");
  await expect(settings.getByRole("button", { name: "Default", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await effort.focus();
  await effort.press("ArrowRight");
  await expect(effort).toHaveAttribute("aria-valuetext", "High");
  await page.screenshot({
    path: testInfo.outputPath("session-controls-412.png"),
    animations: "disabled",
  });
  await page.emulateMedia({ forcedColors: "active" });
  await expect(settings.locator(".liquid-thumb")).toHaveCSS("forced-color-adjust", "none");
  await expect(settings.locator(".liquid-thumb")).toHaveCSS("border-top-width", "2px");
  await page.emulateMedia({ forcedColors: "none" });
  await page.setViewportSize({ width: 412, height: 260 });
  const overlay = await settings.boundingBox();
  const composerBox = await page.locator("form.composer").boundingBox();
  expect(overlay).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect((overlay?.y ?? 0) + (overlay?.height ?? 0)).toBeLessThanOrEqual(composerBox?.y ?? 0);
  await page.setViewportSize({ width: 412, height: 915 });
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(page.getByRole("button", { name: /Deep model.*High/i })).toBeVisible();

  await page.getByRole("button", { name: /^Agent mode:/ }).click();
  const modePanel = page.getByRole("dialog", { name: "Agent mode" });
  const plan = modePanel.getByRole("button", { name: "Plan" });
  await plan.click();
  await expect(modePanel.getByRole("status")).toContainText("Waiting for the runtime");
  await expect(plan).toHaveAttribute("aria-pressed", "false");
  await expect(modePanel.getByText("Effective mode")).toContainText("Build");
  rejectMode?.();
  await expect(modePanel.getByRole("alert")).toContainText("Could not apply the mode");
  await expect(modePanel.getByText("Effective mode")).toContainText("Build");
  await plan.click();
  await expect(modePanel.getByText("Effective mode")).toContainText("Plan");
  await expect(plan).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  const composer = page.getByLabel("Message the agent");
  await composer.fill("/co");
  await page.getByRole("button", { name: /\/compact/ }).click();
  await expect(composer).toHaveValue("/compact");
  await expect(composer).toBeFocused();

  await page.getByRole("button", { name: /Deep model.*High/i }).click();
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Favorite current model" }).click();
  await settings.getByLabel("Model preference").selectOption("pin");
  await expect(settings.getByText(/Pinned for manual sends/)).toContainText("provider/deep");
  controls.model.current = "provider/fast";
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(settings.getByRole("button", { name: "Apply saved model" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/Pinned model unavailable/)).toBeVisible();
  await expect(composer).toHaveValue("/compact");
  await page.getByRole("button", { name: /Fast model.*High/i }).click();
  await settings.getByRole("button", { name: "Apply saved model" }).click();
  await expect(settings.getByRole("button", { name: /Deep model/ })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Favorite current model" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.evaluate((fixture) => {
    const events = [
      { eventType: "turn.started", payload: { turnId: "active" } },
      {
        eventType: "permission.requested",
        payload: {
          turnId: "active",
          permissionId: "choice-1",
          title: "Review an action",
          options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
        },
      },
    ];
    for (const [index, entry] of events.entries()) {
      const sequence = index + 1;
      const data = {
        ...entry,
        eventId: `event-${sequence}`,
        sequence,
        sessionId: fixture.id,
        machineId: fixture.machineId,
        timestamp: fixture.updatedAt,
      };
      window.dispatchEvent(
        new CustomEvent("fieldwork-test-frame", {
          detail: `id: ${sequence}\ndata: ${JSON.stringify(data)}\n\n`,
        }),
      );
    }
  }, session);
  await expect(settings).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Review an action" })).toBeVisible();
});
