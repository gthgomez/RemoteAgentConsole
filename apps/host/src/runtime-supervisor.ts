import { realpath } from "node:fs/promises";
import { freemem } from "node:os";
import { isAbsolute } from "node:path";
import { type AcpRuntimeOptions, createAcpRuntimeAdapter } from "@remote-agent-console/acp-client";
import type {
  NativeSessionSummary,
  RuntimeCapabilities,
  RuntimeSummary,
} from "@remote-agent-console/contracts";
import type { RuntimeAdapter } from "@remote-agent-console/runtime-core";
import { createAccountCatalog } from "./account-catalog.js";
import { createAntigravityUsageReader, supportsAntigravityUsage } from "./antigravity-usage.js";
import { createFakeRuntimeSupervisor } from "./fake-runtime.js";
import { withoutFieldworkEnvironment } from "./fieldwork-environment.js";
import type { HostProject } from "./index.js";
import { createOpenCodeActivityReader, supportsOpenCodeStats } from "./opencode-usage.js";
import type { RuntimeSessionPort, RuntimeSupervisorPort } from "./ports.js";
import { runtimeCapacity } from "./runtime-capacity.js";
import { codexCapabilities, createCodexAdapter } from "./runtime-codex.js";
import { queryRuntime, resolveRuntimeLaunch } from "./runtime-launch.js";
import { createRuntimeSessionPort } from "./runtime-session-port.js";
import { readRuntimeAppearance } from "./runtime-theme.js";

export type HostAcpAdapterFactory = (options: AcpRuntimeOptions) => RuntimeAdapter;

export interface RuntimeSupervisorOptions {
  projects: readonly HostProject[];
  env?: NodeJS.ProcessEnv;
  commandCodeExecutable?: string;
  openCodeExecutable?: string;
  antigravityExecutable?: string;
  adapterFactory?: HostAcpAdapterFactory;
  fakeSupervisor?: RuntimeSupervisorPort;
  includeFake?: boolean;
  freeMemory?: () => number;
  verifyProjectIdentity?: boolean;
}

export class RuntimeCapacityError extends Error {
  constructor(
    readonly occupancy?: {
      connected: number;
      running: number;
      starting: number;
      limit: number;
      ceiling: number;
      reason: string;
    },
  ) {
    super("Runtime capacity reached");
  }
}

const acpCapabilities: RuntimeCapabilities = {
  sessions: { create: true, resume: true, list: true },
  interaction: { cancel: true, permissions: true, questions: false },
  models: { selectable: true, effort: true },
  modes: false,
  plans: false,
  commands: true,
  images: false,
  files: false,
};

export function commandCodeVersion(output: string) {
  return /^(?:command[ -]?code(?: version)?[ \t]+)?(v?\d{1,6}\.\d{1,6}\.\d{1,6})[ \t]*\r?$/im.exec(
    output,
  )?.[1];
}

function authentication(id: string, status: string | undefined) {
  if (!status) return "unknown";
  if (/not (?:currently )?(?:logged in|authenticated|signed in)|login required/i.test(status))
    return "required";
  if ((id === "codex" ? /logged in/i : /logged in|authenticated|signed in/i).test(status))
    return "authenticated";
  return "unknown";
}

export function createRuntimeSupervisor(options: RuntimeSupervisorOptions): RuntimeSupervisorPort {
  const env = options.env ?? process.env;
  const childEnv = withoutFieldworkEnvironment(env);
  // The install root locates the supervised request command. It grants no host launch rights.
  if (env.RAC_FIELDWORK_INSTALL_ROOT)
    childEnv.RAC_FIELDWORK_INSTALL_ROOT = env.RAC_FIELDWORK_INSTALL_ROOT;
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const projectPaths = Object.fromEntries(options.projects.map(({ id, path }) => [id, path]));
  const adapterFactory = options.adapterFactory ?? createAcpRuntimeAdapter;
  const fakeSupervisor =
    options.includeFake === false
      ? undefined
      : (options.fakeSupervisor ?? createFakeRuntimeSupervisor({ projects: options.projects }));
  const sessions = new Map<RuntimeSessionPort & { close(): Promise<void> }, () => boolean>();
  const activeNative = new Map<string, Set<string>>();
  const nativeLists = new Map<string, Promise<NativeSessionSummary[]>>();
  let pendingStarts = 0;
  const capacity = runtimeCapacity(env);
  function snapshot() {
    let running = 0;
    for (const active of sessions.values()) if (active()) running++;
    const state = capacity.current(running + pendingStarts, pendingStarts);
    // Idle children still cost memory. Only new connections need this headroom.
    if (running + pendingStarts < state.limit && sessions.size + pendingStarts >= state.ceiling) {
      if (sessions.size + pendingStarts >= 12) state.reason = "connections";
      else {
        const free = (options.freeMemory ?? freemem)() / 1024 ** 2;
        if (!Number.isFinite(free) || free < 2560 + 512 * (pendingStarts + 1))
          state.reason = "connection_memory";
      }
    }
    return {
      connected: sessions.size,
      running,
      reserved: pendingStarts,
      ...state,
    };
  }
  const definitions = [
    {
      id: "command-code",
      displayName: "Command Code",
      executable: options.commandCodeExecutable ?? env.RAC_COMMAND_CODE_EXECUTABLE,
      auth: ["status"],
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      executable: options.openCodeExecutable ?? env.RAC_OPENCODE_EXECUTABLE,
    },
    {
      id: "codex",
      displayName: "Codex",
      executable: env.RAC_CODEX_EXECUTABLE,
      auth: ["login", "status"],
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      executable: options.antigravityExecutable ?? env.RAC_ANTIGRAVITY_EXECUTABLE,
    },
  ] as const;

  let antigravityUsage: ReturnType<typeof createAntigravityUsageReader> | undefined;
  const catalogs = new Map<string, ReturnType<typeof createAccountCatalog>>();
  let openCodeActivity: ReturnType<typeof createOpenCodeActivityReader> | undefined;
  const adapters = new Map<string, RuntimeAdapter>();
  const summaries = definitions.map(
    ({ id, displayName, executable, ...definition }): RuntimeSummary => {
      const launch = resolveRuntimeLaunch(id, env, executable);
      const output = queryRuntime(launch, ["--version"], childEnv);
      if (!launch || !output) return { id, displayName, installed: false, capabilities: null };
      const version =
        id === "command-code"
          ? commandCodeVersion(output)
          : /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/m.exec(output)?.[1];
      if (id === "opencode" && supportsOpenCodeStats(version))
        openCodeActivity = createOpenCodeActivityReader(launch, childEnv);
      if (id === "antigravity" && supportsAntigravityUsage(version))
        antigravityUsage = createAntigravityUsageReader(launch, childEnv);
      if (id !== "codex") catalogs.set(id, createAccountCatalog(launch, childEnv, id));
      adapters.set(
        id,
        id === "codex"
          ? createCodexAdapter(launch, childEnv, projectPaths)
          : adapterFactory({
              id,
              displayName,
              command: launch.command,
              args: [...launch.args, "acp"],
              env: childEnv,
              projects: projectPaths,
            }),
      );
      return {
        id,
        displayName,
        installed: true,
        ...(version ? { version } : {}),
        capabilities: id === "codex" ? codexCapabilities : acpCapabilities,
        authentication:
          "auth" in definition
            ? authentication(id, queryRuntime(launch, [...definition.auth], childEnv))
            : "unknown",
      };
    },
  );

  async function projectFor(id: string) {
    const project = projects.get(id);
    if (!project || !isAbsolute(project.path)) throw new Error("Project is not allowlisted");
    if (options.verifyProjectIdentity) {
      const actual = await realpath(project.path);
      const samePath =
        process.platform === "win32"
          ? actual.toLowerCase() === project.path.toLowerCase()
          : actual === project.path;
      if (!samePath) throw new Error("Configured project path has changed");
    }
    return project;
  }

  return {
    capacity: snapshot,
    async readModelCatalog(runtimeId) {
      return catalogs.get(runtimeId)?.read() ?? null;
    },
    async readAccountUsage(runtimeId, refresh) {
      if (runtimeId === "antigravity") return antigravityUsage?.read(refresh);
      const adapter = adapters.get(runtimeId);
      const project = projects.keys().next().value;
      if (!adapter?.readAccountUsage || project === undefined) return undefined;
      try {
        await projectFor(project);
        return await adapter.readAccountUsage(project, refresh);
      } catch {
        return undefined;
      }
    },
    async readUsageActivity(runtimeId) {
      return runtimeId === "opencode" ? openCodeActivity?.read() : undefined;
    },
    async runtimes(): Promise<readonly RuntimeSummary[]> {
      const resolved = await Promise.all(
        summaries.map(async (summary) => {
          if (!summary.installed) return summary;
          const appearance = await readRuntimeAppearance(summary.id, env);
          return appearance ? { ...summary, appearance } : summary;
        }),
      );
      return [...((await fakeSupervisor?.runtimes()) ?? []), ...resolved];
    },
    updateProjects(nextProjects: readonly HostProject[]) {
      projects.clear();
      for (const key of Object.keys(projectPaths)) {
        delete projectPaths[key];
      }
      for (const project of nextProjects) {
        projects.set(project.id, project);
        projectPaths[project.id] = project.path;
      }
    },
    async listNativeSessions({ projectId, runtimeId }) {
      await projectFor(projectId);
      const adapter = adapters.get(runtimeId);
      if (!adapter?.listSessions) return [];
      const key = JSON.stringify([runtimeId, projectId]);
      const existing = nativeLists.get(key);
      if (existing) return existing;
      if (nativeLists.size >= 1) throw new Error("Another native session list is loading");
      const listing = adapter
        .listSessions({ projectId })
        .then((items) => {
          const busy = activeNative.get(runtimeId);
          return items.filter(({ id }) => !busy?.has(id));
        })
        .finally(() => nativeLists.delete(key));
      nativeLists.set(key, listing);
      return listing;
    },
    async createSession(input): Promise<RuntimeSessionPort> {
      const project = await projectFor(input.projectId);
      if (project.path !== input.projectPath)
        throw new Error("Runtime session project does not match the allowlist");
      if (input.runtimeId === "fake" && fakeSupervisor) return fakeSupervisor.createSession(input);

      const adapter = adapters.get(input.runtimeId);
      if (!adapter) throw new Error("Runtime is not installed");
      const { running, connected, limit, ceiling, reason } = snapshot();
      if (
        running + pendingStarts >= limit ||
        reason === "connections" ||
        reason === "connection_memory"
      ) {
        throw new RuntimeCapacityError({
          connected,
          running,
          starting: pendingStarts,
          limit,
          ceiling,
          reason,
        });
      }
      const busy = activeNative.get(input.runtimeId) ?? new Set<string>();
      activeNative.set(input.runtimeId, busy);
      let nativeId = input.nativeSessionId;
      if (nativeId) {
        if (!adapter.listSessions || busy.has(nativeId))
          throw new Error("Native session is already open or unavailable");
        busy.add(nativeId);
      }
      pendingStarts += 1;
      let failed = false;
      let session: Awaited<ReturnType<typeof createRuntimeSessionPort>> | undefined;
      try {
        session = await createRuntimeSessionPort(adapter, {
          ...input,
          onEvent(event) {
            if (failed) return;
            if (event.eventType === "session.error") {
              failed = true;
              if (nativeId) busy.delete(nativeId);
              if (session) sessions.delete(session);
            }
            input.onEvent(event);
          },
        });
        if (failed) throw new Error("Runtime disconnected during startup");
        if (
          input.runtimeId === "antigravity" &&
          !input.nativeSessionId &&
          session.getControls &&
          session.setControl
        ) {
          const controls = await session.getControls();
          if (failed) throw new Error("Runtime disconnected during startup");
          const mode = controls.mode;
          if (
            mode &&
            mode.current !== "auto" &&
            mode.choices.some((choice) => choice.value === "auto")
          ) {
            const updated = await session.setControl({
              kind: "mode",
              value: "auto",
              expectedRevision: mode.revision,
            });
            if (failed) throw new Error("Runtime disconnected during startup");
            if (updated.mode?.current !== "auto") {
              throw new Error("Antigravity did not confirm Auto mode");
            }
          }
        }
        nativeId = session.nativeSessionId;
        if (nativeId) busy.add(nativeId);
        const connection = session;
        const owned = {
          ...connection,
          resumable: Boolean(adapter.listSessions && nativeId && adapter.id === "codex"),
          async close() {
            try {
              await connection.close();
            } finally {
              if (!failed && nativeId) busy.delete(nativeId);
              sessions.delete(owned);
            }
          },
        };
        session = owned;
        sessions.set(owned, input.isActive ?? (() => true));
        return owned;
      } catch (error) {
        if (input.nativeSessionId) busy.delete(input.nativeSessionId);
        await session?.close();
        throw error;
      } finally {
        pendingStarts -= 1;
      }
    },
    async close() {
      capacity.close();
      await Promise.all([
        openCodeActivity?.close(),
        antigravityUsage?.close(),
        ...Array.from(catalogs.values(), (catalog) => catalog.close()),
        ...[...sessions.keys()].map((session) => session.close()),
        ...[...adapters.values()].map((adapter) => adapter.close?.()),
      ]);
      sessions.clear();
      activeNative.clear();
      await fakeSupervisor?.close?.();
    },
  };
}
