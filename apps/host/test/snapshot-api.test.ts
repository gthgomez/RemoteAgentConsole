import { afterEach, describe, expect, it } from "vitest";
import { createFakeRuntimeSupervisor } from "../src/fake-runtime.js";
import { createHostApp } from "../src/index.js";
import { InMemoryHostStore } from "../src/store.js";

describe("GET /api/v1/sessions/:sessionId/snapshot", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("returns a consistent materialized snapshot and high-water sequence", async () => {
    const projects = [{ id: "proj-1", displayName: "Project 1", path: "D:\\Workspace" }];
    const store = new InMemoryHostStore();
    const app = await createHostApp({
      store,
      projects,
      supervisor: createFakeRuntimeSupervisor({ projects }),
      machineId: "test-host",
    });
    cleanups.push(() => app.close());

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      payload: { requestId: "req-create-1", projectId: "proj-1", runtimeId: "fake" },
    });
    expect(created.statusCode).toBe(201);
    const { session } = created.json() as { session: { id: string } };

    const promptRes = await app.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.id}/prompts`,
      payload: { requestId: "req-1", text: "Hello snapshot" },
    });
    expect(promptRes.statusCode).toBe(202);

    await new Promise((resolve) => setTimeout(resolve, 150));

    const snapRes = await app.inject({
      method: "GET",
      url: `/api/v1/sessions/${session.id}/snapshot`,
      headers: { "x-rac-activity-presentation": "1" },
    });
    expect(snapRes.statusCode).toBe(200);
    const body = snapRes.json() as {
      session: { id: string; machineId: string };
      highWaterSequence: number;
      oldestSequence: number;
      snapshot: { activity: Array<{ kind: string; text: string }> };
    };
    expect(body.session.id).toBe(session.id);
    expect(body.session.machineId).toBe("test-host");
    expect(body.highWaterSequence).toBeGreaterThanOrEqual(2);
    expect(body.oldestSequence).toBe(1);
    expect(
      body.snapshot.activity.some(
        (item) => item.kind === "prompt" && item.text === "Hello snapshot",
      ),
    ).toBe(true);
  });
});
