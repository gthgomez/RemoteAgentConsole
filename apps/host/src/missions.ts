import { createHash, randomUUID } from "node:crypto";
import type { Capacity } from "@remote-agent-console/contracts";
import {
  type Mission,
  type MissionInput,
  missionActionSchema,
  missionInputSchema,
} from "@remote-agent-console/contracts";
import type { FastifyInstance } from "fastify";
import type { HostProject, HostStore } from "./store.js";

export interface MissionRecord {
  owner: string | null;
  scope: string;
  fingerprint: string;
  item: Mission;
}
export type StartResult =
  | { sessionId: string; turnId: string }
  | { reason: string; retry?: boolean };
export interface MissionOptions {
  store: HostStore;
  projects: Map<string, HostProject>;
  authorized: (owner: string | null) => boolean;
  draining: () => boolean;
  capacity: () => CapacitySnapshot | undefined;
  writing: (id: string) => boolean;
  supports: (input: MissionInput) => boolean;
  start: (input: MissionInput, key: string, allowed: () => boolean) => Promise<StartResult>;
}
type CapacitySnapshot = Pick<Capacity, "running" | "reserved" | "limit" | "reason">;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const editable = new Set(["paused", "queued", "blocked"]);
const inflight = new Set(["waiting", "working", "starting"]);
const now = () => new Date().toISOString();

export function registerMissions(app: FastifyInstance, opts: MissionOptions) {
  const { store, projects } = opts;
  const rows = store.missions;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closing = false;
  let active: Promise<void> | undefined;
  function save(row: MissionRecord, changes: Partial<Mission>) {
    const item = { ...row.item, ...changes, updatedAt: now(), revision: row.item.revision + 1 };
    store.saveMission({ ...row, item });
    return item;
  }
  function state(row: MissionRecord, status: Mission["status"], reason: string) {
    if (row.item.status !== status || row.item.reason !== reason) save(row, { status, reason });
  }
  function valid(row: MissionRecord) {
    const p = projects.get(row.item.input.projectId);
    return !!p && hash(p.path) === row.scope && opts.authorized(row.owner);
  }
  function reconcile() {
    for (const row of rows.values()) {
      const { status, sessionId, turnId } = row.item;
      if (status !== "waiting" && status !== "working") continue;
      const turn = turnId && store.turns.get(turnId);
      const session = sessionId && store.sessions.get(sessionId);
      if (!turn || !session || turn.sessionId !== sessionId)
        state(row, "interrupted", "Missing turn receipt. Review history before continuing.");
      else if (turn.status === "completed")
        state(row, "review", "Turn finished. Check the objective and evidence.");
      else if (turn.status === "failed") state(row, "failed", "Turn failed. Check the session.");
      else if (
        turn.status !== "running" ||
        !session.runtimeSession ||
        session.summary.activeTurnId !== turnId
      )
        state(row, "interrupted", "Check the existing session. No automatic resend.");
      else if (["waiting_permission", "waiting_input"].includes(session.summary.status))
        state(row, "waiting", "Open the session to respond.");
      else state(row, "working", "Turn active.");
    }
  }
  function conflict(row: MissionRecord, admitting = false) {
    const { input } = row.item;
    for (const s of store.sessions.values()) {
      const p = projects.get(s.summary.projectId);
      if (
        p &&
        hash(p.path) === row.scope &&
        (s.summary.activeTurnId ||
          s.summary.status === "creating" ||
          (!admitting && opts.writing(s.summary.id)))
      )
        return true;
    }
    for (const other of rows.values()) {
      if (other.item.input.id === input.id) break;
      if (
        other.scope === row.scope &&
        other.item.status === "queued" &&
        Date.parse(other.item.input.dueAt) <= Date.now() &&
        input.followUp &&
        other.item.input.followUp?.sessionId === input.followUp.sessionId
      )
        return true;
    }
    return false;
  }
  async function tick() {
    if (closing || opts.draining()) return;
    reconcile();
    for (const row of rows.values()) {
      if (row.item.status !== "queued") continue;
      const { input } = row.item;
      if (!valid(row) || !opts.supports(input)) {
        state(row, "blocked", "Device or project changed. Check access.");
        continue;
      }
      const delay = Date.now() - Date.parse(input.dueAt);
      if (delay < 0) continue;
      if (input.missed === "pause" && delay > 60000 && row.item.reason === "Scheduled") {
        state(row, "paused", "Scheduled time passed while unavailable. Review before starting.");
        continue;
      }
      if (input.dependsOn && rows.get(input.dependsOn)?.item.status !== "verified") {
        state(row, "queued", "Waiting for verified dependency.");
        continue;
      }
      if (conflict(row)) {
        state(row, "queued", "Waiting for earlier work in this project.");
        continue;
      }
      const slots = opts.capacity();
      if (slots && slots.running + slots.reserved >= slots.limit) {
        state(row, "queued", "Waiting for local capacity.");
        continue;
      }
      if (
        !input.followUp &&
        (slots?.reason === "connections" || slots?.reason === "connection_memory")
      ) {
        state(
          row,
          "queued",
          slots.reason === "connections"
            ? "Waiting for a free connection."
            : "Waiting for memory to open a connection.",
        );
        continue;
      }
      const id = input.id;
      const attempt = `mission-${randomUUID()}`;
      state(row, "starting", "Checking runtime and settings.");
      const allowed = () =>
        !closing &&
        !opts.draining() &&
        valid(row) &&
        rows.get(id)?.item.status === "starting" &&
        !conflict(row, true);
      let result: StartResult;
      try {
        result = await opts.start(input, attempt, allowed);
      } catch {
        const current = rows.get(id);
        if (current?.item.status === "starting")
          state(current, "interrupted", "Launch uncertain. Check history before continuing.");
        return;
      }
      const current = rows.get(id);
      if (current?.item.status !== "starting") return;
      if ("reason" in result) state(current, result.retry ? "queued" : "blocked", result.reason);
      else save(current, { ...result, status: "working", reason: "Turn accepted." });
      return;
    }
  }
  function wake() {
    if (active || closing) return;
    active = tick()
      .catch(() => app.log.warn("Mission queue reconciliation failed"))
      .finally(() => {
        active = undefined;
      });
  }
  app.addHook("onReady", async () => {
    for (const row of rows.values())
      if (row.item.status === "starting")
        state(
          row,
          "interrupted",
          "Host restarted during launch. Check history. No automatic resend.",
        );
    timer = setInterval(wake, 2000);
    timer.unref();
  });
  app.addHook("preClose", async () => {
    closing = true;
    clearInterval(timer);
    await active;
  });
  const error = (code: string, message: string) => ({ error: { code, message } });
  app.get("/api/v1/missions", async (request, reply) => {
    reconcile();
    const missions = [...rows.values()]
      .filter((row) => row.owner === request.authenticatedDeviceId && valid(row))
      .map((row) => row.item);
    return reply.header("Cache-Control", "no-store").send({ missions });
  });
  app.post("/api/v1/missions", async (request, reply) => {
    const parsed = missionInputSchema.safeParse(request.body);
    if (!parsed.success || !opts.supports(parsed.data))
      return reply
        .code(400)
        .send(error("invalid_mission", "Check the project, harness, schedule and settings."));
    const input = parsed.data;
    const project = projects.get(input.projectId);
    const owner = request.authenticatedDeviceId;
    const parent = input.dependsOn ? rows.get(input.dependsOn) : undefined;
    if (!project || (input.dependsOn && (!parent || parent.owner !== owner || !valid(parent))))
      return reply.code(404).send(error("missing_target", "Project or dependency unavailable."));
    const fingerprint = hash(JSON.stringify(input));
    const previous = rows.get(input.id);
    if (previous) {
      if (previous.owner !== owner || previous.fingerprint !== fingerprint || !valid(previous))
        return reply.code(409).send(error("mission_conflict", "Mission ID already used."));
      return reply.send(previous.item);
    }
    if (opts.draining() || closing)
      return reply.code(503).send(error("draining", "Host is draining."));
    if ([...rows.values()].filter((r) => editable.has(r.item.status) && valid(r)).length >= 100)
      return reply
        .code(409)
        .send(error("queue_full", "Resolve pending missions before adding more."));
    const createdAt = now();
    const item: Mission = {
      input,
      createdAt,
      updatedAt: createdAt,
      status: "queued",
      revision: 1,
      reason: "Scheduled",
    };
    store.saveMission({ owner, scope: hash(project.path), fingerprint, item });
    return reply.code(201).send(item);
  });
  app.post<{ Params: { id: string } }>("/api/v1/missions/:id", async (request, reply) => {
    const parsed = missionActionSchema.safeParse(request.body);
    const row = rows.get(request.params.id);
    if (!row || row.owner !== request.authenticatedDeviceId || !valid(row))
      return reply.code(404).send(error("not_found", "Mission unavailable."));
    const stale = () =>
      reply.code(409).send(error("mission_changed", "Refresh and check the current state."));
    if (!parsed.success || parsed.data.revision !== row.item.revision) return stale();
    const { action, objective, dueAt, checkpoint } = parsed.data;
    const { input, status } = row.item;
    if (action === "checkpoint" && checkpoint !== undefined && status !== "starting")
      return reply.send(save(row, { checkpoint }));
    if (action === "verify" && status === "review")
      return reply.send(save(row, { status: "verified", reason: "Verified by you." }));
    if (action === "cancel" && status === "starting")
      return reply.send(save(row, { status: "cancelled", reason: "Cancelled before dispatch." }));
    if (!editable.has(status)) return stale();
    if (action === "edit" && objective && dueAt && opts.supports({ ...input, objective, dueAt }))
      return reply.send(
        save(row, {
          input: { ...input, objective, dueAt },
          status: "paused",
          reason: "Edited. Resume when ready.",
        }),
      );
    if (action === "cancel")
      return reply.send(save(row, { status: "cancelled", reason: "Cancelled before dispatch." }));
    if (action === "pause")
      return reply.send(save(row, { status: "paused", reason: "Paused by you." }));
    if (action === "resume" && status !== "queued")
      return reply.send(
        save(row, {
          status: "queued",
          reason: Date.parse(input.dueAt) > Date.now() ? "Scheduled" : "Ready",
        }),
      );
    return stale();
  });
  return {
    busy: () => !!active,
    reserving: (projectId: string) =>
      [...rows.values()].some(
        (row) =>
          row.item.input.projectId === projectId &&
          (row.item.status === "starting" ||
            (row.item.turnId && store.turns.get(row.item.turnId)?.status === "running")),
      ),
    queued: () => [...rows.values()].filter((r) => r.item.status === "queued" && valid(r)).length,
    protects: (sessionId: string) =>
      [...rows.values()].some(
        (r) =>
          r.item.input.followUp?.sessionId === sessionId &&
          valid(r) &&
          (editable.has(r.item.status) || inflight.has(r.item.status)),
      ),
  };
}
