import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudState, Session } from "@remote-agent-console/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { HostApiError, HostClient } from "../../../packages/client-sdk/src/index.js";
import {
  CloudError,
  type CommandCloud,
  createCommandCloud,
  githubRepository,
  parseRemoteBranches,
  readCloudList,
  readCloudModels,
  readCloudStatus,
} from "../src/command-cloud.js";
import { createHostApp } from "../src/index.js";
import { type HostProject, InMemoryHostStore, SQLiteHostStore } from "../src/store.js";

const cloudId = "12345678-1234-4234-8234-123456789abc";
const outsideId = "22345678-1234-4234-8234-123456789abc";
const taskId = "32345678-1234-4234-8234-123456789abc";
const project = {
  id: "approved",
  path: process.cwd(),
  displayName: "Example",
  cloudRepository: "example/repo",
};
const local = { id: "local", path: process.cwd(), displayName: "Local workspace" };
const headers = { "x-rac-execution": "1", "x-rac-cloud-details": "1" };
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temp() {
  const root = await mkdtemp(join(tmpdir(), "fieldwork-cloud-test-"));
  roots.push(root);
  return root;
}

function provider() {
  let state: CloudState = "running";
  const stop = vi.fn(async () => {
    state = "cancelled";
  });
  const submit = vi.fn<CommandCloud["submit"]>(async (_repo, _branch, id) => {
    if (id) return { id, previousState: state };
    state = "running";
    return { id: taskId };
  });
  const close = vi.fn();
  const port: CommandCloud = {
    async project(value, requestedBranch) {
      return value.cloudRepository
        ? {
            available: true,
            repository: value.cloudRepository,
            branch: requestedBranch ?? "main",
            defaultBranch: "main",
            defaultBranchSource: "remote",
            localBranch: "feature/current",
            branches: [
              { name: "main", isDefault: true },
              { name: "feature/current", isLocalCurrent: true },
            ],
            dirty: true,
            version: "1.94.0",
            models: await port.models(),
          }
        : { available: false, reason: "Cloud requires an approved repository." };
    },
    async target(value, branch) {
      if (value.cloudRepository !== project.cloudRepository)
        throw new CloudError("Project is unavailable.", 404);
      return {
        repository: project.cloudRepository,
        branch: branch ?? "main",
        resolvedSha: "a".repeat(40),
        sync: {
          workingTreeDirty: true,
          untrackedFiles: false,
          unpushedCommits: 0,
          behindCommits: 0,
          diverged: false,
          localOnlyBranch: false,
          remoteBranchMissing: false,
          remoteVerified: true,
        },
        dirty: true,
      };
    },
    async readiness(counts) {
      return {
        checkedAt: new Date().toISOString(),
        controller: { status: "ready", version: "1.94.0", source: "host_controller" },
        authentication: { state: "confirmed", user: "alice", provider: "command-code" },
        githubAccount: { state: "unconfirmed", detail: "Checked on dispatch." },
        eligibility: { state: "unknown", detail: "Checked on dispatch." },
        repositoryAccess: {
          approvedProjectsCount: counts.approved,
          eligibleProjectsCount: counts.eligible,
          appAccessState: "unknown_until_task",
        },
        capacity: {
          hostActiveProcesses: 0,
          hostMaxProcesses: 4,
          providerUsageState: "unavailable_via_cli",
        },
        availability: counts.approved > 0 ? "ready" : "setup_required",
        recoveryActions: [{ id: "pricing", label: "Pricing" }],
      };
    },
    async models() {
      return [{ id: "deepseek/flash", label: "Flash" }];
    },
    async list(repository) {
      return repository === project.cloudRepository ? [{ id: cloudId, repository, state }] : [];
    },
    async status(repository, id) {
      if (repository !== project.cloudRepository || (id !== cloudId && id !== taskId))
        throw new CloudError("Session is unavailable.", 404);
      return {
        state,
        ...(state === "completed" && { prUrl: "https://github.com/example/repo/pull/21" }),
      };
    },
    submit,
    stop,
    close,
  };
  return {
    port,
    submit,
    stop,
    close,
    setState(value: CloudState) {
      state = value;
    },
  };
}

function host(
  cloud: CommandCloud,
  store = new InMemoryHostStore(),
  projects: HostProject[] = [project, local],
) {
  const app = createHostApp({
    machineId: "qa",
    projects,
    store,
    cloud,
    supervisor: {
      runtimes: () => [],
      async createSession() {
        throw Error("Unexpected local adapter");
      },
    },
  });
  closers.push(() => app.close());
  return app;
}

async function draft(app: ReturnType<typeof host>, execution: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: crypto.randomUUID(),
      projectId: project.id,
      runtimeId: "command-code",
      execution: { location: "cloud", ...execution },
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ session: Session }>().session;
}

it("accepts only canonical GitHub origins and bounded public cloud summaries", () => {
  expect(githubRepository("git@github.com:Example/Repo.git")).toBe("example/repo");
  expect(githubRepository("ssh://git@github.com/example/repo.git")).toBe("example/repo");
  for (const origin of [
    "https://user:private@github.com/example/repo",
    "https://github.com.evil.example/example/repo",
    "https://github.com/../repo",
    "https://github.com/example/repo?key=x",
    "file:///private/repo",
  ])
    expect(githubRepository(origin)).toBeUndefined();
  const list =
    "SESSION".padEnd(38) +
    "STATUS".padEnd(12) +
    "AGE".padEnd(12) +
    "REPO\n" +
    cloudId.padEnd(38) +
    "provisioning".padEnd(12) +
    "3s".padEnd(12) +
    "example/repo\n" +
    outsideId.padEnd(38) +
    "unexpected".padEnd(12) +
    "1h".padEnd(12) +
    "other/private";
  expect(readCloudList(list, "")).toEqual([
    { id: cloudId, repository: "example/repo", state: "provisioning" },
    { id: outsideId, repository: "other/private", state: "unknown" },
  ]);
  expect(readCloudList("", "No cloud sessions yet.")).toEqual([]);
  expect(
    readCloudStatus(
      "Status: completed\nPR: https://github.com/other/private/pull/1",
      "example/repo",
    ),
  ).toEqual({ state: "completed" });
  expect(
    readCloudStatus(
      "Status: completed\nPR: https://github.com/example/repo/pull/21",
      "example/repo",
    ),
  ).toEqual({ state: "completed", prUrl: "https://github.com/example/repo/pull/21" });
  expect(
    readCloudModels("Public\ndeepseek/flash  Flash\nProvider (BYOK)\ncustom/private  Private"),
  ).toEqual([{ id: "deepseek/flash", label: "Flash" }]);
});

it("calls the Cloud CLI with one opaque prompt argument and a disposable Git origin", async () => {
  const root = await temp();
  await mkdir(join(root, "controls"));
  const script = join(root, "controller.mjs");
  const capture = join(root, "controls", "argv.json");
  await writeFile(
    script,
    [
      'import {readFileSync,writeFileSync} from "node:fs";',
      "const argv=process.argv.slice(2);",
      'if(argv.includes("--version")) console.log("1.94.0");',
      'else if(argv.includes("--list-models")) console.log("deepseek/flash  Flash");',
      'else if(argv.includes("--print=connection failure")) {',
      '  console.error("No answer from the cloud session: the cloud session reported permission denied.");',
      "  process.exitCode = 1;",
      "}",
      "else {",
      '  writeFileSync(process.env.FIELDWORK_FIXTURE_CAPTURE,JSON.stringify({argv, git:readFileSync(".git/config","utf8"),names:(await import("node:fs")).readdirSync("."),fieldworkKeys:Object.keys(process.env).filter(name=>/^RAC_/i.test(name))}));',
      `  console.log("${taskId}");`,
      "}",
    ].join("\n"),
  );
  const controller = createCommandCloud(
    {
      ...process.env,
      RAC_CONTROL_DIRECTORY: "synthetic-control-path",
      FIELDWORK_FIXTURE_CAPTURE: capture,
    },
    script,
  );
  const prompt = '--local\nEcho "safe" and keep $() literal';
  try {
    expect(
      await controller.submit(
        "example/repo",
        "feature/current",
        undefined,
        prompt,
        { model: "deepseek/flash", effort: "low" },
        () => true,
      ),
    ).toEqual({ id: taskId });
    const details = JSON.parse(await readFile(capture, "utf8"));
    expect(details.argv).toEqual([
      "--no-auto-update",
      "--safe-mode",
      "--no-skills",
      "--cloud",
      "--base=feature/current",
      "--model=deepseek/flash",
      "--effort=low",
      `--print=${prompt}`,
    ]);
    expect(details.names).toEqual([".git"]);
    expect(details.fieldworkKeys).toEqual([]);
    expect(details.git).toContain("https://github.com/example/repo.git");
    await expect(
      controller.submit(
        "example/repo",
        "feature/current",
        undefined,
        "connection failure",
        {},
        () => true,
      ),
    ).rejects.toMatchObject({
      message: "Command Code did not confirm submission.",
      uncertain: true,
    });
  } finally {
    controller.close();
  }
});

it("creates a Cloud draft, persists identity, handles follow-up and stop, and projects legacy lists", async () => {
  const remote = provider();
  const store = new InMemoryHostStore();
  const app = host(remote.port, store);
  const response = await app.inject({ url: "/api/v1/projects/approved/cloud", headers });
  expect(response.json()).toMatchObject({
    available: true,
    dirty: true,
    branch: "main",
  });
  const cloud = await draft(app, { settings: { effort: "low" } });
  expect(cloud.cloud?.state).toBe("draft");
  expect(remote.submit).not.toHaveBeenCalled();
  const post = (requestId: string, text: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/sessions/${cloud.id}/prompts`,
      headers,
      payload: { requestId, text },
    });
  expect((await post("1", "One task")).statusCode).toBe(202);
  expect((await post("1", "One task")).statusCode).toBe(202);
  expect(remote.submit).toHaveBeenCalledTimes(1);
  expect(remote.submit.mock.calls[0]?.[1]).toBe("main");
  expect((await app.inject({ url: "/api/v1/sessions" })).json().sessions).toEqual([]);
  expect((await app.inject({ url: `/api/v1/sessions/${cloud.id}` })).statusCode).toBe(404);
  const refresh = () =>
    app.inject({ method: "POST", url: `/api/v1/sessions/${cloud.id}/cloud/refresh`, headers });
  expect((await refresh()).json().session).toMatchObject({
    nativeSessionId: taskId,
    cloud: { state: "running" },
  });
  expect(store.events.get(cloud.id)?.some(({ eventType }) => eventType === "message.delta")).toBe(
    false,
  );
  remote.setState("completed");
  expect((await refresh()).json().session).toMatchObject({
    activeTurnId: null,
    cloud: { state: "completed", prUrl: "https://github.com/example/repo/pull/21" },
  });
  store.deleteIdempotency(`prompt:${cloud.id}:1`);
  const expired = await app.inject({
    method: "POST",
    url: `/api/v1/sessions/${cloud.id}/prompts`,
    headers,
    payload: { requestId: "1", text: "One task", reconcileOnly: true },
  });
  expect(expired.statusCode).toBe(409);
  expect(expired.json().error.code).toBe("cloud_receipt_missing");
  expect(remote.submit).toHaveBeenCalledTimes(1);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: `/api/v1/sessions/${cloud.id}/cloud/settings`,
        headers,
        payload: { model: "deepseek/flash", effort: "high" },
      })
    ).statusCode,
  ).toBe(200);
  expect((await post("2", "Follow-up")).statusCode).toBe(202);
  expect(remote.submit.mock.calls[1]?.[2]).toBe(taskId);
  const settling = (await refresh()).json().session;
  expect(settling.cloud.state).toBe("submitted");
  expect(settling.activeTurnId).toBeTruthy();
  expect((await post("3", "Too early")).statusCode).toBe(409);
  expect(remote.submit).toHaveBeenCalledTimes(2);
  remote.setState("running");
  expect((await refresh()).json().session).toMatchObject({
    activeTurnId: settling.activeTurnId,
    cloud: { state: "running" },
  });
  const stop = () =>
    app.inject({
      method: "POST",
      url: `/api/v1/sessions/${cloud.id}/cloud/stop`,
      headers,
      payload: { requestId: "stop" },
    });
  expect((await stop()).json().session.cloud.state).toBe("cancelled");
  expect((await stop()).statusCode).toBe(200);
  expect(remote.stop).toHaveBeenCalledTimes(1);
});

it("attaches only a scoped session without starting work, deduplicates the attachment, and recovers after host restart", async () => {
  const remote = provider();
  const filename = join(await temp(), "state.sqlite");
  const app = host(remote.port, new SQLiteHostStore({ filename }));
  const list = await app.inject({ url: "/api/v1/projects/approved/cloud/sessions", headers });
  expect(list.json()).toEqual({ sessions: [{ id: cloudId, state: "running" }] });
  expect(
    (await app.inject({ url: "/api/v1/projects/local/cloud/sessions", headers })).statusCode,
  ).toBe(404);
  const rejected = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: "wrong",
      projectId: project.id,
      runtimeId: "command-code",
      execution: { location: "cloud", sessionId: outsideId },
    },
  });
  expect(rejected.statusCode).toBe(404);
  const attached = await draft(app, { sessionId: cloudId });
  expect((await draft(app, { sessionId: cloudId })).id).toBe(attached.id);
  expect(attached).toMatchObject({
    nativeSessionId: cloudId,
    nativeOrigin: "resumed",
    activeTurnId: null,
  });
  expect(remote.submit).not.toHaveBeenCalled();
  await closers.pop()?.();
  expect(remote.stop).not.toHaveBeenCalled();
  const second = provider();
  second.setState("completed");
  const restarted = host(second.port, new SQLiteHostStore({ filename }));
  const current = await restarted.inject({
    method: "POST",
    url: `/api/v1/sessions/${attached.id}/cloud/refresh`,
    headers,
  });
  expect(current.json().session).toMatchObject({
    nativeSessionId: cloudId,
    cloud: { state: "completed" },
  });
  expect(second.submit).not.toHaveBeenCalled();
});

it("preserves an unconfirmed delivery across duplicate requests and host restart", async () => {
  const remote = provider();
  remote.submit.mockRejectedValueOnce(new CloudError("The outcome is unconfirmed.", 502, true));
  const filename = join(await temp(), "state.sqlite");
  let app = host(remote.port, new SQLiteHostStore({ filename }));
  const { id } = await draft(app);
  const url = `/api/v1/sessions/${id}/prompts`;
  const send = (requestId: string, text: string) =>
    app.inject({ method: "POST", url, headers, payload: { requestId, text } });
  expect((await send("secret", "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).statusCode).toBe(400);
  expect((await send("long", "a".repeat(8_001))).statusCode).toBe(400);
  expect((await send("unknown", "Task")).statusCode).toBe(502);
  expect((await send("unknown", "Task")).statusCode).toBe(502);
  expect((await send("another", "Task")).statusCode).toBe(409);
  expect(remote.submit).toHaveBeenCalledTimes(1);
  await closers.pop()?.();
  const restarted = provider();
  app = host(restarted.port, new SQLiteHostStore({ filename }));
  expect(
    (await app.inject({ url: `/api/v1/sessions/${id}`, headers })).json().session.cloud,
  ).toMatchObject({ state: "unknown", deliveryUnconfirmed: true });
  expect((await send("restart", "Task")).statusCode).toBe(409);
  expect(restarted.submit).not.toHaveBeenCalled();
});

it("checks the current repository mapping before returning a cached Cloud attachment", async () => {
  const filename = join(await temp(), "state.sqlite");
  const remote = provider();
  const payload = {
    requestId: "attach-stable",
    projectId: project.id,
    runtimeId: "command-code",
    execution: { location: "cloud", sessionId: cloudId },
  };
  const attach = (app: ReturnType<typeof host>) =>
    app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers,
      payload,
    });
  const app = host(remote.port, new SQLiteHostStore({ filename }));
  expect((await attach(app)).statusCode).toBe(201);
  expect((await attach(app)).statusCode).toBe(201);
  await closers.pop()?.();
  const remapped = host(provider().port, new SQLiteHostStore({ filename }), [
    { ...project, cloudRepository: "different/repo" },
    local,
  ]);
  const refused = await attach(remapped);
  expect(refused.statusCode).toBe(404);
  expect(refused.body).not.toContain(cloudId);
});

it("commits Cloud acceptance with the exact receipt before the host can restart", async () => {
  const filename = join(await temp(), "state.sqlite");
  const remote = provider();
  const app = host(remote.port, new SQLiteHostStore({ filename }));
  const { id } = await draft(app);
  const url = `/api/v1/sessions/${id}/prompts`;
  const payload = { requestId: "save-accepted", text: "A test task" };
  const accepted = await app.inject({ method: "POST", url, headers, payload });
  expect(accepted.statusCode).toBe(202);
  await closers.pop()?.();
  const reopened = provider();
  const restarted = host(reopened.port, new SQLiteHostStore({ filename }));
  const receipt = await restarted.inject({
    method: "POST",
    url,
    headers,
    payload: { ...payload, reconcileOnly: true },
  });
  expect(receipt.statusCode).toBe(202);
  expect(receipt.json()).toEqual(accepted.json());
  expect(reopened.submit).not.toHaveBeenCalled();
  expect(
    (await restarted.inject({ url: `/api/v1/sessions/${id}`, headers })).json().session
      .nativeSessionId,
  ).toBe(taskId);
});

it("avoids duplicate Fieldwork sessions when the provider lists a task before its receipt arrives", async () => {
  const remote = provider();
  let accept: (receipt: { id: string }) => void = () => {};
  remote.submit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const app = host(remote.port);
  const { id } = await draft(app);
  const sending = app.inject({
    method: "POST",
    url: `/api/v1/sessions/${id}/prompts`,
    headers,
    payload: { requestId: "pending-acceptance", text: "Start Cloud work" },
  });
  const attach = () =>
    app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers,
      payload: {
        requestId: crypto.randomUUID(),
        projectId: project.id,
        runtimeId: "command-code",
        execution: { location: "cloud", sessionId: taskId },
      },
    });
  try {
    await vi.waitFor(() => expect(remote.submit).toHaveBeenCalledOnce());
    expect((await attach()).statusCode).toBe(409);
  } finally {
    accept({ id: taskId });
    expect((await sending).statusCode).toBe(202);
  }
  expect((await attach()).json().session.id).toBe(id);
  expect(remote.submit).toHaveBeenCalledOnce();
});

it("retains Cloud acceptance received during host shutdown", async () => {
  const filename = join(await temp(), "state.sqlite");
  const remote = provider();
  let accept: (receipt: { id: string }) => void = () => {};
  remote.submit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const app = host(remote.port, new SQLiteHostStore({ filename }));
  const { id } = await draft(app);
  const url = `/api/v1/sessions/${id}/prompts`;
  const payload = { requestId: "during-close", text: "Cloud task" };
  const sending = app.inject({ method: "POST", url, headers, payload });
  await vi.waitFor(() => expect(remote.submit).toHaveBeenCalledOnce());
  const closing = closers.pop()?.();
  try {
    await vi.waitFor(() => expect(remote.close).toHaveBeenCalledOnce());
  } finally {
    accept({ id: taskId });
    await Promise.all([sending, closing]);
  }
  const restarted = host(provider().port, new SQLiteHostStore({ filename }));
  const receipt = await restarted.inject({
    method: "POST",
    url,
    headers,
    payload: { ...payload, reconcileOnly: true },
  });
  expect(receipt.statusCode).toBe(202);
  expect(
    (await restarted.inject({ url: `/api/v1/sessions/${id}`, headers })).json().session,
  ).toMatchObject({ nativeSessionId: taskId });
});

it("releases an uncertain bound Cloud follow-up only after explicit review of its terminal state", async () => {
  const remote = provider();
  remote.setState("completed");
  remote.submit.mockRejectedValueOnce(new CloudError("The outcome is unconfirmed.", 502, true));
  const store = new InMemoryHostStore();
  const app = host(remote.port, store);
  const { id } = await draft(app, { sessionId: cloudId });
  const url = `/api/v1/sessions/${id}`;
  const send = (requestId: string) =>
    app.inject({
      method: "POST",
      url: `${url}/prompts`,
      headers,
      payload: { requestId, text: "Task" },
    });
  const review = (expectedSequence = store.nextSequence(id) - 1) =>
    app.inject({
      method: "POST",
      url: `${url}/cloud/reviewed`,
      headers,
      payload: { expectedSequence },
    });
  const refresh = () => app.inject({ method: "POST", url: `${url}/cloud/refresh`, headers });

  expect((await send("uncertain-follow-up")).statusCode).toBe(502);
  const turn = [...store.turns.values()].find((entry) => entry.status === "unconfirmed");
  expect(turn).toBeDefined();
  remote.setState("running");
  expect((await review()).statusCode).toBe(409);
  remote.setState("completed");
  expect((await refresh()).json().session.cloud).toMatchObject({
    state: "completed",
    deliveryUnconfirmed: true,
  });
  expect((await send("premature-follow-up")).statusCode).toBe(409);
  expect((await review(store.nextSequence(id) - 2)).statusCode).toBe(409);
  const confirmed = await review();
  expect(confirmed.statusCode).toBe(200);
  expect(confirmed.json().session.cloud).not.toHaveProperty("deliveryUnconfirmed");
  expect((await send("uncertain-follow-up")).statusCode).toBe(502);
  expect(turn?.status).toBe("unconfirmed");
  expect(remote.submit).toHaveBeenCalledOnce();
  expect((await send("new-follow-up")).statusCode).toBe(202);
  expect(remote.submit).toHaveBeenCalledTimes(2);
});

it("records an accepted fast follow-up as unconfirmed when its native status never changes", async () => {
  const remote = provider();
  remote.setState("completed");
  const store = new InMemoryHostStore();
  const app = host(remote.port, store);
  const { id } = await draft(app, { sessionId: cloudId });
  const url = `/api/v1/sessions/${id}`;
  const result = await app.inject({
    method: "POST",
    url: `${url}/prompts`,
    headers,
    payload: { requestId: "quick-follow-up", text: "Cloud follow-up" },
  });
  expect(result.statusCode).toBe(202);
  const { turnId } = result.json();
  const refresh = () => app.inject({ method: "POST", url: `${url}/cloud/refresh`, headers });
  const review = (expectedSequence = store.nextSequence(id) - 1) =>
    app.inject({
      method: "POST",
      url: `${url}/cloud/reviewed`,
      headers,
      payload: { expectedSequence },
    });
  expect((await refresh()).json().session.cloud.state).toBe("submitted");
  expect((await review()).statusCode).toBe(409);
  const awaiting = store.sessions.get(id)?.summary.cloud?.awaitingFollowUp;
  if (!awaiting) throw new Error("Missing accepted follow-up");
  awaiting.acceptedAt = new Date(Date.now() - 60_000).toISOString();
  expect((await refresh()).json().session).toMatchObject({
    cloud: { state: "unknown" },
    activeTurnId: turnId,
  });
  remote.setState("running");
  expect((await review()).statusCode).toBe(409);
  remote.setState("completed");
  expect((await review()).json().session).toMatchObject({
    activeTurnId: null,
    cloud: { state: "completed", issue: expect.stringContaining("outcome remains unconfirmed") },
  });
  expect(store.turns.get(turnId)?.status).toBe("unconfirmed");
  expect(remote.submit).toHaveBeenCalledOnce();
});

it("parses remote branches accurately and verifies real Git remote state independently of local branch checkout", async () => {
  const parsed = parseRemoteBranches(
    [
      "ref: refs/heads/main\tHEAD",
      `${"a".repeat(40)}\trefs/heads/zeta`,
      `${"b".repeat(40)}\trefs/heads/main`,
      `${"c".repeat(40)}\trefs/heads/feature/active`,
    ].join("\n"),
    "feature/active",
  );
  expect(parsed.defaultBranch).toBe("main");
  expect(parsed.branches.map((b) => b.name)).toEqual(["main", "feature/active", "zeta"]);
  expect(parsed.branches[0]).toMatchObject({ name: "main", isDefault: true });
  expect(parsed.branches[1]).toMatchObject({ name: "feature/active", isLocalCurrent: true });

  const root = await temp();
  const bareDir = join(root, "bare.git");
  const seedDir = join(root, "seed");
  const workDir = join(root, "work");
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });

  const realGit = process.platform === "win32" ? "git.exe" : "git";
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync(realGit, ["init", "--bare", bareDir], { env: gitEnv });
  execFileSync(realGit, ["clone", bareDir, seedDir], { env: gitEnv });
  execFileSync(realGit, ["checkout", "-b", "main"], { cwd: seedDir, env: gitEnv });
  execFileSync(realGit, ["commit", "--allow-empty", "-m", "initial"], {
    cwd: seedDir,
    env: gitEnv,
  });
  execFileSync(realGit, ["push", "-u", "origin", "main"], { cwd: seedDir, env: gitEnv });
  execFileSync(realGit, ["symbolic-ref", "HEAD", "refs/heads/main"], {
    cwd: bareDir,
    env: gitEnv,
  });
  execFileSync(realGit, ["checkout", "-b", "feature/pushed"], { cwd: seedDir, env: gitEnv });
  execFileSync(realGit, ["commit", "--allow-empty", "-m", "pushed feature"], {
    cwd: seedDir,
    env: gitEnv,
  });
  execFileSync(realGit, ["push", "-u", "origin", "feature/pushed"], {
    cwd: seedDir,
    env: gitEnv,
  });

  execFileSync(realGit, ["clone", bareDir, workDir], { env: gitEnv });
  execFileSync(realGit, ["checkout", "main"], { cwd: workDir, env: gitEnv });
  execFileSync(realGit, ["remote", "set-url", "origin", "https://github.com/example/repo.git"], {
    cwd: workDir,
    env: gitEnv,
  });
  execFileSync(realGit, ["checkout", "-b", "feature/local-only"], { cwd: workDir, env: gitEnv });
  await writeFile(join(workDir, "scratch.txt"), "untracked change");

  const shimJs = join(binDir, "git-shim.mjs");
  await writeFile(
    shimJs,
    [
      'import { execFileSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      'const lsRemoteIdx = args.indexOf("ls-remote");',
      'if (lsRemoteIdx >= 0 && args[lsRemoteIdx + 1] === "--get-url" && args.at(-1) === "https://github.com/example/repo.git") {',
      '  process.stdout.write("https://github.com/example/repo.git\\n");',
      "  process.exit(0);",
      "}",
      "const forwarded = lsRemoteIdx >= 0",
      `  ? args.map((arg) => (arg === "https://github.com/example/repo.git" ? ${JSON.stringify(bareDir)} : arg)) : args;`,
      `try { const out = execFileSync(${JSON.stringify(realGit)}, forwarded, { encoding: "utf8" }); process.stdout.write(out); }`,
      "catch (e) { if (e.stdout) process.stdout.write(e.stdout); if (e.stderr) process.stderr.write(e.stderr); process.exit(e.status ?? 1); }",
    ].join("\n"),
  );

  const fakeCli = join(root, "cmd-fake.mjs");
  await writeFile(
    fakeCli,
    [
      "const a = process.argv.slice(2);",
      'if (a.includes("--version")) { console.log("1.94.0"); process.exit(0); }',
      'if (a.includes("status") && a.includes("--json")) { console.log(JSON.stringify({ authenticated: true, user: "tester", provider: "command-code" })); process.exit(0); }',
      'if (a.includes("--list-models")) { console.log("Public\\ndeepseek/flash  Flash"); process.exit(0); }',
      "process.exit(1);",
    ].join("\n"),
  );

  const cloudCtrl = createCommandCloud(process.env, fakeCli, shimJs);
  closers.push(async () => cloudCtrl.close());

  const realProjectPath = await realpath(workDir);
  const inspected = await cloudCtrl.project({
    id: "real",
    displayName: "Real Repo",
    path: realProjectPath,
    cloudRepository: "example/repo",
  });
  expect(inspected).toMatchObject({
    available: true,
    repository: "example/repo",
    branch: "main",
    defaultBranch: "main",
    defaultBranchSource: "remote",
    localBranch: "feature/local-only",
    sync: {
      workingTreeDirty: false,
      untrackedFiles: true,
      unpushedCommits: 0,
      behindCommits: 0,
      diverged: false,
      localOnlyBranch: false,
      remoteBranchMissing: false,
      remoteVerified: true,
    },
  });

  const featureInspected = await cloudCtrl.project(
    {
      id: "real",
      displayName: "Real Repo",
      path: realProjectPath,
      cloudRepository: "example/repo",
    },
    "feature/pushed",
  );
  expect(featureInspected).toMatchObject({
    available: true,
    branch: "feature/pushed",
    sync: { remoteVerified: true, remoteBranchMissing: false },
  });

  const missingRemote = await cloudCtrl.project(
    {
      id: "real",
      displayName: "Real Repo",
      path: realProjectPath,
      cloudRepository: "example/repo",
    },
    "feature/local-only",
  );
  expect(missingRemote).toMatchObject({
    available: true,
    sync: { localOnlyBranch: true, remoteBranchMissing: true, remoteVerified: true },
  });
});

it("serves enriched projects with opt-in, cloud readiness, atomic initialPrompt launch, and reconcile recovery", async () => {
  const remote = provider();
  const store = new InMemoryHostStore();
  const app = host(remote.port, store);

  // /api/v1/projects preserves minimal shape without x-rac-execution: 1
  const plainProjects = await app.inject({ url: "/api/v1/projects" });
  expect(plainProjects.json()).toEqual({
    projects: [
      { id: "approved", displayName: "Example" },
      { id: "local", displayName: "Local workspace" },
    ],
  });
  const enrichedProjects = await app.inject({ url: "/api/v1/projects", headers });
  expect(enrichedProjects.json()).toEqual({
    launchWithPrompt: true,
    projects: [
      {
        id: "approved",
        displayName: "Example",
        cloudRepository: "example/repo",
        cloudGranted: true,
      },
      { id: "local", displayName: "Local workspace", cloudGranted: false },
    ],
  });

  // /api/v1/cloud/readiness and ?branch=
  const readiness = await app.inject({ url: "/api/v1/cloud/readiness", headers });
  expect(readiness.statusCode).toBe(200);
  expect(readiness.json()).toMatchObject({
    availability: "ready",
    authentication: { state: "confirmed", user: "alice" },
    repositoryAccess: { approvedProjectsCount: 1, eligibleProjectsCount: 1 },
  });
  expect(
    (await app.inject({ url: "/api/v1/projects/approved/cloud?branch=..bad", headers })).statusCode,
  ).toBe(400);
  expect(
    (await app.inject({ url: "/api/v1/projects/approved/cloud?branch=main", headers })).json(),
  ).toMatchObject({ available: true, branch: "main" });

  // Atomic Cloud task creation with initialPrompt + idempotent retry
  const reqId = crypto.randomUUID();
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: reqId,
      projectId: "approved",
      runtimeId: "command-code",
      execution: { location: "cloud", baseBranch: "main" },
      initialPrompt: "Investigate test flake",
    },
  });
  expect(created.statusCode).toBe(201);
  const createdSession = created.json<{ session: Session }>().session;
  expect(createdSession).toMatchObject({
    status: "running",
    nativeSessionId: taskId,
    cloud: { state: "submitted", baseBranch: "main", targetSha: "a".repeat(40) },
  });
  expect(createdSession.activeTurnId).toBeTruthy();

  const replay = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: reqId,
      projectId: "approved",
      runtimeId: "command-code",
      execution: { location: "cloud", baseBranch: "main" },
      initialPrompt: "Investigate test flake",
    },
  });
  expect(replay.statusCode).toBe(201);
  expect(replay.json<{ session: Session }>().session.id).toBe(createdSession.id);
  expect(remote.submit).toHaveBeenCalledTimes(1);

  // Deterministic submit rejection rolls back unlaunched session cleanly
  const countBefore = store.sessions.size;
  remote.submit.mockRejectedValueOnce(new CloudError("Branch missing on remote", 409, false));
  const rejected = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: crypto.randomUUID(),
      projectId: "approved",
      runtimeId: "command-code",
      execution: { location: "cloud", baseBranch: "main" },
      initialPrompt: "Should rollback",
    },
  });
  expect(rejected.statusCode).toBe(409);
  expect(store.sessions.size).toBe(countBefore);

  // Uncertain initial launch persists with deliveryUnconfirmed and can be reconciled
  remote.submit.mockRejectedValueOnce(new CloudError("Network lost mid-submit", 502, true));
  const uncertain = await app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: {
      requestId: crypto.randomUUID(),
      projectId: "approved",
      runtimeId: "command-code",
      execution: { location: "cloud", baseBranch: "main" },
      initialPrompt: "Uncertain task",
    },
  });
  expect(uncertain.statusCode).toBe(201);
  const uncertainSession = uncertain.json<{ session: Session }>().session;
  expect(uncertainSession.cloud).toMatchObject({
    state: "unknown",
    deliveryUnconfirmed: true,
  });

  // Clearing unlocks draft state cleanly
  const cleared = await app.inject({
    method: "POST",
    url: `/api/v1/sessions/${uncertainSession.id}/cloud/reconcile`,
    headers,
    payload: { action: "clear" },
  });
  expect(cleared.statusCode).toBe(200);
  expect(cleared.json<{ session: Session }>().session.cloud).toMatchObject({ state: "draft" });
  expect(cleared.json<{ session: Session }>().session.cloud?.deliveryUnconfirmed).toBeUndefined();

  // A normal draft cannot claim a remote run through recovery.
  remote.setState("running");
  const attached = await app.inject({
    method: "POST",
    url: `/api/v1/sessions/${uncertainSession.id}/cloud/reconcile`,
    headers,
    payload: { action: "attach", nativeSessionId: cloudId },
  });
  expect(attached.statusCode).toBe(409);

  // Deterministic follow-up rejection on a completed session records turn status "failed" (never "completed")
  const finished = await draft(app, { sessionId: cloudId });
  remote.setState("completed");
  await app.inject({
    method: "POST",
    url: `/api/v1/sessions/${finished.id}/cloud/refresh`,
    headers,
  });
  remote.submit.mockRejectedValueOnce(new CloudError("Remote policy denied", 409, false));
  const failedFollowUp = await app.inject({
    method: "POST",
    url: `/api/v1/sessions/${finished.id}/prompts`,
    headers,
    payload: { requestId: "follow-up-reject", text: "Try follow-up" },
  });
  expect(failedFollowUp.statusCode).toBe(409);
  const failedTurn = [...store.turns.values()].find(
    (entry) => entry.sessionId === finished.id && entry.prompt === "Try follow-up",
  );
  expect(failedTurn?.status).toBe("failed");
});

it("wraps invalid or HTML server payloads in friendly HostApiError invalid_response", async () => {
  const err1 = await new HostClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () =>
      new Response("<html><body>Bad Gateway</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
  })
    .getProjects()
    .catch((e: unknown) => e);
  expect(err1).toBeInstanceOf(HostApiError);
  if (err1 instanceof HostApiError) {
    expect(err1.code).toBe("invalid_response");
    expect(err1.message).not.toContain("invalid_type");
  }

  const err2 = await new HostClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () =>
      new Response(JSON.stringify({ wrong: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  })
    .getCloudReadiness()
    .catch((e: unknown) => e);
  expect(err2).toBeInstanceOf(HostApiError);
  if (err2 instanceof HostApiError) {
    expect(err2.code).toBe("invalid_response");
    expect(err2.message).not.toContain("ZodError");
    expect(err2.message).not.toContain("Unrecognized");
  }
});

it("blocks cached and moved branch tips at dispatch and retains an ambiguous launch after receipt expiry", async () => {
  const remote = provider();
  const filename = join(await temp(), "state.sqlite");
  const app = host(remote.port, new SQLiteHostStore({ filename }));
  const expectedSha = "a".repeat(40);
  const verified = await remote.port.target(project, "main");
  if (!verified.sync) throw new Error("The fixture requires a verified GitHub branch");
  const target = vi.spyOn(remote.port, "target");
  target.mockResolvedValueOnce({
    ...verified,
    defaultBranchSource: "local_origin_head",
    sync: { ...verified.sync, remoteVerified: false },
  });
  const payload = {
    requestId: "new-cloud-check",
    projectId: project.id,
    runtimeId: "command-code",
    execution: { location: "cloud", baseBranch: "main", expectedSha },
    initialPrompt: "Inspect the verified branch",
  };
  const request = { method: "POST", url: "/api/v1/sessions", headers, payload } as const;
  const missingReceipt = await app.inject({
    ...request,
    payload: { ...payload, reconcileOnly: true },
  });
  expect(missingReceipt.statusCode).toBe(409);
  expect(missingReceipt.json().error.code).toBe("cloud_receipt_missing");
  expect(remote.submit).not.toHaveBeenCalled();

  const unverified = await app.inject(request);
  expect(unverified.statusCode).toBe(409);
  expect(remote.submit).not.toHaveBeenCalled();

  target.mockResolvedValueOnce(verified);
  target.mockResolvedValueOnce({ ...verified, resolvedSha: "b".repeat(40) });
  const moved = await app.inject({ ...request, payload: { ...payload, requestId: "changed-tip" } });
  expect(moved.statusCode).toBe(409);
  expect(moved.json().error.message).toContain("branch changed");
  expect(remote.submit).not.toHaveBeenCalled();

  remote.submit.mockRejectedValueOnce(new CloudError("Response lost", 502, true));
  const launch = { ...request, payload: { ...payload, requestId: "ambiguous-launch" } };
  const started = await app.inject(launch);
  expect(started.statusCode).toBe(201);
  const session = started.json<{ session: Session }>().session;
  expect(session.cloud).toMatchObject({ state: "unknown", deliveryUnconfirmed: true });
  await app.close();

  const reopened = host(remote.port, new SQLiteHostStore({ filename, idempotencyRetentionMs: 1 }));
  const recovered = await reopened.inject(launch);
  expect(recovered.statusCode).toBe(201);
  expect(recovered.json<{ session: Session }>().session).toMatchObject({
    id: session.id,
    cloud: { state: "unknown", deliveryUnconfirmed: true },
  });
  expect(remote.submit).toHaveBeenCalledTimes(1);

  const oldClient = await reopened.inject({
    url: `/api/v1/sessions/${session.id}`,
    headers: { "x-rac-execution": "1" },
  });
  expect(oldClient.json().session.cloud).not.toHaveProperty("targetSha");
});

it("waits for a live paid attempt before returning its recovery receipt", async () => {
  const remote = provider();
  const store = new InMemoryHostStore();
  const app = host(remote.port, store);
  let rejectSubmission: (error: CloudError) => void = () => {};
  remote.submit.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectSubmission = reject;
      }),
  );
  const payload = {
    requestId: "pending-rejected",
    projectId: project.id,
    runtimeId: "command-code",
    execution: { location: "cloud", baseBranch: "main" },
    initialPrompt: "Retain the task if submission is rejected",
  };
  const request = { method: "POST", url: "/api/v1/sessions", headers, payload } as const;
  const initial = Promise.resolve(app.inject(request));
  await vi.waitFor(() => expect(remote.submit).toHaveBeenCalledTimes(1));
  const retry = Promise.resolve(
    app.inject({ ...request, payload: { ...payload, reconcileOnly: true } }),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  rejectSubmission(new CloudError("Cloud declined the task", 409));
  expect((await initial).statusCode).toBe(409);
  expect((await retry).statusCode).toBe(409);
  expect(store.sessions.size).toBe(0);
  expect(remote.submit).toHaveBeenCalledTimes(1);
});
