import { realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { type AcpRuntimeOptions, createAcpRuntimeAdapter } from "@remote-agent-console/acp-client";
import type {
  NativeSessionSummary,
  RuntimeCapabilities,
  RuntimeSummary,
} from "@remote-agent-console/contracts";
import type { RuntimeAdapter } from "@remote-agent-console/runtime-core";
import { createFakeRuntimeSupervisor } from "./fake-runtime.js";
import type { HostProject } from "./index.js";
import type { RuntimeSessionPort, RuntimeSupervisorPort } from "./ports.js";
import { samePath } from "./projects/canonicalize.js";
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
  adapterFactory?: HostAcpAdapterFactory;
  fakeSupervisor?: RuntimeSupervisorPort;
  includeFake?: boolean;
  verifyProjectIdentity?: boolean;
}

export class RuntimeCapacityError extends Error {}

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
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const projectPaths = Object.fromEntries(options.projects.map(({ id, path }) => [id, path]));
  const adapterFactory = options.adapterFactory ?? createAcpRuntimeAdapter;
  const fakeSupervisor =
    options.includeFake === false
      ? undefined
      : (options.fakeSupervisor ?? createFakeRuntimeSupervisor({ projects: options.projects }));
  const sessions = new Set<RuntimeSessionPort & { close(): Promise<void> }>();
  const activeNative = new Map<string, Set<string>>();
  const nativeLists = new Map<string, Promise<NativeSessionSummary[]>>();
  let pendingStarts = 0;
  const maxOpenSessions = 4;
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
  ] as const;

  const adapters = new Map<
    string,
    { shared: RuntimeAdapter; forWorktree(projectId: string, path: string): RuntimeAdapter }
  >();
  const summaries = definitions.map(
    ({ id, displayName, executable, ...definition }): RuntimeSummary => {
      const launch = resolveRuntimeLaunch(id, env, executable);
      const output = queryRuntime(launch, ["--version"], env);
      if (!launch || !output) return { id, displayName, installed: false, capabilities: null };
      const version =
        id === "command-code"
          ? output.split(/\r?\n/, 1)[0]
          : /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/m.exec(output)?.[1];
      const makeAdapter = (paths: Readonly<Record<string, string>>) =>
        id === "codex"
          ? createCodexAdapter(launch, env, paths)
          : adapterFactory({
              id,
              displayName,
              command: launch.command,
              args: [...launch.args, "acp"],
              env,
              projects: paths,
            });
      adapters.set(id, {
        shared: makeAdapter(projectPaths),
        forWorktree: (projectId, path) => makeAdapter({ [projectId]: path }),
      });
      return {
        id,
        displayName,
        installed: true,
        ...(version ? { version } : {}),
        capabilities: id === "codex" ? codexCapabilities : acpCapabilities,
        authentication:
          "auth" in definition
            ? authentication(id, queryRuntime(launch, [...definition.auth], env))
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
    async listNativeSessions({ projectId, runtimeId }) {
      await projectFor(projectId);
      const adapter = adapters.get(runtimeId)?.shared;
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
      if (input.runtimeId === "fake" && fakeSupervisor) {
        if (input.resolveWorkspace) throw new Error("The fake runtime does not support worktrees");
        return fakeSupervisor.createSession(input);
      }

      const adapter = adapters.get(input.runtimeId);
      if (!adapter) throw new Error("Runtime is not installed");
      if (sessions.size + pendingStarts >= maxOpenSessions) throw new RuntimeCapacityError();
      const busy = activeNative.get(input.runtimeId) ?? new Set<string>();
      activeNative.set(input.runtimeId, busy);
      let nativeId = input.nativeSessionId;
      if (nativeId) {
        if (!adapter.shared.listSessions || busy.has(nativeId))
          throw new Error("Native session is already open or unavailable");
        busy.add(nativeId);
      }
      pendingStarts += 1;
      let failed = false;
      let session: Awaited<ReturnType<typeof createRuntimeSessionPort>> | undefined;
      try {
        const worktree = await input.resolveWorkspace?.();
        if (
          worktree !== undefined &&
          (!project.worktreeRoot ||
            !isAbsolute(worktree) ||
            !samePath(dirname(worktree), project.worktreeRoot))
        )
          throw new Error("Runtime worktree is outside the approved directory");
        session = await createRuntimeSessionPort(
          worktree ? adapter.forWorktree(input.projectId, worktree) : adapter.shared,
          {
            ...input,
            onEvent(event) {
              if (event.eventType === "session.error") {
                failed = true;
                if (nativeId) busy.delete(nativeId);
                if (session) sessions.delete(session);
              }
              input.onEvent(event);
            },
          },
        );
        if (failed) throw new Error("Runtime disconnected during startup");
        nativeId = session.nativeSessionId;
        if (nativeId) busy.add(nativeId);
        const connection = session;
        const owned = {
          ...connection,
          async close() {
            try {
              await connection.close();
            } finally {
              if (nativeId) busy.delete(nativeId);
              sessions.delete(owned);
            }
          },
        };
        session = owned;
        sessions.add(owned);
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
      await Promise.all([...sessions].map((session) => session.close()));
      sessions.clear();
      activeNative.clear();
      await fakeSupervisor?.close?.();
    },
  };
}
