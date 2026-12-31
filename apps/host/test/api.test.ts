import {
  activityPresentationHeader,
  cloudHeader,
  executionControlsHeader,
  expectedConfigurationRevisionHeader,
  expectedModeRevisionHeader,
  nativeResumeAvailabilityHeader,
  type SessionControls,
  sessionConfigurationHeader,
} from "@remote-agent-console/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createHostApp,
  type HostAdmission,
  InMemoryHostStore,
  type RuntimeSessionPort,
  type RuntimeSupervisorPort,
} from "../src/index.js";
import { NativeSessionBusyError } from "../src/ports.js";
import { RuntimeCapacityError } from "../src/runtime-supervisor.js";

const project = { id: "project-1", displayName: "Demo project", path: "/private/demo" };

function harness(
  controls?: Pick<RuntimeSessionPort, "getControls" | "setControl">,
  admission?: HostAdmission,
  idleGraceMinutes = 0,
) {
  const callbacks = new Map<string, (event: unknown) => void>();
  const calls = {
    prompts: [] as Array<{ turnId: string; text: string }>,
    cancels: [] as string[],
    permissions: [] as Array<{ permissionId: string; optionId: string }>,
  };
  let sessionNumber = 0;
  let emitRuntimeEvent: ((event: unknown) => void) | undefined;
  const store = new InMemoryHostStore();
  const supervisor: RuntimeSupervisorPort = {
    runtimes: () => [
      {
        id: "fake",
        displayName: "Fake ACP",
        installed: true,
        version: "1.0.0",
        capabilities: {
          sessions: { create: true, resume: true, list: true },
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
    createSession: vi.fn(async ({ sessionId, onEvent }): Promise<RuntimeSessionPort> => {
      callbacks.set(sessionId, onEvent);
      emitRuntimeEvent = onEvent;
      return {
        ...controls,
        prompt: async (turnId, text) => {
          calls.prompts.push({ turnId, text });
        },
        cancel: async (turnId) => {
          calls.cancels.push(turnId);
          emitRuntimeEvent?.({
            eventType: "turn.failed",
            payload: { turnId, message: "Turn cancelled" },
          });
        },
        respondPermission: async (permissionId, optionId) => {
          calls.permissions.push({ permissionId, optionId });
          emitRuntimeEvent?.({
            eventType: "permission.resolved",
            payload: { permissionId, optionId },
          });
        },
      };
    }),
  };
  const app = createHostApp({
    idleGraceMinutes,
    machineId: "machine-1",
    ...(admission && { admission }),
    projects: [project],
    supervisor,
    store,
    makeId: (kind) => `${kind}-${++sessionNumber}`,
  });
  return {
    app,
    callbacks,
    calls,
    supervisor,
    store,
    emitRuntimeEvent: (event: unknown) => emitRuntimeEvent?.(event),
  };
}

describe("host API", () => {
  it("releases only after completed work and the full idle grace period", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { app, supervisor, emitRuntimeEvent } = harness(undefined, undefined, 1);
    const create = supervisor.createSession;
    const close = vi.fn(async () => {});
    supervisor.createSession = async (input) => ({
      ...(await create(input)),
      nativeSessionId: "thread",
      resumable: true,
      close,
    });
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "new", projectId: project.id, runtimeId: "fake" },
      });
      await vi.advanceTimersByTimeAsync(90000);
      expect(close).not.toHaveBeenCalled();
      const accepted = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${created.json().session.id}/prompts`,
        payload: { requestId: "start", text: "test" },
      });
      await vi.advanceTimersByTimeAsync(90000);
      expect(close).not.toHaveBeenCalled();
      emitRuntimeEvent({
        eventType: "turn.completed",
        payload: { turnId: accepted.json().turnId },
      });
      await vi.advanceTimersByTimeAsync(59999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60001);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      vi.useRealTimers();
    }
  });
  it("rechecks idle release across new turns, pending approvals and repeated taps", async () => {
    const { app, supervisor, store, emitRuntimeEvent, calls } = harness();
    let entered!: () => void;
    let finish!: () => void;
    const parsing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      finish = resolve;
    });
    app.addHook("preParsing", async (request, _reply, payload) => {
      if (request.url.endsWith("/attachments")) {
        entered();
        await paused;
      }
      return payload;
    });
    const close = vi.fn(async () => {});
    const create = supervisor.createSession;
    supervisor.createSession = async (input) => ({
      ...(await create(input)),
      nativeSessionId: "thread",
      resumable: true,
      close,
    });
    supervisor.capacity = () => ({
      running: [...store.sessions.values()].filter((s) => s.summary.activeTurnId).length,
      connected: 1,
      reserved: 1,
      limit: 4,
      ceiling: 4,
      reason: "ceiling",
    });
    const directory = async () =>
      (
        await app.inject({
          url: "/api/v1/sessions",
          headers: { [activityPresentationHeader]: "2" },
        })
      ).json().capacity;
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "new", projectId: project.id, runtimeId: "fake" },
      });
      const id = created.json().session.id;
      const release = (revision: string) =>
        app.inject({
          method: "POST",
          url: `/api/v1/sessions/${id}/release-idle`,
          payload: { revision },
        });
      const slots = await directory();
      expect(slots).toMatchObject({
        connected: 1,
        reserved: 1,
        idle: 1,
        releasable: [{ sessionId: id }],
      });
      const old = slots.releasable[0].revision;
      const uploading = app
        .inject({
          method: "POST",
          url: `/api/v1/sessions/${id}/attachments`,
          headers: { "content-type": "application/octet-stream" },
          payload: Buffer.alloc(0),
        })
        .then((result) => result);
      try {
        await parsing;
        expect((await release(old)).statusCode).toBe(409);
        expect(close).not.toHaveBeenCalled();
      } finally {
        finish();
        await uploading;
      }
      const accepted = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${id}/prompts`,
        payload: { requestId: "start", text: "run once" },
      });
      const turnId = accepted.json().turnId;
      expect((await release(old)).statusCode).toBe(409);
      expect(await directory()).toMatchObject({ running: 1, releasable: [] });
      emitRuntimeEvent({ eventType: "turn.completed", payload: { turnId } });
      expect((await release(old)).statusCode).toBe(409);
      const current = (await directory()).releasable[0].revision;
      store.permissions.set("pending", { turnId, sessionId: id, resolved: false, options: [] });
      expect((await release(current)).statusCode).toBe(409);
      expect(close).not.toHaveBeenCalled();
      store.permissions.delete("pending");
      const results = await Promise.all([release(current), release(current)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);
      expect(close).toHaveBeenCalledOnce();
      expect(store.sessions.get(id)?.summary).toMatchObject({
        status: "disconnected",
        nativeSessionId: "thread",
      });
      expect(calls.prompts).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
  it("keeps model discovery separate from session choices and rejects stale attachments", async () => {
    const { app, supervisor, store, calls } = harness();
    const listing = {
      choices: [{ value: "future", label: "Future" }],
      source: "CLI",
      observedAt: new Date().toISOString(),
    };
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { projectId: project.id, runtimeId: "fake", requestId: "catalog" },
      });
      const id = created.json().session.id;
      const url = `/api/v1/sessions/${id}/model-catalog`;
      expect((await app.inject({ method: "GET", url })).json()).toBeNull();
      supervisor.readModelCatalog = async () => listing;
      const result = await app.inject({ method: "GET", url });
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toEqual(listing);
      supervisor.readModelCatalog = async () => {
        const stored = store.sessions.get(id);
        if (stored) stored.runtimeSession = null;
        return listing;
      };
      expect((await app.inject({ method: "GET", url })).json()).toBeNull();
      expect(calls.prompts).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("keeps capacity refusals out of history but retains startup failures", async () => {
    const { app, supervisor, store, calls } = harness();
    const create = (requestId: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { projectId: project.id, runtimeId: "fake", requestId, initialPrompt: "work" },
      });
    vi.mocked(supervisor.createSession)
      .mockRejectedValueOnce(new RuntimeCapacityError())
      .mockRejectedValueOnce(new Error("startup failed"));
    try {
      const refused = await create("full");
      expect(refused.statusCode).toBe(503);
      expect(refused.json().error.code).toBe("runtime_capacity");
      expect((await create("full")).statusCode).toBe(503);
      expect(supervisor.createSession).toHaveBeenCalledTimes(1);
      expect(store.sessions.size).toBe(0);
      expect(calls.prompts).toHaveLength(0);
      expect((await create("broken")).statusCode).toBe(502);
      expect([...store.sessions.values()].map((s) => s.summary.status)).toEqual(["failed"]);
      expect((await create("retry")).statusCode).toBe(201);
      expect(store.sessions.size).toBe(2);
      expect(calls.prompts.map((prompt) => prompt.text)).toEqual(["work"]);
    } finally {
      await app.close();
    }
  });

  it("negotiates busy native rows and leaves the dashboard clean after a writer conflict", async () => {
    const { app, supervisor, store } = harness();
    const available = {
      id: "ready",
      title: "Available conversation",
      updatedAt: new Date().toISOString(),
    };
    const locked = { ...available, id: "busy", unavailableReason: "active_writer" as const };
    supervisor.listNativeSessions = async () => [available, locked];
    vi.mocked(supervisor.createSession).mockRejectedValueOnce(new NativeSessionBusyError());
    try {
      const url = "/api/v1/runtimes/fake/native-sessions?projectId=project-1";
      const legacy = await app.inject({ method: "GET", url });
      expect(legacy.json()).toEqual({ sessions: [available] });
      const optedIn = await app.inject({
        method: "GET",
        url,
        headers: { [nativeResumeAvailabilityHeader]: "1" },
      });
      expect(optedIn.headers.vary).toContain(nativeResumeAvailabilityHeader);
      expect(optedIn.json()).toEqual({ sessions: [available, locked] });

      const payload = {
        projectId: project.id,
        runtimeId: "fake",
        nativeSessionId: locked.id,
        requestId: "busy-resume",
      };
      const attempt = await app.inject({ method: "POST", url: "/api/v1/sessions", payload });
      expect(attempt.statusCode).toBe(409);
      expect(attempt.json().error.code).toBe("native_session_busy");
      expect(store.sessions.size).toBe(0);
      const retry = await app.inject({ method: "POST", url: "/api/v1/sessions", payload });
      expect(retry.statusCode).toBe(409);
      expect(supervisor.createSession).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("releases a native attachment if its first durable event fails", async () => {
    const { app, supervisor, store } = harness();
    const attach = supervisor.createSession;
    const close = vi.fn(async () => {});
    supervisor.createSession = async (input) => ({
      ...(await attach(input)),
      nativeSessionId: "native-thread",
      close,
    });
    vi.spyOn(store, "appendEvent").mockImplementationOnce(() => {
      throw new Error("Fixture could not write session.created");
    });
    try {
      const attempt = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: {
          projectId: project.id,
          runtimeId: "fake",
          nativeSessionId: "native-thread",
          requestId: "native-write-failure",
        },
      });
      expect(attempt.statusCode).toBe(502);
      expect(close).toHaveBeenCalledOnce();
      expect([...store.sessions.values()]).toMatchObject([
        { summary: { status: "failed" }, runtimeSession: null },
      ]);
    } finally {
      await app.close();
    }
  });

  it("blocks new work during a planned drain and permits an accepted turn to finish", async () => {
    const admission = { draining: false, activationHold: false, isQuiescent: () => false };
    const { app, calls, emitRuntimeEvent } = harness(undefined, admission);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "before-drain", projectId: "project-1", runtimeId: "fake" },
      });
      const prompt = {
        method: "POST" as const,
        url: `/api/v1/sessions/${created.json().session.id}/prompts`,
        payload: { requestId: "accepted-once", text: "finish before updating" },
      };
      const accepted = await app.inject(prompt);
      expect(accepted.statusCode).toBe(202);

      admission.draining = true;
      expect(admission.isQuiescent()).toBe(false);
      expect((await app.inject(prompt)).json()).toEqual(accepted.json());
      expect(calls.prompts).toHaveLength(1);
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "during-drain", projectId: "project-1", runtimeId: "fake" },
      });
      expect(denied.statusCode).toBe(503);

      emitRuntimeEvent({
        eventType: "turn.completed",
        payload: { turnId: accepted.json().turnId },
      });
      expect(admission.isQuiescent()).toBe(true);
      expect(
        (await app.inject({ ...prompt, payload: { ...prompt.payload, requestId: "after-drain" } }))
          .statusCode,
      ).toBe(503);
      expect(calls.prompts).toHaveLength(1);

      admission.activationHold = true;
      expect((await app.inject({ url: "/api/v1/health" })).statusCode).toBe(200);
      expect((await app.inject({ url: "/api/v1/projects" })).statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it("fences whole-session settings changes and prompt admission without breaking legacy clients or receipts", async () => {
    const choices = [
      { value: "first", label: "First" },
      { value: "second", label: "Second" },
    ];
    let current: SessionControls = {
      model: { current: "first", choices },
      effort: { current: "low", choices: [{ value: "low", label: "Low" }] },
      modelEffortState: "runtime",
      modelCatalogComplete: true,
      effortResolution: "runtime",
      commands: [],
    };
    let begin = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setControl = vi.fn(async () => {
      begin();
      await blocked;
      current = { ...current, model: { current: "second", choices } };
      return current;
    });
    const { app, calls } = harness({ getControls: async () => current, setControl });
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "config-test", projectId: "project-1", runtimeId: "fake" },
      });
      const url = `/api/v1/sessions/${created.json().session.id}/controls`;
      const headers = { [sessionConfigurationHeader]: "1", [executionControlsHeader]: "1" };
      const legacy = await app.inject({ url, headers: { [executionControlsHeader]: "1" } });
      expect(legacy.json()).toEqual({
        model: current.model,
        effort: current.effort,
        commands: [],
      });
      const initial = (await app.inject({ url, headers })).json();
      expect(initial).toMatchObject({ modelCatalogComplete: true, effortResolution: "runtime" });
      const versioned = (token?: string) => ({
        ...headers,
        ...(token !== undefined && { [expectedConfigurationRevisionHeader]: token }),
      });
      const put = (token?: string, kind = "model", value = "second") =>
        app.inject({
          method: "PUT",
          url,
          headers: versioned(token),
          payload: { kind, value },
        });
      const prompt = (token?: string, reconcileOnly?: true) =>
        app.inject({
          method: "POST",
          url: url.replace(/controls$/, "prompts"),
          headers: versioned(token),
          payload: {
            requestId: "configured-prompt",
            text: "Use the selected configuration",
            ...(reconcileOnly && { reconcileOnly }),
          },
        });
      expect((await put()).json().error.code).toBe("stale_configuration");
      expect((await prompt()).json().error.code).toBe("stale_configuration");
      expect((await prompt(undefined, true)).json().error.code).toBe("prompt_receipt_missing");
      const startingChange = put(initial.configurationRevision).then((response) => response);
      await entered;
      expect((await prompt(initial.configurationRevision)).json().error.code).toBe("session_busy");
      expect((await app.inject({ url, headers })).statusCode).toBe(409);
      release();
      const changed = (await startingChange).json();
      expect(changed.configurationRevision).not.toBe(initial.configurationRevision);
      expect((await put(initial.configurationRevision, "effort", "low")).json().error.code).toBe(
        "stale_configuration",
      );
      expect((await prompt(initial.configurationRevision)).json().error.code).toBe(
        "stale_configuration",
      );
      expect(setControl).toHaveBeenCalledOnce();
      expect(calls.prompts).toHaveLength(0);
      current = { ...current, modelEffortState: "unconfirmed" };
      const uncertain = (await app.inject({ url, headers })).json();
      expect((await prompt(uncertain.configurationRevision)).json().error.code).toBe(
        "settings_unconfirmed",
      );
      current = { ...current, modelEffortState: "runtime" };
      current = { ...current, model: { current: "second", choices: choices.slice(0, 1) } };
      expect((await prompt(changed.configurationRevision)).json().error.code).toBe(
        "stale_configuration",
      );
      current = { ...current, model: { current: "second", choices } };
      const accepted = await prompt(changed.configurationRevision);
      expect(accepted.statusCode).toBe(202);
      expect((await prompt(initial.configurationRevision)).json()).toEqual(accepted.json());
      expect((await prompt(undefined, true)).json()).toEqual(accepted.json());
      expect(calls.prompts).toHaveLength(1);
    } finally {
      release();
      await app.close();
    }
  });

  it("keeps a stale mode change from replacing a newer confirmed selection", async () => {
    const choices = [
      { value: "default", label: "Default" },
      { value: "plan", label: "Plan" },
      { value: "review", label: "Review" },
    ];
    let mode = { current: "default", revision: 0, choices };
    let begin = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setControl = vi.fn(async ({ value }: { value: string }) => {
      begin();
      await blocked;
      mode = { current: value, revision: mode.revision + 1, choices };
      return { mode, commands: [] };
    });
    let onPromptCheck: (() => Promise<void>) | undefined;
    const { app, calls } = harness({
      async getControls() {
        await onPromptCheck?.();
        return { mode, commands: [] };
      },
      setControl,
    });
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "mode-test", projectId: "project-1", runtimeId: "fake" },
      });
      const url = `/api/v1/sessions/${created.json().session.id}/controls`;
      const headers = { [executionControlsHeader]: "1" };
      const pending = app
        .inject({
          method: "PUT",
          url,
          headers,
          payload: { kind: "mode", value: "plan", expectedRevision: 0 },
        })
        .then((response) => response);
      await entered;
      const submit = (modeRevision?: string) =>
        app.inject({
          method: "POST",
          url: url.replace(/controls$/, "prompts"),
          ...(modeRevision !== undefined && {
            headers: { [expectedModeRevisionHeader]: modeRevision },
          }),
          payload: { requestId: "phone-2-prompt", text: "Run after reviewing the current mode" },
        });
      expect((await submit("0")).json().error.code).toBe("session_busy");
      const stale = {
        method: "PUT" as const,
        url,
        headers,
        payload: { kind: "mode", value: "review", expectedRevision: 0 },
      };
      expect((await app.inject(stale)).statusCode).toBe(409);
      release();
      expect((await pending).json().mode).toMatchObject({ current: "plan", revision: 1 });
      expect((await app.inject(stale)).statusCode).toBe(409);
      expect(setControl).toHaveBeenCalledOnce();
      expect((await app.inject({ url })).json()).not.toHaveProperty("mode");
      expect((await submit("0")).json().error.code).toBe("settings_changed");
      expect((await submit()).json().error.code).toBe("settings_changed");
      expect(calls.prompts).toHaveLength(0);
      let checking = () => {};
      let finishCheck = () => {};
      const checkEntered = new Promise<void>((resolve) => {
        checking = resolve;
      });
      const allowCheck = new Promise<void>((resolve) => {
        finishCheck = resolve;
      });
      onPromptCheck = async () => {
        checking();
        await allowCheck;
      };
      const dispatch = submit("1").then((response) => response);
      const reconcile = () =>
        app.inject({
          method: "POST",
          url: url.replace(/controls$/, "prompts"),
          payload: {
            requestId: "phone-2-prompt",
            text: "Run after reviewing the current mode",
            reconcileOnly: true,
          },
        });
      try {
        await checkEntered;
        expect((await reconcile()).json().error.code).toBe("session_busy");
        expect(calls.prompts).toHaveLength(0);
      } finally {
        finishCheck();
      }
      const accepted = await dispatch;
      expect(accepted.statusCode).toBe(202);
      expect((await reconcile()).json()).toEqual(accepted.json());
      expect((await submit("0")).json()).toEqual(accepted.json());
      expect(calls.prompts).toHaveLength(1);
    } finally {
      release();
      await app.close();
    }
  });

  it("reattaches the selected native conversation in place and fences overlapping requests", async () => {
    const controls = {
      commands: [],
      model: { current: "same-model", choices: [{ value: "same-model", label: "Same model" }] },
    };
    const changed = vi.fn(async () => controls);
    const { app, store, supervisor } = harness({
      getControls: () => controls,
      setControl: changed,
    });
    const original = supervisor.createSession;
    const list = supervisor.runtimes;
    supervisor.runtimes = async () =>
      (await list()).map((runtime) => ({ ...runtime, id: "codex" }));
    let release = () => {};
    let started = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const attach = vi.fn(async (input: Parameters<typeof original>[0]) => {
      if (input.retainHistory) {
        started();
        await paused;
      }
      return {
        ...(await original(input)),
        nativeSessionId: "native-thread",
        close: async () => {},
      };
    });
    supervisor.createSession = attach;
    const resume = (
      requestId: string,
      nativeSessionId = "native-thread",
      resumeFieldworkId?: string,
      modern = true,
    ) =>
      app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        headers: { [cloudHeader]: "1", ...(modern && { [sessionConfigurationHeader]: "1" }) },
        payload: {
          requestId,
          nativeSessionId,
          projectId: "project-1",
          runtimeId: "codex",
          resumeFieldworkId,
        },
      });
    try {
      const initial = await resume("first");
      expect(initial.statusCode).toBe(201);
      const id = initial.json().session.id;
      const staleCallback = attach.mock.calls[0]?.[0].onEvent;
      const controlUrl = `/api/v1/sessions/${id}/controls`;
      const controlHeaders = { [sessionConfigurationHeader]: "1" };
      const before = (await app.inject({ url: controlUrl, headers: controlHeaders })).json();
      expect(before.configurationRevision).toBeTruthy();
      const originalRecord = store.sessions.get(id);
      if (!originalRecord) throw new Error("Missing original Fieldwork session");
      store.sessions.set("legacy-copy", {
        summary: { ...originalRecord.summary, id: "legacy-copy", title: "Older transcript" },
        runtimeSession: null,
      });
      expect(
        (await resume("different-fieldwork-record", "native-thread", "legacy-copy")).statusCode,
      ).toBe(409);
      expect((await resume("wrong-fieldwork-record", "native-thread", "missing")).statusCode).toBe(
        404,
      );
      expect((await resume("already-open")).json().session.id).toBe(id);
      expect(attach).toHaveBeenCalledTimes(1);
      expect(
        (await app.inject({ method: "POST", url: `/api/v1/sessions/${id}/disconnect` })).statusCode,
      ).toBe(204);
      originalRecord.modeRevisionRequired = true;
      const reopening = resume("reattach", "native-thread", id);
      try {
        await entered;
        const overlap = await resume("second-device");
        expect(overlap.statusCode).toBe(409);
        expect(overlap.json().error.code).toBe("resume_pending");
      } finally {
        release();
      }
      const result = await reopening;
      expect(result.statusCode).toBe(201);
      expect(result.json().session).toMatchObject({
        id,
        nativeSessionId: "native-thread",
        status: "idle",
      });
      expect(store.sessions.size).toBe(2);
      expect(originalRecord.modeRevisionRequired).toBeUndefined();
      expect(
        store.events.get(id)?.filter(({ eventType }) => eventType === "session.created"),
      ).toHaveLength(1);
      expect(attach).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: id,
          retainHistory: true,
          codexExecution: {
            sandbox: "read-only",
            approvalPolicy: "never",
            approvalReviewer: "user",
          },
        }),
      );
      const after = (await app.inject({ url: controlUrl, headers: controlHeaders })).json();
      expect(after.configurationRevision).not.toBe(before.configurationRevision);
      const change = (revision?: string) =>
        app.inject({
          method: "PUT",
          url: controlUrl,
          headers: revision
            ? { ...controlHeaders, [expectedConfigurationRevisionHeader]: revision }
            : {},
          payload: { kind: "model", value: "same-model" },
        });
      expect((await change(before.configurationRevision)).json().error.code).toBe(
        "stale_configuration",
      );
      expect((await change()).json().error.code).toBe("stale_configuration");
      expect(changed).not.toHaveBeenCalled();
      expect((await change(after.configurationRevision)).statusCode).toBe(200);
      staleCallback?.({ eventType: "session.error", payload: { message: "Late disconnect" } });
      expect(originalRecord.runtimeSession?.nativeSessionId).toBe("native-thread");
      expect(originalRecord.summary.status).toBe("idle");
      expect((await resume("reattach", "native-thread", id)).json()).toEqual(result.json());
      expect(
        (await resume("old-client", "native-thread", undefined, false)).json().error.code,
      ).toBe("client_update_required");
      expect((await resume("different-native-id", "wrong-thread")).statusCode).toBe(502);
      expect(
        [...store.sessions.values()].find(
          ({ summary }) => ![id, "legacy-copy"].includes(summary.id),
        )?.runtimeSession,
      ).toBeNull();
      expect(
        (await app.inject({ method: "POST", url: `/api/v1/sessions/${id}/disconnect` })).statusCode,
      ).toBe(204);
      const legacy = await resume("legacy-shape", "native-thread", undefined, false);
      expect(legacy.statusCode).toBe(201);
      expect(legacy.json().session.id).not.toBe(id);
      const legacyPrompt = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${legacy.json().session.id}/prompts`,
        payload: { requestId: "legacy-turn", text: "Continue the native conversation" },
      });
      expect(legacyPrompt.statusCode).toBe(202);
    } finally {
      release();
      await app.close();
    }
  });

  it("keeps session and runtime payloads readable by a pre-Fieldwork client", async () => {
    const { app, store, supervisor } = harness();
    const original = supervisor.runtimes;
    supervisor.runtimes = async () =>
      (await original()).map((runtime) =>
        runtime.installed
          ? {
              ...runtime,
              authentication: "authenticated",
              appearance: { preferred: "dark", reducedMotion: true },
            }
          : runtime,
      );
    try {
      const modernHeaders = { [cloudHeader]: "1", [activityPresentationHeader]: "1" };
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "legacy-client", projectId: "project-1", runtimeId: "fake" },
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().session.id;
      const session = store.sessions.get(id);
      if (!session) throw new Error("Fixture session is missing");
      Object.assign(session.summary, {
        title: "Fixture",
        nativeSessionId: "native-session",
        nativeOrigin: "created",
      });

      const legacyRuntimes = await app.inject({ url: "/api/v1/runtimes" });
      expect(legacyRuntimes.json().runtimes[0]).not.toHaveProperty("authentication");
      expect(legacyRuntimes.json().runtimes[0]).not.toHaveProperty("appearance");
      const currentRuntimes = await app.inject({ url: "/api/v1/runtimes", headers: modernHeaders });
      expect(currentRuntimes.json().runtimes[0]).toMatchObject({
        authentication: "authenticated",
        appearance: { preferred: "dark", reducedMotion: true },
      });

      const legacyList = await app.inject({ url: "/api/v1/sessions" });
      const legacyDetail = await app.inject({ url: `/api/v1/sessions/${id}` });
      for (const summary of [legacyList.json().sessions[0], legacyDetail.json().session]) {
        expect(summary).toMatchObject({ id, projectId: "project-1" });
        expect(summary).not.toHaveProperty("nativeSessionId");
        expect(summary).not.toHaveProperty("nativeOrigin");
        expect(summary).not.toHaveProperty("title");
      }
      const currentDetail = await app.inject({
        url: `/api/v1/sessions/${id}`,
        headers: modernHeaders,
      });
      expect(currentDetail.json().session).toMatchObject({
        id,
        nativeSessionId: "native-session",
        nativeOrigin: "created",
        title: "Fixture",
      });
    } finally {
      await app.close();
    }
  });

  it("serializes model changes with prompting and exposes confirmed settings", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let model = "first";
    function readControls() {
      return {
        model: {
          current: model,
          choices: [
            { value: "first", label: "First" },
            { value: "second", label: "Second" },
          ],
        },
        commands: [{ name: "compact", description: "Compact context" }],
      };
    }
    const changed = vi.fn(async ({ value }: { value: string }) => {
      await pending;
      model = value;
      return readControls();
    });
    const { app, calls } = harness({ getControls: readControls, setControl: changed });
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "new-model-test", projectId: "project-1", runtimeId: "fake" },
      });
      const base = `/api/v1/sessions/${created.json().session.id}`;
      expect((await app.inject({ url: `${base}/controls` })).json().model.current).toBe("first");
      const change = app
        .inject({
          method: "PUT",
          url: `${base}/controls`,
          payload: { kind: "model", value: "second" },
        })
        .then((response) => response);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      const prompt = await app.inject({
        method: "POST",
        url: `${base}/prompts`,
        payload: { requestId: "prompt-while-saving", text: "Check" },
      });
      expect(prompt.statusCode).toBe(409);
      expect(calls.prompts).toHaveLength(0);
      release();
      const applied = await change;
      expect(applied.statusCode).toBe(200);
      expect(applied.json().model.current).toBe("second");
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${base}/prompts`,
            payload: { requestId: "prompt-after-saving", text: "Check" },
          })
        ).statusCode,
      ).toBe(202);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `${base}/controls`,
            payload: { kind: "model", value: "first" },
          })
        ).statusCode,
      ).toBe(409);
    } finally {
      release();
      await app.close();
    }
  });

  it("exposes bounded on-demand workload readings and attached session counts", async () => {
    const { app } = harness();
    const read = () => app.inject({ url: "/api/v1/host-snapshot" });
    const [first, second] = await Promise.all([read(), read()]);
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json().observedAt).toBe(second.json().observedAt);
    expect(first.json().adapters[0]).toMatchObject({ runtime: { id: "fake" }, connected: 0 });
    expect(first.body).not.toContain("/private/demo");
    expect(first.json()).toMatchObject({
      totalMiB: expect.any(Number),
      freeMiB: expect.any(Number),
    });
  });

  it("creates sessions from allowlisted IDs and never returns local paths", async () => {
    const { app, supervisor } = harness();
    expect((await app.inject({ method: "GET", url: "/api/v1/health" })).json()).toEqual({
      status: "ok",
    });
    const runtimes = await app.inject({ method: "GET", url: "/api/v1/runtimes" });
    expect(runtimes.json().runtimes[0]).toMatchObject({ id: "fake", installed: true });
    const projects = await app.inject({ method: "GET", url: "/api/v1/projects" });
    expect(projects.statusCode).toBe(200);
    expect(projects.json()).toEqual({
      projects: [{ id: "project-1", displayName: "Demo project" }],
    });
    expect(projects.body).not.toContain("/private/demo");

    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-path", projectId: "/private/demo", runtimeId: "fake" },
    });
    expect(denied.statusCode).toBe(404);
    const createRequest = {
      method: "POST" as const,
      url: "/api/v1/sessions",
      payload: { requestId: "create-1", projectId: "project-1", runtimeId: "fake" },
    };
    const runtimeCatalog = await supervisor.runtimes();
    supervisor.runtimes = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return runtimeCatalog;
    };
    const [created, retried] = await Promise.all([
      app.inject(createRequest),
      app.inject(createRequest),
    ]);
    expect(created.statusCode).toBe(201);
    expect(created.json().session).toMatchObject({
      id: "session-1",
      projectId: "project-1",
      runtimeId: "fake",
      status: "idle",
    });
    expect(retried.statusCode).toBe(201);
    expect(retried.json()).toEqual(created.json());
    expect(supervisor.createSession).toHaveBeenCalledTimes(1);
    const reused = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-1", projectId: "project-1", runtimeId: "different" },
    });
    expect(reused.statusCode).toBe(409);
    await app.close();
  });

  it("validates prompt bodies, returns an idempotent result, and conflicts on another active turn", async () => {
    const { app, calls } = harness();
    const session = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-2", projectId: "project-1", runtimeId: "fake" },
    });
    const id = session.json().session.id as string;
    const invalid = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/prompts`,
      payload: { requestId: "r0", text: "", extra: true },
    });
    expect(invalid.statusCode).toBe(400);
    const payload = { requestId: "prompt-1", text: "hello" };
    const accepted = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/prompts`,
      payload,
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({ accepted: true, requestId: "prompt-1" });
    expect(accepted.json().turnId).toBeTypeOf("string");
    const retry = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/prompts`,
      payload,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toEqual(accepted.json());
    expect(calls.prompts).toHaveLength(1);
    const conflict = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/prompts`,
      payload: { requestId: "prompt-2", text: "second" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("active_turn");
    expect(calls.prompts).toHaveLength(1);
    await app.close();
  });

  it("responds only with an exact stored permission option and supports cancellation", async () => {
    const { app, callbacks, calls, store } = harness();
    const session = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-3", projectId: "project-1", runtimeId: "fake" },
    });
    const id = session.json().session.id as string;
    const prompt = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/prompts`,
      payload: { requestId: "p1", text: "work" },
    });
    const turnId = prompt.json().turnId as string;
    callbacks.get(id)?.({
      eventType: "permission.requested",
      payload: {
        turnId,
        permissionId: "permission-1",
        title: "Run?",
        options: [{ optionId: "allow-once", name: "Allow once" }],
      },
    });
    const activity = async () => {
      const reply = await app.inject({
        method: "GET",
        url: "/api/v1/sessions",
        headers: { [activityPresentationHeader]: "2" },
      });
      return reply.json().sessions[0].activity;
    };
    expect(await activity()).toMatchObject({
      approvals: 1,
      latest: { kind: "permission.requested" },
    });
    expect(JSON.stringify(await activity())).not.toContain("Run?");
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/permissions/permission-1/respond",
      payload: { requestId: "answer-1", optionId: "allow" },
    });
    expect(bad.statusCode).toBe(400);
    expect(calls.permissions).toHaveLength(0);
    const good = await app.inject({
      method: "POST",
      url: "/api/v1/permissions/permission-1/respond",
      payload: { requestId: "answer-1", optionId: "allow-once" },
    });
    expect((await activity()).approvals).toBe(0);
    expect(good.statusCode).toBe(200);
    expect(
      store.events.get(id)?.filter((event) => event.eventType === "permission.resolved"),
    ).toHaveLength(1);
    expect(calls.permissions).toEqual([{ permissionId: "permission-1", optionId: "allow-once" }]);
    const retry = await app.inject({
      method: "POST",
      url: "/api/v1/permissions/permission-1/respond",
      payload: { requestId: "answer-1", optionId: "allow-once" },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(good.json());
    expect(calls.permissions).toHaveLength(1);
    callbacks.get(id)?.({
      eventType: "permission.resolved",
      payload: { permissionId: "permission-1", optionId: "deny" },
    });
    expect(store.events.get(id)?.filter((e) => e.eventType === "permission.resolved")).toHaveLength(
      1,
    );
    callbacks.get(id)?.({
      eventType: "permission.requested",
      payload: {
        turnId,
        permissionId: "permission-1",
        title: "Run?",
        options: [{ optionId: "allow-once", name: "Allow once" }],
      },
    });
    expect((await activity()).approvals).toBe(0);
    const repeated = await app.inject({
      method: "POST",
      url: "/api/v1/permissions/permission-1/respond",
      payload: { requestId: "answer-laptop", optionId: "allow-once" },
    });
    expect(repeated.statusCode).toBe(404);
    expect(calls.permissions).toHaveLength(1);
    const canceled = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/cancel`,
      payload: { requestId: "cancel-1", turnId },
    });
    expect(canceled.statusCode).toBe(202);
    const cancelRetry = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${id}/cancel`,
      payload: { requestId: "cancel-1", turnId },
    });
    expect(cancelRetry.json()).toEqual(canceled.json());
    expect(calls.cancels).toEqual([turnId]);
    await app.close();
  });

  it("fails the active turn on a runtime session error and clears the turn", async () => {
    const { app, emitRuntimeEvent, store } = harness();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-error", projectId: "project-1", runtimeId: "fake" },
    });
    const sessionId = created.json().session.id as string;
    const accepted = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/prompts`,
      payload: { requestId: "prompt-error", text: "run" },
    });
    const turnId = accepted.json().turnId as string;

    emitRuntimeEvent({
      eventType: "session.error",
      payload: { message: "ACP process exited unexpectedly" },
    });
    emitRuntimeEvent({ eventType: "turn.completed", payload: { turnId } });
    expect(store.turns.get(turnId)?.status).toBe("failed");
    expect(store.events.get(sessionId)?.some((e) => e.eventType === "turn.completed")).toBe(false);

    const detail = await app.inject({ method: "GET", url: `/api/v1/sessions/${sessionId}` });
    expect(detail.json().session).toMatchObject({ status: "failed", activeTurnId: null });
    expect(store.events.get(sessionId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "turn.failed",
          payload: { turnId, message: "ACP process exited unexpectedly" },
        }),
        expect.objectContaining({
          eventType: "session.error",
          payload: { message: "ACP process exited unexpectedly" },
        }),
      ]),
    );
    await app.close();
  });

  it("expires a pending permission when its active turn is canceled", async () => {
    const { app, callbacks } = harness();
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-cancel-permission", projectId: "project-1", runtimeId: "fake" },
    });
    const sessionId = created.json().session.id as string;
    const accepted = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/prompts`,
      payload: { requestId: "prompt-cancel-permission", text: "run" },
    });
    const turnId = accepted.json().turnId as string;
    callbacks.get(sessionId)?.({
      eventType: "permission.requested",
      payload: {
        turnId,
        permissionId: "permission-pending",
        title: "Run?",
        options: [{ optionId: "allow-once", name: "Allow once" }],
      },
    });

    const canceled = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/cancel`,
      payload: { requestId: "cancel-pending-permission", turnId },
    });
    expect(canceled.statusCode).toBe(202);
    const detail = await app.inject({ method: "GET", url: `/api/v1/sessions/${sessionId}` });
    expect(detail.json().session).toMatchObject({ status: "failed", activeTurnId: null });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/permissions/permission-pending/respond",
      payload: { requestId: "answer-expired", optionId: "allow-once" },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("permission_not_found");
    await app.close();
  });

  it("replays later per-session events and continues with live events without sequence gaps", async () => {
    const { app, callbacks } = harness();
    const session = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-4", projectId: "project-1", runtimeId: "fake" },
    });
    const id = session.json().session.id as string;
    callbacks.get(id)?.({ eventType: "message.delta", payload: { turnId: "t", text: "one" } });
    callbacks.get(id)?.({ eventType: "message.delta", payload: { turnId: "t", text: "two" } });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/v1/sessions/${id}/events`, {
      headers: { "last-event-id": "3" },
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let body = "";
    while (!body.includes('"text":"live"')) {
      const read = reader?.read();
      if (!read) throw new Error("SSE reader missing");
      const chunk = await Promise.race([
        read,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out reading SSE")), 1500),
        ),
      ]);
      if (chunk.done) break;
      body += decoder.decode(chunk.value);
      if (body.includes('"text":"two"')) {
        callbacks.get(id)?.({ eventType: "message.delta", payload: { turnId: "t", text: "live" } });
      }
    }
    await reader?.cancel();
    expect(body).toContain("id: 4");
    expect(body).toContain('"text":"two"');
    expect(body).toContain("id: 5");
    expect(body).toContain('"text":"live"');
    expect(body).not.toContain("event:");
    await app.close();
  });

  it("maps missing sessions and invalid replay cursors to stable API errors", async () => {
    const { app } = harness();
    const missing = await app.inject({ method: "GET", url: "/api/v1/sessions/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("not_found");
    const badCursor = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/nope/events",
      headers: { "last-event-id": "bad" },
    });
    expect(badCursor.statusCode).toBe(400);
    await app.close();
  });
});
