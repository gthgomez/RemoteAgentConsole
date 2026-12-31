import { expect, test } from "@playwright/test";
import type { CreateSessionRequest, Session } from "@remote-agent-console/contracts";

const projects = [
  { id: "first", displayName: "First project" },
  { id: "target", displayName: "Target project" },
];
const date = "2026-12-06T12:00:00.000Z";
const runtimes = [
  { id: "codex", displayName: "Codex" },
  { id: "command-code", displayName: "Command Code" },
  { id: "opencode", displayName: "OpenCode" },
].map((runtime) => ({
  ...runtime,
  installed: true,
  capabilities: {
    sessions: { create: true, list: true, resume: true },
    interaction: { cancel: true, permissions: true, questions: true },
    models: { selectable: false, effort: false },
    modes: false,
    plans: false,
    commands: false,
    images: false,
    files: false,
  },
}));

function session(id: string, status: Session["status"], title: string): Session {
  return {
    id,
    status,
    title,
    runtimeId: "codex",
    machineId: "Laptop fixture",
    projectId: "target",
    createdAt: date,
    updatedAt: date,
    activeTurnId: status === "running" ? "turn" : null,
  };
}

test("checks host load on demand and compares versions on a small screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let samples = 0;
  let offline = false;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (offline && path.endsWith("/projects")) return route.fulfill({ status: 503 });
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions"))
      return route.fulfill({
        json: {
          sessions: [],
          capacity: {
            connected: 0,
            reserved: 0,
            running: 0,
            idle: 0,
            limit: 4,
            ceiling: 4,
            reason: "ceiling",
            releasable: [],
          },
        },
      });
    if (path.endsWith("/host-snapshot")) {
      samples++;
      return route.fulfill({
        json: {
          hostStartedAt: samples === 1 ? "2026-12-05T00:00:00.000Z" : date,
          observedAt: date,
          cpuPercent: null,
          totalMiB: 16384,
          freeMiB: 2048,
          diskFreeMiB: null,
          adapters: [
            { connected: 0, runtime: { ...runtimes[0], version: samples === 1 ? "2.0" : "1.0" } },
          ],
        },
      });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  const health = page.getByText("Host and harness health");
  await expect(health).toBeVisible();
  expect(samples).toBe(0);
  await health.click();
  await expect(page.getByText(/CPU unknown/)).toContainText("2.0 GiB");
  offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const refresh = page.getByRole("button", { name: "Refresh workload" });
  await expect(refresh).toBeDisabled();
  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(refresh).toBeEnabled();
  await page.getByRole("button", { name: "Refresh workload" }).click();
  await expect(page.getByText(/version 2.0 → 1.0/)).toBeVisible();
  await page.getByText(/Codex · 1.0 · 0 connected/).click();
  await expect(page.getByText(/Adapter features ·/)).toBeVisible();
  expect(samples).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("slot release skips local drafts and targets the exact idle revision", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => localStorage.setItem("rac-draft:old", "unsent"));
  const requests: unknown[] = [];
  let starting = 1;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions"))
      return route.fulfill({
        json: {
          sessions: [
            session("old", "idle", "Protected"),
            session("next", "idle", "Second"),
            session("last", "idle", "Third"),
          ],
          capacity: {
            connected: requests.length ? 2 : 3,
            reserved: starting,
            running: 0,
            idle: requests.length ? 2 : 3,
            limit: 4,
            ceiling: 4,
            reason: "pressure",
            releasable: requests.length
              ? [{ sessionId: "last", revision: "three" }]
              : [
                  { sessionId: "old", revision: "one" },
                  { sessionId: "next", revision: "two" },
                  { sessionId: "last", revision: "three" },
                ],
          },
        },
      });
    if (path.endsWith("/release-idle")) {
      requests.push([path, route.request().postDataJSON()]);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.getByText(/1 of 4 local slots.*3 idle/)).toBeVisible();
  starting = 0;
  await page.getByText(/0 of 4 local slots.*3 idle/).click({ timeout: 6500 });
  await page.getByRole("button", { name: /Disconnect oldest idle.*Second/ }).click();
  const slots = page.getByText(/0 of 4 local slots.*2 idle/);
  await expect(slots).toBeVisible();
  await expect(page.getByRole("button", { name: /Disconnect oldest idle/ })).toHaveCount(0);
  await slots.click();
  await slots.click();
  await expect(page.getByRole("button", { name: /Disconnect oldest idle.*Third/ })).toBeVisible();
  expect(requests).toEqual([["/api/v1/sessions/next/release-idle", { revision: "two" }]]);
  expect(await page.evaluate(() => localStorage.getItem("rac-draft:old"))).toBe("unsent");
});

test("opens a shortcut and lets the user edit on-device dictation without dispatch", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const writes: string[] = [];
  await page.addInitScript(() => {
    let attempts = 0;
    class Speech {
      get processLocally() {
        return true;
      }
      set processLocally(value: boolean) {
        if (!value) throw new Error();
      }
      onresult = (_event: unknown) => {};
      onerror = (_event: unknown) => {};
      onend = () => {};
      abort() {
        document.documentElement.dataset.aborted = "yes";
        this.onresult({ results: [[{ transcript: "Late result" }]] });
      }
      start() {
        if (attempts >= 2) return;
        if (!attempts++) this.onerror({ error: "not-allowed" });
        else this.onresult({ results: [[{ transcript: "Review changes" }]] });
        this.onend();
      }
    }
    Object.defineProperty(window, "SpeechRecognition", { value: Speech, configurable: true });
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") writes.push(path);
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [] } });
    if (path.endsWith("/missions")) return route.fulfill({ json: { missions: [] } });
    return route.fulfill({ status: 404 });
  });
  await page.goto("/#new");
  const dialog = page.getByRole("dialog", { name: "New session" });
  const task = dialog.getByPlaceholder("Describe what you want the agent to do");
  await task.fill("Keep this");
  const dictate = dialog.getByRole("button", { name: "Dictate on device" });
  await dictate.click();
  await expect(dialog.getByText(/Microphone permission denied/)).toBeVisible();
  await dictate.click();
  const preview = dialog.getByLabel("Dictation preview");
  await expect(preview).toHaveValue("Review changes");
  await preview.fill("Review tests");
  await expect(task).toHaveValue("Keep this");
  await dialog.getByRole("button", { name: "Insert in task" }).click();
  await expect(task).toHaveValue("Keep this\nReview tests");
  await dialog.getByText("Queue or schedule").click();
  await dialog.getByText("Save as tab template").click();
  await task.fill("Another");
  await dialog.getByText("Save as tab template").click();
  await task.clear();
  await dialog.getByText(/Project templates in this tab/).click();
  await dialog.getByText("Use template 1").click();
  await expect(task).toHaveValue("Keep this\nReview tests");
  await dictate.click();
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-aborted", "yes");
  await page.getByRole("button", { name: "Target project" }).click();
  await expect(task).toHaveValue("");
  await expect(preview).toHaveCount(0);
  await task.fill("Other project draft");
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await page.getByRole("button", { name: "First project" }).click();
  await expect(task).toHaveValue("Keep this\nReview tests");
  await task.clear();
  await expect(task).toHaveValue("");
  await task.fill("Edited template");
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await page.getByRole("button", { name: "Target project" }).click();
  await expect(task).toHaveValue("Other project draft");
  expect(writes.filter((path) => path.endsWith("/missions") || path.endsWith("/sessions"))).toEqual(
    [],
  );
});

test("reviews an explicit handoff and protects an uncertain receipt", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const sent: string[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions"))
      return route.fulfill({
        json: {
          sessions: [
            {
              ...session("a", "idle", "Private session title"),
              runtimeId: "opencode",
              projectId: "first",
            },
            { ...session("b", "idle", "Other project"), runtimeId: "opencode" },
          ],
        },
      });
    if (path.endsWith("/missions")) {
      if (route.request().method() === "POST") {
        sent.push(route.request().postData() ?? "");
        return route.abort();
      }
      return route.fulfill({ json: { missions: [] } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/#new");
  const dialog = page.getByRole("dialog", { name: "New session" });
  await dialog.getByPlaceholder("Describe what you want the agent to do").fill("Review");
  await dialog.getByText("Queue or schedule").click();
  await dialog.getByText("Continue from another harness").click();
  const source = dialog.getByLabel("Source in this project");
  await expect(source.locator("option")).toHaveCount(2);
  await source.selectOption("a");
  const add = dialog.getByRole("button", { name: "Add to mission queue" });
  await dialog.getByLabel("Decisions").fill("password=example");
  await expect(add).toBeDisabled();
  await dialog.getByLabel("Decisions").fill("Preserve drafts");
  await dialog.getByText(/I reviewed the destination/).click();
  await dialog.getByLabel("Remaining checks").fill("Run tests");
  await expect(add).toBeDisabled();
  await dialog.getByText(/I reviewed the destination/).click();
  await add.click();
  await expect(dialog.getByText(/Previous queue receipt uncertain/)).toBeVisible();
  await expect(add).toBeDisabled();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Preserve drafts");
  expect(sent[0]).not.toContain("Private session title");
  expect(sent[0]).not.toContain("password");
});

test("queue a local mission from a full phone dashboard and inspect its receipt", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const missions: unknown[] = [];
  let direct = 0;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects: [projects[0]] } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions")) {
      if (route.request().method() === "POST") direct++;
      return route.fulfill({
        json: {
          sessions: [],
          capacity: {
            connected: 4,
            reserved: 0,
            running: 4,
            idle: 0,
            limit: 4,
            ceiling: 4,
            reason: "ceiling",
            releasable: [],
          },
        },
      });
    }
    if (path.endsWith("/missions")) {
      if (route.request().method() === "POST") {
        const receipt = {
          input: route.request().postDataJSON(),
          revision: 1,
          status: "queued",
          createdAt: date,
          updatedAt: date,
          reason: "Waiting for local capacity.",
        };
        missions.push(receipt);
        return route.fulfill({ status: 201, json: receipt });
      }
      return route.fulfill({ json: { missions } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await dialog.getByPlaceholder("Describe what you want the agent to do").fill("Review tests");
  await dialog.getByText("Queue or schedule").click();
  await expect(dialog.getByRole("button", { name: "Start Codex" })).toBeDisabled();
  await page.evaluate(() =>
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true }),
  );
  await dialog.getByRole("button", { name: "Add to mission queue" }).click();
  await expect(dialog.getByText(/Cannot create a request ID/)).toBeVisible();
  expect(missions).toHaveLength(0);
  await page.evaluate(() => Reflect.deleteProperty(crypto, "randomUUID"));
  await dialog.getByRole("button", { name: "Add to mission queue" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByText("Missions and queue").click();
  await expect(page.getByText("Waiting for local capacity.")).toBeVisible();
  expect(missions).toMatchObject([
    {
      input: {
        objective: "Review tests",
        projectId: "first",
        runtimeId: "codex",
        codexExecution: { sandbox: "read-only" },
      },
    },
  ]);
  expect(direct).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a resolved notification stays in the inbox and denied push leaves review available", async ({
  page,
}) => {
  const id = "3a2a5615-c487-4429-b519-059793f0ddd1";
  const item = {
    id,
    sessionId: "earlier",
    turnId: "t",
    permissionId: "p",
    at: Date.now(),
    kind: "permission.requested",
    state: "resolved",
    delivery: "accepted",
    opened: Date.now(),
    displayed: null,
  };
  const actions: string[] = [];
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "requestPermission", { value: async () => "denied" });
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions"))
      return route.fulfill({ json: { sessions: [session("earlier", "idle", "Prior work")] } });
    if (path.endsWith("/inbox")) {
      if (route.request().method() === "POST") {
        actions.push(route.request().postDataJSON().action);
        return route.fulfill({ json: { item } });
      }
      return route.fulfill({
        json: {
          items: [item],
          contact: Date.now(),
          enabled: false,
          preferences: { finished: false, quiet: null, mutedProjects: [], mutedSessions: [] },
        },
      });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(`/#notice=${id}`);
  await expect(page.getByText(/no longer pending/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Approval · resolved/ })).toBeVisible();
  await page.getByRole("button", { name: /Enable push/ }).click();
  await expect(page.getByText(/inbox works without push/)).toBeVisible();
  expect(actions.every((action) => action === "opened")).toBe(true);
  expect(actions.length).toBeGreaterThan(0);
  expect(new URL(page.url()).pathname).toBe("/");
});

test("three working sessions and one decision produce a badge of one", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "setAppBadge", {
      value: async (count: number) => {
        document.documentElement.dataset.decisions = String(count);
      },
    });
  });
  const sessions = [
    ...[1, 2, 3].map((n) => session(String(n), "running", `Work ${n}`)),
    {
      ...session("decision", "waiting_permission", "Review request"),
      activeTurnId: "pending",
      activity: {
        approvals: 1,
        latest: { kind: "permission.requested", sequence: 4, timestamp: date },
      },
    },
  ];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions } });
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-decisions", "1");
  const filters = page.getByRole("group", { name: "Session activity" });
  await filters.getByRole("button", { name: "Needs you 1" }).click();
  await expect(page.getByText("Review request")).toBeVisible();
  await expect(page.getByText("Work 1")).toHaveCount(0);
  await filters.getByRole("button", { name: "Working 3" }).click();
  await expect(page.getByText("Review request")).toHaveCount(0);
  await expect(page.getByText("Work 1")).toBeVisible();
  await filters.getByRole("button", { name: "Unread 1" }).click();
  await expect(page.getByText("Review request")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("Codex launches with Auto and a lost response reuses the same request and selection", async ({
  page,
}) => {
  const requests: CreateSessionRequest[] = [];
  const result = {
    ...session("created", "idle", "Selected project session"),
    nativeSessionId: "native-created",
  };
  await page.setViewportSize({ width: 320, height: 510 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    localStorage.setItem("rac-preferred-project", "removed-project");
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) =>
      typeof input === "string" && input.endsWith("/created/events")
        ? Promise.resolve(
            new Response(new ReadableStream(), {
              headers: { "content-type": "text/event-stream" },
            }),
          )
        : fetch(input, init);
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions") && route.request().method() === "POST") {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.abort("connectionreset");
      return route.fulfill({ status: 201, json: { session: result } });
    }
    if (path.endsWith("/sessions"))
      return route.fulfill({ json: { sessions: requests.length > 1 ? [result] : [] } });
    if (path.endsWith("/controls")) {
      return route.fulfill({
        json: {
          commands: [],
          mode: {
            current: "workspace",
            choices: [
              { value: "workspace", label: "Workspace with approvals" },
              { value: "read-only", label: "Read-only" },
            ],
            revision: 0,
          },
          codexExecution: {
            sandbox: "workspace-write",
            approvalPolicy: "on-request",
            approvalReviewer: "user",
          },
        },
      });
    }
    return route.fulfill({ json: { session: result } });
  });
  await page.goto("/");
  const launch = page.getByRole("button", { name: "New session" });
  await launch.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "New session" });
  const start = dialog.getByRole("button", { name: "Start Codex" });
  await expect(start).toBeDisabled();
  await expect(dialog.getByRole("status")).toContainText("previous project is no longer available");
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await expect(dialog.getByRole("searchbox", { name: "Find a project" })).toBeFocused();
  await page.goBack();
  await expect(dialog.getByRole("button", { name: /^Project/ })).toBeFocused();
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await dialog.getByRole("searchbox", { name: "Find a project" }).fill("target");
  await dialog.getByRole("button", { name: "Target project" }).click();
  await expect(dialog.getByRole("button", { name: /^Project/ })).toBeFocused();
  await expect(dialog.getByRole("region", { name: "Launch permissions" })).toHaveCount(0);
  await expect(start).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await dialog
    .getByRole("textbox", { name: "Task" })
    .fill("Preserve this task through host rollback.");
  await start.click();
  await expect(dialog.getByRole("alert")).toContainText("Retry the same selection");
  await expect(dialog.getByRole("button", { name: /Project Target project/ })).toBeVisible();
  await start.click();
  await expect(page).toHaveURL(/\/sessions\/created$/);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    projectId: "target",
    runtimeId: "codex",
  });
  expect(requests[0]).not.toHaveProperty("codexExecution");
  expect(requests[0]).not.toHaveProperty("initialPrompt");
  expect(requests[1]).toEqual(requests[0]);
  await expect(page.getByRole("textbox", { name: "Message the agent" })).toHaveValue(
    "Preserve this task through host rollback.",
  );
  await page.getByRole("button", { name: "Permissions: Auto", exact: true }).click();
  const permissions = page.getByRole("dialog", { name: "Permissions", exact: true });
  await expect(permissions.getByRole("button", { name: "Auto", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(permissions.getByRole("button", { name: "Read-only" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.goBack();
  await launch.click();
  await expect(dialog.getByRole("button", { name: /Project Target project/ })).toBeVisible();
  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect(launch).toBeFocused();
});

test("a pending launch can be dismissed and its receipt survives reload", async ({ page }) => {
  const requests: CreateSessionRequest[] = [];
  const launched = session("one-launch", "idle", "Only one launch");
  let finish = () => {};
  const delayed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/sessions") && route.request().method() === "POST") {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) {
        await delayed;
        return route.abort("connectionreset");
      }
      return route.fulfill({ status: 201, json: { session: launched } });
    }
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [] } });
    if (path.endsWith("/controls")) return route.fulfill({ json: { commands: [] } });
    if (path.endsWith("/events"))
      return route.fulfill({ contentType: "text/event-stream", body: "" });
    return route.fulfill({ json: { session: launched } });
  });
  await page.goto("/");
  const newSession = page.getByRole("button", { name: "New session", exact: true });
  const launcher = page.getByRole("dialog", { name: "New session" });
  const start = launcher.getByRole("button", { name: "Start Codex" });
  try {
    await newSession.click();
    await start.click();
    await expect.poll(() => requests.length).toBe(1);
    await page.goBack();
    await expect(launcher).toBeHidden();
    await expect(page.getByText("Opening session…", { exact: true })).toBeVisible();
  } finally {
    finish();
  }
  await expect(page.getByText(/Retry the same selection/)).toBeVisible();
  await page.reload();
  await newSession.click();
  await start.click();
  await expect(page).toHaveURL(/\/sessions\/one-launch$/);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
});

test("groups attention once and resumes a specific native conversation without creating a new one", async ({
  page,
}) => {
  const requests: CreateSessionRequest[] = [];
  const retained = {
    ...session("known", "disconnected", "Retained conversation"),
    nativeSessionId: "known-native",
  };
  const active = session("active", "running", "Active conversation");
  const attention = session("attention", "waiting_input", "Follow-up needed");
  const result = { ...retained, status: "idle" as const };
  await page.addInitScript(() => {
    localStorage.setItem("rac-preferred-project", "target");
    localStorage.setItem(
      "rac-organized-sessions-v1",
      JSON.stringify({ attention: { pinned: true, archived: true } }),
    );
  });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/native-sessions"))
      return route.fulfill({
        json: {
          sessions: [
            { id: "known-native", title: "Duplicate native label", updatedAt: date },
            { id: "different-native", title: "Different native conversation", updatedAt: date },
          ],
        },
      });
    if (path.endsWith("/sessions") && route.request().method() === "POST") {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { session: result } });
    }
    if (path.endsWith("/sessions"))
      return route.fulfill({ json: { sessions: [active, attention, retained] } });
    if (path.endsWith("/controls")) return route.fulfill({ json: { commands: [] } });
    if (path.endsWith("/events"))
      return route.fulfill({ contentType: "text/event-stream", body: "" });
    return route.fulfill({ json: { session: result } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Needs attention" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Follow-up needed/ })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Pinned", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Search sessions" }).click();
  await page.getByRole("searchbox", { name: "Find a session" }).fill("retained");
  await page.getByRole("button", { name: "Filter sessions" }).click();
  await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("opencode");
  await expect(page.getByRole("button", { name: /Retained conversation/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("button", { name: /Retained conversation/ })).toBeVisible();
  await page.getByRole("button", { name: "Resume session" }).click();
  const dialog = page.getByRole("dialog", { name: "Resume session" });
  const resume = dialog.getByRole("button", { name: "Resume session", exact: true });
  await expect(resume).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: /Different native conversation/ })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /Duplicate native label/ })).toHaveCount(0);
  await dialog.getByRole("searchbox", { name: "Find a conversation" }).fill("retained");
  await dialog.getByRole("radio", { name: /Retained conversation/ }).check();
  await resume.click();
  await expect(page).toHaveURL(/\/sessions\/known$/);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    projectId: "target",
    runtimeId: "codex",
    nativeSessionId: "known-native",
    resumeFieldworkId: "known",
  });
});

test("keeps busy Codex chats visible and handles ownership changes during resume", async ({
  page,
}) => {
  let busy = true;
  const requestIds: string[] = [];
  const resumed = session("reopened", "idle", "Recently opened chat");
  const retained = {
    ...session("retained-busy", "disconnected", "Already open chat"),
    nativeSessionId: "busy",
  };
  let releaseRefresh = () => {};
  const delayedRefresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.addInitScript(() => localStorage.setItem("rac-preferred-project", "target"));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/projects")) return route.fulfill({ json: { projects } });
    if (path.endsWith("/runtimes")) return route.fulfill({ json: { runtimes } });
    if (path.endsWith("/native-sessions")) {
      expect(request.headers()["x-rac-native-resume-availability"]).toBe("1");
      if (!busy) await delayedRefresh;
      return route.fulfill({
        json: {
          sessions: [
            {
              id: "busy",
              title: "Already open chat",
              updatedAt: date,
              ...(busy && { unavailableReason: "active_writer" }),
            },
            { id: "race", title: "Recently opened chat", updatedAt: date },
          ],
        },
      });
    }
    if (path.endsWith("/sessions") && request.method() === "POST") {
      requestIds.push(request.postDataJSON().requestId);
      return busy
        ? route.fulfill({
            status: 409,
            json: { error: { code: "native_session_busy", message: "Open in another Codex app." } },
          })
        : route.fulfill({ status: 201, json: { session: resumed } });
    }
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [retained] } });
    if (path.endsWith("/events"))
      return route.fulfill({ contentType: "text/event-stream", body: "" });
    return route.fulfill({ json: { session: resumed } });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Resume session" }).click();
  const dialog = page.getByRole("dialog", { name: "Resume session" });
  const alreadyOpen = dialog.getByRole("radio", { name: /Already open chat/ });
  const openedAfterListing = dialog.getByRole("radio", { name: /Recently opened chat/ });
  const resume = dialog.getByRole("button", { name: "Resume session", exact: true });
  const reason = dialog
    .getByRole("group", { name: "Conversations" })
    .getByText("Open in another Codex app.", { exact: false });
  await expect(alreadyOpen).toBeDisabled();
  await expect(reason).toHaveCount(1);
  await expect(resume).toBeDisabled();
  expect(requestIds).toHaveLength(0);
  await openedAfterListing.check();
  await resume.click();
  await expect(openedAfterListing).toBeDisabled();
  await expect(reason).toHaveCount(2);
  await expect(dialog.getByRole("status")).toHaveText("Open in another Codex app.");
  await expect(resume).toBeDisabled();
  expect(requestIds).toHaveLength(1);

  busy = false;
  await dialog.getByRole("button", { name: "Refresh list" }).click();
  try {
    await expect(alreadyOpen).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Refresh list" })).toBeDisabled();
  } finally {
    releaseRefresh();
  }
  await expect(alreadyOpen).toBeEnabled();
  await openedAfterListing.check();
  await resume.click();
  await expect(page).toHaveURL(/\/sessions\/reopened$/);
  expect(requestIds).toHaveLength(2);
  expect(requestIds[1]).not.toBe(requestIds[0]);
});
