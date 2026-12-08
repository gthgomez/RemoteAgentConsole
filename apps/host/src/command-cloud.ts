import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  type CloudProject,
  type CloudSettings,
  type CloudState,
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
type Target = { repository: string; branch: string | null; dirty: boolean };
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
  ) {
    super(message);
  }
}

export interface CommandCloud {
  project(project: HostProject): Promise<CloudProject>;
  target(project: HostProject, branch?: string): Promise<Target>;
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
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+)\/?$/i.exec(
      origin,
    );
  if (!match?.[1] || !match[2]) return;
  const name = match[2].replace(/\.git$/i, "");
  if (name === "." || name === "..") return;
  const parsed = cloudRepositorySchema.safeParse(`${match[1]}/${name}`);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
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

function gitLaunch(env: NodeJS.ProcessEnv): Launch {
  if (process.platform !== "win32") return { command: "git", args: [] };
  for (const value of (env.Path ?? env.PATH ?? "").split(delimiter)) {
    const dir = value.replace(/^"|"$/g, "");
    if (isAbsolute(dir)) {
      const resolved = resolveRuntimeLaunch("command-code", env, join(dir, "git.exe"));
      if (resolved) return resolved;
    }
  }
  throw new CloudError("Git is required for cloud repository verification.");
}

export function createCommandCloud(env: NodeJS.ProcessEnv, explicit?: string): CommandCloud {
  const abort = new AbortController();
  const safeEnv = gitEnvironment(env);
  const flags = ["--no-auto-update", "--safe-mode", "--no-skills"];
  let version: Promise<{ launch: Launch; label: string }> | undefined;
  let catalog: { time: number; data: Promise<Choice[]> } | undefined;
  let inventory: { time: number; data: Promise<RemoteSession[]> } | undefined;
  let processes = 0;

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
        );
      const launch = resolveRuntimeLaunch("command-code", env, explicit);
      if (!launch) throw new CloudError("Install the Fieldwork Command Code Cloud controller.");
      const result = await run(launch, ["--version"], tmpdir(), safeEnv);
      const label = /\b(\d+\.\d+\.\d+)\b/.exec(result.stdout.trim())?.[1];
      if (!result.ok || !label || !/^1\.94\./.test(label))
        throw new CloudError(
          "Cloud requires the Fieldwork-qualified Command Code 1.94 controller.",
        );
      return { launch, label };
    })();
    version = attempt;
    void attempt.catch(() => {
      if (version === attempt) version = undefined;
    });
    return attempt;
  }

  async function invoke(args: string[], cwd = tmpdir(), timeout?: number) {
    const { launch } = await discover();
    return run(launch, [...flags, ...args], cwd, safeEnv, timeout);
  }
  async function git(args: string[], cwd: string) {
    return run(
      gitLaunch(env),
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      cwd,
      safeEnv,
    );
  }

  async function target(project: HostProject, requested?: string): Promise<Target> {
    if (!project.cloudRepository)
      throw new CloudError(
        "Cloud requires a GitHub repository approved in the host project settings.",
      );
    const root = await realpath(project.path).catch(() => "");
    const same = (a: string, b: string) =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!same(root, project.path)) throw new CloudError("The approved project directory changed.");
    const top = await git(["rev-parse", "--show-toplevel"], root);
    const canonical = await realpath(top.stdout.trim()).catch(() => "");
    if (!top.ok || !same(root, canonical))
      throw new CloudError("Use the approved Git repository root for a cloud session.");
    const origin = await git(["config", "--local", "--get-all", "remote.origin.url"], root);
    const repository = origin.ok ? githubRepository(origin.stdout.trim()) : undefined;
    if (!repository || repository !== project.cloudRepository.toLowerCase())
      throw new CloudError("The GitHub origin does not match the approved cloud repository.");
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
    const branch = cloudBranchSchema.safeParse(requested ?? head.stdout.trim());
    if (requested && !branch.success) throw new CloudError("Enter an existing GitHub branch.", 400);
    const gitStatus = await git(["status", "--porcelain=v1", "--ignore-submodules=all"], root);
    let dirty = !gitStatus.ok || Boolean(gitStatus.stdout.trim());
    if (requested && branch.success) {
      const ref = `refs/heads/${branch.data}`;
      const remoteUrl = `https://github.com/${repository}.git`;
      const effective = await git(["ls-remote", "--get-url", "--", remoteUrl], tmpdir());
      if (!effective.ok || githubRepository(effective.stdout.trim()) !== repository)
        throw new CloudError("Git rewrites the approved GitHub URL to a different location.");
      const remote = await git(
        ["ls-remote", "--exit-code", "--refs", "--", remoteUrl, ref],
        tmpdir(),
      );
      const sha = remote.ok
        ? /^([a-f\d]{40,64})\s+refs\/heads\//i.exec(remote.stdout)?.[1]
        : undefined;
      if (!sha)
        throw new CloudError(
          "Could not verify the selected base branch on GitHub. Check the branch and host Git access.",
        );
      const local = await git(["rev-parse", "HEAD"], root);
      dirty ||= !local.ok || local.stdout.trim() !== sha;
    } else {
      const ahead = await git(["rev-list", "--count", "@{upstream}..HEAD"], root);
      dirty ||= !ahead.ok || ahead.stdout.trim() !== "0";
    }
    return { repository, branch: branch.success ? branch.data : null, dirty };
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
    async project(project) {
      try {
        const approved = await target(project);
        const { label } = await discover();
        const auth = await invoke(["status", "--json"]);
        let authenticated = false;
        try {
          authenticated = auth.ok && JSON.parse(auth.stdout).authenticated === true;
        } catch {}
        if (!authenticated)
          return { available: false, reason: "Sign in through Command Code on the Windows host." };
        return { available: true, ...approved, version: label, models: await models() };
      } catch (error) {
        return {
          available: false,
          reason: error instanceof CloudError ? error.message : "Cloud setup could not be checked.",
        };
      }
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
        if (error instanceof CloudError) throw new CloudError(error.message, error.status);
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
