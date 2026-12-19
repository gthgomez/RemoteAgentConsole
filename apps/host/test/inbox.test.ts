import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EventEnvelope,
  noticeActionSchema,
  type SessionSummary,
} from "@remote-agent-console/contracts";
import { expect, it, vi } from "vitest";
import { SQLiteHostStore } from "../src/store.js";

const session: SessionSummary = {
  id: "s",
  projectId: "proj",
  runtimeId: "test",
  machineId: "host",
  status: "idle",
  activeTurnId: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const event: EventEnvelope = {
  eventId: "event",
  sessionId: "s",
  sequence: 1,
  machineId: "host",
  timestamp: new Date().toISOString(),
  eventType: "permission.requested",
  payload: {
    turnId: "t",
    permissionId: "p",
    title: "Private request",
    options: [{ optionId: "yes", name: "Yes" }],
  },
};
const target = {
  endpoint: "https://fcm.googleapis.com/fcm/send/test-id",
  keys: { auth: "a".repeat(22), p256dh: "a".repeat(87) },
};
function pair(store: SQLiteHostStore, id = "one") {
  store.putDevice({
    id,
    displayName: "Test",
    credentialHash: id,
    createdAt: 1,
    lastSeenAt: null,
    revokedAt: null,
  });
}
it("delivers a committed event after restart, coalesces duplicates and revokes locally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fieldwork-inbox-"));
  const filename = join(dir, "test.db");
  let store = new SQLiteHostStore({ filename });
  try {
    pair(store);
    pair(store, "two");
    store.sessions.set("s", { summary: session, runtimeSession: null });
    store.inbox.enroll("one", target);
    store.appendEvent("s", event);
    store.inbox.capture(event, session);
    store.close();
    store = new SQLiteHostStore({ filename });
    const deliveries: string[] = [];
    await store.inbox.flush(
      () => session,
      async (_target, id) => {
        deliveries.push(id);
      },
    );
    await store.inbox.flush(
      () => session,
      async (_target, id) => {
        deliveries.push(id);
      },
    );
    const [id] = deliveries;
    if (!id) throw Error("No receipt");
    expect(deliveries).toHaveLength(1);
    expect(store.inbox.list("one").items).toMatchObject([
      { id, delivery: "accepted", opened: null, displayed: null },
    ]);
    expect(store.inbox.receipt("two", id, "opened")).toBeUndefined();
    store.inbox.receipt("one", id, "displayed");
    store.inbox.receipt("one", id, "opened");
    store.appendEvent("s", {
      ...event,
      eventId: "done",
      sequence: 2,
      eventType: "permission.resolved",
      payload: { permissionId: "p", optionId: "yes" },
    });
    expect(store.inbox.list("one").items).toMatchObject([
      { state: "resolved", displayed: expect.any(Number), opened: expect.any(Number) },
    ]);
    store.revokeDevice("one", Date.now());
    expect(store.inbox.list("one")).toMatchObject({ enabled: false, items: [] });
    expect(store.inbox.list("two").items).toMatchObject([{ state: "resolved", delivery: "inbox" }]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("expires stale approvals before delivery and retires gone subscriptions", async () => {
  const store = new SQLiteHostStore({ filename: ":memory:" });
  try {
    pair(store);
    const inbox = store.inbox;
    inbox.enroll("one", target);
    inbox.capture(event, session);
    inbox.reconcile(() => false);
    const send = vi.fn(async () => {
      throw { statusCode: 410 };
    });
    await inbox.flush(() => session, send);
    expect(send).not.toHaveBeenCalled();
    expect(inbox.list("one").items).toMatchObject([{ state: "expired" }]);
    inbox.test("one");
    await inbox.flush(() => session, send);
    expect(send).toHaveBeenCalledOnce();
    expect(inbox.list("one").enabled).toBe(false);
  } finally {
    store.close();
  }
});
it("only accepts recognized HTTPS browser subscription formats", () => {
  const valid = (endpoint: string) =>
    noticeActionSchema.safeParse({ action: "subscribe", subscription: { ...target, endpoint } })
      .success;
  expect(valid(target.endpoint)).toBe(true);
  expect(valid("https://example.invalid/subscribe")).toBe(false);
});
it("leaves muted events in the inbox and retries a lost acknowledgement with the same ID", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = new SQLiteHostStore({ filename: ":memory:" });
  try {
    pair(store);
    const inbox = store.inbox;
    inbox.enroll("one", target);
    inbox.preferences("one", { ...inbox.settings("one"), mutedProjects: ["proj"] });
    inbox.capture(event, session);
    expect(inbox.list("one").items).toMatchObject([{ delivery: "inbox" }]);
    inbox.test("one");
    const ids: string[] = [];
    await inbox.flush(
      () => session,
      async (_s, id) => {
        ids.push(id);
        throw Error("Lost response");
      },
    );
    vi.setSystemTime(Date.now() + 20000);
    await inbox.flush(
      () => session,
      async (_s, id) => {
        ids.push(id);
      },
    );
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual(ids[1]);
  } finally {
    store.close();
    vi.useRealTimers();
  }
});
