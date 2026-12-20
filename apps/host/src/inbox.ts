import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AlertPreferences,
  alertPreferencesSchema,
  type EventEnvelope,
  type Notice,
  noticeActionSchema,
  noticeSchema,
  type PushTarget,
  type SessionSummary,
} from "@remote-agent-console/contracts";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import * as webpush from "web-push";

type DB = Database.Database;
type Keys = { publicKey: string; privateKey: string };
type Sender = (subscription: PushTarget, id: string, keys: Keys) => Promise<void>;
const deliver: Sender = async (subscription, id, keys) => {
  const { endpoint, keys: subscriptionKeys } = subscription;
  await webpush.sendNotification({ endpoint, keys: subscriptionKeys }, JSON.stringify({ id }), {
    TTL: 300,
    timeout: 7000,
    urgency: "high",
    topic: id.replaceAll("-", ""),
    vapidDetails: { subject: "https://github.com/gthgomez/RemoteAgentConsole", ...keys },
  });
};
const columns =
  "id,kind,session AS sessionId,turn_id AS turnId,permission AS permissionId,at,state,delivery,opened,displayed";
export class DeviceInbox {
  constructor(private db: DB) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), material TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alert_devices(device TEXT PRIMARY KEY, subscription TEXT, settings TEXT);
      CREATE TABLE IF NOT EXISTS alerts(
        id TEXT PRIMARY KEY, device TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
        session TEXT, turn_id TEXT, permission TEXT, at INTEGER NOT NULL, state TEXT NOT NULL,
        delivery TEXT NOT NULL, opened INTEGER, displayed INTEGER, attempts INTEGER DEFAULT 0, retry INTEGER DEFAULT 0,
        UNIQUE(device,source)
      );
      CREATE INDEX IF NOT EXISTS alert_delivery ON alerts(delivery,retry);
      CREATE INDEX IF NOT EXISTS alert_history ON alerts(device,at);
      CREATE INDEX IF NOT EXISTS alert_permission ON alerts(session,permission,state);
      CREATE TRIGGER IF NOT EXISTS clear_alerts AFTER UPDATE OF revoked_at ON devices WHEN NEW.revoked_at IS NOT NULL BEGIN
        DELETE FROM alert_devices WHERE device=NEW.id;
        DELETE FROM alerts WHERE device=NEW.id;
      END;
    `);
  }
  private keys(): Keys {
    const row = this.db.prepare("SELECT material FROM push_identity WHERE singleton=1").get() as
      | { material: string }
      | undefined;
    if (row) return JSON.parse(row.material);
    const keys = webpush.generateVAPIDKeys();
    this.db.prepare("INSERT INTO push_identity VALUES(1,?)").run(JSON.stringify(keys));
    return keys;
  }
  publicKey() {
    return this.keys().publicKey;
  }
  settings(device: string): AlertPreferences {
    const row = this.db.prepare("SELECT settings FROM alert_devices WHERE device=?").get(device) as
      | { settings: string | null }
      | undefined;
    return row?.settings
      ? alertPreferencesSchema.parse(JSON.parse(row.settings))
      : { finished: false, quiet: null, mutedProjects: [], mutedSessions: [] };
  }
  preferences(device: string, value: AlertPreferences) {
    this.db
      .prepare(
        "INSERT INTO alert_devices(device,settings) VALUES(?,?) ON CONFLICT(device) DO UPDATE SET settings=excluded.settings",
      )
      .run(device, JSON.stringify(value));
  }
  private subscription(device: string) {
    const row = this.db
      .prepare("SELECT subscription FROM alert_devices WHERE device=?")
      .get(device) as { subscription: string | null } | undefined;
    return row?.subscription ?? null;
  }
  enroll(device: string, target: PushTarget | null) {
    this.db.transaction(() => {
      if (!target)
        this.db
          .prepare("UPDATE alerts SET delivery='inbox' WHERE device=? AND delivery='pending'")
          .run(device);
      this.db
        .prepare(
          "INSERT INTO alert_devices(device,subscription) VALUES(?,?) ON CONFLICT(device) DO UPDATE SET subscription=excluded.subscription",
        )
        .run(device, target ? JSON.stringify(target) : null);
    })();
  }
  list(device: string) {
    const items = this.db
      .prepare(
        `SELECT ${columns} FROM alerts WHERE device=? ORDER BY state='pending' DESC,at DESC LIMIT 200`,
      )
      .all(device);
    return {
      items: noticeSchema.array().parse(items),
      preferences: this.settings(device),
      enabled: !!this.subscription(device),
      contact: Date.now(),
    };
  }
  private add(
    device: string,
    source: string,
    kind: Notice["kind"],
    session: string | null,
    turn: string | null,
    permission: string | null,
    send: boolean,
  ) {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT OR IGNORE INTO alerts(id,device,source,kind,session,turn_id,permission,at,state,delivery) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        device,
        source,
        kind,
        session,
        turn,
        permission,
        Date.now(),
        permission ? "pending" : "event",
        send && this.subscription(device) ? "pending" : "inbox",
      );
    return id;
  }
  test(device: string) {
    if (!this.subscription(device)) return false;
    this.add(device, randomUUID(), "test", null, null, null, true);
    return true;
  }
  capture(event: EventEnvelope, session: SessionSummary) {
    if (session.cloud) return;
    if (
      event.eventType === "session.error" ||
      event.eventType === "turn.failed" ||
      event.eventType === "turn.completed"
    ) {
      const turn = event.eventType === "session.error" ? null : event.payload.turnId;
      this.db
        .prepare(
          "UPDATE alerts SET state='expired', delivery=CASE WHEN delivery='pending' THEN 'inbox' ELSE delivery END WHERE state='pending' AND session=? AND (? IS NULL OR turn_id=?)",
        )
        .run(session.id, turn, turn);
    }
    if (event.eventType === "permission.resolved" || event.eventType === "permission.expired") {
      this.db
        .prepare(
          "UPDATE alerts SET state=?,delivery=CASE WHEN delivery='pending' THEN 'inbox' ELSE delivery END WHERE session=? AND permission=? AND state='pending'",
        )
        .run(
          event.eventType === "permission.resolved" ? "resolved" : "expired",
          session.id,
          event.payload.permissionId,
        );
      return;
    }
    // A user stop settles any pending decision, but does not need a failure alert.
    if (event.eventType === "turn.failed" && event.payload.message === "Turn cancelled") return;
    if (
      event.eventType !== "permission.requested" &&
      event.eventType !== "turn.completed" &&
      event.eventType !== "turn.failed"
    )
      return;
    for (const { id } of this.db
      .prepare("SELECT id FROM devices WHERE revoked_at IS NULL")
      .all() as { id: string }[]) {
      this.add(
        id,
        event.eventId,
        event.eventType,
        session.id,
        event.payload.turnId,
        event.eventType === "permission.requested" ? event.payload.permissionId : null,
        this.shouldSend(id, session, event.eventType),
      );
    }
  }
  private shouldSend(device: string, session: SessionSummary, kind: Notice["kind"]) {
    const settings = this.settings(device);
    if (
      (kind === "turn.completed" && !settings.finished) ||
      settings.mutedProjects.includes(session.projectId) ||
      settings.mutedSessions.includes(session.id)
    )
      return false;
    if (!settings.quiet) return true;
    const { from, until, zone } = settings.quiet;
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(new Date()),
    );
    return !(from < until ? hour >= from && hour < until : hour >= from || hour < until);
  }
  receipt(device: string, id: string, action: "displayed" | "opened") {
    if (action === "displayed")
      this.db
        .prepare(
          "UPDATE alerts SET displayed=coalesce(displayed,?),delivery='accepted' WHERE id=? AND device=? AND attempts>0",
        )
        .run(Date.now(), id, device);
    if (action === "opened")
      this.db
        .prepare(
          "UPDATE alerts SET opened=coalesce(opened,?),delivery=CASE WHEN delivery='pending' AND attempts=0 THEN 'inbox' ELSE delivery END WHERE id=? AND device=?",
        )
        .run(Date.now(), id, device);
    const row = this.db
      .prepare(`SELECT ${columns} FROM alerts WHERE id=? AND device=?`)
      .get(id, device);
    return row ? noticeSchema.parse(row) : undefined;
  }
  reconcile(pending: (item: Notice) => boolean) {
    for (const row of this.db
      .prepare(`SELECT ${columns} FROM alerts WHERE state='pending'`)
      .all()) {
      const item = noticeSchema.parse(row);
      if (!pending(item))
        this.db
          .prepare(
            "UPDATE alerts SET state='expired',delivery=CASE WHEN delivery='pending' THEN 'inbox' ELSE delivery END WHERE id=?",
          )
          .run(item.id);
    }
    this.db
      .prepare("DELETE FROM alerts WHERE state!='pending' AND at<?")
      .run(Date.now() - 30 * 86400000);
  }
  async flush(session: (id: string) => SessionSummary | undefined, sender: Sender = deliver) {
    const row = this.db
      .prepare(
        `SELECT id,device,kind,session,at,attempts,opened FROM alerts WHERE delivery='pending' AND retry<=? ORDER BY at LIMIT 1`,
      )
      .get(Date.now()) as
      | {
          id: string;
          device: string;
          kind: Notice["kind"];
          session: string | null;
          at: number;
          attempts: number;
          opened: number | null;
        }
      | undefined;
    if (!row) return;
    const raw = this.subscription(row.device);
    const target = row.session ? session(row.session) : undefined;
    const finish = (status: Notice["delivery"]) =>
      this.db
        .prepare("UPDATE alerts SET delivery=? WHERE id=? AND delivery='pending'")
        .run(status, row.id);
    if (
      !raw ||
      row.opened !== null ||
      Date.now() - row.at > 300000 ||
      row.at > Date.now() ||
      (row.kind !== "test" && (!target || !this.shouldSend(row.device, target, row.kind)))
    ) {
      finish("inbox");
      return;
    }
    const parsed = noticeActionSchema.safeParse({
      action: "subscribe",
      subscription: JSON.parse(raw),
    });
    if (!parsed.success || parsed.data.action !== "subscribe") {
      finish("unavailable");
      return;
    }
    const sub = parsed.data.subscription;
    if (sub.expirationTime != null && sub.expirationTime <= Date.now()) {
      finish("unavailable");
      this.enroll(row.device, null);
      return;
    }
    this.db
      .prepare("UPDATE alerts SET attempts=attempts+1,retry=? WHERE id=?")
      .run(Date.now() + 15000 * 2 ** row.attempts, row.id);
    try {
      await sender(sub, row.id, this.keys());
      this.db.prepare("UPDATE alerts SET delivery='accepted' WHERE id=?").run(row.id);
    } catch (error) {
      const code = (error as { statusCode?: number } | null)?.statusCode;
      if (this.subscription(row.device) !== raw) return;
      if (code === 404 || code === 410) {
        finish("unavailable");
        this.enroll(row.device, null);
      } else if (row.attempts >= 3 || (code && code >= 400 && code < 500 && code !== 429))
        finish("unavailable");
    }
  }
}
export function registerInbox(
  app: FastifyInstance,
  inbox: DeviceInbox,
  authorized: (device: string) => boolean,
  session: (id: string) => SessionSummary | undefined,
  pending: (item: Notice) => boolean,
  paused: () => boolean,
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<void> | undefined;
  app.addHook("onReady", async () => {
    inbox.reconcile(pending);
    timer = setInterval(() => {
      if (active || paused()) return;
      active = inbox
        .flush(session)
        .catch(() => app.log.warn("Notification processing failed"))
        .finally(() => {
          active = undefined;
        });
    }, 1500);
    timer.unref();
  });
  app.addHook("preClose", async () => {
    clearInterval(timer);
    await active;
  });
  const unavailable = {
    error: { code: "alerts_unavailable", message: "Pair this device to use notifications." },
  };
  app.get("/api/v1/inbox", async (request, reply) => {
    const device = request.authenticatedDeviceId;
    if (!device || !authorized(device)) return reply.code(403).send(unavailable);
    const result = inbox.list(device);
    return reply
      .header("Cache-Control", "no-store")
      .send({ ...result, items: result.items.filter((n) => !n.sessionId || session(n.sessionId)) });
  });
  app.post("/api/v1/inbox", async (request, reply) => {
    const device = request.authenticatedDeviceId;
    if (!device || !authorized(device)) return reply.code(403).send(unavailable);
    const parsed = noticeActionSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: {
          code: "invalid_notification",
          message: "Check the notification settings and supported push service.",
        },
      });
    const data = parsed.data;
    reply.header("Cache-Control", "no-store");
    switch (data.action) {
      case "key":
        return reply.send({ publicKey: inbox.publicKey() });
      case "renew":
        if (!inbox.list(device).enabled) return reply.code(409).send(unavailable);
        inbox.enroll(device, data.subscription);
        break;
      case "subscribe":
        inbox.enroll(device, data.subscription);
        break;
      case "unsubscribe":
        inbox.enroll(device, null);
        break;
      case "preferences":
        if (!isDeepStrictEqual(inbox.settings(device), data.expected))
          return reply.code(409).send({
            error: {
              code: "preferences_changed",
              message: "Refresh notification settings and review the current choices.",
            },
          });
        inbox.preferences(device, data.preferences);
        break;
      case "receipts":
        for (const id of data.ids) inbox.receipt(device, id, "displayed");
        break;
      case "test":
        if (!inbox.test(device)) return reply.code(409).send(unavailable);
        break;
      case "displayed":
      case "opened": {
        const item = inbox.receipt(device, data.id, data.action);
        if (!item || (item.sessionId && !session(item.sessionId)))
          return reply.code(404).send(unavailable);
        return reply.send({ item });
      }
    }
    return reply.send({});
  });
}
