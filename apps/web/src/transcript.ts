import type {
  EventEnvelope,
  SessionSnapshot,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { applyUsage, type SessionUsage, type ToolDetails } from "@remote-agent-console/contracts";

type Permission = Extract<EventEnvelope, { eventType: "permission.requested" }>["payload"];
type ToolPayload = Extract<EventEnvelope, { eventType: "tool.updated" }>["payload"];
export type ToolActivity = {
  id: string;
  kind: "tool";
  turnId: string;
  text: string;
  status: ToolPayload["status"];
  details?: ToolDetails;
  startedAt?: string;
  finishedAt?: string;
};
export type Activity =
  | {
      id: string;
      kind: "message" | "prompt";
      turnId?: string;
      messageId?: string;
      text: string;
      timestamp?: string;
    }
  | ToolActivity
  | {
      id: string;
      kind: "complete" | "error" | "interrupted" | "notice";
      text: string;
      turnId?: string;
      timestamp?: string;
      durationMs?: number;
    };

type ActivePermission = Permission & { requestedAt: string };
export type AuditPermission = {
  kind: "permission.requested" | "permission.resolved" | "permission.expired";
  timestamp: string;
  permissionId: string;
  title?: string;
  optionId?: string;
  turnId?: string;
};

type Work = {
  turnId: string;
  startedAt?: string;
  streaming: boolean;
  runningTools: ReadonlySet<string>;
};

export type Conversation = {
  session?: SessionSummary;
  usage?: SessionUsage;
  activity: Activity[];
  permissions: ActivePermission[];
  auditPermissions: AuditPermission[];
  work: Work | undefined;
  finishedTurns: ReadonlySet<string>;
  outcome: "complete" | "error" | "interrupted" | undefined;
  announcement: string;
  lastEventAt?: string;
};

export const unavailableStates = new Set(["disconnected", "closed", "creating"]);

export function emptyConversation(session?: SessionSummary): Conversation {
  return {
    ...(session && { session }),
    activity: [],
    permissions: [],
    auditPermissions: [],
    work: session?.activeTurnId ? newWork(session.activeTurnId) : undefined,
    finishedTurns: new Set(),
    outcome: undefined,
    announcement: "",
  };
}

export function conversationFromSnapshot(snapshotData: SessionSnapshot): Conversation {
  const snap = snapshotData.snapshot;
  return {
    session: snap.session ?? snapshotData.session,
    ...(snap.usage && { usage: snap.usage }),
    activity: snap.activity as Activity[],
    permissions: snap.permissions as ActivePermission[],
    auditPermissions: snap.auditPermissions as AuditPermission[],
    work: snap.work
      ? {
          turnId: snap.work.turnId,
          ...(snap.work.startedAt && { startedAt: snap.work.startedAt }),
          streaming: snap.work.streaming,
          runningTools: new Set(snap.work.runningTools),
        }
      : undefined,
    finishedTurns: new Set(snap.finishedTurns),
    outcome: snap.outcome,
    announcement: snap.announcement,
    ...(snap.lastEventAt && { lastEventAt: snap.lastEventAt }),
  };
}

export function applyEventsBatch(
  previous: Conversation,
  events: readonly EventEnvelope[],
): Conversation {
  if (events.length === 0) return previous;
  const [first] = events;
  if (events.length === 1 && first) return applyEvent(previous, first);
  let current = previous;
  for (const event of events) {
    current = applyEvent(current, event);
  }
  return current;
}

function newWork(turnId: string, startedAt?: string): Work {
  return { turnId, ...(startedAt && { startedAt }), streaming: false, runningTools: new Set() };
}

export function changeStatus(
  state: Conversation,
  status: SessionSummary["status"],
  turnId = state.session?.activeTurnId ?? null,
): Conversation {
  if (!state.session) return state;
  const work = turnId ? (state.work?.turnId === turnId ? state.work : newWork(turnId)) : undefined;
  return { ...state, session: { ...state.session, status, activeTurnId: turnId }, work };
}

function addText(
  state: Conversation,
  event: Extract<EventEnvelope, { eventType: "message.user" | "message.delta" }>,
): Conversation {
  const { turnId, text, messageId } = event.payload;
  const attachments = event.eventType === "message.user" ? event.payload.attachments : undefined;
  if (!text && (!attachments || attachments.length === 0)) return state;
  const kind = event.eventType === "message.user" ? "prompt" : "message";
  const last = state.activity.at(-1);
  const item: Activity = {
    kind,
    id: event.eventId,
    turnId,
    text: text || attachments?.map((a) => a.displayName).join(", ") || "",
    timestamp: event.timestamp,
    ...(messageId && { messageId }),
  };
  // Only adjacent chunks of the same message can share a row. A tool starts
  // its own row, even when the assistant continues speaking in the same turn.
  const activity =
    !attachments?.length &&
    last?.kind === kind &&
    last.turnId === turnId &&
    last.messageId === messageId
      ? [...state.activity.slice(0, -1), { ...last, text: last.text + text }]
      : [...state.activity, item];
  const work =
    kind === "message" && state.work?.turnId === turnId
      ? { ...state.work, streaming: true }
      : state.work;
  return { ...state, activity, work };
}

function updateTool(state: Conversation, payload: ToolPayload, timestamp: string) {
  const id = JSON.stringify([payload.turnId, payload.toolCallId]);
  const index = state.activity.findIndex((item) => item.kind === "tool" && item.id === id);
  const previous = state.activity[index];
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
  const startedAt = priorTool?.startedAt ?? (status === "running" ? timestamp : undefined);
  const finishedAt =
    priorTool?.finishedAt ??
    (status === "completed" || status === "failed" ? timestamp : undefined);
  const item: ToolActivity = {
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

  // Keep a tool at its first observed position. Later updates fill in its result.
  const activity = state.activity.slice();
  if (index === -1) activity.push(item);
  else activity[index] = item;

  if (state.work?.turnId !== payload.turnId) return { ...state, activity };
  const runningTools = new Set(state.work.runningTools);
  if (status === "running") runningTools.add(id);
  else runningTools.delete(id);
  const toolBegan =
    status === "running" && previous?.kind === "tool" && previous.status === "pending";
  const streaming = index !== -1 && !toolBegan && state.work.streaming;
  return { ...state, activity, work: { ...state.work, runningTools, streaming } };
}

export function settlePermission(state: Conversation, permissionId: string): Conversation {
  const permissions = state.permissions.filter((item) => item.permissionId !== permissionId);
  if (permissions.length === state.permissions.length) return state;
  const next =
    permissions.length || state.session?.status !== "waiting_permission"
      ? state
      : changeStatus(state, "running");
  return { ...next, permissions };
}

export function durationBetween(start: string | undefined, end: string | undefined) {
  if (!start || !end) return undefined;
  const duration = Date.parse(end) - Date.parse(start);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

export function applyEvent(previous: Conversation, event: EventEnvelope): Conversation {
  const state = { ...previous, lastEventAt: event.timestamp };
  if (
    event.eventType === "permission.requested" ||
    event.eventType === "permission.expired" ||
    event.eventType === "permission.resolved"
  ) {
    const { permissionId } = event.payload;
    state.auditPermissions = [
      ...state.auditPermissions.slice(-511),
      {
        kind: event.eventType,
        timestamp: event.timestamp,
        permissionId,
        ...(event.eventType === "permission.requested" && {
          title: event.payload.title,
          turnId: event.payload.turnId,
        }),
        ...(event.eventType === "permission.resolved" && { optionId: event.payload.optionId }),
      },
    ];
  }
  switch (event.eventType) {
    case "usage.updated":
      return { ...previous, usage: applyUsage(previous.usage, event.payload, event.timestamp) };
    case "cloud.updated": {
      if (!state.session?.cloud) return state;
      const { cloud, status, activeTurnId, nativeSessionId, settledTurn } = event.payload;
      return {
        ...state,
        activity:
          settledTurn?.status === "unconfirmed" && cloud.issue
            ? [...state.activity, { kind: "notice", id: event.eventId, text: cloud.issue }]
            : state.activity,
        session: {
          ...state.session,
          cloud,
          status,
          activeTurnId,
          updatedAt: event.timestamp,
          ...(nativeSessionId && { nativeSessionId }),
        },
      };
    }
    case "message.user":
    case "message.delta":
      return addText(state, event);
    case "tool.updated":
      return updateTool(state, event.payload, event.timestamp);
    case "permission.requested": {
      if (
        state.session?.activeTurnId !== event.payload.turnId ||
        state.permissions.some((item) => item.permissionId === event.payload.permissionId)
      )
        return state;
      const next =
        state.session.status === "stopping" ? state : changeStatus(state, "waiting_permission");
      return {
        ...next,
        permissions: [...state.permissions, { ...event.payload, requestedAt: event.timestamp }],
        work: next.work && { ...next.work, streaming: false },
      };
    }
    case "permission.expired":
    case "permission.resolved":
      return settlePermission(state, event.payload.permissionId);
    case "turn.started":
      if (state.session?.cloud) return state;
      if (state.finishedTurns.has(event.payload.turnId)) return state;
      if (state.work?.turnId === event.payload.turnId && state.work.startedAt) return state;
      return {
        ...changeStatus(state, "running", event.payload.turnId),
        permissions: [],
        work: newWork(event.payload.turnId, event.timestamp),
        outcome: undefined,
        announcement: "Agent started working.",
      };
    case "turn.completed":
    case "turn.failed":
    case "session.error": {
      const turnId = "turnId" in event.payload ? event.payload.turnId : state.session?.activeTurnId;
      if (turnId && state.session?.activeTurnId && state.session.activeTurnId !== turnId)
        return state;
      if (turnId && state.finishedTurns.has(turnId)) return state;
      const finishedTurns = turnId ? new Set(state.finishedTurns).add(turnId) : state.finishedTurns;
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
      return {
        ...changeStatus(state, kind === "complete" ? "idle" : "failed", null),
        permissions: [],
        finishedTurns,
        outcome: kind,
        activity:
          kind === "error" && latest?.kind === "error" && latest.text === text
            ? state.activity
            : [
                ...state.activity,
                {
                  id: event.eventId,
                  kind,
                  text,
                  timestamp: event.timestamp,
                  ...(turnId && { turnId }),
                  ...(durationMs !== undefined && { durationMs }),
                },
              ],
        announcement:
          kind === "complete"
            ? "The agent completed the turn."
            : kind === "interrupted"
              ? "The turn stopped."
              : "The agent reported an error. Review the latest activity.",
      };
    }
    case "session.status_changed": {
      const status = event.payload.status;
      return unavailableStates.has(status) || status === "idle" || status === "failed"
        ? { ...changeStatus(state, status, null), permissions: [] }
        : changeStatus(state, status);
    }
    default:
      return state;
  }
}
