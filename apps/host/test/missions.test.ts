import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activityPresentationHeader,
  defaultCodexExecution,
  type Mission,
  type MissionInput,
  missionInputSchema,
  sessionConfigurationHeader,
} from "@remote-agent-console/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostApp, type RuntimeSupervisorPort, SQLiteHostStore } from "../src/index.js";

function input(overrides: Partial<MissionInput> = {}): MissionInput {
  return {
    id: randomUUID(),
    projectId: "one",
    runtimeId: "test",
    objective: "Review a file",
    dueAt: new Date().toISOString(),
    timezone: "America/Chicago",
    missed: "run",
    ...overrides,
  };
}
const projects = [
  { id: "one", path: "/one", displayName: "One" },
  { id: "two", path: "/two", displayName: "Two" },
];
function fixture(filename = ":memory:") {
  const store = new SQLiteHostStore({ filename, projects });
  const prompt = vi.fn(async (_turn: string, _text: string) => {});
  const callbacks = new Map<
    string,
    Parameters<RuntimeSupervisorPort["createSession"]>[0]["onEvent"]
  >();
  const slots = { limit: 4, running: 0, connected: 0, ceiling: 4, reserved: 0, reason: "ceiling" };
  const supervisor: RuntimeSupervisorPort = {
    runtimes: () => [
      {
        id: "test",
        installed: true,
        displayName: "Test",
        capabilities: {
          sessions: { create: true, list: false, resume: false },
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
    capacity: () => slots,
    createSession: async ({ sessionId, onEvent }) => {
      callbacks.set(sessionId, onEvent);
      return {
        prompt,
        cancel: async () => {},
        respondPermission: async () => {},
        close: async () => {},
        getControls: () => ({ commands: [] }),
        setControl: async () => ({ commands: [] }),
      };
    },
  };
  const app = createHostApp({ machineId: "test", projects, supervisor, store });
  const enqueue = (payload: MissionInput) =>
    app.inject({ method: "POST", url: "/api/v1/missions", payload });
  const list = async () =>
    (await app.inject({ url: "/api/v1/missions" })).json().missions as Mission[];
  const action = (row: Mission, action: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/missions/${row.input.id}`,
      payload: { action, revision: row.revision },
    });
  return { app, store, supervisor, slots, prompt, callbacks, enqueue, list, action };
}
describe("mission admission", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("negotiates queue counts and rejects edited local commands and inactive owners", async () => {
    const f = fixture();
    try {
      const request = input();
      await f.enqueue(request);
      const slots = async (headers: Record<string, string>) =>
        (
          await f.app.inject({
            url: "/api/v1/sessions",
            headers: { [activityPresentationHeader]: "2", ...headers },
          })
        ).json().capacity;
      expect(await slots({})).not.toHaveProperty("queued");
      expect(await slots({ "x-rac-missions": "1" })).toMatchObject({ queued: 1 });
      const edit = await f.app.inject({
        method: "POST",
        url: `/api/v1/missions/${request.id}`,
        payload: { action: "edit", objective: "/usage", dueAt: request.dueAt, revision: 1 },
      });
      expect(edit.statusCode).toBe(409);
      const record = f.store.missions.get(request.id);
      if (!record) throw Error();
      record.owner = "no-longer-authorized";
      expect(await slots({ "x-rac-missions": "1" })).toMatchObject({ queued: 0 });
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).not.toHaveBeenCalled();
      expect(await f.list()).toEqual([]);
    } finally {
      await f.app.close();
    }
  });
  it("requires reviewed execution settings for queued Codex follow-ups", () => {
    const request = input({
      runtimeId: "codex",
      followUp: { sessionId: "old", configurationRevision: "0".repeat(64), attachmentIds: [] },
    });
    expect(missionInputSchema.safeParse(request).success).toBe(false);
    expect(
      missionInputSchema.safeParse({
        ...request,
        codexExecution: { ...defaultCodexExecution, sandbox: "danger-full-access" },
      }).success,
    ).toBe(false);
    expect(
      missionInputSchema.safeParse({ ...request, codexExecution: defaultCodexExecution }).success,
    ).toBe(true);
  });
  it("persists one ordered request across a restart and never duplicates a completed launch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fieldwork-queue-"));
    const filename = join(dir, "state.db");
    let f = fixture(filename);
    try {
      f.slots.running = 4;
      const request = input();
      expect((await f.enqueue(request)).statusCode).toBe(201);
      expect((await f.enqueue(request)).statusCode).toBe(200);
      expect((await f.enqueue({ ...request, objective: "changed" })).statusCode).toBe(409);
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).not.toHaveBeenCalled();
      expect(f.store.sessions.size).toBe(0);
      await f.app.close();
      f = fixture(filename);
      await f.app.ready();
      await vi.advanceTimersByTimeAsync(6000);
      expect(f.prompt).toHaveBeenCalledOnce();
      const row = (await f.list())[0];
      if (!row?.sessionId || !row.turnId) throw Error("Missing receipt");
      f.callbacks.get(row.sessionId)?.({
        eventType: "turn.completed",
        payload: { turnId: row.turnId },
      });
      expect(await f.list()).toMatchObject([{ status: "review" }]);
      await f.app.close();
      f = fixture(filename);
      await f.enqueue(request);
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).not.toHaveBeenCalled();
      expect(await f.list()).toMatchObject([{ status: "review" }]);
    } finally {
      await f.app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects an unsupported destination without replaying an independent handoff", async () => {
    const f = fixture();
    try {
      const unsupported = input({ runtimeId: "removed" });
      const supported = input({
        projectId: "two",
        objective: "Continue review. Check tests and file changes.",
      });
      await f.enqueue(unsupported);
      await f.enqueue(supported);
      await vi.advanceTimersByTimeAsync(6000);
      await f.enqueue(supported);
      await vi.advanceTimersByTimeAsync(4000);
      expect(await f.list()).toMatchObject([{ status: "blocked" }, { status: "working" }]);
      expect(f.prompt).toHaveBeenCalledOnce();
      expect(f.prompt.mock.calls[0]?.[1]).toBe(supported.objective);
    } finally {
      await f.app.close();
    }
  });

  it("keeps a blocked pin, cancellation and missed run separate from eligible work", async () => {
    const f = fixture();
    try {
      const pinned = input({ pin: "not-available" });
      const scheduled = input({
        dueAt: new Date(Date.now() + 60000).toISOString(),
        missed: "pause",
      });
      await f.enqueue(pinned);
      await f.enqueue(scheduled);
      const cancelled = await f.enqueue(input());
      expect((await f.action(cancelled.json(), "cancel")).statusCode).toBe(200);
      expect((await f.action(cancelled.json(), "resume")).statusCode).toBe(409);
      await f.enqueue(input({ projectId: "two" }));
      vi.setSystemTime(Date.now() + 3600000);
      await vi.advanceTimersByTimeAsync(8000);
      expect(await f.list()).toMatchObject([
        { status: "blocked" },
        { status: "paused" },
        { status: "cancelled" },
        { status: "working" },
      ]);
      expect(f.prompt).toHaveBeenCalledOnce();
    } finally {
      await f.app.close();
    }
  });
  it("waits for a competing manual prompt to finish settings validation", async () => {
    const f = fixture();
    let finish!: () => void;
    let entered!: () => void;
    const pause = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    try {
      const created = await f.app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { projectId: "one", runtimeId: "test", requestId: "manual" },
      });
      const id = created.json().session.id;
      const settings = await f.app.inject({
        url: `/api/v1/sessions/${id}/controls`,
        headers: { [sessionConfigurationHeader]: "1" },
      });
      const runtime = f.store.sessions.get(id)?.runtimeSession;
      if (!runtime) throw Error();
      runtime.getControls = async () => {
        entered();
        await pause;
        return { commands: [] };
      };
      const manual = f.app
        .inject({
          method: "POST",
          url: `/api/v1/sessions/${id}/prompts`,
          headers: { "x-rac-configuration-revision": settings.json().configurationRevision },
          payload: { requestId: "turn", text: "manual" },
        })
        .then((response) => response);
      await reading;
      await f.enqueue(input());
      await vi.advanceTimersByTimeAsync(6000);
      expect(f.store.sessions.size).toBe(1);
      expect(f.prompt).not.toHaveBeenCalled();
      finish();
      expect((await manual).statusCode).toBe(202);
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledOnce();
      expect(await f.list()).toMatchObject([{ status: "queued" }]);
    } finally {
      finish();
      await f.app.close();
    }
  });
  it("keeps a follow-up queued if another project starts during the settings read", async () => {
    const f = fixture();
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = (projectId: string) =>
      f.app
        .inject({
          method: "POST",
          url: "/api/v1/sessions",
          payload: { projectId, runtimeId: "test", requestId: projectId },
        })
        .then((response) => response);
    try {
      const id = (await open("one")).json().session.id;
      const controls = await f.app.inject({
        url: `/api/v1/sessions/${id}/controls`,
        headers: { [sessionConfigurationHeader]: "1" },
      });
      const runtime = f.store.sessions.get(id)?.runtimeSession;
      if (!runtime) throw Error();
      let entered!: () => void;
      const creating = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const create = f.supervisor.createSession;
      f.supervisor.createSession = async (request) => {
        entered();
        await pause;
        return create(request);
      };
      let other: ReturnType<typeof open> | undefined;
      runtime.getControls = async () => {
        other ??= open("two");
        await creating;
        return { commands: [] };
      };
      await f.enqueue(
        input({
          followUp: {
            sessionId: id,
            configurationRevision: controls.json().configurationRevision,
            attachmentIds: [],
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(4000);
      await creating;
      await vi.advanceTimersByTimeAsync(2000);
      expect(await f.list()).toMatchObject([{ status: "queued" }]);
      expect(f.prompt).not.toHaveBeenCalled();
      release();
      expect((await other)?.statusCode).toBe(201);
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledOnce();
    } finally {
      release();
      await f.app.close();
    }
  });
  it("guards ordered follow-ups through reconnects and a changed configuration", async () => {
    const f = fixture();
    try {
      const initial = await f.app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: {
          projectId: "one",
          runtimeId: "test",
          requestId: "first",
          initialPrompt: "initial",
        },
      });
      const { id, activeTurnId } = initial.json().session;
      const controls = await f.app.inject({
        url: `/api/v1/sessions/${id}/controls`,
        headers: { [sessionConfigurationHeader]: "1" },
      });
      const followUp = {
        sessionId: id,
        configurationRevision: controls.json().configurationRevision,
        attachmentIds: [],
      };
      const request = input({ followUp });
      expect((await f.enqueue(request)).statusCode).toBe(201);
      await f.enqueue(input({ followUp: { ...followUp, configurationRevision: "0".repeat(64) } }));
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledOnce();
      f.callbacks.get(id)?.({ eventType: "turn.completed", payload: { turnId: activeTurnId } });
      await f.enqueue(request);
      f.slots.connected = 6;
      f.slots.running = 4;
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledOnce();
      f.slots.running = 3;
      await vi.advanceTimersByTimeAsync(4000);
      const [accepted] = await f.list();
      if (!accepted?.turnId) throw Error("Missing follow-up");
      f.callbacks.get(id)?.({ eventType: "turn.completed", payload: { turnId: accepted.turnId } });
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledTimes(2);
      expect(await f.list()).toMatchObject([{ status: "review" }, { status: "blocked" }]);
    } finally {
      await f.app.close();
    }
  });
  it("serializes writers and waits for explicit verification before releasing a dependent", async () => {
    const f = fixture();
    try {
      const first = input();
      await f.enqueue(first);
      await f.enqueue(input({ dependsOn: first.id }));
      await f.enqueue(input({ projectId: "two" }));
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.prompt).toHaveBeenCalledTimes(2);
      const [row] = await f.list();
      if (!row?.sessionId || !row.turnId) throw Error("Missing receipt");
      f.callbacks.get(row.sessionId)?.({
        eventType: "turn.completed",
        payload: { turnId: row.turnId },
      });
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledTimes(2);
      const [done] = await f.list();
      if (!done) throw Error();
      await f.action(done, "verify");
      await vi.advanceTimersByTimeAsync(4000);
      expect(f.prompt).toHaveBeenCalledTimes(3);
    } finally {
      await f.app.close();
    }
  });
});
