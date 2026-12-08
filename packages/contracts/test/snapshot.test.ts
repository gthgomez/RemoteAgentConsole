import { describe, expect, it } from "vitest";
import { type EventEnvelope, reduceSessionSnapshot, type Session } from "../src/index.js";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    machineId: "machine-1",
    projectId: "proj-1",
    runtimeId: "codex",
    status: "idle",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    activeTurnId: null,
    ...overrides,
  };
}

describe("reduceSessionSnapshot", () => {
  it("coalesces message deltas and updates tools in O(N) without duplicating items", () => {
    const events: EventEnvelope[] = [
      {
        eventId: "e1",
        sequence: 1,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:01.000Z",
        eventType: "turn.started",
        payload: { turnId: "t1" },
      },
      {
        eventId: "e2",
        sequence: 2,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:01.100Z",
        eventType: "message.user",
        payload: { turnId: "t1", text: "Hello" },
      },
      {
        eventId: "e3",
        sequence: 3,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:01.200Z",
        eventType: "message.delta",
        payload: { turnId: "t1", messageId: "m1", text: "World " },
      },
      {
        eventId: "e4",
        sequence: 4,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:01.300Z",
        eventType: "message.delta",
        payload: { turnId: "t1", messageId: "m1", text: "again" },
      },
      {
        eventId: "e5",
        sequence: 5,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:02.000Z",
        eventType: "tool.updated",
        payload: { turnId: "t1", toolCallId: "tool-1", title: "Read file", status: "running" },
      },
      {
        eventId: "e6",
        sequence: 6,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:02.500Z",
        eventType: "tool.updated",
        payload: { turnId: "t1", toolCallId: "tool-1", title: "Read file", status: "completed" },
      },
      {
        eventId: "e7",
        sequence: 7,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:03.000Z",
        eventType: "turn.completed",
        payload: { turnId: "t1" },
      },
    ];

    const snap = reduceSessionSnapshot(makeSession(), events);
    expect(snap.highWaterSequence).toBe(7);
    expect(snap.oldestSequence).toBe(1);
    expect(snap.snapshot.activity).toHaveLength(4);
    expect(snap.snapshot.activity[1]).toMatchObject({ kind: "message", text: "World again" });
    expect(snap.snapshot.activity[2]).toMatchObject({ kind: "tool", status: "completed" });
    expect(snap.snapshot.activity[3]).toMatchObject({ kind: "complete" });
  });

  it("reduces 50,000 events rapidly within budget", () => {
    const events: EventEnvelope[] = [];
    for (let i = 1; i <= 50_000; i++) {
      events.push({
        eventId: `e-${i}`,
        sequence: i,
        machineId: "machine-1",
        sessionId: "sess-1",
        timestamp: "2026-12-08T00:00:01.000Z",
        eventType: "message.delta",
        payload: {
          turnId: `t-${Math.floor(i / 500)}`,
          messageId: `m-${Math.floor(i / 500)}`,
          text: "x",
        },
      });
    }
    const start = performance.now();
    const snap = reduceSessionSnapshot(makeSession(), events);
    const elapsedMs = performance.now() - start;
    expect(snap.highWaterSequence).toBe(50_000);
    expect(snap.snapshot.activity.length).toBe(101);
    expect(elapsedMs).toBeLessThan(500);
  });
});
