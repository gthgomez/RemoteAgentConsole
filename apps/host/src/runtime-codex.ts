import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import {
  type CodexExecutionSettings,
  codexExecutionPresets,
  codexExecutionSettingsSchema,
  defaultCodexExecution,
  type NativeSessionSummary,
  nativeTokens,
  type RuntimeCapabilities,
  type SessionControls,
  sameCodexExecution,
  type ToolDetails,
  usageObject,
  usageUpdateSchema,
} from "@remote-agent-console/contracts";
import type {
  RuntimeAdapter,
  RuntimeEvent,
  RuntimePermissionOption,
  RuntimeSession,
} from "@remote-agent-console/runtime-core";
import { CodexRpc, type RpcFrame } from "./codex-rpc.js";
import { lockedCodexThreads } from "./codex-thread-locks.js";
import { createCodexAccountUsage } from "./codex-usage.js";
import { NativeSessionBusyError } from "./ports.js";
import type { Launch } from "./runtime-launch.js";

export const codexCapabilities: RuntimeCapabilities = {
  sessions: { create: true, list: true, resume: true },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: true, effort: true },
  modes: false,
  plans: false,
  commands: true,
  images: true,
  files: true,
};

type Item = {
  id: string;
  type: string;
  text?: string;
  content?: { type: string; text?: string }[];
  status?: string;
  name?: string;
  command?: string;
  cwd?: string;
  commandActions?: { type: string; path?: string | null }[];
  durationMs?: number | null;
  exitCode?: number | null;
  changes?: { path?: unknown }[];
};
type Turn = { id: string; status: string; items?: Item[] };
type Thread = {
  id: string;
  cwd: string;
  modelProvider?: string;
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
  hidden?: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description?: string }[];
};
type CodexModelCatalog = { models: CodexModel[]; complete: boolean };
const catalogPageSize = 60;
const catalogLimit = 1_500;
const catalogPageLimit = 25;

async function listModels(rpc: CodexRpc): Promise<CodexModelCatalog> {
  const models = new Map<string, CodexModel>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < catalogPageLimit; page += 1) {
    const { data, nextCursor } = await rpc.request<{
      data: CodexModel[];
      nextCursor?: string | null;
    }>("model/list", { includeHidden: false, limit: catalogPageSize, ...(cursor && { cursor }) });
    for (const entry of data) {
      if (
        !entry?.model?.trim() ||
        entry.model.length > 256 ||
        entry.hidden ||
        models.has(entry.model)
      )
        continue;
      if (models.size >= catalogLimit) return { models: [...models.values()], complete: false };
      models.set(entry.model, entry);
    }
    if (nextCursor == null) return { models: [...models.values()], complete: true };
    if (!nextCursor || nextCursor.length > 4_096 || cursors.has(nextCursor)) break;
    cursor = nextCursor;
    cursors.add(cursor);
  }
  return { models: [...models.values()], complete: false };
}

function modelEfforts(model?: CodexModel) {
  const choices = new Map<string, { value: string; label: string; description?: string }>();
  for (const option of model?.supportedReasoningEfforts ?? []) {
    const { reasoningEffort: value, description } = option;
    if (!value?.trim() || value.length > 256 || choices.has(value)) continue;
    if (choices.size >= catalogLimit) break;
    choices.set(value, {
      value,
      label:
        value === "xhigh"
          ? "Extra high"
          : value.replace(/^./, (character) => character.toUpperCase()),
      ...(description?.trim() && { description: description.trim().slice(0, 400) }),
    });
  }
  return [...choices.values()];
}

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
  const accountUsage = createCodexAccountUsage();
  const usageProcesses = new Set<CodexRpc>();
  let closed = false;
  async function connect(projectId: string, usageOnly = false) {
    if (closed) throw new Error("Codex adapter is closed");
    const cwd = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
    if (!cwd || !isAbsolute(cwd)) throw new Error("Project is not allowlisted");
    const rpc = new CodexRpc(launch, cwd, env);
    if (usageOnly) usageProcesses.add(rpc);
    try {
      const initialized = await rpc.initialize();
      return { rpc, cwd, codexHome: initialized?.codexHome };
    } catch (error) {
      usageProcesses.delete(rpc);
      await rpc.close();
      throw error;
    }
  }

  return {
    id: "codex",
    displayName: "Codex",
    readAccountUsage(projectId, refresh) {
      return accountUsage.read(async () => {
        const { rpc } = await connect(projectId, true);
        return {
          request: rpc.request.bind(rpc),
          async close() {
            try {
              await rpc.close();
            } finally {
              usageProcesses.delete(rpc);
            }
          },
        };
      }, refresh);
    },
    async close() {
      closed = true;
      await Promise.all([...usageProcesses].map((rpc) => rpc.close()));
    },
    async listSessions({ projectId }): Promise<NativeSessionSummary[]> {
      const { rpc, cwd, codexHome } = await connect(projectId);
      try {
        const { data } = await rpc.request<{ data: Thread[] }>("thread/list", { cwd, limit: 50 });
        const sessions = await Promise.all(
          data.map(async (thread) => {
            if (!(await matchesProject(thread.cwd, cwd))) return;
            const updated = new Date(thread.updatedAt * 1000);
            if (Number.isNaN(updated.valueOf())) return;
            return {
              id: thread.id,
              title: (thread.name || thread.preview || "Codex thread").slice(0, 200),
              updatedAt: updated.toISOString(),
              ...(thread.status?.type === "active" && {
                unavailableReason: "active_writer" as const,
              }),
            };
          }),
        );
        const matching = sessions.filter((session) => session !== undefined);
        const locked = await lockedCodexThreads(
          codexHome,
          matching.filter((session) => !session.unavailableReason).map(({ id }) => id),
          env,
        );
        return matching.map((session) =>
          locked.has(session.id) ? { ...session, unavailableReason: "active_writer" } : session,
        );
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
            approvalPolicy: requested?.approvalPolicy ?? defaultCodexExecution.approvalPolicy,
            sandbox: requested?.sandbox ?? defaultCodexExecution.sandbox,
            ...(requested && { approvalsReviewer: requested.approvalReviewer }),
          };
          if (!nativeSessionId) {
            const started = await rpc.request<ThreadResult>("thread/start", security);
            return codexSession(
              rpc,
              started,
              confirmedCodexExecution(started, requested),
              accountUsage,
            );
          }
          const { thread: existing } = await rpc.request<{ thread: Thread }>("thread/read", {
            threadId: nativeSessionId,
            includeTurns: false,
          });
          if (!(await matchesProject(existing.cwd, cwd))) {
            throw new Error("Codex thread is not available for this project");
          }
          if (existing.status?.type === "active") throw new NativeSessionBusyError();
          const resumed = await rpc.request<ThreadResult>("thread/resume", {
            ...security,
            threadId: nativeSessionId,
            excludeTurns: false,
          });
          if (!(await matchesProject(resumed.thread.cwd, cwd)))
            throw new Error("Codex thread project changed");
          return codexSession(
            rpc,
            resumed,
            confirmedCodexExecution(resumed, requested),
            accountUsage,
          );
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
        const tool = toolEvent(item, turn.id, false, thread.cwd);
        if (tool) events.push(tool);
      }
    }
  }
  return events;
}

function messageIdentity(id: unknown): { messageId?: string } {
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? { messageId: id } : {};
}

function displayFile(value: unknown, cwd: unknown, commandCwd: unknown) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 1_000 ||
    typeof cwd !== "string" ||
    !isAbsolute(cwd)
  )
    return undefined;
  const target = isAbsolute(value)
    ? value
    : typeof commandCwd === "string" && isAbsolute(commandCwd)
      ? resolve(commandCwd, value)
      : undefined;
  if (!target) return undefined;
  const path = relative(cwd, target);
  if (!path || path.startsWith("..") || isAbsolute(path)) return undefined;
  const name = basename(path);
  // Keep the basename of ordinary project files. Commands, output, and
  // credential-like filenames do not belong in persisted activity metadata.
  return /^[a-z0-9][a-z0-9_.-]{0,70}\.[a-z0-9]{1,8}$/i.test(name) &&
    !/(?:credential|password|secret|token|private|\.pem$|\.key$|\.pfx$|\.env$|^auth\.json$|^id_(?:rsa|ecdsa|ed25519)\b)/i.test(
      name,
    )
    ? name
    : undefined;
}

function displayCommand(value: unknown) {
  if (typeof value !== "string" || value.length > 60) return undefined;
  const command = value.trim();
  return /^(?:(?:npm|pnpm|yarn|bun) (?:test|run (?:build|typecheck|lint|test))|git status(?: --short)?)$/.test(
    command,
  )
    ? command
    : undefined;
}

function describeTool(
  item: Item,
  cwd: string | undefined,
): { title: string; details: ToolDetails } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const actions = item.commandActions;
      const operation = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
      const action = operation?.type;
      const file = action === "read" ? displayFile(operation?.path, cwd, item.cwd) : undefined;
      const command = displayCommand(item.command);
      const title =
        action === "read"
          ? file
            ? `Read ${file}`
            : "Read file"
          : action === "listFiles"
            ? "List files"
            : action === "search"
              ? "Search files"
              : command === "git status" || command === "git status --short"
                ? `Inspect Git working tree · ${command}`
                : command
                  ? `Run ${command}`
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
    case "fileChange": {
      const file =
        Array.isArray(item.changes) && item.changes.length === 1
          ? displayFile(item.changes[0]?.path, cwd, cwd)
          : undefined;
      return {
        title: file ? `Edit ${file}` : "Edit files",
        details: {
          kind: "edit",
          ...(item.status === "completed" &&
            Array.isArray(item.changes) && {
              changedFileCount: Math.min(item.changes.length, 10_000),
            }),
        },
      };
    }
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

function toolEvent(
  item: Item,
  turnId: string,
  started: boolean,
  cwd: string | undefined,
): RuntimeEvent | undefined {
  const display = describeTool(item, cwd);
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

const sandboxModes = {
  readOnly: "read-only",
  workspaceWrite: "workspace-write",
  dangerFullAccess: "danger-full-access",
} as const;
type NativeCodexExecution = Pick<ThreadResult, "approvalPolicy" | "approvalsReviewer" | "sandbox">;

function confirmedCodexExecution(
  result: NativeCodexExecution,
  requested?: CodexExecutionSettings,
): CodexExecutionSettings | undefined {
  const type = result.sandbox?.type;
  const parsed = codexExecutionSettingsSchema.safeParse({
    sandbox:
      type && Object.hasOwn(sandboxModes, type)
        ? sandboxModes[type as keyof typeof sandboxModes]
        : undefined,
    approvalPolicy: result.approvalPolicy,
    approvalReviewer:
      result.approvalsReviewer === "guardian_subagent" ? "auto_review" : result.approvalsReviewer,
  });
  const effective = parsed.success ? parsed.data : undefined;
  if (requested && !sameCodexExecution(effective, requested)) {
    throw new Error("Codex did not confirm the requested execution settings");
  }
  return effective;
}

function codexSession(
  rpc: CodexRpc,
  result: ThreadResult,
  codexExecution: CodexExecutionSettings | undefined,
  accountUsage: ReturnType<typeof createCodexAccountUsage>,
): RuntimeSession {
  const { thread } = result;
  let model = result.model;
  let effort = result.reasoningEffort ?? undefined;
  let nativeModel = model;
  let nativeEffort = result.reasoningEffort;
  let effortResolution: SessionControls["effortResolution"] = effort ? "runtime" : "inherited";
  let effortNotice: string | undefined;
  const preferredEfforts = new Map<string, string>();
  let overrides: { model?: string; effort?: string | null } = {};
  let catalog: Promise<CodexModelCatalog> | undefined;
  let refreshCatalogAt = 0;
  let retryCatalogAt = 0;
  let catalogGeneration = 0;
  let requestedCollaboration: string | undefined;
  let confirmedCollaboration = result.collaborationMode?.mode;
  let collaborationRevision = 0;
  let collaborationCatalog: Promise<{ value: string; label: string }[]> | undefined;
  let executionCatalog: Promise<(typeof codexExecutionPresets)[number][]> | undefined;
  let executionRevision = 0;
  let updatingExecution = false;
  let unconfirmedExecution = false;
  let onExecutionConfirmation: ((current: CodexExecutionSettings) => void) | undefined;
  async function getControls(): Promise<SessionControls> {
    if (!active)
      executionCatalog ??= rpc
        .request("thread/settings/update", { threadId: thread.id })
        .then(async () => {
          const result = await rpc
            .request<{
              requirements?: {
                allowedApprovalPolicies?: unknown[];
                allowedApprovalsReviewers?: unknown[];
                allowedSandboxModes?: unknown[];
              } | null;
            }>("configRequirements/read", {})
            .catch(() => null);
          const allowed = result?.requirements;
          return codexExecutionPresets.filter(
            ({ settings }) =>
              (allowed?.allowedSandboxModes?.includes(settings.sandbox) ?? true) &&
              (allowed?.allowedApprovalPolicies?.includes(settings.approvalPolicy) ?? true) &&
              (allowed?.allowedApprovalsReviewers?.includes(settings.approvalReviewer) ?? true),
          );
        })
        .catch(() => []);
    if (!catalog || Date.now() >= refreshCatalogAt) {
      if (Date.now() < retryCatalogAt)
        throw new Error("Model discovery is temporarily unavailable");
      refreshCatalogAt = Number.POSITIVE_INFINITY;
      const generation = catalogGeneration;
      catalog = listModels(rpc)
        .then((result) => {
          refreshCatalogAt = generation === catalogGeneration ? Date.now() + 300_000 : 0;
          return result;
        })
        .catch((error) => {
          catalog = undefined;
          retryCatalogAt = Date.now() + 15_000;
          throw error;
        });
    }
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
    const [{ models, complete }, collaborationChoices, executionChoices] = await Promise.all([
      catalog,
      collaborationCatalog,
      executionCatalog ?? [],
    ]);
    const confirmedPreset = codexExecutionPresets.find(({ settings }) =>
      sameCodexExecution(codexExecution, settings),
    );
    const currentModel = models.find((choice) => choice.model === model);
    const efforts = modelEfforts(currentModel);
    return {
      modelCatalogComplete: complete,
      ...(model && {
        modelEffortState:
          (overrides.model || overrides.effort !== undefined) &&
          (model !== nativeModel || (effort ?? null) !== (nativeEffort ?? null))
            ? "next-turn"
            : "runtime",
      }),
      ...(efforts.length > 0 && { effortResolution }),
      ...(effortNotice && { effortNotice }),
      ...(model
        ? {
            model: {
              current: model,
              choices: models.map((entry) => ({
                value: entry.model,
                label: entry.displayName?.trim().slice(0, 256) || entry.model,
              })),
            },
          }
        : {}),
      ...(efforts.length > 0 && {
        effort: { current: effort ?? "Inherited", choices: efforts },
      }),
      ...(codexExecution && { codexExecution }),
      ...(executionChoices.length > 0 && {
        mode: {
          current: confirmedPreset?.id ?? (codexExecution ? "Custom" : "Unconfirmed"),
          choices: executionChoices.map(({ id, label, description }) => ({
            value: id,
            label,
            description,
          })),
          revision: executionRevision,
        },
      }),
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
  const settledTurns = new Set(thread.turns?.map((turn) => turn.id));
  let compactedTurn: string | undefined;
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
    if (message.method === "account/updated") accountUsage.invalidate();
    if (message.method === "account/rateLimits/updated") accountUsage.update(rpc, message.params);
    if (update.threadId !== thread.id) return;
    if (message.method === "thread/tokenUsage/updated") {
      const native = usageObject(usageObject(message.params).tokenUsage);
      const last = nativeTokens(native.last);
      const total = nativeTokens(native.total);
      const parsed = usageUpdateSchema.safeParse({
        provider: thread.modelProvider,
        total,
        latest: last && { id: update.turnId, scope: "model-call", tokens: last },
        context:
          (last?.total !== undefined && {
            used: last.total,
            size: native.modelContextWindow ?? undefined,
            quality: "estimated",
          }) ||
          undefined,
      });
      if (parsed.success) emit({ type: "usage.updated", usage: parsed.data });
      return;
    }
    if (message.method === "model/rerouted")
      emit({ type: "usage.updated", usage: { context: null } });
    if (
      message.method === "thread/compacted" ||
      (message.method === "item/completed" && update.item?.type === "contextCompaction")
    ) {
      if (!update.turnId || update.turnId !== compactedTurn) {
        compactedTurn = update.turnId;
        emit({ type: "usage.updated", usage: { compacted: true } });
      }
    }
    if (message.method === "thread/settings/updated") {
      catalogGeneration++;
      if (Number.isFinite(refreshCatalogAt)) refreshCatalogAt = 0;
      const settings = (
        message.params as {
          threadSettings?: {
            approvalPolicy?: unknown;
            approvalsReviewer?: unknown;
            sandboxPolicy?: { type?: string };
            model?: unknown;
            effort?: unknown;
          };
        }
      ).threadSettings;
      if (
        typeof settings?.model === "string" &&
        settings.model.trim() &&
        settings.model.length <= 256
      ) {
        const followingEffort = settings.effort;
        if (nativeModel !== settings.model)
          emit({ type: "usage.updated", usage: { context: null } });
        nativeModel = settings.model;
        nativeEffort =
          followingEffort === null ||
          (typeof followingEffort === "string" &&
            followingEffort.trim() &&
            followingEffort.length <= 256)
            ? followingEffort
            : undefined;
        if (!overrides.model && overrides.effort === undefined) {
          model = nativeModel;
          effort = nativeEffort ?? undefined;
          effortResolution = effort ? "runtime" : "inherited";
        }
      }
      if (!settings?.sandboxPolicy) return;
      const confirmed = confirmedCodexExecution({ ...settings, sandbox: settings.sandboxPolicy });
      if (!sameCodexExecution(confirmed, codexExecution)) {
        codexExecution = confirmed;
        executionRevision += 1;
      }
      if (confirmed) {
        unconfirmedExecution = false;
        onExecutionConfirmation?.(confirmed);
      }
      return;
    }
    if (!active) return;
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
    if (settledTurns.has(turnId)) return;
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
      const tool = toolEvent(update.item, turnId, message.method === "item/started", thread.cwd);
      if (tool) emit(tool);
    }
    if (message.method === "turn/completed") {
      settledTurns.add(turnId);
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

  const openingHistory = history(thread);
  const identity = usageUpdateSchema.safeParse({ provider: thread.modelProvider, context: null });
  if (identity.success) openingHistory.push({ type: "usage.updated", usage: identity.data });
  return {
    id: thread.id,
    capabilities: codexCapabilities,
    history: openingHistory,
    ...(thread.modelProvider === "openai" && {
      readAccountUsage: (refresh: boolean) => accountUsage.read(rpc, refresh),
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getControls,
    async setControl(input) {
      const { kind, value } = input;
      if (active || lost) throw new Error("Codex is busy or disconnected");
      const controls = await getControls();
      if (active || lost) throw new Error("Codex is busy or disconnected");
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
      if (input.kind === "mode") {
        const preset = (await executionCatalog)?.find(({ id }) => id === input.value);
        if (!preset || active || updatingExecution || input.expectedRevision !== executionRevision)
          throw new Error("The execution preset is unavailable or stale");
        const settings = preset.settings;
        if (sameCodexExecution(codexExecution, settings)) return controls;
        const nativeType = Object.entries(sandboxModes).find(
          ([, mode]) => mode === settings.sandbox,
        )?.[0];
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let resolveConfirmation: ((confirmed: boolean) => void) | undefined;
        const confirmation = new Promise<boolean>((resolve) => {
          resolveConfirmation = resolve;
        });
        onExecutionConfirmation = (current) => {
          if (sameCodexExecution(current, settings)) resolveConfirmation?.(true);
        };
        updatingExecution = true;
        try {
          await rpc.request("thread/settings/update", {
            threadId: thread.id,
            ...(codexExecution?.sandbox !== settings.sandbox && {
              sandboxPolicy: { type: nativeType },
            }),
            approvalPolicy: settings.approvalPolicy,
            approvalsReviewer: settings.approvalReviewer,
          });
          deadline = setTimeout(() => resolveConfirmation?.(false), 4_000);
          if (!(await confirmation)) {
            codexExecution = undefined;
            unconfirmedExecution = true;
            executionRevision += 1;
            throw new Error("Codex did not confirm the changed execution preset");
          }
        } finally {
          clearTimeout(deadline);
          onExecutionConfirmation = undefined;
          updatingExecution = false;
        }
        return getControls();
      }
      if (!controls[kind]?.choices.some((choice) => choice.value === value))
        throw new Error("Setting is unavailable for this session");
      if (kind === "model") {
        if (model === value) return controls;
        const next = (await catalog)?.models.find((entry) => entry.model === value);
        const choices = modelEfforts(next);
        const remembered = preferredEfforts.get(value);
        const nativeDefault = next?.defaultReasoningEffort;
        const restore = choices.some((choice) => choice.value === remembered);
        model = value;
        emit({ type: "usage.updated", usage: { context: null } });
        if (restore) {
          effort = remembered;
          effortResolution = "remembered";
          effortNotice = undefined;
        } else if (choices.some((choice) => choice.value === nativeDefault)) {
          effort = nativeDefault;
          effortResolution = "default";
          effortNotice = remembered
            ? "The saved effort is unavailable for this model. Using its advertised default."
            : "Using the advertised default for this model.";
        } else {
          effort = undefined;
          effortResolution = "inherited";
          effortNotice = choices.length
            ? "The model did not advertise a supported default. Select an effort to request it explicitly."
            : undefined;
        }
        overrides =
          model === nativeModel && (effort ?? null) === (nativeEffort ?? null)
            ? {}
            : { model, effort: effort ?? null };
      } else {
        effort = value;
        preferredEfforts.set(model, value);
        effortResolution = "explicit";
        effortNotice = undefined;
        overrides =
          model === nativeModel && (effort ?? null) === (nativeEffort ?? null)
            ? {}
            : { ...overrides, effort };
      }
      return getControls();
    },
    async prompt(text, attachments) {
      if (active || lost || updatingExecution || unconfirmedExecution)
        throw new Error("Codex is busy, disconnected, or awaiting confirmed permissions");
      active = true;
      seenRequests.clear();
      const requestedBehavior = text === "/compact" ? undefined : requestedCollaboration;
      const collaboration =
        requestedBehavior ??
        (text !== "/compact" && model && (overrides.model || overrides.effort)
          ? confirmedCollaboration
          : undefined);
      const localImages: Array<{ type: "localImage"; path: string }> = [];
      const stagedNotes: string[] = [];
      if (attachments && attachments.length > 0 && text !== "/compact") {
        for (const attachment of attachments) {
          if (attachment.summary.mimeType.startsWith("image/")) {
            localImages.push({ type: "localImage", path: attachment.filePath });
          } else {
            stagedNotes.push(
              `[Attached file: ${attachment.summary.displayName} (${attachment.summary.mimeType}, ${attachment.summary.sizeBytes} bytes) staged at ${attachment.filePath}]`,
            );
          }
        }
      }
      const effectiveText = [text.trim(), ...stagedNotes].filter(Boolean).join("\n\n");
      const codexInput: Array<
        | { type: "text"; text: string; text_elements: unknown[] }
        | { type: "localImage"; path: string }
      > = [
        ...(effectiveText || localImages.length === 0
          ? [
              {
                type: "text" as const,
                text: effectiveText || "See attached image.",
                text_elements: [],
              },
            ]
          : []),
        ...localImages,
      ];
      const request =
        text === "/compact"
          ? rpc.request<{ turn?: Turn }>("thread/compact/start", { threadId: thread.id })
          : rpc.request<{ turn: Turn }>("turn/start", {
              threadId: thread.id,
              input: codexInput,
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
          if (starting === request && requestedBehavior) {
            confirmedCollaboration = requestedBehavior;
            requestedCollaboration = undefined;
            collaborationRevision += 1;
          }
        },
        () => {
          if (starting !== request || !active) return;
          const turnId = activeId ?? randomUUID();
          settledTurns.add(turnId);
          active = false;
          activeId = undefined;
          approvals.clear();
          emit({
            type: "turn.failed",
            turnId,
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
