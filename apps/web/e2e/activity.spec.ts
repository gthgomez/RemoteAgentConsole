import { expect, type Page, test } from "@playwright/test";
import type { EventEnvelope } from "@remote-agent-console/contracts";

type Frame = EventEnvelope extends infer Event
  ? Event extends EventEnvelope
    ? Pick<Event, "eventType" | "payload">
    : never
  : never;

async function fixture(page: Page, runtimeId = "codex") {
  await page.setViewportSize({ width: 412, height: 915 });
  const session = {
    id: "motion-fixture",
    machineId: "Windows",
    projectId: "workspace",
    runtimeId,
    status: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    activeTurnId: null,
    nativeSessionId: "fixture-native",
  };
  await page.addInitScript(({ id }) => {
    const nativeFetch = window.fetch.bind(window);
    let replayThrough = 0;
    let oldestSequence = 0;
    let subscriptions = 0;
    window.fetch = (input, options) => {
      if (input !== `/api/v1/sessions/${id}/events`) return nativeFetch(input, options);
      document.documentElement.dataset.fixtureSubscriptions = String(++subscriptions);
      if (oldestSequence) {
        const recovery = oldestSequence;
        oldestSequence = 0;
        return Promise.resolve(
          Response.json(
            {
              error: {
                code: "event_history_expired",
                message: "Cursor expired",
                oldestSequence: recovery,
              },
            },
            { status: 410 },
          ),
        );
      }
      const listenerScope = new AbortController();
      const stop = () => listenerScope.abort();
      options?.signal?.addEventListener("abort", stop, { once: true });
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              const receive = (event: Event) => {
                controller.enqueue(new TextEncoder().encode((event as CustomEvent<string>).detail));
              };
              window.addEventListener("fieldwork-motion-frame", receive, {
                signal: listenerScope.signal,
              });
              window.addEventListener(
                "fieldwork-motion-drop",
                (event) => {
                  const dropped = (event as CustomEvent<{ through: number; oldest: number }>)
                    .detail;
                  replayThrough = dropped.through;
                  oldestSequence = dropped.oldest;
                  stop();
                  controller.error(new TypeError("Network is unavailable"));
                },
                { signal: listenerScope.signal, once: true },
              );
            },
            cancel: stop,
          }),
          {
            headers: {
              "content-type": "text/event-stream",
              "x-rac-replay-through": String(replayThrough),
            },
          },
        ),
      );
    };
  }, session);
  const capabilities = {
    sessions: { create: true, resume: true, list: true },
    interaction: { cancel: true, permissions: true, questions: false },
    models: { selectable: false, effort: false },
    modes: false,
    plans: false,
    commands: false,
    images: false,
    files: false,
  };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects"))
      return route.fulfill({ json: { projects: [{ id: "workspace", displayName: "Workspace" }] } });
    if (path.endsWith("/runtimes"))
      return route.fulfill({
        json: {
          runtimes: [
            {
              id: runtimeId,
              displayName: runtimeId,
              installed: true,
              capabilities,
              ...(runtimeId === "opencode" && { appearance: { workSpinner: "quadrant-orbit" } }),
            },
          ],
        },
      });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [session] } });
    if (path.endsWith(`/${session.id}`)) return route.fulfill({ json: { session } });
    if (path.endsWith("/controls")) return route.fulfill({ json: { commands: [] } });
    return route.fulfill({ json: { accepted: true, requestId: "fixture" } });
  });
  let sequence = 0;
  return {
    open: () => page.goto(`/sessions/${session.id}`),
    active: page.locator(".work-indicator"),
    async emit(...frames: Frame[]) {
      const data = frames.map((frame) => ({
        ...frame,
        sequence: ++sequence,
        eventId: `e${sequence}`,
        sessionId: session.id,
        machineId: session.machineId,
        timestamp: new Date().toISOString(),
      }));
      await page.evaluate((events) => {
        for (const event of events) {
          window.dispatchEvent(
            new CustomEvent("fieldwork-motion-frame", {
              detail: `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`,
            }),
          );
        }
      }, data);
    },
    async drop(retainedEvents: number, expiredEvents = 0) {
      sequence += expiredEvents;
      await page.evaluate(
        (detail) => {
          window.dispatchEvent(new CustomEvent("fieldwork-motion-drop", { detail }));
        },
        { through: sequence + retainedEvents, oldest: expiredEvents ? sequence + 1 : 0 },
      );
    },
  };
}

test("keeps interleaved output, overlapping tools, and late results in sequence", async ({
  page,
}) => {
  const { open, emit, active } = await fixture(page);
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(active).toHaveCount(0);
  await emit(
    { eventType: "turn.started", payload: { turnId: "first" } },
    { eventType: "message.user", payload: { turnId: "first", text: "Check the fixture" } },
  );
  await expect(active.locator(".work-label")).toHaveText("Waiting for output");
  await expect(active.locator(".liquid-cloud-emblem")).toHaveCSS(
    "animation-name",
    "harness-revolve",
  );
  await expect(active.locator(".liquid-cloud-terminal")).toHaveCSS("transform", "none");
  await expect(active.locator(".liquid-cloud-container")).toHaveCSS("transform", "none");
  await emit(
    {
      eventType: "message.delta",
      payload: { turnId: "first", messageId: "intro", text: "Looking" },
    },
    { eventType: "message.delta", payload: { turnId: "first", messageId: "intro", text: " now." } },
  );
  await expect(active.locator(".work-label")).toHaveText("Streaming response");
  await emit(
    {
      eventType: "tool.updated",
      payload: {
        turnId: "first",
        toolCallId: "a",
        title: "Read fixture",
        status: "running",
        details: { kind: "read" },
      },
    },
    {
      eventType: "tool.updated",
      payload: {
        turnId: "first",
        toolCallId: "b",
        title: "Run check",
        status: "running",
        details: { kind: "execute" },
      },
    },
  );
  await expect(active.locator(".work-label")).toHaveText("Running 2 tools");
  await emit(
    {
      eventType: "tool.updated",
      payload: {
        turnId: "first",
        toolCallId: "a",
        title: "a",
        status: "completed",
        details: { kind: "read", fileCount: 1 },
      },
    },
    {
      eventType: "message.delta",
      payload: { turnId: "first", messageId: "result", text: "The file is present." },
    },
  );
  await expect(active.locator(".work-label")).toHaveText("Running a tool");
  await emit({
    eventType: "tool.updated",
    payload: {
      turnId: "first",
      toolCallId: "b",
      title: "Run check",
      status: "failed",
      details: { kind: "execute", exitCode: 7, durationMs: 1_250 },
    },
  });
  await expect(active.locator(".work-label")).toHaveText("Streaming response");
  await expect(
    page.locator(".activity-flow").locator("article p, .tool-name, .work-label"),
  ).toHaveText([
    "Check the fixture",
    "Looking now.",
    "Read fixture",
    "Run check",
    "The file is present.",
    "Streaming response",
  ]);
  const result = page.locator("details.tool-row").filter({ hasText: "Run check" });
  await result.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(result.getByText("Exit code")).toBeVisible();
  await expect(result.getByText("7", { exact: true })).toBeVisible();
  await emit(
    { eventType: "turn.completed", payload: { turnId: "first" } },
    { eventType: "turn.started", payload: { turnId: "second" } },
    {
      eventType: "tool.updated",
      payload: {
        turnId: "first",
        toolCallId: "b",
        title: "Run check",
        status: "running",
        details: { kind: "execute" },
      },
    },
    { eventType: "turn.completed", payload: { turnId: "first" } },
  );
  await expect(active.locator(".work-label")).toHaveText("Waiting for output");
  await expect(result.locator(".tool-status")).toHaveText("failed");
  await expect(result.getByText("7", { exact: true })).toBeVisible();
  await expect(page.locator(".completion")).toHaveCount(1);
});

test("stays still during replay, approval, stop, a hidden tab, and reduced motion", async ({
  page,
}) => {
  const { open, emit, drop, active } = await fixture(page, "opencode");
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await emit({ eventType: "turn.started", payload: { turnId: "first" } });
  await expect(active.locator(".activity-glyph")).toHaveAttribute("data-spinner", "quadrant-orbit");
  await expect(active).toHaveAttribute("data-animate", "true");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(active).toHaveAttribute("data-animate", "false");
  await expect(active.locator(".glyph-block").first()).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(active).toHaveAttribute("data-animate", "true");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(active).toHaveAttribute("data-animate", "false");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(active).toHaveAttribute("data-animate", "true");

  const composer = page.getByLabel("Message the agent");
  await composer.fill("Save this draft");
  await page.setViewportSize({ width: 320, height: 510 });
  await expect(composer).toBeInViewport();
  await drop(2);
  await expect(page.getByText("Reconnecting", { exact: true })).toBeVisible();
  await expect(active).toHaveCount(0);
  const permission = page.getByRole("dialog", { name: "Allow the fixture action?" });
  await expect(page.locator("html")).toHaveAttribute("data-fixture-subscriptions", "2");
  await emit({
    eventType: "permission.requested",
    payload: {
      turnId: "first",
      permissionId: "permission",
      title: "Allow the fixture action?",
      options: [{ optionId: "deny", name: "Deny" }],
    },
  });
  await expect(permission).toHaveCount(0);
  await emit({ eventType: "message.delta", payload: { turnId: "first", text: "Ready." } });
  await expect(permission).toBeVisible();
  await expect(active.locator(".work-label")).toHaveText("Waiting for approval");
  await expect(active).not.toHaveAttribute("data-animate", "true");
  await permission.getByRole("button", { name: "Cancel this turn" }).click();
  await emit({ eventType: "session.status_changed", payload: { status: "stopping" } });
  await expect(active.locator(".work-label")).toHaveText("Stopping turn");
  await expect(active).not.toHaveAttribute("data-animate", "true");
  await emit({ eventType: "turn.failed", payload: { turnId: "first", message: "Turn cancelled" } });
  await expect(page.locator('[data-outcome="interrupted"] p')).toHaveText("Turn cancelled");
  await expect(active).toHaveCount(0);
  await expect(composer).toHaveValue("Save this draft");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
});

test("honors a saved unified activity style and the reduced motion control", async ({ page }) => {
  const { open, emit, active } = await fixture(page, "command-code");
  await page.addInitScript(() => {
    if (!localStorage.getItem("rac-appearance")) {
      localStorage.setItem(
        "rac-appearance",
        JSON.stringify({ mode: "custom", scheme: "light", motion: { mode: "unified" } }),
      );
    }
  });
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await emit({ eventType: "turn.started", payload: { turnId: "unified" } });
  await expect(active.locator(".activity-glyph")).toHaveAttribute("data-glyph", "dot");
  await expect(active.locator("time")).toBeVisible();
  await emit({
    eventType: "tool.updated",
    payload: {
      turnId: "unified",
      toolCallId: "run",
      title: "Check fixture",
      status: "running",
    },
  });
  await expect(active).not.toHaveAttribute("data-animate", "true");
  await expect(page.locator(".tool-mark")).toHaveAttribute("data-animate", "true");
  await emit({
    eventType: "tool.updated",
    payload: {
      turnId: "unified",
      toolCallId: "run",
      title: "Check fixture",
      status: "running",
      details: { kind: "execute" },
    },
  });
  await expect(page.locator("details .tool-mark")).toHaveAttribute("data-animate", "true");
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await expect(page.locator("[data-animate='true']")).toHaveCount(0);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("checkbox", { name: "Reduce motion" }).check();
  await page.getByLabel("Color scheme").selectOption("dark");
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await emit({ eventType: "turn.started", payload: { turnId: "reduced" } });
  await expect(active.locator(".activity-glyph")).toHaveAttribute("data-glyph", "cursor");
  await expect(active).not.toHaveAttribute("data-animate", "true");
  await expect(page.locator(".workspace")).toHaveAttribute("data-scheme", "dark");
});

test("settles active motion on a browser disconnect and preserves the submitted prompt", async ({
  page,
}) => {
  const { open, emit, active } = await fixture(page, "antigravity");
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await emit(
    { eventType: "turn.started", payload: { turnId: "offline-turn" } },
    { eventType: "message.user", payload: { turnId: "offline-turn", text: "Retain this task" } },
  );
  await expect(active.locator(".neural-sparkle")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(active).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  await expect(page.getByText("Retain this task")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByText("Retain this task")).toBeVisible();
});

test("reconciles the active turn when retained replay starts after a lost outcome", async ({
  page,
}) => {
  const { open, emit, drop, active } = await fixture(page);
  await open();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await emit(
    { eventType: "turn.started", payload: { turnId: "lost" } },
    {
      eventType: "permission.requested",
      payload: {
        turnId: "lost",
        permissionId: "stale",
        title: "Previously pending",
        options: [{ optionId: "deny", name: "Deny" }],
      },
    },
  );
  await expect(page.getByRole("dialog", { name: "Previously pending" })).toBeVisible();
  await drop(2, 10);
  await expect(page.getByRole("dialog", { name: "Previously pending" })).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-fixture-subscriptions", "3");
  await emit(
    { eventType: "message.delta", payload: { turnId: "other", text: "Retained output." } },
    { eventType: "turn.completed", payload: { turnId: "other" } },
  );
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByText("Some activity expired while reconnecting.")).toBeVisible();
  await expect(page.getByText("Retained output.", { exact: true })).toBeVisible();
  await expect(active).toHaveCount(0);
  await page.getByLabel("Message the agent").fill("Next task");
  await expect(page.getByRole("button", { name: "Send prompt" })).toBeEnabled();
});
