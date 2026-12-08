import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import {
  type NativeSessionSummary,
  nativeTokens,
  type RuntimeCapabilities,
  type SessionControls,
  sessionControlsSchema,
  type ToolDetails,
  type UsageUpdate,
  usageObject,
  usageUpdateSchema,
} from "@remote-agent-console/contracts";
import type {
  RuntimeAdapter,
  RuntimeConnection,
  RuntimeEvent,
  RuntimeSession,
} from "@remote-agent-console/runtime-core";

export interface AcpRuntimeOptions {
  id: string;
  displayName: string;
  command: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  projects: Readonly<Record<string, string>>;
}

const noCapabilities: RuntimeCapabilities = {
  sessions: { create: true, resume: false, list: false },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: false, effort: false },
  modes: false,
  plans: false,
  commands: false,
  images: false,
  files: false,
};

type DeferredPermission = {
  resolve: (response: acp.RequestPermissionResponse) => void;
  options: readonly acp.PermissionOption[];
};

type ToolEvent = Extract<RuntimeEvent, { type: "tool.updated" }>;

const toolStatuses = {
  pending: "pending",
  in_progress: "running",
  completed: "completed",
  failed: "failed",
} as const satisfies Record<acp.ToolCallStatus, ToolEvent["status"]>;

const toolLabels: Partial<Record<acp.ToolKind, string>> = {
  read: "Read files",
  edit: "Edit files",
  delete: "Delete files",
  move: "Move files",
  search: "Search",
  execute: "Run command",
  fetch: "Fetch resource",
};

function sanitizeHumanTitle(raw: string | null | undefined): string | undefined {
  const cleaned = raw
    ?.replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 180);
  if (!cleaned) return undefined;
  if (
    (cleaned.startsWith("{") || cleaned.startsWith("[")) &&
    (/^[[{]\s*"[^"]+"\s*:/.test(cleaned) ||
      (() => {
        try {
          JSON.parse(cleaned);
          return true;
        } catch {
          return false;
        }
      })())
  ) {
    return undefined;
  }
  return cleaned;
}

function describeTool(
  tool: acp.ToolCall | acp.ToolCallUpdate,
  turnId: string,
  previous?: ToolEvent,
): ToolEvent {
  const kind =
    tool.kind && (Object.hasOwn(toolLabels, tool.kind) || tool.kind === "other")
      ? (tool.kind as ToolDetails["kind"])
      : previous?.details?.kind;
  const title = sanitizeHumanTitle(tool.title);
  const name = tool.name?.trim();
  const label =
    title && title !== tool.toolCallId
      ? kind === "execute" && title.length > 72
        ? "Run command"
        : title
      : undefined;
  const details: ToolDetails = {
    ...previous?.details,
    ...(kind && { kind }),
    ...(Array.isArray(tool.locations) && { fileCount: Math.min(tool.locations.length, 10_000) }),
  };
  // Forward structured result counts. Raw tool inputs, file contents and stdout
  // can include credentials and do not belong in activity metadata.
  if (Array.isArray(tool.content)) {
    const count = tool.content.filter((item) => item.type === "diff").length;
    if (count || details.changedFileCount !== undefined)
      details.changedFileCount = Math.min(count, 10_000);
  }
  return {
    type: "tool.updated",
    turnId,
    toolCallId: tool.toolCallId,
    title:
      label ??
      previous?.title ??
      (name && /^[a-z0-9_.-]{1,60}$/i.test(name) ? name.replace(/_/g, " ") : undefined) ??
      (tool.kind && toolLabels[tool.kind]) ??
      "Tool activity",
    status: (tool.status && toolStatuses[tool.status]) || previous?.status || "pending",
    ...(Object.keys(details).length > 0 && { details }),
  };
}

const PROCESS_FAILURE_MESSAGE = "The runtime process failed.";
const INITIALIZATION_FAILURE_MESSAGE = "The runtime could not initialize ACP.";
const PROMPT_FAILURE_MESSAGE = "The runtime could not complete the prompt.";
const SESSION_CREATION_FAILURE_MESSAGE = "The runtime could not create a session.";

export function createAcpRuntimeAdapter(options: AcpRuntimeOptions): RuntimeAdapter {
  const adapter: RuntimeAdapter = {
    id: options.id,
    displayName: options.displayName,
    async listSessions({ projectId }) {
      const connection = await adapter.connect({ projectId });
      try {
        return (await connection.listSessions?.()) ?? [];
      } finally {
        await connection.close();
      }
    },
    async connect({ projectId }): Promise<RuntimeConnection> {
      const cwd =
        (Object.hasOwn(options.projects, projectId) ? options.projects[projectId] : undefined) ??
        "";
      if (!cwd || !isAbsolute(cwd)) throw new Error(`Project is not allowlisted: ${projectId}`);
      const child = spawn(options.command, [...(options.args ?? [])], {
        cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const closed = new Promise<void>((resolve) => child.once("close", resolve));
      const app = acp.client({ name: "remote-agent-console" });
      const listeners = new Set<(event: RuntimeEvent) => void>();
      const permissions = new Map<string, DeferredPermission>();
      const tools = new Map<string, ToolEvent>();
      function rememberTool(tool: ToolEvent) {
        if (tools.size >= 2_048 && !tools.has(tool.toolCallId)) {
          const oldest = tools.keys().next().value;
          if (oldest !== undefined) tools.delete(oldest);
        }
        tools.set(tool.toolCallId, tool);
      }
      const advertised = new Map<string, SessionControls["commands"]>();
      let config: readonly acp.SessionConfigOption[] = [];
      let modes: acp.SessionModeState | null | undefined;
      let modeRevision = 0;
      let configurationUnconfirmed = false;
      let effortResolution: SessionControls["effortResolution"] = "runtime";
      let effortNotice: string | undefined;
      const preferredEfforts = new Map<string, string>();
      function controls(): SessionControls {
        const model = selector(config, "model");
        const effort = selector(config, "effort");
        const mode = selector(config, "mode") ?? legacyModeSelector(modes);
        return {
          ...(model && { model }),
          ...(effort && { effort, effortResolution }),
          ...(effortNotice && { effortNotice }),
          ...((model || effort || configurationUnconfirmed) && {
            modelEffortState: configurationUnconfirmed ? "unconfirmed" : "runtime",
          }),
          ...(mode && {
            mode: {
              ...mode,
              current: configurationUnconfirmed ? "Unconfirmed" : mode.current,
              revision: modeRevision,
            },
          }),
          commands: sessionId ? (advertised.get(sessionId) ?? []) : [],
        };
      }
      let turnId = "turn-1";
      let sessionId: string | undefined;
      let ended = false;
      let promptActive = false;
      let loadingHistory = false;
      const history: RuntimeEvent[] = [];
      const initialUsage = new Map<string, UsageUpdate>();
      const historyLimit = 10_000;
      let historyCursor = 0;
      let historyTurn = "";
      let historySpeaker: "user" | "agent" | undefined;
      function keepHistory(event: RuntimeEvent) {
        history[historyCursor % historyLimit] = event;
        historyCursor += 1;
      }
      const emit = (event: RuntimeEvent) => {
        for (const listener of listeners) listener(event);
      };
      const fail = (message = PROCESS_FAILURE_MESSAGE) => {
        if (ended) return;
        ended = true;
        for (const permission of permissions.values()) {
          permission.resolve({ outcome: { outcome: "cancelled" } });
        }
        permissions.clear();
        child.kill();
        emit({ type: "session.error", message });
      };

      app.onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        if (ended || params.sessionId !== sessionId || !promptActive) {
          return { outcome: { outcome: "cancelled" } };
        }
        const permissionId = `permission-${randomUUID()}`;
        return new Promise<acp.RequestPermissionResponse>((resolve) => {
          permissions.set(permissionId, { resolve, options: params.options });
          const permissionTitle =
            sanitizeHumanTitle(params.toolCall.title) ??
            (params.toolCall.kind && toolLabels[params.toolCall.kind]) ??
            "Allow tool execution";
          emit({
            type: "permission.requested",
            turnId,
            permissionId,
            title:
              permissionTitle === params.toolCall.toolCallId
                ? ((params.toolCall.kind && toolLabels[params.toolCall.kind]) ??
                  "Allow tool execution")
                : permissionTitle,
            options: params.options.map(({ optionId, kind, name }) => ({ optionId, kind, name })),
          });
        });
      });
      app.onNotification(acp.methods.client.session.update, ({ params }) => {
        const update = params.update;
        if (
          update.sessionUpdate === "available_commands_update" &&
          (!sessionId || params.sessionId === sessionId)
        ) {
          const commands = update.availableCommands
            .slice(0, 500)
            .flatMap(({ name, description, input }) => {
              const command = {
                name,
                description: description.slice(0, 400),
                ...(input?.hint ? { hint: input.hint.slice(0, 160) } : {}),
              };
              return sessionControlsSchema.shape.commands.element.safeParse(command).success
                ? [command]
                : [];
            });
          if (advertised.size < 8 || advertised.has(params.sessionId))
            advertised.set(params.sessionId, commands);
          return;
        }
        const usage = usageObject(update);
        if (usage.sessionUpdate === "usage_update") {
          const parsed = usageUpdateSchema.safeParse({
            context: { used: usage.used, size: usage.size ?? undefined, quality: "observed" },
            cost: usage.cost ?? undefined,
          });
          if (!parsed.success) return;
          if (session && params.sessionId === sessionId) {
            emit({ type: "usage.updated", usage: parsed.data });
          } else if (
            !session &&
            (!sessionId || sessionId === params.sessionId) &&
            (initialUsage.size < 8 || initialUsage.has(params.sessionId))
          ) {
            initialUsage.set(params.sessionId, parsed.data);
          }
          return;
        }
        if (params.sessionId !== sessionId) return;
        if (
          !loadingHistory &&
          !usageObject(usage._meta)["opencode/child-session"] &&
          usage.sessionUpdate === "session_info_update" &&
          usageObject(usageObject(usage._meta)["opencode/compaction"]).status === "completed"
        ) {
          emit({ type: "usage.updated", usage: { compacted: true } });
        }
        if (update.sessionUpdate === "current_mode_update" && modes) {
          modes = { ...modes, currentModeId: update.currentModeId };
          modeRevision += 1;
          return;
        }
        if (update.sessionUpdate === "config_option_update") {
          const oldMode = selector(config, "mode")?.current;
          const oldModel = selector(config, "model")?.current;
          const oldEffort = selector(config, "effort")?.current;
          config = update.configOptions;
          if (selector(config, "mode")?.current !== oldMode) modeRevision += 1;
          if (selector(config, "model")?.current !== oldModel)
            emit({ type: "usage.updated", usage: { context: null } });
          if (
            selector(config, "model")?.current !== oldModel ||
            selector(config, "effort")?.current !== oldEffort
          ) {
            effortResolution = "runtime";
            effortNotice = undefined;
          }
          return;
        }
        if (loadingHistory) {
          if (
            (update.sessionUpdate === "user_message_chunk" ||
              update.sessionUpdate === "agent_message_chunk") &&
            update.content.type === "text"
          ) {
            const speaker = update.sessionUpdate === "user_message_chunk" ? "user" : "agent";
            if (!historyTurn || (speaker === "user" && historySpeaker !== speaker)) {
              historyTurn = randomUUID();
            }
            historySpeaker = speaker;
            keepHistory({
              type: speaker === "user" ? "message.user" : "message.delta",
              turnId: historyTurn,
              text: update.content.text,
            });
          } else if (
            historyTurn &&
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
          ) {
            const previous = tools.get(update.toolCallId);
            // A runtime can replay a final tool update after the next user message.
            const sourceTurn =
              update.sessionUpdate === "tool_call"
                ? historyTurn
                : (previous?.turnId ?? historyTurn);
            const tool = describeTool(
              update,
              sourceTurn,
              previous?.turnId === sourceTurn ? previous : undefined,
            );
            if (sourceTurn === historyTurn) historySpeaker = "agent";
            rememberTool(tool);
            keepHistory(tool);
          }
          return;
        }
        if (!promptActive) return;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          emit({ type: "message.delta", turnId, text: update.content.text });
        } else if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          const previous = tools.get(update.toolCallId);
          if (update.sessionUpdate === "tool_call_update" && previous && previous.turnId !== turnId)
            return;
          const tool = describeTool(
            update,
            turnId,
            previous?.turnId === turnId ? previous : undefined,
          );
          rememberTool(tool);
          emit(tool);
        }
      });
      child.stderr.on("data", () => {});
      child.once("error", () => fail());
      child.once("exit", () => {
        if (!ended) fail();
      });
      const connection = app.connect(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
          Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        ),
      );
      let initialized: acp.InitializeResponse;
      try {
        initialized = await withDeadline(
          connection.agent.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: "remote-agent-console", version: "0.1.0" },
          }),
        );
      } catch {
        fail();
        throw new Error(INITIALIZATION_FAILURE_MESSAGE);
      }
      if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
        fail();
        throw new Error(INITIALIZATION_FAILURE_MESSAGE);
      }
      const capabilities = projectCapabilities(initialized.agentCapabilities);
      let session: RuntimeSession | undefined;
      async function listSessions(): Promise<NativeSessionSummary[]> {
        if (!capabilities.sessions.list) return [];
        const sessions: NativeSessionSummary[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 4 && sessions.length < 50; page++) {
          const response: acp.ListSessionsResponse = await withDeadline(
            connection.agent.request(acp.methods.agent.session.list, {
              cwd,
              ...(cursor ? { cursor } : {}),
            }),
          );
          for (const candidate of response.sessions) {
            if (!isAbsolute(candidate.cwd)) continue;
            const actual = await realpath(candidate.cwd).catch(() => undefined);
            const matches =
              process.platform === "win32"
                ? actual?.toLowerCase() === cwd.toLowerCase()
                : actual === cwd;
            if (!matches || candidate.additionalDirectories?.length) continue;
            const updated = candidate.updatedAt ? new Date(candidate.updatedAt) : new Date(0);
            sessions.push({
              id: candidate.sessionId,
              title: (candidate.title?.trim() || "Agent session").slice(0, 200),
              updatedAt: (Number.isNaN(updated.valueOf()) ? new Date(0) : updated).toISOString(),
            });
            if (sessions.length === 50) break;
          }
          if (!response.nextCursor || response.nextCursor === cursor) break;
          cursor = response.nextCursor;
        }
        return sessions;
      }
      async function close() {
        if (ended) {
          await withDeadline(closed, 2_000).catch(() => {});
          return;
        }
        ended = true;
        for (const pending of permissions.values())
          pending.resolve({ outcome: { outcome: "cancelled" } });
        permissions.clear();
        if (promptActive && sessionId) {
          await withDeadline(
            connection.agent.notify(acp.methods.agent.session.cancel, { sessionId }),
            1_000,
          ).catch(() => {});
        }
        child.stdin.end();
        try {
          await withDeadline(closed, 1_000);
        } catch {
          child.kill();
          await withDeadline(closed, 1_000).catch(() => {});
        }
      }

      return {
        capabilities,
        listSessions,
        async createSession(nativeSessionId) {
          if (session) throw new Error("ACP connection already has a session");
          let created: {
            sessionId: string;
            modes?: acp.SessionModeState | null;
            configOptions?: acp.SessionConfigOption[] | null;
          };
          try {
            if (nativeSessionId) {
              if (
                !initialized.agentCapabilities?.loadSession ||
                !(await listSessions()).some(({ id }) => id === nativeSessionId)
              ) {
                throw new Error("Native session is outside the available project sessions");
              }
              sessionId = nativeSessionId;
              loadingHistory = true;
              try {
                const loaded = await withDeadline(
                  connection.agent.request(acp.methods.agent.session.load, {
                    cwd,
                    mcpServers: [],
                    sessionId: nativeSessionId,
                  }),
                );
                created = { ...loaded, sessionId: nativeSessionId };
              } finally {
                loadingHistory = false;
              }
            } else {
              created = await withDeadline(
                connection.agent.request(acp.methods.agent.session.new, {
                  cwd,
                  mcpServers: [],
                }),
              );
            }
          } catch {
            throw new Error(SESSION_CREATION_FAILURE_MESSAGE);
          }
          sessionId = created.sessionId;
          config = created.configOptions ?? config;
          modes = created.modes;
          async function waitForSetting<T>(pending: Promise<T>, accept: (result: T) => boolean) {
            let result: T;
            try {
              result = await withDeadline(
                pending,
                30_000,
                new AcpConfigTimeoutError("Runtime did not confirm its setting"),
              );
            } catch (error) {
              if (error instanceof AcpConfigTimeoutError) {
                configurationUnconfirmed = true;
                void pending.then(accept, () => {
                  if (!ended) configurationUnconfirmed = false;
                });
              }
              throw error;
            }
            if (!accept(result)) throw new Error("The runtime did not select the requested value");
          }

          async function applyConfigOption(kind: "model" | "effort" | "mode", value: string) {
            const before = config;
            const entry = before.find(
              (item) => item.type === "select" && matchesControl(item, kind),
            );
            if (!entry) throw new Error("Setting is unavailable for this session");
            const pending = connection.agent.request(acp.methods.agent.session.setConfigOption, {
              sessionId: created.sessionId,
              configId: entry.id,
              value,
            });
            const accept = (result: Awaited<typeof pending>) => {
              if (ended) return false;
              if (config === before) {
                config = result.configOptions;
                if (selector(config, "model")?.current !== selector(before, "model")?.current) {
                  emit({ type: "usage.updated", usage: { context: null } });
                }
                if (selector(config, "mode")?.current !== selector(before, "mode")?.current)
                  modeRevision += 1;
              }
              configurationUnconfirmed =
                selector(config, "model")?.current !==
                  selector(result.configOptions, "model")?.current ||
                selector(config, "effort")?.current !==
                  selector(result.configOptions, "effort")?.current ||
                (kind === "mode" &&
                  selector(config, "mode")?.current !==
                    selector(result.configOptions, "mode")?.current);
              return !configurationUnconfirmed && selector(config, kind)?.current === value;
            };
            await waitForSetting(pending, accept);
          }

          const initial = initialUsage.get(created.sessionId);
          initialUsage.clear();
          if (initial) keepHistory({ type: "usage.updated", usage: initial });
          const sessionCapabilities = { ...capabilities, modes: Boolean(controls().mode) };
          session = {
            id: created.sessionId,
            capabilities: sessionCapabilities,
            history:
              historyCursor > historyLimit
                ? [
                    ...history.slice(historyCursor % historyLimit),
                    ...history.slice(0, historyCursor % historyLimit),
                  ]
                : history,
            subscribe(listener) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            getControls: controls,
            async setControl(change) {
              if (ended || promptActive) throw new Error("ACP session is busy or disconnected");
              if (configurationUnconfirmed)
                throw new Error("Reconnect the ACP session to confirm settings");
              const { kind, value } = change;
              if (kind === "collaboration")
                throw new Error("This runtime has no Codex collaboration mode");
              const selection = controls()[kind];
              if (kind === "mode" && change.expectedRevision !== modeRevision)
                throw new Error("The native session mode changed");
              if (!selection?.choices.some((choice) => choice.value === value))
                throw new Error("Setting is unavailable for this session");
              if (kind !== "mode") {
                const previousModel = selector(config, "model")?.current;
                if (kind === "model" && previousModel === value) return controls();
                effortNotice = undefined;
                await applyConfigOption(kind, value);
                if (kind === "effort") {
                  const model = selector(config, "model")?.current;
                  if (model !== previousModel) {
                    effortResolution = "runtime";
                    throw new Error("The runtime changed the model while selecting effort");
                  }
                  if (model) preferredEfforts.set(model, value);
                  effortResolution = "explicit";
                  return controls();
                }
                effortResolution = "runtime";
                const remembered = preferredEfforts.get(value);
                if (remembered === undefined) return controls();
                const effort = selector(config, "effort");
                if (effort?.choices.some((choice) => choice.value === remembered)) {
                  try {
                    if (effort.current !== remembered)
                      await applyConfigOption("effort", remembered);
                    effortResolution = "remembered";
                  } catch (error) {
                    effortNotice = "The runtime did not restore the saved reasoning effort.";
                    throw error;
                  }
                } else {
                  effortNotice =
                    "The saved effort is unavailable. The current runtime selection is shown.";
                }
                return controls();
              }
              const entry = config.find(
                (item) => item.type === "select" && matchesControl(item, kind),
              );
              if (entry) {
                await applyConfigOption("mode", value);
                return controls();
              }
              if (modes) {
                const previous = modes;
                await waitForSetting(
                  connection.agent.request(acp.methods.agent.session.setMode, {
                    sessionId: created.sessionId,
                    modeId: value,
                  }),
                  () => {
                    if (ended) return false;
                    if (modes === previous && previous.currentModeId !== value) {
                      modes = { ...previous, currentModeId: value };
                      modeRevision += 1;
                    }
                    configurationUnconfirmed = modes?.currentModeId !== value;
                    return !configurationUnconfirmed;
                  },
                );
              } else {
                throw new Error("Setting is unavailable for this session");
              }
              return controls();
            },
            async prompt(text, attachments) {
              if (ended) throw new Error("ACP process is not available");
              if (promptActive) throw new Error("ACP session is already working");
              if (configurationUnconfirmed)
                throw new Error("Reconnect the ACP session to confirm settings");
              const blocks: acp.ContentBlock[] = [];
              const stagedNotes: string[] = [];
              if (attachments && attachments.length > 0) {
                for (const attachment of attachments) {
                  const { summary, filePath } = attachment;
                  if (
                    summary.mimeType.startsWith("image/") &&
                    initialized.agentCapabilities?.promptCapabilities?.image
                  ) {
                    const buf = await readFile(filePath);
                    blocks.push({
                      type: "image",
                      mimeType: summary.mimeType,
                      data: buf.toString("base64"),
                    });
                  } else if (
                    (summary.mimeType.startsWith("text/") ||
                      summary.mimeType === "application/json") &&
                    summary.sizeBytes <= 512 * 1024 &&
                    initialized.agentCapabilities?.promptCapabilities?.embeddedContext
                  ) {
                    const content = await readFile(filePath, "utf8");
                    blocks.push({
                      type: "resource",
                      resource: {
                        uri: pathToFileURL(filePath).href,
                        mimeType: summary.mimeType,
                        text: content,
                      },
                    });
                  } else {
                    stagedNotes.push(
                      `[Attached file: ${summary.displayName} (${summary.mimeType}, ${summary.sizeBytes} bytes) staged at ${filePath}]`,
                    );
                  }
                }
              }
              const combinedText = [text.trim(), ...stagedNotes].filter(Boolean).join("\n\n");
              if (combinedText) {
                blocks.unshift({ type: "text", text: combinedText });
              }
              if (blocks.length === 0) {
                blocks.push({ type: "text", text: "See attached files." });
              }
              promptActive = true;
              turnId = `turn-${randomUUID()}`;
              const currentTurnId = turnId;
              void connection.agent
                .request(acp.methods.agent.session.prompt, {
                  sessionId: created.sessionId,
                  prompt: blocks,
                })
                .then((result) => {
                  promptActive = false;
                  const tokens = nativeTokens(usageObject(result).usage);
                  if (tokens)
                    emit({
                      type: "usage.updated",
                      usage: { latest: { id: currentTurnId, scope: "turn", tokens } },
                    });
                  if (result.stopReason === "end_turn" || result.stopReason === "max_tokens") {
                    emit({ type: "turn.completed", turnId: currentTurnId });
                  } else if (result.stopReason === "cancelled") {
                    emit({ type: "turn.failed", turnId: currentTurnId, message: "Turn cancelled" });
                  } else {
                    emit({
                      type: "turn.failed",
                      turnId: currentTurnId,
                      message: `Turn stopped: ${result.stopReason}`,
                    });
                  }
                })
                .catch(() => fail(PROMPT_FAILURE_MESSAGE));
            },
            async cancel() {
              if (!sessionId || ended) return;
              for (const pending of permissions.values()) {
                pending.resolve({ outcome: { outcome: "cancelled" } });
              }
              permissions.clear();
              await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
            },
            async resolvePermission(permissionId, optionId) {
              const pending = permissions.get(permissionId);
              if (!pending) throw new Error(`Unknown permission: ${permissionId}`);
              if (!pending.options.some((option) => option.optionId === optionId)) {
                throw new Error(`Unknown permission option: ${optionId}`);
              }
              permissions.delete(permissionId);
              pending.resolve({ outcome: { outcome: "selected", optionId } });
              emit({ type: "permission.resolved", permissionId, optionId });
            },
            close,
          };
          return session;
        },
        close,
      };
    },
  };
  return adapter;
}

function legacyModeSelector(modes: acp.SessionModeState | null | undefined) {
  if (!modes) return undefined;
  const parsed = sessionControlsSchema.shape.model.unwrap().safeParse({
    current: modes.currentModeId,
    choices: modes.availableModes.slice(0, 100).map(({ id, name, description }) => ({
      value: id,
      label: name,
      ...(description && { description: description.slice(0, 400) }),
    })),
  });
  return parsed.success ? parsed.data : undefined;
}

function matchesControl(item: acp.SessionConfigOption, kind: "model" | "effort" | "mode") {
  return item.id === kind || item.category === (kind === "effort" ? "thought_level" : kind);
}

function selector(config: readonly acp.SessionConfigOption[], kind: "model" | "effort" | "mode") {
  const option = config.find((item) => item.type === "select" && matchesControl(item, kind));
  if (option?.type !== "select") return undefined;
  const choices = option.options
    .flatMap((choice) => ("options" in choice ? choice.options : [choice]))
    .slice(0, 1500)
    .map(({ value, name }) => ({ value, label: name }));
  const parsed = sessionControlsSchema.shape.model
    .unwrap()
    .safeParse({ current: option.currentValue, choices });
  return parsed.success ? parsed.data : undefined;
}

class AcpConfigTimeoutError extends Error {}

async function withDeadline<T>(
  pending: Promise<T>,
  timeout = 30_000,
  timeoutError = new Error("Runtime did not respond"),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function projectCapabilities(
  agent: acp.InitializeResponse["agentCapabilities"] = {},
): RuntimeCapabilities {
  return {
    ...noCapabilities,
    sessions: {
      create: true,
      resume: Boolean(agent.sessionCapabilities?.resume ?? agent.loadSession),
      list: Boolean(agent.sessionCapabilities?.list),
    },
    modes: false,
    images: Boolean(agent.promptCapabilities?.image),
  };
}

import { Readable, Writable } from "node:stream";
