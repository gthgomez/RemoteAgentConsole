import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeRuntimeSupervisor } from "../src/fake-runtime.js";
import { createHostApp } from "../src/index.js";
import type { RuntimeEvent, RuntimeSupervisorPort } from "../src/ports.js";
import { SQLiteHostStore } from "../src/store.js";

const directories: string[] = [];

function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), "rac-store-"));
  directories.push(directory);
  return join(directory, "host.sqlite");
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("SQLiteHostStore", () => {
  it("retains usage after its replay event is pruned and keeps old snapshots compatible", async () => {
    const filename = databasePath();
    const projects = [{ id: "demo", displayName: "Demo", path: process.cwd() }];
    const fake = createFakeRuntimeSupervisor({ projects });
    let observe: ((event: RuntimeEvent) => void) | undefined;
    const supervisor: RuntimeSupervisorPort = {
      ...fake,
      async createSession(input) {
        observe = input.onEvent;
        return fake.createSession(input);
      },
    };
    const store = new SQLiteHostStore({ filename, maxEventsPerSession: 2 });
    const app = createHostApp({ store, projects, supervisor, machineId: "usage-host" });
    let id: string;
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "usage-create", projectId: "demo", runtimeId: "fake" },
      });
      expect(created.statusCode).toBe(201);
      id = created.json().session.id;
      const context = { used: 80, size: 100, quality: "observed" as const };
      observe?.({ eventType: "usage.updated", payload: { context } });
      const path = `/api/v1/sessions/${id}/snapshot`;
      expect(
        (await app.inject({ url: path, headers: { "x-fieldwork-usage": "1" } })).json().snapshot
          .usage,
      ).toMatchObject({ context });
      expect((await app.inject(path)).json().snapshot).not.toHaveProperty("usage");
      observe?.({ eventType: "session.status_changed", payload: { status: "idle" } });
      observe?.({ eventType: "session.status_changed", payload: { status: "idle" } });
      expect(store.events.get(id)?.some((event) => event.eventType === "usage.updated")).toBe(
        false,
      );
    } finally {
      await app.close();
    }

    const oldReader = new Database(filename, { readonly: true });
    try {
      const row = oldReader.prepare("SELECT summary_json FROM sessions WHERE id = ?").get(id) as {
        summary_json: string;
      };
      expect(JSON.parse(row.summary_json)).not.toHaveProperty("usage");
    } finally {
      oldReader.close();
    }

    const reopened = createHostApp({
      store: new SQLiteHostStore({ filename, maxEventsPerSession: 2 }),
      projects,
      supervisor: createFakeRuntimeSupervisor({ projects }),
      machineId: "usage-host",
    });
    try {
      const response = await reopened.inject({
        url: `/api/v1/sessions/${id}/snapshot`,
        headers: { "x-fieldwork-usage": "1" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().snapshot.usage.context.used).toBe(80);
    } finally {
      await reopened.close();
    }
  });

  it("retains only the configured replay window for completed sessions", () => {
    const store = new SQLiteHostStore({ filename: databasePath(), maxEventsPerSession: 2 });
    store.sessions.set("session-1", {
      summary: {
        id: "session-1",
        machineId: "machine-1",
        projectId: "project-1",
        runtimeId: "fake",
        status: "idle",
        createdAt: "2026-10-07T00:00:00.000Z",
        updatedAt: "2026-10-07T00:00:00.000Z",
        activeTurnId: null,
      },
      runtimeSession: null,
    });
    for (let sequence = 1; sequence <= 3; sequence++) {
      store.appendEvent("session-1", {
        eventId: `event-${sequence}`,
        sequence,
        machineId: "machine-1",
        sessionId: "session-1",
        timestamp: "2026-10-07T00:00:00.000Z",
        eventType: "session.status_changed",
        payload: { status: "idle" },
      });
    }

    expect(store.events.get("session-1")?.map((event) => event.sequence)).toEqual([2, 3]);
    expect(store.nextSequence("session-1")).toBe(4);
    store.close();
  });

  it("keeps active turn and unresolved permission events outside the completed-session replay cap", () => {
    const store = new SQLiteHostStore({ filename: databasePath(), maxEventsPerSession: 1 });
    store.sessions.set("session-1", {
      summary: {
        id: "session-1",
        machineId: "machine-1",
        projectId: "project-1",
        runtimeId: "fake",
        status: "waiting_permission",
        createdAt: "2026-10-07T00:00:00.000Z",
        updatedAt: "2026-10-07T00:00:00.000Z",
        activeTurnId: "turn-1",
      },
      runtimeSession: null,
    });
    store.createTurn({
      id: "turn-1",
      sessionId: "session-1",
      prompt: "keep this active turn",
      status: "running",
      createdAt: "2026-10-07T00:00:00.000Z",
    });
    store.permissions.set("permission-1", {
      sessionId: "session-1",
      turnId: "turn-1",
      options: [{ optionId: "allow" }],
      resolved: false,
    });
    store.appendEvent("session-1", {
      eventId: "event-1",
      sequence: 1,
      machineId: "machine-1",
      sessionId: "session-1",
      timestamp: "2026-10-07T00:00:00.000Z",
      eventType: "turn.started",
      payload: { turnId: "turn-1" },
    });
    store.appendEvent("session-1", {
      eventId: "event-2",
      sequence: 2,
      machineId: "machine-1",
      sessionId: "session-1",
      timestamp: "2026-10-07T00:00:00.000Z",
      eventType: "permission.requested",
      payload: {
        turnId: "turn-1",
        permissionId: "permission-1",
        title: "Run command",
        options: [{ optionId: "allow", name: "Allow" }],
      },
    });

    expect(store.events.get("session-1")?.map((event) => event.sequence)).toEqual([1, 2]);
    expect(store.permissions.get("permission-1")?.resolved).toBe(false);
    store.close();
  });

  it("reports an expired SSE cursor instead of silently replaying a partial transcript", async () => {
    const store = new SQLiteHostStore({ filename: databasePath(), maxEventsPerSession: 1 });
    store.sessions.set("session-1", {
      summary: {
        id: "session-1",
        machineId: "machine-1",
        projectId: "project-1",
        runtimeId: "fake",
        status: "idle",
        createdAt: "2026-10-07T00:00:00.000Z",
        updatedAt: "2026-10-07T00:00:00.000Z",
        activeTurnId: null,
      },
      runtimeSession: null,
    });
    for (let sequence = 1; sequence <= 2; sequence++) {
      store.appendEvent("session-1", {
        eventId: `event-${sequence}`,
        sequence,
        machineId: "machine-1",
        sessionId: "session-1",
        timestamp: "2026-10-07T00:00:00.000Z",
        eventType: "session.status_changed",
        payload: { status: "idle" },
      });
    }
    const app = createHostApp({
      machineId: "machine-1",
      projects: [{ id: "project-1", displayName: "Demo", path: "/private/demo" }],
      supervisor: {
        runtimes: async () => [],
        createSession: async () => {
          throw new Error("unused");
        },
      },
      store,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/sessions/session-1/events",
      headers: { "last-event-id": "0" },
    });

    expect(response.statusCode).toBe(410);
    expect(response.json()).toMatchObject({
      error: { code: "event_history_expired", oldestSequence: 3 },
    });
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const restored = await fetch(`${origin}/api/v1/sessions/session-1/events`, {
        headers: { "last-event-id": "1000" },
        signal: AbortSignal.timeout(5_000),
      });
      if (restored.status === 200) await restored.body?.cancel();
      expect(restored.status).toBe(410);
      expect(await restored.json()).toMatchObject({
        error: { code: "event_history_expired", oldestSequence: 3 },
      });
    } finally {
      await app.close();
    }
  });

  it("expires idempotency records after the configured retry window", async () => {
    const filename = databasePath();
    const store = new SQLiteHostStore({ filename, idempotencyRetentionMs: 20 });
    store.saveIdempotency("old", { fingerprint: "old", statusCode: 202, body: { ok: true } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getIdempotency("old")).toBeUndefined();
    store.saveIdempotency("new", { fingerprint: "new", statusCode: 202, body: { ok: true } });

    expect(store.idempotency.has("old")).toBe(false);
    expect(store.idempotency.has("new")).toBe(true);
    store.close();
  });

  it("migrates existing idempotency rows without expiring them immediately", () => {
    const filename = databasePath();
    const legacy = new Database(filename);
    legacy.exec(`
      CREATE TABLE idempotency_keys (
        request_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        body_json TEXT NOT NULL
      );
      INSERT INTO idempotency_keys VALUES ('legacy', 'fingerprint', 202, '{"accepted":true}');
    `);
    legacy.close();

    const store = new SQLiteHostStore({ filename, idempotencyRetentionMs: 60_000 });

    expect(store.idempotency.get("legacy")).toMatchObject({
      fingerprint: "fingerprint",
      statusCode: 202,
      body: { accepted: true },
    });
    store.close();
  });

  it("persists projects, sessions, turns, events, sequence numbers, and idempotency results", () => {
    const filename = databasePath();
    const project = { id: "project-1", displayName: "Demo", path: "/private/demo" };
    const first = new SQLiteHostStore({ filename, projects: [project] });
    first.sessions.set("session-1", {
      summary: {
        id: "session-1",
        machineId: "machine-1",
        projectId: project.id,
        runtimeId: "fake",
        status: "running",
        createdAt: "2026-10-07T00:00:00.000Z",
        updatedAt: "2026-10-07T00:00:01.000Z",
        activeTurnId: "turn-1",
      },
      runtimeSession: null,
    });
    first.createTurn({
      id: "turn-1",
      sessionId: "session-1",
      prompt: "inspect verifier",
      status: "running",
      createdAt: "2026-10-07T00:00:01.000Z",
    });
    first.appendEvent("session-1", {
      eventId: "event-1",
      sequence: first.nextSequence("session-1"),
      machineId: "machine-1",
      sessionId: "session-1",
      timestamp: "2026-10-07T00:00:01.000Z",
      eventType: "turn.started",
      payload: { turnId: "turn-1" },
    });
    first.saveIdempotency("prompt:session-1:request-1", {
      fingerprint: '{"requestId":"request-1","text":"inspect verifier"}',
      statusCode: 202,
      body: { accepted: true, requestId: "request-1", turnId: "turn-1" },
    });
    first.close();

    const restored = new SQLiteHostStore({ filename });
    expect(restored.projects.get(project.id)).toEqual(project);
    expect(restored.sessions.get("session-1")?.summary).toMatchObject({
      id: "session-1",
      activeTurnId: "turn-1",
      status: "running",
    });
    expect(restored.sessions.get("session-1")?.runtimeSession).toBeNull();
    expect(restored.turns.get("turn-1")).toMatchObject({ prompt: "inspect verifier" });
    expect(restored.nextSequence("session-1")).toBe(2);
    expect(restored.events.get("session-1")).toHaveLength(1);
    expect(restored.idempotency.get("prompt:session-1:request-1")).toMatchObject({
      statusCode: 202,
      body: { turnId: "turn-1" },
    });
    restored.close();
  });

  it("replays persisted events after the requested sequence", () => {
    const filename = databasePath();
    const store = new SQLiteHostStore({ filename });
    store.sessions.set("session-1", {
      summary: {
        id: "session-1",
        machineId: "machine-1",
        projectId: "project-1",
        runtimeId: "fake",
        status: "idle",
        createdAt: "2026-10-07T00:00:00.000Z",
        updatedAt: "2026-10-07T00:00:00.000Z",
        activeTurnId: null,
      },
      runtimeSession: null,
    });
    const makeEvent = (sequence: number) => ({
      eventId: `event-${sequence}`,
      sequence,
      machineId: "machine-1",
      sessionId: "session-1",
      timestamp: "2026-10-07T00:00:00.000Z",
      eventType: "message.delta" as const,
      payload: { turnId: "turn-1", text: String(sequence) },
    });
    store.appendEvent("session-1", makeEvent(1));
    store.appendEvent("session-1", makeEvent(2));
    store.close();

    const restored = new SQLiteHostStore({ filename });
    const subscription = restored.subscribe("session-1", 1, () => {});
    expect(subscription.replay.map((event) => event.sequence)).toEqual([2]);
    subscription.close();
    restored.close();
  });

  it("recovers event sequence and replays prior prompt results after a host restart", async () => {
    const filename = databasePath();
    const project = { id: "project-1", displayName: "Demo", path: "/private/demo" };
    const projectList = [project];
    const prompts: string[] = [];
    let nextId = 0;
    const makeId = (kind: "session" | "turn" | "event") => `${kind}-${++nextId}`;
    const supervisor: RuntimeSupervisorPort = {
      runtimes: () => [
        {
          id: "fake",
          displayName: "Fake ACP",
          installed: true,
          version: "1",
          capabilities: {
            sessions: { create: true, resume: false, list: false },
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
      createSession: async () => ({
        prompt: async (_turnId, prompt) => {
          prompts.push(prompt);
        },
        cancel: async () => {},
        respondPermission: async () => {},
      }),
    };

    const firstStore = new SQLiteHostStore({ filename, projects: projectList });
    const firstApp = createHostApp({
      machineId: "machine-1",
      projects: projectList,
      supervisor,
      store: firstStore,
      makeId,
    });
    const created = await firstApp.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "create-1", projectId: project.id, runtimeId: "fake" },
    });
    const sessionId = created.json().session.id as string;
    const firstPrompt = await firstApp.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/prompts`,
      payload: { requestId: "prompt-1", text: "inspect verifier" },
    });
    const priorSequence = firstStore.nextSequence(sessionId) - 1;
    expect(firstPrompt.statusCode).toBe(202);
    expect(prompts).toEqual(["inspect verifier"]);
    await firstApp.close();

    const secondStore = new SQLiteHostStore({ filename });
    const secondApp = createHostApp({
      machineId: "machine-1",
      projects: projectList,
      supervisor,
      store: secondStore,
      makeId,
    });
    const sessions = await secondApp.inject({ method: "GET", url: "/api/v1/sessions" });
    expect(sessions.json().sessions[0]).toMatchObject({ id: sessionId, status: "failed" });
    expect(secondStore.turns.get(firstPrompt.json().turnId as string)?.status).toBe("failed");
    const retry = await secondApp.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/prompts`,
      payload: { requestId: "prompt-1", text: "inspect verifier" },
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toEqual(firstPrompt.json());
    expect(prompts).toEqual(["inspect verifier"]);
    const conflict = await secondApp.inject({
      method: "POST",
      url: `/api/v1/sessions/${sessionId}/prompts`,
      payload: { requestId: "prompt-1", text: "different mutation" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(prompts).toEqual(["inspect verifier"]);

    const address = await secondApp.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/v1/sessions/${sessionId}/events`, {
      headers: { "last-event-id": String(priorSequence) },
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const read = await reader?.read();
    const body = new TextDecoder().decode(read?.value);
    await reader?.cancel();
    expect(response.status).toBe(200);
    expect(body).toContain("Host restarted during the active turn");
    expect(body).toContain(`id: ${priorSequence + 1}`);
    await secondApp.close();
  });
});
