import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  type CodexExecutionSettings,
  codexExecutionSettingsSchema,
  type NativeSessionSummary,
  type RuntimeCapabilities,
  type SessionControls,
  type ToolDetails,
} from "@remote-agent-console/contracts";
import type {
  RuntimeAdapter,
  RuntimeEvent,
  RuntimePermissionOption,
  RuntimeSession,
} from "@remote-agent-console/runtime-core";
import { CodexRpc, type RpcFrame } from "./codex-rpc.js";
import type { Launch } from "./runtime-launch.js";

export const codexCapabilities: RuntimeCapabilities = {
  sessions: { create: true, list: true, resume: true },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: true, effort: true },
  modes: false,
  plans: false,
  commands: true,
  images: false,
  files: false,
};

type Item = {
  id: string;
  type: string;
  text?: string;
  content?: { type: string; text?: string }[];
  status?: string;
  name?: string;
  commandActions?: { type: string }[];
  durationMs?: number | null;
  exitCode?: number | null;
  changes?: unknown[];
};
type Turn = { id: string; status: string; items?: Item[] };
type Thread = {
  id: string;
  cwd: string;
  name?: string;
  preview?: string;
  updatedAt: number;
  status?: { type: string };
  turns?: Turn[];
};
type ThreadResult = {
  thread: Thread;
  model: string;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: { type?: string };
  collaborationMode?: { mode?: string } | null;
};
type CodexModel = {
  model: string;
  displayName: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
};
const compact = { name: "compact", description: "Summarize earlier conversation context" };

type Approval = { requestId: string | number; options: readonly RuntimePermissionOption[] };
type Update = {
  threadId?: string;
  turnId?: string;
  turn?: Turn;
  item?: Item;
  itemId?: string;
  delta?: string;
  availableDecisions?: unknown[];
  command?: unknown;
  requestId?: string | number;
};

const localPermissions = [
  { optionId: "accept", name: "Allow once", kind: "allow_once" },
  { optionId: "decline", name: "Deny", kind: "reject_once" },
  { optionId: "cancel", name: "Cancel turn", kind: "reject_once" },
] as const;

export function createCodexAdapter(
  launch: Launch,
  env: NodeJS.ProcessEnv,
  projects: Readonly<Record<string, string>>,
): RuntimeAdapter {
  async function connect(projectId: string) {
    const cwd = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
    if (!cwd || !isAbsolute(cwd)) throw new Error("Project is not allowlisted");
    const rpc = new CodexRpc(launch, cwd, env);
    try {
      await rpc.initialize();
      return { rpc, cwd };
    } catch (error) {
      await rpc.close();
      throw error;
    }
  }

  return {
    id: "codex",
    displayName: "Codex",
    async listSessions({ projectId }): Promise<NativeSessionSummary[]> {
      const { rpc, cwd } = await connect(projectId);
      try {
        const { data } = await rpc.request<{ data: Thread[] }>("thread/list", { cwd, limit: 50 });
        const sessions = await Promise.all(
          data.map(async (thread) => {
            if (thread.status?.type === "active" || !(await matchesProject(thread.cwd, cwd)))
              return;
            const updated = new Date(thread.updatedAt * 1000);
            if (Number.isNaN(updated.valueOf())) return;
            return {
              id: thread.id,
              title: (thread.name || thread.preview || "Codex thread").slice(0, 200),
              updatedAt: updated.toISOString(),
            };
          }),
        );
        return sessions.filter((session) => session !== undefined);
      } finally {
        await rpc.close();
      }
    },
    async connect({ projectId }) {
      const { rpc, cwd } = await connect(projectId);
      let created = false;
      return {
        capabilities: codexCapabilities,
        async createSession(nativeSessionId, requested) {
          if (created) throw new Error("Codex connection already has a thread");
          created = true;
          const security = {
            cwd,
            approvalPolicy: requested?.approvalPolicy ?? "on-request",
            sandbox: requested?.sandbox ?? "workspace-write",
            ...(requested && { approvalsReviewer: requested.approvalReviewer }),
          };
          if (!nativeSessionId) {
            const started = await rpc.request<ThreadResult>("thread/start", security);
            return codexSession(rpc, started, confirmedCodexExecution(started, requested));
          }
          const { thread: existing } = await rpc.request<{ thread: Thread }>("thread/read", {
            threadId: nativeSessionId,
            includeTurns: false,
          });
          if (existing.status?.type === "active" || !(await matchesProject(existing.cwd, cwd))) {
            throw new Error("Codex thread is not available for this project");
          }
          const resumed = await rpc.request<ThreadResult>("thread/resume", {
            ...security,
            threadId: nativeSessionId,
            excludeTurns: false,
          });
          if (!(await matchesProject(resumed.thread.cwd, cwd)))
            throw new Error("Codex thread project changed");
          return codexSession(rpc, resumed, confirmedCodexExecution(resumed, requested));
        },
        close: () => rpc.close(),
      };
    },
  };
}

async function matchesProject(candidate: string, project: string) {
  if (typeof candidate !== "string" || !isAbsolute(candidate)) return false;
  const canonical = await realpath(candidate).catch(() => undefined);
  return process.platform === "win32"
    ? canonical?.toLowerCase() === project.toLowerCase()
    : canonical === project;
}

function history(thread: Thread): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const turn of thread.turns ?? []) {
    for (const item of turn.items ?? []) {
      if (item.type === "userMessage") {
        const text = item.content
          ?.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
          .join("\n");
        if (text) events.push({ type: "message.user", turnId: turn.id, text });
      } else if (item.type === "agentMessage" && item.text) {
        events.push({
          type: "message.delta",
          turnId: turn.id,
          text: item.text,
          ...messageIdentity(item.id),
        });
      } else {
        const tool = toolEvent(item, turn.id, false);
        if (tool) events.push(tool);
      }
    }
  }
  return events;
}

function messageIdentity(id: unknown): { messageId?: string } {
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? { messageId: id } : {};
}

function describeTool(item: Item): { title: string; details: ToolDetails } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const actions = item.commandActions;
      const action = Array.isArray(actions) && actions.length === 1 ? actions[0]?.type : undefined;
      const title =
        action === "read"
          ? "Read file"
          : action === "listFiles"
            ? "List files"
            : action === "search"
              ? "Search files"
              : "Run command";
      return {
        title,
        details: {
          kind:
            action === "read" || action === "listFiles"
              ? "read"
              : action === "search"
                ? "search"
                : "execute",
          ...(typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)
            ? { exitCode: item.exitCode }
            : {}),
          ...(typeof item.durationMs === "number" &&
          Number.isSafeInteger(item.durationMs) &&
          item.durationMs >= 0
            ? { durationMs: item.durationMs }
            : {}),
        },
      };
    }
    case "fileChange":
      return {
        title: "Edit files",
        details: {
          kind: "edit",
          ...(item.status === "completed" &&
            Array.isArray(item.changes) && {
              changedFileCount: Math.min(item.changes.length, 10_000),
            }),
        },
      };
    case "mcpToolCall":
      return { title: "MCP tool", details: { kind: "other" } };
    case "dynamicToolCall":
      return { title: "Agent tool", details: { kind: "other" } };
    case "webSearch":
      return { title: "Search the web", details: { kind: "search" } };
    default:
      return undefined;
  }
}

function toolEvent(item: Item, turnId: string, started: boolean): RuntimeEvent | undefined {
  const display = describeTool(item);
  if (!display) return;
  const failed = item.status === "failed" || item.status === "declined" || display.details.exitCode;
  return {
    type: "tool.updated",
    turnId,
    toolCallId: item.id,
    ...display,
    status: started || item.status === "inProgress" ? "running" : failed ? "failed" : "completed",
  };
}

function confirmedCodexExecution(
  result: ThreadResult,
  requested?: CodexExecutionSettings,
): CodexExecutionSettings | undefined {
  const sandbox = {
    readOnly: "read-only",
    workspaceWrite: "workspace-write",
    dangerFullAccess: "danger-full-access",
  } as const;
  const type = result.sandbox?.type;
  const parsed = codexExecutionSettingsSchema.safeParse({
    sandbox:
      type && Object.hasOwn(sandbox, type) ? sandbox[type as keyof typeof sandbox] : undefined,
    approvalPolicy: result.approvalPolicy,
    approvalReviewer:
      result.approvalsReviewer === "guardian_subagent" ? "auto_review" : result.approvalsReviewer,
  });
  const effective = parsed.success ? parsed.data : undefined;
  if (
    requested &&
    (!effective ||
      effective.sandbox !== requested.sandbox ||
      effective.approvalPolicy !== requested.approvalPolicy ||
      effective.approvalReviewer !== requested.approvalReviewer)
  ) {
    throw new Error("Codex did not confirm the requested execution settings");
  }
  return effective;
}

function codexSession(
  rpc: CodexRpc,
  result: ThreadResult,
  codexExecution: CodexExecutionSettings | undefined,
): RuntimeSession {
  const { thread } = result;
  let model = result.model;
  let effort = result.reasoningEffort ?? undefined;
  let overrides: { model?: string; effort?: string } = {};
  let catalog: Promise<CodexModel[]> | undefined;
  let requestedCollaboration: string | undefined;
  let confirmedCollaboration = result.collaborationMode?.mode;
  let collaborationRevision = 0;
  let collaborationCatalog: Promise<{ value: string; label: string }[]> | undefined;
  async function getControls(): Promise<SessionControls> {
    catalog ??= rpc
      .request<{ data: CodexModel[] }>("model/list", { includeHidden: false, limit: 60 })
      .then(
        ({ data }) => data,
        (error) => {
          catalog = undefined;
          throw error;
        },
      );
    collaborationCatalog ??= rpc
      .request<{ data: { mode?: string | null; name: string }[] }>("collaborationMode/list", {})
      .then(({ data }) =>
        data.flatMap(({ mode, name }) =>
          (mode === "plan" || mode === "default") && typeof name === "string" && name.trim()
            ? [{ value: mode, label: name.trim().slice(0, 120) }]
            : [],
        ),
      )
      .catch(() => []);
    const [models, collaborationChoices] = await Promise.all([catalog, collaborationCatalog]);
    const currentModel = models.find((choice) => choice.model === model);
    const efforts =
      currentModel?.supportedReasoningEfforts?.map(({ reasoningEffort }) => ({
        value: reasoningEffort,
        label: reasoningEffort.replace(/^./, (character) => character.toUpperCase()),
      })) ?? [];
    return {
      ...(model
        ? {
            model: {
              current: model,
              choices: models.map((m) => ({ value: m.model, label: m.displayName })),
            },
          }
        : {}),
      ...(efforts.length && (effort ?? currentModel?.defaultReasoningEffort)
        ? {
            effort: {
              current: effort ?? currentModel?.defaultReasoningEffort ?? "",
              choices: efforts,
            },
          }
        : {}),
      ...(codexExecution && { codexExecution }),
      ...(collaborationChoices.length > 0 && {
        collaboration: {
          choices: collaborationChoices,
          revision: collaborationRevision,
          ...(requestedCollaboration && { requested: requestedCollaboration }),
          ...(confirmedCollaboration && { confirmed: confirmedCollaboration }),
        },
      }),
      commands: [compact],
    };
  }
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const approvals = new Map<string, Approval>();
  const seenRequests = new Set<string | number>();
  let active = false;
  let activeId: string | undefined;
  let starting: Promise<unknown> | undefined;
  let lost = false;
  const emit = (event: RuntimeEvent) => {
    for (const listener of listeners) listener(event);
  };
  rpc.onFailure = () => {
    lost = true;
    active = false;
    approvals.clear();
    emit({
      type: "session.error",
      message: "Codex disconnected. Reopen the native thread to continue.",
    });
  };
  async function handleRequest(message: RpcFrame, update: Update) {
    const requestId = message.id;
    if (requestId === undefined) return;
    const command = message.method === "item/commandExecution/requestApproval";
    const file = message.method === "item/fileChange/requestApproval";
    if (
      (!command && !file) ||
      !active ||
      update.threadId !== thread.id ||
      !update.turnId ||
      activeId !== update.turnId
    ) {
      await rpc.reject(requestId);
      return;
    }
    // Give the owner an exact command before offering a one-time grant. Omit
    // commands with likely credential material or terminal control characters.
    const detail =
      typeof update.command === "string" &&
      update.command.length <= 400 &&
      !/\p{Cc}|(?:token|secret|password|api[_-]?key|authorization)|[a-z0-9_-]{48,}/iu.test(
        update.command,
      )
        ? update.command.trim()
        : "";
    if (seenRequests.has(requestId)) return;
    if (seenRequests.size >= 256) {
      await rpc.reject(requestId);
      return;
    }
    seenRequests.add(requestId);
    const options = localPermissions.filter(
      ({ optionId }) =>
        (optionId !== "accept" || (command && detail)) &&
        (!update.availableDecisions || update.availableDecisions.includes(optionId)),
    );
    if (options.length === 0 || approvals.size >= 16) {
      await rpc.reject(requestId);
      return;
    }
    const permissionId = randomUUID();
    approvals.set(permissionId, { requestId, options });
    emit({
      type: "permission.requested",
      turnId: update.turnId,
      permissionId,
      options,
      title: detail
        ? `Allow Codex to run ${detail} outside its sandbox?`
        : "Codex requested access outside its sandbox without a displayable command",
    });
  }
  rpc.onEvent = (message) => {
    const update = (message.params ?? {}) as Update;
    if (message.id !== undefined) {
      void handleRequest(message, update).catch(() => rpc.onFailure());
      return;
    }
    if (!active || update.threadId !== thread.id) return;
    if (message.method === "serverRequest/resolved") {
      for (const [permissionId, approved] of approvals) {
        if (approved.requestId !== update.requestId) continue;
        approvals.delete(permissionId);
        emit({ type: "permission.expired", permissionId });
        break;
      }
      return;
    }
    const turnId = update.turnId ?? update.turn?.id;
    if (!turnId || (activeId ? activeId !== turnId : message.method !== "turn/started")) return;
    activeId = turnId;
    if (message.method === "item/agentMessage/delta" && typeof update.delta === "string") {
      emit({
        type: "message.delta",
        turnId,
        text: update.delta,
        ...messageIdentity(update.itemId),
      });
    }
    if ((message.method === "item/started" || message.method === "item/completed") && update.item) {
      const tool = toolEvent(update.item, turnId, message.method === "item/started");
      if (tool) emit(tool);
    }
    if (message.method === "turn/completed") {
      active = false;
      activeId = undefined;
      approvals.clear();
      if (update.turn?.status === "completed") emit({ type: "turn.completed", turnId });
      else
        emit({
          type: "turn.failed",
          turnId,
          message:
            update.turn?.status === "interrupted"
              ? "Turn cancelled"
              : "Codex could not complete the turn. Check its local authentication and try again.",
        });
    }
  };

  return {
    id: thread.id,
    capabilities: codexCapabilities,
    history: history(thread),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getControls,
    async setControl(input) {
      const { kind, value } = input;
      if (active || lost) throw new Error("Codex is busy or disconnected");
      const controls = await getControls();
      if (input.kind === "collaboration") {
        if (
          input.expectedRevision !== collaborationRevision ||
          !controls.collaboration?.choices.some((choice) => choice.value === value)
        ) {
          throw new Error("The collaboration selection is unavailable or stale");
        }
        requestedCollaboration = value;
        collaborationRevision += 1;
        return getControls();
      }
      if (kind === "mode") throw new Error("This runtime does not expose an ACP mode");
      if (!controls[kind]?.choices.some((choice) => choice.value === value))
        throw new Error("Setting is unavailable for this session");
      if (kind === "model") {
        if (model === value) return controls;
        model = value;
        const next = (await catalog)?.find((entry) => entry.model === value);
        effort = next?.defaultReasoningEffort;
        overrides = { model, ...(effort ? { effort } : {}) };
      } else {
        effort = value;
        overrides = { ...overrides, effort };
      }
      return getControls();
    },
    async prompt(text) {
      if (active || lost) throw new Error("Codex is busy or disconnected");
      active = true;
      seenRequests.clear();
      const collaboration = text === "/compact" ? undefined : requestedCollaboration;
      const request =
        text === "/compact"
          ? rpc.request<{ turn?: Turn }>("thread/compact/start", { threadId: thread.id })
          : rpc.request<{ turn: Turn }>("turn/start", {
              threadId: thread.id,
              input: [{ type: "text", text, text_elements: [] }],
              ...overrides,
              ...(collaboration && {
                collaborationMode: {
                  mode: collaboration,
                  settings: {
                    model,
                    reasoning_effort: effort ?? null,
                    developer_instructions: null,
                  },
                },
              }),
            });
      starting = request;
      void request.then(
        ({ turn }) => {
          if (starting === request && active && turn) activeId ??= turn.id;
          if (starting === request && collaboration) {
            confirmedCollaboration = collaboration;
            requestedCollaboration = undefined;
            collaborationRevision += 1;
          }
        },
        () => {
          if (starting !== request || !active) return;
          active = false;
          activeId = undefined;
          approvals.clear();
          emit({
            type: "turn.failed",
            turnId: "codex-turn",
            message: "Codex could not start this turn. Check its local authentication.",
          });
        },
      );
    },
    async cancel() {
      await starting?.catch(() => {});
      if (!active) return;
      if (!activeId) throw new Error("The Codex turn has not started yet. Retry after it starts.");
      try {
        await rpc.request("turn/interrupt", { threadId: thread.id, turnId: activeId });
      } catch (error) {
        if (active) throw error;
      }
    },
    async resolvePermission(permissionId, optionId) {
      const approval = approvals.get(permissionId);
      if (!approval?.options.some((option) => option.optionId === optionId)) {
        throw new Error("Codex approval is no longer available");
      }
      approvals.delete(permissionId);
      await rpc.reply(approval.requestId, { decision: optionId });
      emit({ type: "permission.resolved", permissionId, optionId });
    },
    close: () => rpc.close(),
  };
}
