import { expect, test } from "@playwright/test";
import type {
  CloudCreate,
  CloudSession,
  EventEnvelope,
  Session,
} from "@remote-agent-console/contracts";

const repository = "owner/fieldwork-cloud";
const remoteId = "796e6757-08b3-4017-bb8a-7d9d4523af81";
const localId = "local-session";
const cloudId = "cloud-session";
const date = "2026-12-04T12:00:00Z";
const task = "Review the contribution guide.";
const branchSha = "a".repeat(40);
const makeSession = (id: string, projectId: string): Session => ({
  id,
  projectId,
  runtimeId: "command-code",
  machineId: "Windows fixture",
  status: "idle",
  activeTurnId: null,
  createdAt: date,
  updatedAt: date,
});

test("uses approved cloud execution and reconciles an ambiguous submission with the same request", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input !== "string" || !input.endsWith("/sessions/cloud-session/events"))
        return original(input, init);
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              const history = sessionStorage.getItem("cloud-fixture-events");
              const encoder = new TextEncoder();
              if (history) controller.enqueue(encoder.encode(history));
              window.addEventListener("cloud-fixture-frame", (event) => {
                controller.enqueue(encoder.encode((event as CustomEvent<string>).detail));
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    };
  });

  const local = { ...makeSession(localId, "workspace"), title: "Local work" };
  const hiddenCloud: CloudSession = { location: "cloud", repository, state: "draft", settings: {} };
  let cloud = { ...makeSession(cloudId, "approved"), cloud: hiddenCloud };
  const createRequests: CloudCreate[] = [];
  const starts: {
    requestId: string;
    initialPrompt: string;
    execution: CloudCreate;
    reconcileOnly?: boolean;
  }[] = [];
  let branchTip = branchSha;
  const promptRequests: { requestId: string; text: string }[] = [];
  let stopRequests = 0;
  let sequence = 0;
  let events = "";

  const emit = async (
    entry: Omit<EventEnvelope, "eventId" | "machineId" | "sequence" | "sessionId" | "timestamp">,
  ) => {
    sequence += 1;
    const data = {
      ...entry,
      eventId: `event-${sequence}`,
      sequence,
      machineId: cloud.machineId,
      sessionId: cloud.id,
      timestamp: cloud.updatedAt,
    };
    const frame = `id: ${sequence}\ndata: ${JSON.stringify(data)}\n\n`;
    events += frame;
    await page.evaluate(
      ({ frame, events }) => {
        sessionStorage.setItem("cloud-fixture-events", events);
        window.dispatchEvent(new CustomEvent("cloud-fixture-frame", { detail: frame }));
      },
      { frame, events },
    );
  };

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/projects") {
      return route.fulfill({
        json: {
          projects: [
            { id: "workspace", displayName: "Workspace" },
            { id: "approved", displayName: "Approved repo" },
          ],
        },
      });
    }
    if (path === "/api/v1/runtimes") {
      return route.fulfill({
        json: {
          runtimes: [
            {
              id: "command-code",
              displayName: "Command Code",
              installed: true,
              capabilities: {
                sessions: { create: true, list: true, resume: true },
                interaction: { cancel: true, permissions: true, questions: false },
                models: { selectable: true, effort: true },
                modes: false,
                plans: false,
                commands: true,
                images: false,
                files: false,
              },
            },
          ],
        },
      });
    }
    expect(request.headers()["x-rac-execution"]).toBe("1");
    expect(request.headers()["x-rac-cloud-details"]).toBe("1");
    if (path === "/api/v1/projects/workspace/cloud") {
      return route.fulfill({
        json: { available: false, reason: "This project has no approved cloud repository." },
      });
    }
    if (path === "/api/v1/projects/approved/cloud") {
      return route.fulfill({
        json: {
          available: true,
          repository,
          branch: "review",
          defaultBranch: "review",
          defaultBranchSource: "remote",
          localBranch: "review",
          branches: [
            { name: "review", sha: branchTip, isDefault: true, isLocalCurrent: true },
            { name: "feature/another-task", sha: "b".repeat(40) },
          ],
          sync: {
            workingTreeDirty: false,
            untrackedFiles: false,
            unpushedCommits: 1,
            behindCommits: 0,
            diverged: false,
            localOnlyBranch: false,
            remoteBranchMissing: false,
            remoteVerified: true,
            resolvedSha: branchTip,
          },
          dirty: true,
          version: "1.94.0",
          models: [{ id: "provider/coder", label: "Fixture coder" }],
        },
      });
    }
    if (path === "/api/v1/projects/approved/cloud/sessions") {
      return route.fulfill({ json: { sessions: [{ id: remoteId, state: "cancelled" }] } });
    }
    if (path === "/api/v1/sessions" && request.method() === "GET") {
      return route.fulfill({
        json: { sessions: createRequests.length ? [cloud, local] : [local] },
      });
    }
    if (path === "/api/v1/sessions" && request.method() === "POST") {
      const input = request.postDataJSON();
      createRequests.push(input.execution);
      expect(input.nativeSessionId).toBeUndefined();
      if (!input.execution.sessionId) {
        cloud = {
          ...cloud,
          cloud: {
            ...cloud.cloud,
            baseBranch: input.execution.baseBranch,
            settings: input.execution.settings,
          },
        };
      }
      if (input.initialPrompt) {
        starts.push(input);
        cloud = {
          ...cloud,
          id: "direct-cloud",
          nativeSessionId: remoteId,
          status: "running",
          activeTurnId: "direct-turn",
          cloud: { ...cloud.cloud, state: "submitted" },
        };
        if (starts.length === 1) {
          branchTip = "c".repeat(40);
          return route.abort("failed");
        }
        if (starts.length === 2)
          return route.fulfill({
            status: 404,
            json: { error: { code: "project_not_found", message: "Project access changed." } },
          });
        if (starts.length === 3)
          return route.fulfill({
            status: 502,
            json: {
              error: { code: "cloud_rejected", message: "The host could not check the receipt." },
            },
          });
      }
      return route.fulfill({ status: 201, json: { session: cloud } });
    }
    if (
      path === `/api/v1/sessions/${cloudId}` ||
      path === "/api/v1/sessions/direct-cloud" ||
      path.endsWith("/cloud/refresh")
    ) {
      return route.fulfill({ json: { session: cloud } });
    }
    if (path.endsWith("/prompts")) {
      promptRequests.push(request.postDataJSON());
      if (promptRequests.length === 1 || promptRequests.length === 3) return route.abort("failed");
      if (promptRequests.length === 4)
        return route.fulfill({
          status: 409,
          json: { error: { code: "cloud_receipt_missing", message: "No saved receipt." } },
        });
      if (promptRequests.length === 5 || promptRequests.length === 6)
        return route.fulfill({
          status: 502,
          json: { error: { code: "cloud_outcome_unknown", message: "Delivery is unconfirmed." } },
        });
      return route.fulfill({
        status: 202,
        json: { accepted: true, requestId: promptRequests.at(-1)?.requestId, turnId: "turn-1" },
      });
    }
    if (path.endsWith("/cloud/stop")) {
      stopRequests += 1;
      cloud = {
        ...cloud,
        status: "idle",
        activeTurnId: null,
        cloud: {
          ...cloud.cloud,
          state: "cancelled",
          prUrl: `https://github.com/${repository}/pull/7`,
        },
      };
      return route.fulfill({ json: { session: cloud } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog.getByRole("radio", { name: /^Local/ })).toBeChecked();
  const config = dialog.locator(".qp-launch-configuration");
  await expect(dialog.locator(".qp-sheet-frame")).toHaveCSS("--background", "#07132c");
  await expect(config).toHaveCSS("--background", "#171229");
  await dialog.getByRole("radio", { name: "Cloud", exact: true }).check();
  await expect(dialog.getByText("This project has no approved cloud repository.")).toBeVisible();
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await dialog.getByRole("button", { name: /Approved/ }).click();
  await expect(dialog.getByLabel("Base branch")).toHaveValue("review");
  await expect(config).toHaveCSS("--action", "#c7b8f5");
  await expect(dialog.getByRole("searchbox", { name: "Find branch" })).toHaveCSS(
    "background-color",
    "rgb(23, 18, 41)",
  );
  await expect(dialog.getByText(/local commit.*absent from the GitHub branch/)).toBeVisible();
  await dialog.getByLabel("Requested model").selectOption("provider/coder");
  await dialog.getByLabel("Requested effort").selectOption("medium");
  await dialog.getByRole("button", { name: "Save cloud draft" }).click();
  await expect(page.getByRole("heading", { name: repository })).toBeVisible();
  await expect(page.locator(".adaptive-workspace")).toHaveAttribute("data-harness", "command-code");
  await expect(page.locator(".adaptive-workspace")).toHaveCSS("--background", "#171229");
  await expect(page.getByText("Host connected")).toBeVisible();
  expect(createRequests).toEqual([
    {
      location: "cloud",
      baseBranch: "review",
      expectedSha: branchSha,
      settings: { model: "provider/coder", effort: "medium" },
    },
  ]);
  expect(promptRequests).toHaveLength(0);
  expect(starts).toHaveLength(0);

  const composer = page.getByRole("textbox", { name: "Cloud task" });
  const start = page.getByRole("button", { name: "Start cloud task" });
  await composer.fill(task);
  await start.click();
  await expect(page.getByRole("alert")).toContainText("Cloud submission is unconfirmed");
  await expect(composer).toHaveValue(task);
  const check = page.getByRole("button", { name: "Check submission" });
  await expect(check).toBeEnabled();
  const laterDraft = "A different follow-up draft.";
  await composer.fill(laterDraft);
  await page.reload();
  await expect(composer).toHaveValue(laterDraft);
  await expect(check).toBeEnabled();
  await check.click();
  await expect(page.getByRole("button", { name: "Start cloud task" })).toBeVisible();
  await expect(composer).toHaveValue(laterDraft);
  expect(promptRequests).toHaveLength(2);
  expect(promptRequests[1]).toEqual({ ...promptRequests[0], reconcileOnly: true });

  cloud = {
    ...cloud,
    nativeSessionId: remoteId,
    status: "running",
    activeTurnId: "turn-1",
    cloud: { ...cloud.cloud, state: "running", lastSyncAt: date },
  };
  await emit({ eventType: "message.user", payload: { turnId: "turn-1", text: task } });
  await emit({
    eventType: "cloud.updated",
    payload: {
      cloud: cloud.cloud,
      status: cloud.status,
      activeTurnId: cloud.activeTurnId,
      nativeSessionId: remoteId,
    },
  });
  await expect(page.locator(".cloud-state")).toContainText("Running");
  await expect(
    page.getByRole("region", { name: "Session activity" }).getByText(task, { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByText("Agent started working.")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("cloud-375.png") });

  await page.getByRole("button", { name: "Stop cloud run" }).click();
  await expect(page.locator(".cloud-state")).toContainText("Stopped");
  await emit({
    eventType: "cloud.updated",
    payload: {
      cloud: cloud.cloud,
      status: cloud.status,
      activeTurnId: cloud.activeTurnId,
      nativeSessionId: remoteId,
    },
  });
  await expect(page.getByRole("link", { name: "Review reported PR #7" })).toHaveAttribute(
    "href",
    `https://github.com/${repository}/pull/7`,
  );
  expect(stopRequests).toBe(1);
  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: "Filter sessions" }).click();
  await page.getByLabel(/Location/).selectOption("local");
  await expect(page.getByRole("button", { name: /Local work/ })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(repository) })).toHaveCount(0);
  expect(stopRequests).toBe(1);

  await page.getByRole("button", { name: "Resume session" }).click();
  const resume = page.getByRole("dialog", { name: "Resume session" });
  await resume.getByRole("radio", { name: "Cloud", exact: true }).check();
  await resume.getByRole("button", { name: /^Project/ }).click();
  await resume.getByRole("button", { name: /Approved/ }).click();
  await resume.getByRole("radio", { name: /Fieldwork/ }).check();
  await resume.getByRole("button", { name: "Open cloud session" }).click();
  await expect(page).toHaveURL(/\/sessions\/cloud-session$/);
  await expect(page.locator(".cloud-state")).toContainText("Stopped");
  expect(createRequests).toHaveLength(1);
  expect(promptRequests).toHaveLength(2);

  await expect(composer).toHaveValue(laterDraft);
  await page.getByRole("button", { name: "Send follow-up" }).click();
  await expect(page.getByRole("alert")).toContainText("Cloud submission is unconfirmed");
  await check.click();
  await expect(page.getByRole("alert")).toContainText("No saved receipt");
  await page.getByRole("button", { name: "I checked Cloud sessions" }).click();
  await expect(page.getByRole("button", { name: "Send follow-up" })).toBeEnabled();
  await expect(composer).toHaveValue(laterDraft);
  expect(promptRequests).toHaveLength(4);
  expect(promptRequests[3]).toEqual({ ...promptRequests[2], reconcileOnly: true });

  const dismiss = page.getByRole("button", { name: "I checked Cloud sessions" });
  await page.getByRole("button", { name: "Send follow-up" }).click();
  await expect(check).toBeEnabled();
  cloud = { ...cloud, cloud: { ...cloud.cloud, deliveryUnconfirmed: true } };
  await emit({
    eventType: "cloud.updated",
    payload: {
      cloud: cloud.cloud,
      status: cloud.status,
      activeTurnId: null,
      nativeSessionId: remoteId,
    },
  });
  await expect(
    page.getByRole("button", { name: "I reviewed the native conversation" }),
  ).toBeVisible();
  await check.click();
  await expect(dismiss).toHaveCount(0);

  // A second device reviews the receipt while the original phone is still connected.
  cloud = { ...cloud, cloud: { ...cloud.cloud, deliveryUnconfirmed: false } };
  await emit({
    eventType: "cloud.updated",
    payload: {
      cloud: cloud.cloud,
      status: cloud.status,
      activeTurnId: null,
      nativeSessionId: remoteId,
    },
  });
  await dismiss.click();
  await expect(page.getByRole("button", { name: "Send follow-up" })).toBeEnabled();
  await expect(composer).toHaveValue(laterDraft);
  expect(promptRequests).toHaveLength(6);
  expect(promptRequests[5]).toEqual({ ...promptRequests[4], reconcileOnly: true });

  await page.getByRole("button", { name: "Back to sessions" }).click();
  await page.getByRole("button", { name: "New session" }).click();
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await dialog.getByRole("button", { name: /Approved/ }).click();
  await dialog.getByRole("radio", { name: "Cloud", exact: true }).check();
  await expect(dialog.getByRole("button", { name: /^Project/ })).toContainText("Approved repo");
  await dialog.getByRole("textbox", { name: "Task" }).fill("Start directly from the launcher.");
  await dialog.getByRole("button", { name: "Start cloud task", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("could not confirm the launch");
  await page.reload();
  await expect(dialog.getByRole("textbox", { name: "Task" })).toHaveValue(
    "Start directly from the launcher.",
  );
  await dialog.getByRole("button", { name: /^Project/ }).click();
  await dialog.getByRole("button", { name: /Approved/ }).click();
  await dialog.getByRole("radio", { name: "Cloud", exact: true }).check();
  await expect(dialog.getByText("GitHub tip cccccccc")).toBeVisible();
  await dialog.getByRole("button", { name: "Start cloud task", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Project access changed");
  await dialog.getByRole("button", { name: "Start cloud task", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("could not check the receipt");
  await dialog.getByRole("button", { name: "Start cloud task", exact: true }).click();
  await expect(page).toHaveURL(/\/sessions\/direct-cloud$/);
  expect(starts).toHaveLength(4);
  expect(starts[0]?.initialPrompt).toBe("Start directly from the launcher.");
  expect(starts[1]).toEqual({ ...starts[0], reconcileOnly: true });
  expect(starts[2]).toEqual(starts[1]);
  expect(starts[3]).toEqual(starts[1]);
  expect(starts[1]?.execution.expectedSha).toBe(branchSha);
  expect(createRequests).toHaveLength(5);
  expect(promptRequests).toHaveLength(6);
});
