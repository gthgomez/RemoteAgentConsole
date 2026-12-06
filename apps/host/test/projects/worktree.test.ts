import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodexExecutionSettings,
  cloudHeader,
  executionControlsHeader,
  expectedModeRevisionHeader,
  sessionResponseSchema,
  workspacesHeader,
} from "@remote-agent-console/contracts";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostApp } from "../../src/index.js";
import type { RuntimeSupervisorPort } from "../../src/ports.js";
import { canonicalizeConfiguredProjects } from "../../src/projects/canonicalize.js";
import { createWorktreeManager, type WorkspaceRecord } from "../../src/projects/worktree.js";
import { SQLiteHostStore } from "../../src/store.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("isolated Git worktrees", () => {
  let directory: string;
  let source: string;
  let worktreeRoot: string;

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "fieldwork-worktree-")));
    source = join(directory, "source & checkout");
    worktreeRoot = join(directory, "approved & worktrees");
    await mkdir(source);
    await mkdir(worktreeRoot);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function createRepository(path = source) {
    git(path, "init", "-q", "-b", "source");
    git(path, "config", "user.email", "test@example.invalid");
    git(path, "config", "user.name", "Fieldwork test");
    git(path, "config", "commit.gpgsign", "false");
    git(path, "config", "core.autocrlf", "false");
  }

  async function commitFixture() {
    createRepository();
    await writeFile(join(source, "tracked.txt"), "committed\n");
    await writeFile(join(source, ".gitattributes"), "tracked.txt filter=fixture\n");
    git(source, "add", "--", "tracked.txt", ".gitattributes");
    git(source, "commit", "-qm", "fixture");
  }

  it("makes independent branches from committed HEAD and reopens without losing dirty files", async () => {
    await commitFixture();
    const sourceCommit = git(source, "rev-parse", "HEAD");
    git(source, "config", "filter.fixture.smudge", "echo smudged");
    git(source, "config", "filter.fixture.required", "true");
    const hooks = join(source, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    git(source, "config", "core.hooksPath", hooks);
    const hook = join(hooks, "post-checkout");
    await writeFile(hook, "#!/bin/sh\necho executed > checkout-hook-ran\n");
    await chmod(hook, 0o755);
    await writeFile(join(source, "tracked.txt"), "source edits\n");
    await writeFile(join(source, "untracked.txt"), "private to source\n");
    const project = { id: "repo", displayName: "Repository", path: source, worktreeRoot };
    const manager = createWorktreeManager({ ...process.env, GIT_DIR: join(directory, "foreign") });
    const records: WorkspaceRecord[] = [];
    const { path: first, directoryIdentity } = await manager.create(project, (record) =>
      records.push(record),
    );
    const { path: second } = await manager.create(project, (record) => records.push(record));
    const [firstRecord, secondRecord] = records;
    expect(firstRecord?.id).not.toBe(secondRecord?.id);
    expect(firstRecord?.baseCommit).toBe(sourceCommit);
    expect(first).not.toBe(second);
    expect(git(first, "branch", "--show-current")).toBe(firstRecord?.branch);
    expect(git(second, "branch", "--show-current")).toBe(secondRecord?.branch);
    expect(git(source, "branch", "--show-current")).toBe("source");
    expect(git(source, "rev-parse", "HEAD")).toBe(sourceCommit);
    expect(await readFile(join(source, "tracked.txt"), "utf8")).toBe("source edits\n");
    expect(await readFile(join(first, "tracked.txt"), "utf8")).toBe("committed\n");
    await expect(readFile(join(first, "checkout-hook-ran"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(first, "untracked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(first, "tracked.txt"), "worktree edits\n");
    expect(await readFile(join(second, "tracked.txt"), "utf8")).toBe("committed\n");
    if (!firstRecord) throw new Error("Expected a persisted worktree record");
    await expect(manager.reopen(project, firstRecord)).rejects.toMatchObject({
      code: "workspace_unavailable",
    });
    firstRecord.directoryIdentity = directoryIdentity;
    expect(await createWorktreeManager().reopen(project, firstRecord)).toBe(first);
    expect(await readFile(join(first, "tracked.txt"), "utf8")).toBe("worktree edits\n");

    const gitfile = join(first, ".git");
    const savedGitfile = join(first, ".git-saved");
    await rename(gitfile, savedGitfile);
    await writeFile(gitfile, await readFile(join(second, ".git")));
    await expect(manager.reopen(project, firstRecord)).rejects.toMatchObject({
      code: "workspace_unavailable",
    });
    await rm(gitfile);
    await rename(savedGitfile, gitfile);

    const moved = join(worktreeRoot, "moved");
    await rename(first, moved);
    await mkdir(first);
    await writeFile(gitfile, await readFile(join(moved, ".git")));
    await expect(manager.reopen(project, firstRecord)).rejects.toMatchObject({
      code: "workspace_unavailable",
    });
    await rm(gitfile);
    await rmdir(first);
    await symlink(second, first, process.platform === "win32" ? "junction" : "dir");
    await expect(manager.reopen(project, firstRecord)).rejects.toMatchObject({
      code: "workspace_unavailable",
    });
  });

  it("suppresses a required filter configured only on the destination branch", async () => {
    await commitFixture();
    const filter = join(directory, "conditional-filter.config");
    await writeFile(
      filter,
      '[filter "fixture"]\n  smudge = echo conditional-filter-ran\n  required = true\n',
    );
    git(source, "config", "includeIf.onbranch:fieldwork/**.path", filter);
    expect(git(source, "config", "--name-only", "--list")).not.toContain("filter.fixture.smudge");
    const project = { id: "repo", displayName: "Repository", path: source, worktreeRoot };
    const { path } = await createWorktreeManager().create(project, () => {});
    expect(git(path, "config", "--get", "filter.fixture.smudge")).toBe(
      "echo conditional-filter-ran",
    );
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("committed\n");
  });

  it("requires the allowlisted repository root and a committed HEAD", async () => {
    const project = { id: "repo", displayName: "Repository", path: source, worktreeRoot };
    const manager = createWorktreeManager();
    const unexpected = () => {
      throw new Error("Must not reserve a workspace");
    };
    await expect(manager.create(project, unexpected)).rejects.toMatchObject({
      code: "workspace_not_repository",
    });
    createRepository();
    await expect(manager.create(project, unexpected)).rejects.toMatchObject({
      code: "workspace_no_commit",
    });
    await writeFile(join(source, "tracked.txt"), "committed\n");
    git(source, "add", "--", "tracked.txt");
    git(source, "commit", "-qm", "fixture");
    const nested = join(source, "nested");
    await mkdir(nested);
    await expect(manager.create({ ...project, path: nested }, unexpected)).rejects.toMatchObject({
      code: "workspace_not_repository",
    });
    await expect(
      canonicalizeConfiguredProjects([{ ...project, worktreeRoot: nested }]),
    ).rejects.toThrow(/outside the allowlisted project directories/i);
    const alias = join(directory, "alias");
    await symlink(worktreeRoot, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(
      canonicalizeConfiguredProjects([{ ...project, worktreeRoot: alias }]),
    ).rejects.toThrow(/canonical path/i);
  });

  it("allows concurrent worktrees for independent repositories sharing an approved parent", async () => {
    const other = join(directory, "other source");
    await mkdir(other);
    createRepository(other);
    git(other, "commit", "--allow-empty", "-qm", "other fixture");
    await commitFixture();
    const manager = createWorktreeManager();
    const paths = await Promise.all([
      manager.create({ id: "first", displayName: "First", path: source, worktreeRoot }, () => {}),
      manager.create({ id: "second", displayName: "Second", path: other, worktreeRoot }, () => {}),
    ]);
    expect(paths[0]?.path).not.toBe(paths[1]?.path);
    expect(await readdir(worktreeRoot)).toHaveLength(2);
  });

  it.each(["opencode", "codex"] as const)(
    "resumes a saved %s worktree through the host",
    async (runtimeId) => {
      await commitFixture();
      const database = join(directory, "host.sqlite");
      const starts: Array<{
        path: string;
        nativeSessionId?: string;
        codexExecution?: CodexExecutionSettings;
      }> = [];
      let promptCount = 0;
      let modeAvailable = false;
      let mode = { current: "build", choices: [{ value: "build", label: "Build" }], revision: 0 };
      const launchReceipts: Array<unknown> = [];
      const supervisor: RuntimeSupervisorPort = {
        runtimes: () => [
          {
            id: runtimeId,
            installed: true,
            displayName: "OpenCode",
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
        async createSession(input) {
          starts.push({
            path: (await input.resolveWorkspace?.()) ?? input.projectPath,
            ...(input.nativeSessionId && { nativeSessionId: input.nativeSessionId }),
            ...(input.codexExecution && { codexExecution: input.codexExecution }),
          });
          const inspection = new Database(database, { readonly: true });
          try {
            const requestId = input.nativeSessionId ? "resume-worktree" : "new-worktree";
            launchReceipts.push(
              inspection
                .prepare(
                  "SELECT status_code, directory_identity FROM idempotency_keys, session_workspaces WHERE request_key = ? AND session_id = ?",
                )
                .get(`create-session:${requestId}`, input.sessionId),
            );
          } finally {
            inspection.close();
          }
          return {
            nativeSessionId: input.nativeSessionId ?? "fixture-native",
            async prompt(turnId) {
              promptCount += 1;
              input.onEvent({ eventType: "turn.completed", payload: { turnId } });
            },
            ...(runtimeId === "opencode" && {
              getControls: () => ({ ...(modeAvailable && { mode }), commands: [] }),
              async setControl() {
                mode = { ...mode, revision: mode.revision + 1 };
                return { mode, commands: [] };
              },
            }),
            async cancel() {},
            async respondPermission() {},
            async close() {},
          };
        },
      };
      const project = { id: "repo", displayName: "Repository", path: source, worktreeRoot };
      const startHost = () =>
        createHostApp({
          machineId: "fixture",
          projects: [project],
          supervisor,
          store: new SQLiteHostStore({ filename: database }),
        });
      const headers = {
        [workspacesHeader]: "1",
        [cloudHeader]: "1",
        [executionControlsHeader]: "1",
      };
      const app = startHost();
      const createInput = {
        method: "POST" as const,
        url: "/api/v1/sessions",
        headers,
        payload: {
          requestId: "new-worktree",
          projectId: project.id,
          runtimeId,
          workspace: { mode: "new" },
        },
      };
      let originalId = "";
      let originalPath = "";
      const resumeInput = () => ({
        ...createInput,
        payload: {
          ...createInput.payload,
          requestId: "resume-worktree",
          workspace: { mode: "resume", sessionId: originalId },
        },
      });
      const reconcile = (input: typeof createInput) => ({
        ...input,
        payload: { ...input.payload, reconcileOnly: true },
      });
      try {
        const projects = await app.inject({ url: "/api/v1/projects", headers });
        expect(projects.json()).toEqual({
          projects: [{ id: project.id, displayName: project.displayName, worktrees: true }],
        });
        const legacyProjects = await app.inject({ url: "/api/v1/projects" });
        expect(legacyProjects.json()).toEqual({
          projects: [{ id: project.id, displayName: project.displayName }],
        });
        const [first, retry] = await Promise.all([
          app.inject(createInput),
          app.inject(createInput),
        ]);
        expect(first.statusCode).toBe(201);
        expect(retry.json()).toEqual(first.json());
        const savedReceipt = await app.inject(reconcile(createInput));
        expect(savedReceipt.statusCode).toBe(201);
        expect(savedReceipt.json()).toEqual(first.json());
        expect(first.body).not.toContain("locationKey");
        expect(first.body).not.toContain("approved & worktrees");
        const { session } = sessionResponseSchema.parse(first.json());
        expect(session.workspace?.branch).toMatch(/^fieldwork\//);
        originalId = session.id;
        if (!session.workspace) throw new Error("Expected the host worktree relationship");
        originalPath = join(worktreeRoot, session.workspace.id);
        expect(starts).toEqual([{ path: originalPath }]);
        const beforeDisconnect = await app.inject(resumeInput());
        expect(beforeDisconnect.statusCode).toBe(409);
        const legacySession = await app.inject({
          url: `/api/v1/sessions/${originalId}`,
          headers: { [cloudHeader]: "1" },
        });
        expect(legacySession.json().session.workspace).toBeUndefined();
        await writeFile(join(originalPath, "tracked.txt"), "uncommitted worktree edit\n");
      } finally {
        await app.close();
      }
      const receiptDatabase = new Database(database);
      try {
        expect(
          receiptDatabase
            .prepare("UPDATE idempotency_keys SET created_at = 1 WHERE request_key = ?")
            .run("create-session:new-worktree").changes,
        ).toBe(1);
      } finally {
        receiptDatabase.close();
      }
      const restarted = startHost();
      try {
        const expiredCreation = await restarted.inject(reconcile(createInput));
        const missingResume = await restarted.inject(reconcile(resumeInput()));
        for (const result of [expiredCreation, missingResume]) {
          expect(result.statusCode).toBe(409);
          expect(result.json().error.code).toBe("workspace_creation_interrupted");
        }
        expect(starts).toEqual([{ path: originalPath }]);
        expect(await readdir(worktreeRoot)).toHaveLength(1);
        const existing = await restarted.inject({ url: `/api/v1/sessions/${originalId}`, headers });
        expect(existing.statusCode).toBe(200);
        const resumed = await restarted.inject(resumeInput());
        expect(resumed.statusCode).toBe(201);
        expect(resumed.json().session).toMatchObject({
          nativeOrigin: "resumed",
          nativeSessionId: "fixture-native",
          workspace: existing.json().session.workspace,
        });
        expect(starts).toEqual([
          { path: originalPath },
          {
            path: originalPath,
            nativeSessionId: "fixture-native",
            ...(runtimeId === "codex" && {
              codexExecution: {
                sandbox: "read-only",
                approvalPolicy: "never",
                approvalReviewer: "user",
              },
            }),
          },
        ]);
        expect(launchReceipts).toEqual([
          { status_code: 409, directory_identity: expect.stringMatching(/^[a-f0-9]{64}$/) },
          { status_code: 409, directory_identity: expect.stringMatching(/^[a-f0-9]{64}$/) },
        ]);
        expect(promptCount).toBe(0);
        expect(await readdir(worktreeRoot)).toHaveLength(1);
        expect(await readFile(join(originalPath, "tracked.txt"), "utf8")).toBe(
          "uncommitted worktree edit\n",
        );
        if (runtimeId === "opencode") {
          const path = `/api/v1/sessions/${resumed.json().session.id}`;
          const request = (revision?: number, requestId = "continue") =>
            restarted.inject({
              method: "POST",
              url: `${path}/prompts`,
              headers: {
                ...headers,
                ...(revision !== undefined && { [expectedModeRevisionHeader]: String(revision) }),
              },
              payload: { requestId, text: "Continue after explicit mode review" },
            });
          const review = (revision: number) =>
            restarted.inject({
              method: "PUT",
              url: `${path}/controls`,
              headers,
              payload: { kind: "mode", value: "build", expectedRevision: revision },
            });
          const unavailable = await restarted.inject({ url: `${path}/controls`, headers });
          expect(unavailable.json()).toMatchObject({ workspaceModeReview: "unavailable" });
          expect((await request()).json().error.code).toBe("workspace_mode_unavailable");
          modeAvailable = true;
          const controls = await restarted.inject({ url: `${path}/controls`, headers });
          expect(controls.json()).toMatchObject({
            workspaceModeReview: "required",
            mode: { current: "build", revision: 0 },
          });
          expect((await request(0)).statusCode).toBe(409);
          expect((await review(0)).json().workspaceModeReview).toBeUndefined();
          mode = { ...mode, revision: 2 };
          expect((await request(2)).statusCode).toBe(409);
          expect(promptCount).toBe(0);
          expect((await review(2)).statusCode).toBe(200);
          expect((await request(3)).statusCode).toBe(202);
          expect(promptCount).toBe(1);
          modeAvailable = false;
          expect((await request(3, "after-disappearance")).json().error.code).toBe(
            "workspace_mode_unavailable",
          );
          expect(promptCount).toBe(1);
        }
      } finally {
        await restarted.close();
      }
    },
  );
});
