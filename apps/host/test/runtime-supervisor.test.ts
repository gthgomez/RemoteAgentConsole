import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpRuntimeOptions } from "@remote-agent-console/acp-client";
import type {
  ChangeSessionControl,
  RuntimeCapabilities,
  SessionControls,
} from "@remote-agent-console/contracts";
import type {
  RuntimeAdapter,
  RuntimeEvent,
  RuntimeSession,
} from "@remote-agent-console/runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostApp } from "../src/index.js";
import {
  commandCodeVersion,
  createRuntimeSupervisor,
  RuntimeCapacityError,
} from "../src/runtime-supervisor.js";

it("never presents version diagnostics as a Command Code version", () => {
  expect(commandCodeVersion("Warning in /private/path")).toBeUndefined();
  expect(commandCodeVersion("1.2.3 from /private/path")).toBeUndefined();
  expect(commandCodeVersion("Warning in /private/path\r\nCommand Code v1.2.3\r\n")).toBe("v1.2.3");
  expect(commandCodeVersion("1.96.0")).toBe("1.96.0");
});

const capabilities: RuntimeCapabilities = {
  sessions: { create: true, resume: false, list: false },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: false, effort: false },
  modes: false,
  plans: false,
  commands: false,
  images: false,
  files: false,
};
const temporaryDirectories: string[] = [];
const expectedVersions =
  process.platform === "win32"
    ? { commandCode: process.version, openCode: process.version.replace(/^v/, "") }
    : { commandCode: "1.2.3", openCode: "4.5.6" };

async function makeExecutable(directory: string, name: string, version: string): Promise<string> {
  // Windows needs a real named executable; a copied node.exe reports its own version.
  if (process.platform === "win32") {
    const path = join(directory, `${name}.exe`);
    await copyFile(process.execPath, path);
    return path;
  }
  const path = join(directory, name);
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
  await chmod(path, 0o755);
  return path;
}

async function makeRuntimeFixtures() {
  const directory = await mkdtemp(join(tmpdir(), "host-runtime-supervisor-"));
  temporaryDirectories.push(directory);
  return {
    commandCode: await makeExecutable(directory, "command-code", "1.2.3"),
    openCode: await makeExecutable(directory, "opencode", "v4.5.6"),
  };
}

function createFakeAcpFactory(
  received: AcpRuntimeOptions[],
  cancelled: string[] = [],
  completions?: Array<() => void>,
) {
  return (options: AcpRuntimeOptions): RuntimeAdapter => {
    received.push(options);
    return {
      id: options.id,
      displayName: options.displayName,
      async connect({ projectId }) {
        expect(options.projects[projectId]).toBeDefined();
        const listeners = new Set<(event: RuntimeEvent) => void>();
        const session: RuntimeSession = {
          id: `runtime-${options.id}-session`,
          capabilities,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          async prompt(text) {
            completions?.push(() => {
              for (const listener of listeners)
                listener({ type: "turn.completed", turnId: "adapter-generated" });
            });
            for (const listener of listeners) {
              listener({ type: "message.delta", turnId: "adapter-generated", text });
              listener({
                type: "permission.requested",
                turnId: "adapter-generated",
                permissionId: "runtime-permission",
                title: "Run tool",
                options: [{ optionId: "allow-once", name: "Allow once" }],
              });
            }
          },
          async cancel() {
            cancelled.push(options.id);
          },
          async resolvePermission(permissionId, optionId) {
            for (const listener of listeners) {
              listener({ type: "permission.resolved", permissionId, optionId });
            }
          },
          async close() {},
        };
        return {
          capabilities,
          async createSession() {
            return session;
          },
          async close() {},
        };
      },
    };
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("general runtime supervisor", () => {
  it("keeps idle sessions connected and admits exactly four concurrent prompts including approvals", async () => {
    const executables = await makeRuntimeFixtures();
    const project = { id: "repo", displayName: "Repo", path: tmpdir() };
    const completions: Array<() => void> = [];
    let free = 2800;
    const supervisor = createRuntimeSupervisor({
      projects: [project],
      env: { PATH: "", RAC_OPENCODE_EXECUTABLE: executables.openCode },
      freeMemory: () => free * 1024 ** 2,
      adapterFactory: createFakeAcpFactory([], [], completions),
    });
    const app = createHostApp({ machineId: "test", projects: [project], supervisor });
    const open = (requestId: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId, runtimeId: "opencode", projectId: project.id },
      });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push((await open(`open-${i}`)).json().session.id);
      expect(supervisor.capacity?.()).toMatchObject({ running: 0, reason: "connection_memory" });
      expect((await open("pressure")).statusCode).toBe(503);
      free = 8000;
      ids.push((await open("extra")).json().session.id);
      expect(supervisor.capacity?.()).toMatchObject({ connected: 5, running: 0 });
      const replies = await Promise.all(
        ids.map((id) =>
          app.inject({
            method: "POST",
            url: `/api/v1/sessions/${id}/prompts`,
            payload: { requestId: `run-${id}`, text: "work" },
          }),
        ),
      );
      expect(replies.map((r) => r.statusCode).sort()).toEqual([202, 202, 202, 202, 503]);
      expect(replies.find((r) => r.statusCode === 503)?.json().error.code).toBe("runtime_capacity");
      expect(supervisor.capacity?.()).toMatchObject({ connected: 5, running: 4, reserved: 0 });
      expect((await open("full")).statusCode).toBe(503);
      expect(completions).toHaveLength(4);
      completions[0]?.();
      expect(supervisor.capacity?.()).toMatchObject({ connected: 5, running: 3 });
      const retry = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${ids[replies.findIndex((r) => r.statusCode === 503)]}/prompts`,
        payload: { requestId: "retry", text: "work" },
      });
      expect(retry.statusCode).toBe(202);
      expect(completions).toHaveLength(5);
      expect(supervisor.capacity?.()).toMatchObject({ connected: 5, running: 4 });
      for (const finish of completions.slice(1)) finish();
      for (let i = 5; i < 12; i++) expect((await open(`idle-${i}`)).statusCode).toBe(201);
      expect((await open("thirteen")).statusCode).toBe(503);
      expect(supervisor.capacity?.()).toMatchObject({
        connected: 12,
        running: 0,
        reason: "connections",
      });
    } finally {
      await app.close();
    }
  });

  it("conservatively reserves connections without a host activity signal", async () => {
    const executables = await makeRuntimeFixtures();
    const project = { id: "repo", displayName: "Repo", path: tmpdir() };
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let starts = 0;
    const supervisor = createRuntimeSupervisor({
      projects: [project],
      env: { PATH: "", RAC_OPENCODE_EXECUTABLE: executables.openCode },
      adapterFactory(options) {
        const adapter = createFakeAcpFactory([])(options);
        return {
          ...adapter,
          async connect(input) {
            starts += 1;
            if (starts === 4) await gate;
            return adapter.connect(input);
          },
        };
      },
    });
    const onEvent = vi.fn();
    const open = (sessionId: string) =>
      supervisor.createSession({
        sessionId,
        projectId: project.id,
        projectPath: project.path,
        runtimeId: "opencode",
        onEvent,
      });
    try {
      const active = await open("active");
      await active.prompt("turn", "test");
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "permission.requested" }),
      );
      const idle = await open("idle");
      await open("another");
      const fourth = open("four");
      await vi.waitFor(() => expect(starts).toBe(4));
      await expect(open("five")).rejects.toBeInstanceOf(RuntimeCapacityError);
      expect(starts).toBe(4);
      release();
      await fourth;
      await expect(open("full")).rejects.toBeInstanceOf(RuntimeCapacityError);
      await idle.close?.();
      await open("replacement");
      await expect(open("still-full")).rejects.toBeInstanceOf(RuntimeCapacityError);
    } finally {
      release();
      await supervisor.close?.();
    }
  });

  it("lists discovered runtimes and creates their ACP adapters from executable configuration", async () => {
    const executables = await makeRuntimeFixtures();
    const received: AcpRuntimeOptions[] = [];
    const cancelled: string[] = [];
    const project = { id: "repo", displayName: "Repo", path: "/tmp/repo" };
    const supervisor = createRuntimeSupervisor({
      projects: [project],
      env: {
        PATH: "/usr/bin",
        RAC_CONTROL_DIRECTORY: "synthetic-managed-control-path",
        RAC_HOST_DATABASE_PATH: "synthetic-managed-database-path",
        RAC_FIELDWORK_INSTALL_ROOT: "synthetic-update-request-root",
        RAC_COMMAND_CODE_EXECUTABLE: executables.commandCode,
        RAC_OPENCODE_EXECUTABLE: executables.openCode,
        RAC_CODEX_EXECUTABLE: join(executables.openCode, "missing"),
        RAC_ANTIGRAVITY_EXECUTABLE: executables.openCode,
      },
      adapterFactory: createFakeAcpFactory(received, cancelled),
    });

    expect(
      (await supervisor.runtimes()).map(({ id, installed, version }) => ({
        id,
        installed,
        version,
      })),
    ).toEqual([
      { id: "fake", installed: true, version: "0.1.0" },
      { id: "command-code", installed: true, version: expectedVersions.commandCode },
      { id: "opencode", installed: true, version: expectedVersions.openCode },
      { id: "codex", installed: false, version: undefined },
      { id: "antigravity", installed: true, version: expectedVersions.openCode },
    ]);

    const onEvent = vi.fn();
    const session = await supervisor.createSession({
      sessionId: "host-session",
      projectId: project.id,
      projectPath: project.path,
      runtimeId: "opencode",
      onEvent,
    });
    await session.prompt("hello", "safe text");
    await session.respondPermission("host-session:runtime-permission", "allow-once");
    await session.cancel("hello");

    expect(received).toHaveLength(3);
    expect(cancelled).toEqual(["opencode"]);
    expect(received[1]).toMatchObject({
      id: "opencode",
      command: executables.openCode,
      args: ["acp"],
      projects: { repo: "/tmp/repo" },
      env: { PATH: "/usr/bin", RAC_FIELDWORK_INSTALL_ROOT: "synthetic-update-request-root" },
    });
    expect(Object.keys(received[1]?.env ?? {}).filter((key) => /^RAC_/i.test(key))).toEqual([
      "RAC_FIELDWORK_INSTALL_ROOT",
    ]);
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { eventType: "message.delta", payload: { turnId: "hello", text: "safe text" } },
      {
        eventType: "permission.requested",
        payload: {
          turnId: "hello",
          permissionId: "host-session:runtime-permission",
          title: "Run tool",
          options: [{ optionId: "allow-once", name: "Allow once" }],
        },
      },
      {
        eventType: "permission.resolved",
        payload: { permissionId: "host-session:runtime-permission", optionId: "allow-once" },
      },
    ]);
    await supervisor.close?.();
  });

  it("serves the runtime catalog and accepts selected runtimes through host REST", async () => {
    const executables = await makeRuntimeFixtures();
    const received: AcpRuntimeOptions[] = [];
    const project = { id: "repo", displayName: "Repo", path: "/tmp/repo" };
    const supervisor = createRuntimeSupervisor({
      projects: [project],
      env: {
        PATH: "/usr/bin",
        RAC_CONTROL_DIRECTORY: "synthetic-managed-control-path",
        RAC_HOST_DATABASE_PATH: "synthetic-managed-database-path",
        RAC_FIELDWORK_INSTALL_ROOT: "synthetic-update-request-root",
        RAC_COMMAND_CODE_EXECUTABLE: executables.commandCode,
        RAC_OPENCODE_EXECUTABLE: executables.openCode,
        RAC_CODEX_EXECUTABLE: join(executables.openCode, "missing"),
        RAC_ANTIGRAVITY_EXECUTABLE: join(executables.openCode, "missing"),
      },
      adapterFactory: createFakeAcpFactory(received),
    });
    const app = createHostApp({ machineId: "machine", projects: [project], supervisor });

    const catalog = await app.inject({ method: "GET", url: "/api/v1/runtimes" });
    expect(catalog.json().runtimes.map((runtime: { id: string }) => runtime.id)).toEqual([
      "fake",
      "command-code",
      "opencode",
      "codex",
      "antigravity",
    ]);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-1", projectId: "repo", runtimeId: "command-code" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().session.runtimeId).toBe("command-code");
    expect(received[0]).toMatchObject({ id: "command-code", command: executables.commandCode });
    await app.close();
  });

  it("defaults new Antigravity sessions to Auto when advertised and preserves non-AGY or resumed modes", async () => {
    const executables = await makeRuntimeFixtures();
    const project = { id: "repo", displayName: "Repo", path: tmpdir() };
    const modeCalls: Array<{ runtimeId: string; sessionId: string; change: ChangeSessionControl }> =
      [];
    const closed: string[] = [];
    const modesByRuntime = new Map<string, NonNullable<SessionControls["mode"]>>();
    let rejectAuto = false;
    let retainDefault = false;
    let disconnectOnRead = false;

    const makeMode = (
      current: string,
      choices: Array<{ value: string; label: string }>,
      revision = 0,
    ): NonNullable<SessionControls["mode"]> => ({ current, choices, revision });

    const supervisor = createRuntimeSupervisor({
      projects: [project],
      env: {
        PATH: "",
        RAC_OPENCODE_EXECUTABLE: executables.openCode,
        RAC_ANTIGRAVITY_EXECUTABLE: executables.openCode,
      },
      adapterFactory(options) {
        return {
          id: options.id,
          displayName: options.displayName,
          async listSessions() {
            return [
              { id: "existing-agy", title: "Existing", updatedAt: new Date(0).toISOString() },
            ];
          },
          async connect() {
            const state = modesByRuntime.get(options.id) ?? makeMode("default", []);
            let mode = { ...state, choices: [...state.choices] };
            let notify: ((event: RuntimeEvent) => void) | undefined;
            let sessionId = `runtime-${options.id}`;
            return {
              capabilities: {
                ...capabilities,
                sessions: { create: true, resume: true, list: true },
                modes: mode.choices.length > 0,
              },
              async createSession(nativeSessionId) {
                sessionId = nativeSessionId ?? `new-${options.id}`;
                return {
                  id: sessionId,
                  capabilities: {
                    ...capabilities,
                    sessions: { create: true, resume: true, list: true },
                    modes: mode.choices.length > 0,
                  },
                  subscribe(listener) {
                    notify = listener;
                    return () => {
                      notify = undefined;
                    };
                  },
                  getControls() {
                    if (disconnectOnRead)
                      notify?.({ type: "session.error", message: "disconnected" });
                    return {
                      commands: [],
                      ...(mode.choices.length > 0 && { mode }),
                    };
                  },
                  async setControl(change) {
                    modeCalls.push({ runtimeId: options.id, sessionId, change });
                    if (rejectAuto) throw new Error("mode rejected");
                    if (change.kind === "mode" && !retainDefault) {
                      mode = { ...mode, current: change.value, revision: mode.revision + 1 };
                    }
                    return { commands: [], mode };
                  },
                  async prompt() {},
                  async cancel() {},
                  async resolvePermission() {},
                  async close() {
                    closed.push(sessionId);
                  },
                };
              },
              async close() {},
            };
          },
        };
      },
    });

    try {
      modesByRuntime.set(
        "antigravity",
        makeMode(
          "default",
          [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
          ],
          3,
        ),
      );
      modesByRuntime.set(
        "opencode",
        makeMode("default", [
          { value: "default", label: "Default" },
          { value: "auto", label: "Auto" },
        ]),
      );

      const agy = await supervisor.createSession({
        sessionId: "agy-new",
        projectId: project.id,
        projectPath: project.path,
        runtimeId: "antigravity",
        onEvent() {},
      });
      expect(await agy.getControls?.()).toMatchObject({
        mode: { current: "auto", revision: 4 },
      });
      expect(modeCalls).toEqual([
        {
          runtimeId: "antigravity",
          sessionId: "new-antigravity",
          change: { kind: "mode", value: "auto", expectedRevision: 3 },
        },
      ]);

      await supervisor.createSession({
        sessionId: "agy-resumed",
        projectId: project.id,
        projectPath: project.path,
        runtimeId: "antigravity",
        nativeSessionId: "existing-agy",
        onEvent() {},
      });
      expect(modeCalls).toHaveLength(1);

      await supervisor.createSession({
        sessionId: "opencode-new",
        projectId: project.id,
        projectPath: project.path,
        runtimeId: "opencode",
        onEvent() {},
      });
      expect(modeCalls).toHaveLength(1);

      modesByRuntime.set(
        "antigravity",
        makeMode("default", [{ value: "default", label: "Default" }]),
      );
      const noAuto = await supervisor.createSession({
        sessionId: "agy-no-auto",
        projectId: project.id,
        projectPath: project.path,
        runtimeId: "antigravity",
        onEvent() {},
      });
      expect(await noAuto.getControls?.()).toMatchObject({ mode: { current: "default" } });
      expect(modeCalls).toHaveLength(1);
      await noAuto.close?.();

      modesByRuntime.set(
        "antigravity",
        makeMode("default", [
          { value: "default", label: "Default" },
          { value: "auto", label: "Auto" },
        ]),
      );
      retainDefault = true;
      await expect(
        supervisor.createSession({
          sessionId: "agy-unconfirmed",
          projectId: project.id,
          projectPath: project.path,
          runtimeId: "antigravity",
          onEvent() {},
        }),
      ).rejects.toThrow("Antigravity did not confirm Auto mode");
      retainDefault = false;

      rejectAuto = true;
      await expect(
        supervisor.createSession({
          sessionId: "agy-rejected",
          projectId: project.id,
          projectPath: project.path,
          runtimeId: "antigravity",
          onEvent() {},
        }),
      ).rejects.toThrow("mode rejected");
      rejectAuto = false;

      disconnectOnRead = true;
      modesByRuntime.set("antigravity", makeMode("auto", [{ value: "auto", label: "Auto" }]));
      await expect(
        supervisor.createSession({
          sessionId: "agy-disconnected",
          projectId: project.id,
          projectPath: project.path,
          runtimeId: "antigravity",
          onEvent() {},
        }),
      ).rejects.toThrow("Runtime disconnected during startup");
      expect(closed).toEqual(Array(4).fill("new-antigravity"));
      expect(supervisor.capacity?.()).toMatchObject({ connected: 3, reserved: 0 });
    } finally {
      await supervisor.close?.();
    }
  });
});
