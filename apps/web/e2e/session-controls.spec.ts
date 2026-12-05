import { expect, test } from "@playwright/test";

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
  const modeRequest = new Promise<void>((resolve) => {
    rejectMode = resolve;
  });
  const controls = {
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
        { value: "provider/deep", label: "Deep model" },
      ],
    },
    effort: {
      current: "low",
      choices: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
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
        controls[input.kind].current = input.value;
      }
      return route.fulfill({ json: controls });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/sessions/controls-fixture");
  await page.getByRole("button", { name: /Fast model.*Low/i }).click();
  const settings = page.getByRole("dialog", { name: "Model and effort" });
  await settings.getByLabel("Find a model").fill("deep");
  await settings.getByRole("button", { name: /Deep model/ }).click();
  await expect(settings.getByText("Selected for next prompt")).toContainText("Deep model");
  await settings.getByLabel("Reasoning effort").selectOption("high");
  await expect(settings.getByLabel("Reasoning effort")).toHaveValue("high");
  await page.screenshot({ path: testInfo.outputPath("session-controls-412.png") });
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(page.getByRole("button", { name: /Deep model.*High/i })).toBeVisible();

  await page.getByRole("button", { name: "Mode", exact: true }).click();
  const modePanel = page.getByRole("dialog", { name: "Execution mode" });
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
