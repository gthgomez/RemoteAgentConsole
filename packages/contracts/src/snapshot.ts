import { z } from "zod";
import {
  cloudSessionSchema,
  type EventEnvelope,
  permissionRequestedPayloadSchema,
  type SessionSummary,
  sessionSchema,
  type sessionStatusSchema,
  toolDetailsSchema,
} from "./index.js";
import { applyUsage, type SessionUsage, sessionUsageSchema } from "./usage.js";

const toolStatusSchema = z.enum(["pending", "running", "completed", "failed"]);

export const snapshotToolActivitySchema = z
  .object({
    id: z.string(),
    kind: z.literal("tool"),
    turnId: z.string(),
    text: z.string(),
    status: toolStatusSchema,
    details: z.lazy(() => toolDetailsSchema).optional(),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
  })
  .strict();
export type SnapshotToolActivity = z.infer<typeof snapshotToolActivitySchema>;

export const snapshotMessageActivitySchema = z
  .object({
    id: z.string(),
    kind: z.enum(["message", "prompt"]),
    turnId: z.string().optional(),
    messageId: z.string().optional(),
    text: z.string(),
    timestamp: z.string().optional(),
  })
  .strict();

export const snapshotStatusActivitySchema = z
  .object({
    id: z.string(),
    kind: z.enum(["complete", "error", "interrupted", "notice"]),
    text: z.string(),
    turnId: z.string().optional(),
    timestamp: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
  })
  .strict();

export const snapshotActivitySchema = z.discriminatedUnion("kind", [
  snapshotMessageActivitySchema,
  snapshotToolActivitySchema,
  snapshotStatusActivitySchema,
]);
export type SnapshotActivity = z.infer<typeof snapshotActivitySchema>;

export const snapshotPermissionSchema = z.lazy(() =>
  permissionRequestedPayloadSchema
    .extend({
      requestedAt: z.string(),
    })
    .strict(),
);
export type SnapshotPermission = z.infer<typeof permissionRequestedPayloadSchema> & {
  requestedAt: string;
};

export const snapshotAuditPermissionSchema = z
  .object({
    kind: z.enum(["permission.requested", "permission.resolved", "permission.expired"]),
    timestamp: z.string(),
    permissionId: z.string(),
    title: z.string().optional(),
    optionId: z.string().optional(),
    turnId: z.string().optional(),
  })
  .strict();
export type SnapshotAuditPermission = z.infer<typeof snapshotAuditPermissionSchema>;

export const snapshotWorkSchema = z
  .object({
    turnId: z.string(),
    startedAt: z.string().optional(),
    streaming: z.boolean(),
    runningTools: z.array(z.string()),
  })
  .strict();
export type SnapshotWork = z.infer<typeof snapshotWorkSchema>;

export const conversationSnapshotDataSchema = z
  .object({
    session: z.lazy(() => sessionSchema).optional(),
    activity: z.array(snapshotActivitySchema),
    permissions: z.array(snapshotPermissionSchema),
    auditPermissions: z.array(snapshotAuditPermissionSchema),
    work: snapshotWorkSchema.optional(),
    finishedTurns: z.array(z.string()),
    outcome: z.enum(["complete", "error", "interrupted"]).optional(),
    announcement: z.string(),
    lastEventAt: z.string().optional(),
    usage: sessionUsageSchema.optional(),
    cloudHistorySequence: z.number().int().nonnegative(),
  })
  .strict();
export type ConversationSnapshotData = z.infer<typeof conversationSnapshotDataSchema>;

export const sessionSnapshotSchema = z
  .object({
    session: z.lazy(() => sessionSchema),
    highWaterSequence: z.number().int().nonnegative(),
    oldestSequence: z.number().int().positive(),
    snapshot: conversationSnapshotDataSchema,
  })
  .strict();
export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;

const unavailableStates = new Set<string>(["disconnected", "closed", "creating"]);

function durationBetween(start: string | undefined, end: string | undefined): number | undefined {
  if (!start || !end) return undefined;
  const duration = Date.parse(end) - Date.parse(start);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

function projectEventForSnapshot(
  event: EventEnvelope,
  includeActivityDetails: boolean,
): EventEnvelope {
  if (includeActivityDetails || event.eventType !== "tool.updated" || !event.payload.details) {
    return event;
  }
  const { details: _details, ...payload } = event.payload;
  return { ...event, payload };
}

type MutableWork = {
  turnId: string;
  startedAt?: string;
  streaming: boolean;
  runningTools: Set<string>;
};

type MutableConversation = {
  session?: SessionSummary;
  activity: SnapshotActivity[];
  toolIndex: Map<string, number>;
  permissions: SnapshotPermission[];
  auditPermissions: SnapshotAuditPermission[];
  work: MutableWork | undefined;
  finishedTurns: Set<string>;
  outcome: "complete" | "error" | "interrupted" | undefined;
  announcement: string;
  lastEventAt?: string;
  usage?: SessionUsage;
  cloudHistorySequence: number;
};

function setMutableStatus(
  state: MutableConversation,
  status: z.infer<typeof sessionStatusSchema>,
  turnId: string | null = state.session?.activeTurnId ?? null,
) {
  if (!state.session) return;
  state.session = { ...state.session, status, activeTurnId: turnId };
  if (turnId) {
    if (state.work?.turnId !== turnId) {
      state.work = { turnId, streaming: false, runningTools: new Set() };
    }
  } else {
    state.work = undefined;
  }
}

function applyMutableEvent(state: MutableConversation, event: EventEnvelope): void {
  state.lastEventAt = event.timestamp;
  if (
    event.eventType === "permission.requested" ||
    event.eventType === "permission.expired" ||
    event.eventType === "permission.resolved"
  ) {
    const entry: SnapshotAuditPermission = {
      kind: event.eventType,
      timestamp: event.timestamp,
      permissionId: event.payload.permissionId,
      ...(event.eventType === "permission.requested" && {
        title: event.payload.title,
        turnId: event.payload.turnId,
      }),
      ...(event.eventType === "permission.resolved" && { optionId: event.payload.optionId }),
    };
    state.auditPermissions.push(entry);
    if (state.auditPermissions.length > 512) {
      state.auditPermissions.splice(0, state.auditPermissions.length - 512);
    }
  }

  switch (event.eventType) {
    case "usage.updated":
      state.usage = applyUsage(state.usage, event.payload, event.timestamp);
      break;
    case "cloud.updated": {
      if (!state.session?.cloud) return;
      const { cloud, status, activeTurnId, nativeSessionId, settledTurn } = event.payload;
      if (settledTurn?.status === "unconfirmed" && cloud.issue) {
        state.activity.push({ kind: "notice", id: event.eventId, text: cloud.issue });
      }
      state.session = {
        ...state.session,
        cloud: cloudSessionSchema.parse(cloud),
        status,
        activeTurnId,
        updatedAt: event.timestamp,
        ...(nativeSessionId && { nativeSessionId }),
      };
      state.cloudHistorySequence = event.sequence;
      return;
    }
    case "message.user":
    case "message.delta": {
      const { turnId, text, messageId } = event.payload;
      const attachments =
        event.eventType === "message.user" ? event.payload.attachments : undefined;
      if (!text && (!attachments || attachments.length === 0)) return;
      const kind = event.eventType === "message.user" ? "prompt" : "message";
      const last = state.activity.at(-1);
      if (
        !attachments?.length &&
        last?.kind === kind &&
        last.turnId === turnId &&
        last.messageId === messageId
      ) {
        last.text += text;
      } else {
        state.activity.push({
          kind,
          id: event.eventId,
          turnId,
          text: text || attachments?.map((a) => a.displayName).join(", ") || "",
          timestamp: event.timestamp,
          ...(messageId && { messageId }),
        });
      }
      if (kind === "message" && state.work?.turnId === turnId) {
        state.work.streaming = true;
      }
      return;
    }
    case "tool.updated": {
      const payload = event.payload;
      const id = JSON.stringify([payload.turnId, payload.toolCallId]);
      const index = state.toolIndex.get(id);
      const previous = index !== undefined ? state.activity[index] : undefined;
      const priorTool = previous?.kind === "tool" ? previous : undefined;
      const late =
        priorTool &&
        (priorTool.status === "completed" || priorTool.status === "failed") &&
        (payload.status === "pending" || payload.status === "running");
      const status = late ? priorTool.status : payload.status;
      const details = late
        ? priorTool.details
        : priorTool?.details || payload.details
          ? { ...priorTool?.details, ...payload.details }
          : undefined;
      const startedAt =
        priorTool?.startedAt ?? (status === "running" ? event.timestamp : undefined);
      const finishedAt =
        priorTool?.finishedAt ??
        (status === "completed" || status === "failed" ? event.timestamp : undefined);
      const item: SnapshotToolActivity = {
        id,
        kind: "tool",
        turnId: payload.turnId,
        text:
          late || payload.title === payload.toolCallId || payload.title === "Tool activity"
            ? previous?.kind === "tool"
              ? previous.text
              : "Tool activity"
            : payload.title,
        status,
        ...(details && { details }),
        ...(startedAt && { startedAt }),
        ...(finishedAt && { finishedAt }),
      };
      if (index === undefined) {
        state.toolIndex.set(id, state.activity.length);
        state.activity.push(item);
      } else {
        state.activity[index] = item;
      }
      if (state.work?.turnId === payload.turnId) {
        if (status === "running") state.work.runningTools.add(id);
        else state.work.runningTools.delete(id);
        const toolBegan =
          status === "running" && previous?.kind === "tool" && previous.status === "pending";
        state.work.streaming = index !== undefined && !toolBegan && state.work.streaming;
      }
      return;
    }
    case "permission.requested": {
      if (
        state.session?.activeTurnId !== event.payload.turnId ||
        state.permissions.some((item) => item.permissionId === event.payload.permissionId)
      ) {
        return;
      }
      if (state.session.status !== "stopping") {
        setMutableStatus(state, "waiting_permission");
      }
      state.permissions.push({ ...event.payload, requestedAt: event.timestamp });
      if (state.work) state.work.streaming = false;
      return;
    }
    case "permission.expired":
    case "permission.resolved": {
      const nextPermissions = state.permissions.filter(
        (item) => item.permissionId !== event.payload.permissionId,
      );
      if (nextPermissions.length === state.permissions.length) return;
      state.permissions = nextPermissions;
      if (nextPermissions.length === 0 && state.session?.status === "waiting_permission") {
        setMutableStatus(state, "running");
      }
      return;
    }
    case "turn.started": {
      if (state.session?.cloud) return;
      if (state.finishedTurns.has(event.payload.turnId)) return;
      if (state.work?.turnId === event.payload.turnId && state.work.startedAt) return;
      setMutableStatus(state, "running", event.payload.turnId);
      state.permissions = [];
      state.work = {
        turnId: event.payload.turnId,
        startedAt: event.timestamp,
        streaming: false,
        runningTools: new Set(),
      };
      state.outcome = undefined;
      state.announcement = "Agent started working.";
      return;
    }
    case "turn.completed":
    case "turn.failed":
    case "session.error": {
      const turnId = "turnId" in event.payload ? event.payload.turnId : state.session?.activeTurnId;
      if (turnId && state.session?.activeTurnId && state.session.activeTurnId !== turnId) return;
      if (turnId && state.finishedTurns.has(turnId)) return;
      if (turnId) state.finishedTurns.add(turnId);
      const text = "message" in event.payload ? event.payload.message : "Turn completed";
      const kind =
        event.eventType === "turn.completed"
          ? "complete"
          : text === "Turn cancelled"
            ? "interrupted"
            : "error";
      const latest = state.activity.at(-1);
      const durationMs =
        state.work?.turnId === turnId
          ? durationBetween(state.work?.startedAt, event.timestamp)
          : undefined;
      setMutableStatus(state, kind === "complete" ? "idle" : "failed", null);
      state.permissions = [];
      state.outcome = kind;
      if (!(kind === "error" && latest?.kind === "error" && latest.text === text)) {
        state.activity.push({
          id: event.eventId,
          kind,
          text,
          timestamp: event.timestamp,
          ...(turnId && { turnId }),
          ...(durationMs !== undefined && { durationMs }),
        });
      }
      state.announcement =
        kind === "complete"
          ? "The agent completed the turn."
          : kind === "interrupted"
            ? "The turn stopped."
            : "The agent reported an error. Review the latest activity.";
      return;
    }
    case "session.status_changed": {
      const status = event.payload.status;
      if (unavailableStates.has(status) || status === "idle" || status === "failed") {
        setMutableStatus(state, status, null);
        state.permissions = [];
      } else {
        setMutableStatus(state, status);
      }
      return;
    }
    default:
      return;
  }
}

export function reduceSessionSnapshot(
  session: SessionSummary,
  events: readonly EventEnvelope[],
  options?: { includeActivityDetails?: boolean },
): SessionSnapshot {
  const includeActivityDetails = options?.includeActivityDetails ?? true;
  const initialSession: SessionSummary = {
    ...session,
    status: events.length > 0 ? "idle" : session.status,
    activeTurnId: null,
  };
  const state: MutableConversation = {
    session: initialSession,
    activity: [],
    toolIndex: new Map(),
    permissions: [],
    auditPermissions: [],
    work: initialSession.activeTurnId
      ? { turnId: initialSession.activeTurnId, streaming: false, runningTools: new Set() }
      : undefined,
    finishedTurns: new Set(),
    outcome: undefined,
    announcement: "",
    cloudHistorySequence: 0,
  };

  for (const rawEvent of events) {
    applyMutableEvent(state, projectEventForSnapshot(rawEvent, includeActivityDetails));
  }

  // Authoritative session summary from host takes precedence for current status/activeTurnId
  // when there are no trailing state events or after replay completes.
  const finalSession: SessionSummary = {
    ...(state.session ?? session),
    status: session.status,
    activeTurnId: session.activeTurnId,
    updatedAt: session.updatedAt,
    ...(session.title && { title: session.title }),
    ...(session.nativeSessionId && { nativeSessionId: session.nativeSessionId }),
    ...(session.nativeOrigin && { nativeOrigin: session.nativeOrigin }),
    ...(session.cloud && { cloud: session.cloud }),
  };

  const highWaterSequence = events.at(-1)?.sequence ?? 0;
  const oldestSequence = events[0]?.sequence ?? 1;

  return {
    session: finalSession,
    highWaterSequence,
    oldestSequence,
    snapshot: {
      session: finalSession,
      activity: state.activity,
      permissions: state.permissions,
      auditPermissions: state.auditPermissions,
      ...(state.work && {
        work: {
          turnId: state.work.turnId,
          ...(state.work.startedAt && { startedAt: state.work.startedAt }),
          streaming: state.work.streaming,
          runningTools: [...state.work.runningTools],
        },
      }),
      finishedTurns: [...state.finishedTurns],
      ...(state.outcome && { outcome: state.outcome }),
      announcement: state.announcement,
      ...(state.lastEventAt && { lastEventAt: state.lastEventAt }),
      ...(state.usage && { usage: state.usage }),
      cloudHistorySequence: state.cloudHistorySequence,
    },
  };
}
