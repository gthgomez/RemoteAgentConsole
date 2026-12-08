import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  type CloudBranchEntry,
  type CloudProject,
  type CloudReadiness,
  type CloudSettings,
  type CloudState,
  type CloudSyncState,
  type CloudUnavailableCode,
  cloudBranchSchema,
  cloudIdSchema,
  cloudIsWorking,
  cloudModelSchema,
  cloudRepositorySchema,
  cloudStateSchema,
} from "@remote-agent-console/contracts";
import { withoutFieldworkEnvironment } from "./fieldwork-environment.js";
import { type Launch, resolveRuntimeLaunch } from "./runtime-launch.js";
import type { HostProject } from "./store.js";

const exec = promisify(execFile);
type Result = { stdout: string; stderr: string; ok: boolean; uncertain: boolean };
type Target = {
  repository: string;
  branch: string | null;
  defaultBranch?: string | null;
  defaultBranchSource?: "remote" | "local_origin_head" | "unknown";
  localBranch?: string | null;
  branches?: CloudBranchEntry[];
  sync?: CloudSyncState;
  resolvedSha?: string;
  dirty: boolean;
};
type RemoteSession = { id: string; repository: string; state: CloudState };
type RemoteStatus = { state: CloudState; prUrl?: string; issue?: string };
type Submission = { id: string; previousState?: CloudState };
type Choice = { id: string; label: string };
const remoteStates = new Set<CloudState>([
  "provisioning",
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "expired",
]);

export class CloudError extends Error {
  constructor(
    message: string,
    readonly status = 409,
    readonly uncertain = false,
    readonly code: CloudUnavailableCode = "unknown",
  ) {
    super(message);
  }
}

export interface CommandCloud {
  project(project: HostProject, requestedBranch?: string): Promise<CloudProject>;
  target(project: HostProject, branch?: string, verifyRemote?: boolean): Promise<Target>;
  readiness?(counts: { approved: number; eligible: number }): Promise<CloudReadiness>;
  models(): Promise<Choice[]>;
  list(repository: string, fresh?: boolean): Promise<RemoteSession[]>;
  status(repository: string, id: string): Promise<RemoteStatus>;
  submit(
    repository: string,
    branch: string | undefined,
    id: string | undefined,
    text: string,
    settings: CloudSettings,
    authorized: () => boolean,
  ): Promise<Submission>;
  stop(repository: string, id: string, authorized: () => boolean): Promise<void>;
  close(): void;
}

export function githubRepository(origin: string) {
  const candidates = origin
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (candidates.length === 0) return undefined;
  const parsed = new Set<string>();
  for (const candidate of candidates) {
    const match =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+)\/?$/i.exec(
        candidate,
      );
    if (!match?.[1] || !match[2]) return undefined;
    const name = match[2].replace(/\.git$/i, "");
    if (name === "." || name === "..") return undefined;
    const check = cloudRepositorySchema.safeParse(`${match[1]}/${name}`);
    if (!check.success) return undefined;
    parsed.add(check.data.toLowerCase());
  }
  return parsed.size === 1 ? [...parsed][0] : undefined;
}

export function parseRemoteBranches(
  lsRemoteOutput: string,
  localBranch: string | null,
  requestedBranch?: string,
): { defaultBranch: string | null; branches: CloudBranchEntry[] } {
  let defaultBranch: string | null = null;
  const seen = new Map<string, string>();
  for (const rawLine of lsRemoteOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const symref = /^ref:\s+refs\/heads\/([^\t\s]+)\s+HEAD$/i.exec(line);
    if (symref?.[1]) {
      const check = cloudBranchSchema.safeParse(symref[1]);
      if (check.success) defaultBranch = check.data;
      continue;
    }
    const head = /^([a-f\d]{40,64})\s+refs\/heads\/(.+)$/i.exec(line);
    if (head?.[1] && head[2]) {
      const check = cloudBranchSchema.safeParse(head[2].trim());
      if (check.success && !seen.has(check.data)) {
        seen.set(check.data, head[1].toLowerCase());
      }
    }
  }
  if (defaultBranch && !seen.has(defaultBranch)) defaultBranch = null;
  const preferred = [defaultBranch, requestedBranch, localBranch];
  const rank = (name: string) => {
    const index = preferred.indexOf(name);
    return index < 0 ? preferred.length : index;
  };
  const branches: CloudBranchEntry[] = [...seen.entries()]
    .map(([name, sha]) => ({
      name,
      sha,
      ...(defaultBranch === name && { isDefault: true }),
      ...(localBranch === name && { isLocalCurrent: true }),
    }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    .slice(0, 250);
  return { defaultBranch, branches };
}

function remoteState(value: string): CloudState {
  const parsed = cloudStateSchema.safeParse(value);
  return parsed.success && remoteStates.has(parsed.data) ? parsed.data : "unknown";
}

export function readCloudList(stdout: string, stderr: string): RemoteSession[] {
  const lines = stdout
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => line.trim());
  if (!lines.length && /\bNo cloud sessions yet\.?\s*$/i.test(stderr.trim())) return [];
  if (!/^SESSION\s+STATUS\s+AGE\s+REPO\s*$/.test(lines.shift() ?? ""))
    throw new CloudError("Command Code returned an unrecognized cloud session list", 502);
  const sessions: RemoteSession[] = [];
  for (const line of lines.slice(0, 500)) {
    const id = cloudIdSchema.safeParse(line.slice(0, 36));
    const repository = cloudRepositorySchema.safeParse(line.slice(62).trim());
    if (!id.success || !repository.success || line.slice(36, 38) !== "  ") continue;
    sessions.push({
      id: id.data.toLowerCase(),
      repository: repository.data.toLowerCase(),
      state: remoteState(line.slice(38, 50).trim()),
    });
  }
  if (lines.length && !sessions.length)
    throw new CloudError("Command Code returned cloud sessions in an unrecognized format", 502);
  return sessions;
}

export function readCloudStatus(output: string, repository: string): RemoteStatus {
  const lines = output.split(/\r?\n/);
  const first = lines.findIndex((line) => /^Status: [a-z_]+\s*$/.test(line));
  if (first < 0) throw new CloudError("Command Code did not report a cloud status", 502);
  const state = remoteState(lines[first]?.slice(8).trim() ?? "");
  const reported = lines[first + 1]?.match(/^PR: (https:\/\/github\.com\/[^ ]+)\s*$/)?.[1];
  const path = reported?.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/i);
  const prUrl = path?.[1]?.toLowerCase() === repository ? reported : undefined;
  return { state, ...(prUrl && { prUrl }) };
}

export function readCloudModels(text: string): Choice[] {
  const models = new Map<string, Choice>();
  for (const line of text.split(/\r?\n/)) {
    if (/\(byok\)|decision models/i.test(line)) break;
    const match = /^(\S+)\s{2,}(.+)$/.exec(line.trim());
    const id = cloudModelSchema.safeParse(match?.[1]);
    if (id.success && match?.[2] && models.size < 500) {
      const label = match[2]
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 120);
      models.set(id.data, { id: id.data, label });
    }
  }
  return [...models.values()];
}

function explain(result: Result): CloudError {
  if (result.uncertain)
    return new CloudError("Command Code did not confirm the cloud request.", 502, true);
  const diagnostic = result.stderr;
  if (/github app.*not installed/i.test(diagnostic))
    return new CloudError("The Command Code GitHub App needs access to this repository.");
  if (/link (?:your )?github account|connect (?:your )?github/i.test(diagnostic))
    return new CloudError("Connect GitHub to the authorized Command Code account.");
  if (/cannot push|does not have write access|permission denied/i.test(diagnostic))
    return new CloudError("The linked GitHub account needs write access to this repository.", 403);
  if (/goat plan|cloud.*not enabled|subscription/i.test(diagnostic))
    return new CloudError("Cloud access depends on the Command Code account plan.");
  if (/insufficient credits|quota|per day|too many|concurrency|daily limit/i.test(diagnostic))
    return new CloudError("Command Code reported a cloud usage, credits, or account limit.", 429);
  if (/not (?:logged in|authenticated|signed in)|login required|unauthorized/i.test(diagnostic))
    return new CloudError("Sign in through Command Code on the Windows host.");
  if (/branch.*does not exist/i.test(diagnostic))
    return new CloudError("The selected base branch is missing on GitHub.");
  if (/unknown effort|has no adjustable reasoning effort/i.test(diagnostic))
    return new CloudError("The requested reasoning effort is unavailable for this model.", 400);
  if (/a task is already running/i.test(diagnostic))
    return new CloudError("A cloud task is already running in this session.");
  if (/session not found|session does not exist/i.test(diagnostic))
    return new CloudError("The cloud session is unavailable through Command Code.", 404);
  return new CloudError("Command Code did not confirm the cloud request.", 502, true);
}

function gitEnvironment(env: NodeJS.ProcessEnv) {
  const filtered = Object.fromEntries(
    Object.entries(withoutFieldworkEnvironment(env)).filter(
      ([key]) =>
        !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(?:_.*)?|SSH(?:_.*)?)$/i.test(
          key,
        ),
    ),
  );
  return {
    ...filtered,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_OPTIONAL_LOCKS: "0",
    COMMANDCODE_SKIP_UPDATES: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

async function command(
  launch: Launch,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeout = 12_000,
): Promise<Result> {
  try {
    const result = await exec(launch.command, [...launch.args, ...args], {
      cwd,
      env,
      signal,
      timeout,
      maxBuffer: 128 * 1024,
      encoding: "utf8",
      windowsHide: true,
      shell: false,
    });
    return { ...result, ok: true, uncertain: false };
  } catch (error) {
    const failure = error as {
      stdout?: unknown;
      stderr?: unknown;
      killed?: boolean;
      code?: unknown;
    };
    return {
      stdout: typeof failure.stdout === "string" ? failure.stdout : "",
      stderr: typeof failure.stderr === "string" ? failure.stderr : "",
      ok: false,
      uncertain: Boolean(failure.killed || typeof failure.code !== "number"),
    };
  }
}

function gitLaunch(env: NodeJS.ProcessEnv, explicitGit?: string): Launch {
  if (explicitGit) {
    const resolved = resolveRuntimeLaunch("command-code", env, explicitGit);
    if (resolved) return resolved;
  }
  if (process.platform !== "win32") return { command: "git", args: [] };
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  for (const value of pathValue.split(delimiter)) {
    const dir = value.replace(/^"|"$/g, "");
    if (isAbsolute(dir)) {
      const resolved = resolveRuntimeLaunch("command-code", env, join(dir, "git.exe"));
      if (resolved) return resolved;
    }
  }
  throw new CloudError("Git is required for cloud repository verification.");
}

export function createCommandCloud(
  env: NodeJS.ProcessEnv,
  explicit?: string,
  explicitGit?: string,
): CommandCloud {
  const abort = new AbortController();
  const safeEnv = gitEnvironment(env);
  const flags = ["--no-auto-update", "--safe-mode", "--no-skills"];
  let version:
    | Promise<{
        launch: Launch;
        label: string;
        source: "configured" | "host_controller" | "path";
      }>
    | undefined;
  let catalog: { time: number; data: Promise<Choice[]> } | undefined;
  let inventory: { time: number; data: Promise<RemoteSession[]> } | undefined;
  let processes = 0;
  let observedProviderIssue: { kind: string; message: string; at: string } | undefined;

  function recordProviderDiagnostic(result: Result) {
    const diagnostic = result.stderr;
    const now = new Date().toISOString();
    if (/github app.*not installed/i.test(diagnostic)) {
      observedProviderIssue = {
        kind: "github_app",
        message: "The Command Code GitHub App needs access to the target repository.",
        at: now,
      };
    } else if (/link (?:your )?github account|connect (?:your )?github/i.test(diagnostic)) {
      observedProviderIssue = {
        kind: "github_link",
        message: "Connect GitHub at commandcode.ai/settings before running Cloud tasks.",
        at: now,
      };
    } else if (/goat plan|cloud.*not enabled|subscription/i.test(diagnostic)) {
      observedProviderIssue = {
        kind: "plan",
        message: "Cloud execution requires an eligible Command Code plan.",
        at: now,
      };
    } else if (
      /insufficient credits|quota|per day|too many|concurrency|daily limit/i.test(diagnostic)
    ) {
      observedProviderIssue = {
        kind: "quota",
        message: "Command Code reported a cloud usage, credit, or rate limit.",
        at: now,
      };
    } else if (
      /not (?:logged in|authenticated|signed in)|login required|unauthorized/i.test(diagnostic)
    ) {
      observedProviderIssue = {
        kind: "auth",
        message: "Command Code authentication expired or signed out.",
        at: now,
      };
    }
  }

  async function run(
    launch: Launch,
    args: string[],
    cwd: string,
    settings: NodeJS.ProcessEnv,
    timeout?: number,
  ) {
    if (processes >= 4)
      throw new CloudError("The Cloud controller is busy. Try again shortly.", 503);
    processes++;
    try {
      return await command(launch, args, cwd, settings, abort.signal, timeout);
    } finally {
      processes--;
    }
  }

  function discover() {
    if (version) return version;
    const attempt = (async () => {
      if (
        (env.COMMANDCODE_API_ENV && env.COMMANDCODE_API_ENV !== "prod") ||
        env.COMMANDCODE_SANDBOX === "true" ||
        env.COMMANDCODE_API_URL
      )
        throw new CloudError(
          "The Cloud controller requires the official production Command Code endpoint.",
          409,
          false,
          "env_blocked",
        );
      const launch = resolveRuntimeLaunch("command-code", env, explicit);
      if (!launch)
        throw new CloudError(
          "Install the Fieldwork Command Code Cloud controller.",
          409,
          false,
          "controller_missing",
        );
      const source: "configured" | "host_controller" | "path" =
        env.RAC_COMMAND_CODE_CLOUD_EXECUTABLE
          ? "configured"
          : explicit
            ? "host_controller"
            : "path";
      const result = await run(launch, ["--version"], tmpdir(), safeEnv);
      const label = /\b(\d+\.\d+\.\d+)\b/.exec(result.stdout.trim())?.[1];
      if (!result.ok || !label || !/^1\.94\./.test(label))
        throw new CloudError(
          "Cloud requires the Fieldwork-qualified Command Code 1.94 controller.",
          409,
          false,
          "controller_missing",
        );
      return { launch, label, source };
    })();
    version = attempt;
    void attempt.catch(() => {
      if (version === attempt) version = undefined;
    });
    return attempt;
  }

  async function invoke(args: string[], cwd = tmpdir(), timeout?: number) {
    const { launch } = await discover();
    const res = await run(launch, [...flags, ...args], cwd, safeEnv, timeout);
    if (!res.ok) recordProviderDiagnostic(res);
    return res;
  }
  async function git(args: string[], cwd: string) {
    return run(
      gitLaunch(env, explicitGit),
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      cwd,
      safeEnv,
    );
  }

  async function verifiedRemoteUrl(repository: string, originLines: string) {
    const httpsUrl = `https://github.com/${repository}.git`;
    async function matchesApprovedRemote(url: string) {
      const effective = await git(["ls-remote", "--get-url", "--", url], tmpdir());
      return effective.ok && githubRepository(effective.stdout.trim()) === repository;
    }
    if (!(await matchesApprovedRemote(httpsUrl)))
      throw new CloudError(
        "Git rewrites the approved GitHub URL to a different location.",
        409,
        false,
        "origin_mismatch",
      );
    const originCandidate = originLines.split(/\r?\n/)[0]?.trim();
    const sshUrl =
      originCandidate &&
      /^(?:git@|ssh:\/\/)/i.test(originCandidate) &&
      (await matchesApprovedRemote(originCandidate))
        ? originCandidate
        : undefined;
    return { httpsUrl, sshUrl };
  }

  async function lsRemoteAll(repository: string, originLines: string) {
    const { httpsUrl, sshUrl } = await verifiedRemoteUrl(repository, originLines);
    const primary = await git(
      ["ls-remote", "--symref", "--", httpsUrl, "HEAD", "refs/heads/*"],
      tmpdir(),
    );
    if (primary.ok) return { result: primary, url: httpsUrl };
    if (sshUrl && githubRepository(sshUrl) === repository) {
      const secondary = await git(
        ["ls-remote", "--symref", "--", sshUrl, "HEAD", "refs/heads/*"],
        tmpdir(),
      );
      if (secondary.ok) return { result: secondary, url: sshUrl };
    }
    return { result: primary, url: httpsUrl };
  }

  async function target(
    project: HostProject,
    requested?: string,
    verifyRemote = true,
  ): Promise<Target> {
    if (!project.cloudRepository)
      throw new CloudError(
        "Cloud requires a GitHub repository approved in the host project settings.",
        409,
        false,
        "missing_grant",
      );
    const root = await realpath(project.path).catch(() => "");
    const same = (a: string, b: string) =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!same(root, project.path))
      throw new CloudError(
        "The approved project directory changed.",
        409,
        false,
        "directory_changed",
      );
    const top = await git(["rev-parse", "--show-toplevel"], root);
    const canonical = await realpath(top.stdout.trim()).catch(() => "");
    if (!top.ok || !same(root, canonical))
      throw new CloudError(
        "Use the approved Git repository root for a cloud session.",
        409,
        false,
        "not_git_root",
      );
    const origin = await git(["config", "--local", "--get-all", "remote.origin.url"], root);
    const repository = origin.ok ? githubRepository(origin.stdout.trim()) : undefined;
    if (!repository || repository !== project.cloudRepository.toLowerCase())
      throw new CloudError(
        "The GitHub origin does not match the approved cloud repository.",
        409,
        false,
        "origin_mismatch",
      );
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
    const localBranch = cloudBranchSchema.safeParse(head.stdout.trim()).data ?? null;
    if (requested !== undefined && !cloudBranchSchema.safeParse(requested).success)
      throw new CloudError("Enter an existing GitHub branch.", 400);

    const gitStatus = await git(["status", "--porcelain=v1", "--ignore-submodules=all"], root);
    const porcelainLines = gitStatus.ok
      ? gitStatus.stdout.split(/\r?\n/).filter((line) => line.length > 0)
      : [];
    const untrackedFiles = porcelainLines.some((line) => line.startsWith("?? "));
    const workingTreeDirty =
      !gitStatus.ok || porcelainLines.some((line) => !line.startsWith("?? "));

    let remoteVerified = false;
    let defaultBranch: string | null = null;
    let defaultBranchSource: "remote" | "local_origin_head" | "unknown" = "unknown";
    let branches: CloudBranchEntry[] = [];
    let verificationError: string | undefined;

    if (verifyRemote) {
      const { result: remoteList } = await lsRemoteAll(repository, origin.stdout);
      if (remoteList.ok) {
        remoteVerified = true;
        const parsed = parseRemoteBranches(remoteList.stdout, localBranch, requested);
        defaultBranch = parsed.defaultBranch;
        defaultBranchSource = defaultBranch ? "remote" : "unknown";
        branches = parsed.branches;
      } else {
        verificationError =
          "Could not verify remote branches on GitHub. Check network or host Git access.";
      }
    }

    if (!remoteVerified) {
      const originHead = await git(
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        root,
      );
      const cached = originHead.ok ? originHead.stdout.trim().replace(/^origin\//, "") : "";
      const checked = cloudBranchSchema.safeParse(cached);
      if (checked.success) {
        defaultBranch = checked.data;
        defaultBranchSource = "local_origin_head";
      }
    }

    const selected = requested ?? (remoteVerified ? defaultBranch : null);
    let remoteBranchMissing = false;
    let localOnlyBranch = false;
    let resolvedSha: string | undefined;
    let unpushedCommits: number | null = null;
    let behindCommits: number | null = null;

    if (selected) {
      const remoteEntry = branches.find((entry) => entry.name === selected);
      if (remoteVerified) {
        if (!remoteEntry) {
          remoteBranchMissing = true;
          const localRefCheck = await git(
            ["show-ref", "--verify", "--quiet", `refs/heads/${selected}`],
            root,
          );
          localOnlyBranch = localRefCheck.ok || localBranch === selected;
        } else if (remoteEntry.sha) {
          resolvedSha = remoteEntry.sha;
          const compareRef =
            localBranch === selected
              ? "HEAD"
              : (await git(["show-ref", "--verify", "--quiet", `refs/heads/${selected}`], root)).ok
                ? `refs/heads/${selected}`
                : undefined;
          if (compareRef) {
            const counts = await git(
              ["rev-list", "--left-right", "--count", `${compareRef}...${remoteEntry.sha}`],
              root,
            );
            if (counts.ok) {
              const parts = counts.stdout.trim().split(/\s+/);
              const ahead = Number.parseInt(parts[0] ?? "", 10);
              const behind = Number.parseInt(parts[1] ?? "", 10);
              if (Number.isSafeInteger(ahead) && Number.isSafeInteger(behind)) {
                unpushedCommits = ahead;
                behindCommits = behind;
              }
            }
          }
        }
      }
    }

    const diverged = (unpushedCommits ?? 0) > 0 && (behindCommits ?? 0) > 0;
    const dirty =
      workingTreeDirty ||
      untrackedFiles ||
      diverged ||
      localOnlyBranch ||
      remoteBranchMissing ||
      (unpushedCommits ?? 0) > 0 ||
      (!remoteVerified && requested !== undefined);

    const sync: CloudSyncState = {
      workingTreeDirty,
      untrackedFiles,
      unpushedCommits,
      behindCommits,
      diverged,
      localOnlyBranch,
      remoteBranchMissing,
      remoteVerified,
      ...(resolvedSha && { resolvedSha }),
      ...(verificationError && { verificationError }),
    };

    return {
      repository,
      branch: selected,
      defaultBranch,
      defaultBranchSource,
      localBranch,
      branches,
      sync,
      ...(resolvedSha && { resolvedSha }),
      dirty,
    };
  }

  async function models() {
    if (catalog && Date.now() - catalog.time < 60_000) return catalog.data;
    const data = invoke(["--list-models"]).then((result) =>
      result.ok ? readCloudModels(result.stdout) : [],
    );
    catalog = { time: Date.now(), data };
    return data;
  }

  async function list(repository: string, fresh = false) {
    if (
      !inventory ||
      (fresh ? Date.now() - inventory.time > 500 : Date.now() - inventory.time > 9_000)
    ) {
      const data = invoke(["cloud", "list"]).then((result) => {
        if (!result.ok) throw explain(result);
        return readCloudList(result.stdout, result.stderr);
      });
      inventory = { time: Date.now(), data };
    }
    return (await inventory.data).filter((session) => session.repository === repository);
  }

  async function requireBound(repository: string, id: string, fresh = false) {
    const match = cloudIdSchema.safeParse(id).success
      ? (await list(repository, fresh)).find((item) => item.id === id)
      : undefined;
    if (!match)
      throw new CloudError("This cloud session is unavailable for the approved repository.", 404);
    return match;
  }

  return {
    async project(project, requestedBranch) {
      const checkedAt = new Date().toISOString();
      try {
        const approved = await target(project, requestedBranch);
        const { label } = await discover();
        const auth = await invoke(["status", "--json"]);
        let authenticated = false;
        try {
          authenticated = auth.ok && JSON.parse(auth.stdout).authenticated === true;
        } catch {}
        if (!authenticated)
          return {
            available: false,
            code: "auth_required",
            checkedAt,
            reason: "Sign in through Command Code on the Windows host.",
          };
        return {
          available: true,
          repository: approved.repository,
          branch: approved.branch,
          ...(approved.defaultBranch !== undefined && { defaultBranch: approved.defaultBranch }),
          ...(approved.defaultBranchSource && {
            defaultBranchSource: approved.defaultBranchSource,
          }),
          ...(approved.localBranch !== undefined && { localBranch: approved.localBranch }),
          ...(approved.branches && { branches: approved.branches }),
          ...(approved.sync && { sync: approved.sync }),
          checkedAt,
          dirty: approved.dirty,
          version: label,
          models: await models(),
        };
      } catch (error) {
        return {
          available: false,
          code: error instanceof CloudError ? error.code : "unknown",
          checkedAt,
          reason: error instanceof CloudError ? error.message : "Cloud setup could not be checked.",
        };
      }
    },
    async readiness(counts) {
      const checkedAt = new Date().toISOString();
      let controllerStatus: CloudReadiness["controller"] = {
        status: "unavailable",
        source: "none",
      };
      let authentication: CloudReadiness["authentication"] = {
        state: "unknown",
      };
      try {
        const discovered = await discover();
        controllerStatus = {
          status: "ready",
          version: discovered.label,
          source: discovered.source,
        };
        const auth = await invoke(["status", "--json"]);
        if (auth.ok) {
          try {
            const parsed = JSON.parse(auth.stdout) as {
              authenticated?: unknown;
              user?: unknown;
              provider?: unknown;
            };
            if (parsed.authenticated === true) {
              authentication = {
                state: "confirmed",
                ...(typeof parsed.user === "string" && parsed.user.trim()
                  ? { user: parsed.user.trim().slice(0, 120) }
                  : {}),
                ...(typeof parsed.provider === "string" && parsed.provider.trim()
                  ? { provider: parsed.provider.trim().slice(0, 80) }
                  : {}),
              };
            } else {
              authentication = {
                state: "required",
                message: "Sign in through Command Code on the Windows host.",
              };
            }
          } catch {
            authentication = {
              state: "unknown",
              message: "Could not parse Command Code status JSON.",
            };
          }
        } else {
          authentication = {
            state: observedProviderIssue?.kind === "auth" ? "expired" : "unknown",
            message: observedProviderIssue?.message ?? "Command Code status returned an error.",
          };
        }
      } catch (error) {
        const problem = error instanceof CloudError ? error : undefined;
        controllerStatus = {
          status:
            problem?.code === "env_blocked"
              ? "env_blocked"
              : problem?.message.includes("1.94")
                ? "version_mismatch"
                : "unavailable",
          source: explicit ? "host_controller" : "none",
          message: problem?.message ?? "Install the Fieldwork Command Code 1.94 Cloud controller.",
        };
        authentication = { state: "unavailable" };
      }

      const recoveryActions: CloudReadiness["recoveryActions"] = [
        ...(controllerStatus.status !== "ready"
          ? [
              {
                id: "install-controller",
                label: "Install Cloud 1.94 controller",
                detail:
                  "Install command-code@1.94.0 into the Fieldwork data directory so Cloud tasks work independently of newer local ACP versions.",
                href: "https://commandcode.ai/docs/cloud#before-your-first-session",
              },
            ]
          : []),
        ...(authentication.state !== "confirmed"
          ? [
              {
                id: "login-cli",
                label: "Run cmd login on host",
                detail: "Sign in on the Windows host terminal using Command Code.",
                href: "https://commandcode.ai/docs/cloud",
              },
            ]
          : []),
        {
          id: "github-account",
          label: "Link GitHub account",
          detail: "Verify GitHub connection in Command Code settings.",
          href: "https://commandcode.ai/settings",
        },
        {
          id: "github-app",
          label: "Manage GitHub App repository access",
          detail: "Grant the Command Code GitHub App access to your selected repositories.",
          href: "https://github.com/apps/commandcodeai",
        },
        {
          id: "pricing",
          label: "Cloud requirements & pricing",
          href: "https://commandcode.ai/docs/cloud#pricing-and-limits",
        },
      ];

      const availability: CloudReadiness["availability"] =
        controllerStatus.status !== "ready"
          ? "unavailable"
          : authentication.state !== "confirmed"
            ? "setup_required"
            : counts.approved === 0
              ? "setup_required"
              : "unconfirmed";

      return {
        checkedAt,
        controller: controllerStatus,
        authentication,
        githubAccount: {
          state: observedProviderIssue?.kind === "github_link" ? "required" : "unconfirmed",
          detail:
            observedProviderIssue?.kind === "github_link"
              ? observedProviderIssue.message
              : "Command Code status JSON does not expose GitHub linkage; verified on Cloud discovery or task dispatch.",
        },
        eligibility: {
          state: observedProviderIssue?.kind === "plan" ? "unavailable" : "unknown",
          detail:
            observedProviderIssue?.kind === "plan"
              ? observedProviderIssue.message
              : "Cloud plan entitlement and billing status are checked remotely by Command Code when a task runs.",
        },
        repositoryAccess: {
          approvedProjectsCount: counts.approved,
          eligibleProjectsCount: counts.eligible,
          appAccessState:
            observedProviderIssue?.kind === "github_app" ? "unavailable" : "unknown_until_task",
          detail:
            observedProviderIssue?.kind === "github_app"
              ? observedProviderIssue.message
              : `${counts.approved} GitHub repo(s) authorized on this host. GitHub App permissions are validated by Command Code during Cloud execution.`,
        },
        capacity: {
          hostActiveProcesses: processes,
          hostMaxProcesses: 4,
          providerUsageState:
            observedProviderIssue?.kind === "quota" ? "limit_reported" : "unavailable_via_cli",
          detail:
            observedProviderIssue?.kind === "quota"
              ? observedProviderIssue.message
              : `Host controller queue: ${processes}/4 active CLI processes. Remote credit balance is not exposed via CLI.`,
        },
        availability,
        recoveryActions,
      };
    },
    target,
    models,
    list,
    async status(repository, id) {
      await requireBound(repository, id);
      const result = await invoke(["cloud", "status", id]);
      if (!result.ok) throw explain(result);
      return readCloudStatus(`${result.stdout}\n${result.stderr}`, repository);
    },
    async submit(repository, branch, id, text, settings, authorized) {
      let previousState: CloudState | undefined;
      try {
        if (id) {
          await requireBound(repository, id, true);
          const result = await invoke(["cloud", "status", id]);
          if (!result.ok) throw explain(result);
          previousState = readCloudStatus(`${result.stdout}\n${result.stderr}`, repository).state;
          if (
            cloudIsWorking(previousState) ||
            previousState === "unknown" ||
            previousState === "expired"
          )
            throw new CloudError("Cloud reports that the session is busy or unavailable.");
        }
        if (settings.model && !(await models()).some((model) => model.id === settings.model))
          throw new CloudError("Select a model listed by the Cloud controller.");
      } catch (error) {
        if (error instanceof CloudError)
          throw new CloudError(error.message, error.status, false, error.code);
        throw new CloudError("Cloud could not verify the session before submission.", 502);
      }
      const cwd = await mkdtemp(join(tmpdir(), "fieldwork-cloud-"));
      try {
        // Cloud needs a Git origin. Give the CLI only the verified metadata, in a
        // fresh directory without worktree contents, project config, or hooks.
        const gitDir = join(cwd, ".git");
        await mkdir(join(gitDir, "objects"), { recursive: true });
        await mkdir(join(gitDir, "refs"), { recursive: true });
        await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/fieldwork\n");
        await writeFile(
          join(gitDir, "config"),
          `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/${repository}.git\n`,
          { mode: 0o600 },
        );
        const gitConfig = join(gitDir, "fieldwork-global");
        await writeFile(gitConfig, "", { mode: 0o600 });
        const { launch } = await discover();
        if (!authorized()) throw new CloudError("Device access was revoked.", 401);
        const args = id ? [`--cloud=${id}`] : ["--cloud", `--base=${branch}`];
        if (settings.model) args.push(`--model=${settings.model}`);
        if (settings.effort) args.push(`--effort=${settings.effort}`);
        const result = await run(
          launch,
          [...flags, ...args, `--print=${text}`],
          cwd,
          { ...safeEnv, GIT_CONFIG_GLOBAL: gitConfig },
          60_000,
        );
        inventory = undefined;
        if (!result.ok) recordProviderDiagnostic(result);
        const confirmed = cloudIdSchema.safeParse(result.stdout.trim());
        if (confirmed.success && (!id || confirmed.data.toLowerCase() === id))
          return { id: confirmed.data.toLowerCase(), ...(previousState && { previousState }) };
        // After dispatch the CLI can print errors from the remote conversation.
        // These diagnostics do not establish whether the prompt was accepted.
        const reportedBySession = /^No answer from the cloud session:/m.test(result.stderr);
        const diagnostic = explain(result);
        const message = "Command Code did not confirm submission.";
        throw new CloudError(
          diagnostic.uncertain || reportedBySession ? message : `${message} ${diagnostic.message}`,
          502,
          true,
        );
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    },
    async stop(repository, id, authorized) {
      await requireBound(repository, id, true);
      const { launch } = await discover();
      if (!authorized()) throw new CloudError("Device access was revoked.", 401);
      const result = await run(launch, [...flags, "cloud", "stop", id], tmpdir(), safeEnv, 20_000);
      inventory = undefined;
      if (!result.ok) throw explain(result);
      if (!/^Session (?:stopped|already [a-z_ ]+)\.$/m.test(result.stderr.trim()))
        throw new CloudError("Command Code did not confirm the cloud stop.", 502, true);
    },
    close() {
      abort.abort();
    },
  };
}
