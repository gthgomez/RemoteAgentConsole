import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("selects a new Git worktree and resumes its saved conversation", async ({
  context,
  page: initialPage,
}) => {
  test.setTimeout(150_000);
  let page = initialPage;
  await context.addInitScript(() => {
    const upstream = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && /\/sessions\/[^/]+\/events$/.test(input)) {
        return Promise.resolve(
          new Response(new ReadableStream(), {
            headers: { "content-type": "text/event-stream" },
          }),
        );
      }
      return upstream(input, init);
    };
  });
  const project = { id: "repo", displayName: "Example repository", worktrees: true };
  const workspace = {
    id: "2d6ad5df-7b32-49c0-8f54-17b9eb3bf534",
    branch: "fieldwork/2d6ad5df-7b32-49c0-8f54-17b9eb3bf534",
    baseCommit: "1".repeat(40),
  };
  const saved = {
    id: "saved-worktree",
    machineId: "test-machine",
    projectId: project.id,
    runtimeId: "opencode",
    status: "disconnected",
    createdAt: "2026-12-05T12:00:00Z",
    updatedAt: "2026-12-05T12:00:00Z",
    activeTurnId: null,
    nativeSessionId: "saved-native",
    workspace,
  };
  const requests: Array<{
    requestId: string;
    reconcileOnly?: true;
    workspace: { mode: "new" | "resume"; sessionId?: string };
  }> = [];
  let modeRevision = 0;
  const launched = () => ({
    ...saved,
    id: "launched-worktree",
    status: "idle",
    nativeOrigin: requests.at(-1)?.workspace.mode === "resume" ? "resumed" : "created",
  });
  await context.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/projects"))
      return route.fulfill({
        json: { projects: [project, { id: "folder", displayName: "Generic folder" }] },
      });
    if (path.endsWith("/runtimes"))
      return route.fulfill({
        json: {
          runtimes: [
            {
              id: "opencode",
              displayName: "OpenCode",
              installed: true,
              capabilities: {
                sessions: { create: true, list: true, resume: true },
                interaction: { cancel: true, permissions: true, questions: false },
                models: { selectable: false, effort: false },
                modes: false,
                plans: false,
                commands: false,
                images: false,
                files: false,
              },
            },
          ],
        },
      });
    if (path.endsWith("/sessions")) {
      if (request.method() === "POST") {
        const input = request.postDataJSON();
        requests.push(input);
        const attempts = requests.filter(
          ({ workspace }) => workspace.mode === input.workspace.mode,
        );
        if (attempts.length === 1) return route.abort("failed");
        if (input.workspace.mode === "new" && input.requestId === attempts[0]?.requestId)
          return route.fulfill({
            status: 409,
            json: {
              error: { code: "workspace_creation_interrupted", message: "Review Sessions." },
            },
          });
        return route.fulfill({
          status: 201,
          json: { session: launched() },
        });
      }
      return route.fulfill({ json: { sessions: [saved] } });
    }
    if (path.endsWith("/saved-worktree")) return route.fulfill({ json: { session: saved } });
    if (path.endsWith("/launched-worktree"))
      return route.fulfill({
        json: { session: launched() },
      });
    if (path.endsWith("/controls")) {
      if (request.method() === "PUT") {
        expect(request.postDataJSON()).toEqual({
          kind: "mode",
          value: "build",
          expectedRevision: 0,
        });
        modeRevision += 1;
      }
      return route.fulfill({
        json: {
          commands: [],
          mode: {
            current: "build",
            revision: modeRevision,
            choices: [{ value: "build", label: "Build" }],
          },
          ...(launched().nativeOrigin === "resumed" &&
            modeRevision === 0 && { workspaceModeReview: "required" }),
        },
      });
    }
    return route.fulfill({ status: 404 });
  });

  async function selectWorktree() {
    await page.getByRole("button", { name: "New session" }).click();
    const dialog = page.getByRole("dialog", { name: "New session" });
    await dialog.getByLabel("Workspace").selectOption("isolated");
    return dialog;
  }
  async function reopen(path: string) {
    await page.close();
    page = await context.newPage();
    await page.goto(path);
  }

  await page.goto("/");
  await page.getByRole("button", { name: "New session" }).click();
  const picker = page.getByRole("dialog", { name: "New session" });
  const workspacePicker = picker.getByLabel("Workspace");
  await expect(workspacePicker).toHaveValue("project");
  await picker.getByLabel(/^Project/).selectOption("folder");
  await expect(workspacePicker).toHaveCount(0);
  await picker.getByLabel(/^Project/).selectOption("repo");
  await workspacePicker.selectOption("isolated");
  await expect(picker.getByRole("button", { name: "Browse existing CLI sessions" })).toHaveCount(0);
  await picker.getByRole("button", { name: "Create session" }).click();
  await expect.poll(() => requests.length).toBe(1);
  await reopen("/");
  const retried = await selectWorktree();
  await retried.getByRole("button", { name: "Create session" }).click();
  await retried.getByRole("button", { name: "Review Sessions", exact: true }).click();
  expect(requests[0]).toMatchObject({
    projectId: project.id,
    runtimeId: "opencode",
    workspace: { mode: "new" },
  });
  expect(requests[0]?.reconcileOnly).toBeUndefined();
  expect(requests[1]?.requestId).toBe(requests[0]?.requestId);
  expect(requests[1]?.reconcileOnly).toBe(true);
  const recovered = await selectWorktree();
  await recovered.getByRole("button", { name: "Create session" }).click();
  await expect(
    recovered.getByRole("button", { name: "Review Sessions", exact: true }),
  ).toBeVisible();
  expect(requests).toHaveLength(2);
  await recovered.getByRole("button", { name: "I reviewed Sessions. Allow a new request" }).click();
  expect(requests).toHaveLength(2);
  await recovered.getByRole("button", { name: "Create session" }).click();
  await expect(page).toHaveURL(/\/sessions\/launched-worktree$/);
  expect(requests[2]?.requestId).not.toBe(requests[0]?.requestId);
  expect(requests[2]?.reconcileOnly).toBeUndefined();
  await expect(page.getByText(workspace.branch, { exact: true })).toBeVisible();

  await page.goto("/sessions/saved-worktree");
  await page.getByRole("button", { name: "Resume in worktree" }).click();
  await expect.poll(() => requests.length).toBe(4);
  await reopen("/sessions/saved-worktree");
  await page.getByRole("button", { name: "Resume in worktree" }).click();
  await expect(page).toHaveURL(/\/sessions\/launched-worktree$/);
  expect(requests[3]).toMatchObject({
    projectId: project.id,
    runtimeId: "opencode",
    workspace: { mode: "resume", sessionId: saved.id },
  });
  expect(requests[3]?.reconcileOnly).toBeUndefined();
  expect(requests[4]?.requestId).toBe(requests[3]?.requestId);
  expect(requests[4]?.reconcileOnly).toBe(true);
  await expect(
    page.getByRole("status").filter({ hasText: "confirm the runtime's execution mode" }),
  ).toBeVisible();
  await page.getByLabel("Message the agent").fill("Continue this task");
  const send = page.getByRole("button", { name: "Send prompt" });
  await expect(send).toBeDisabled();
  await page.getByRole("button", { name: "Mode", exact: true }).click();
  await page.getByRole("button", { name: "Build", exact: true }).click();
  await expect.poll(() => modeRevision).toBe(1);
  await page.keyboard.press("Escape");
  await expect(send).toBeEnabled();
});
