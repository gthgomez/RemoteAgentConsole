import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { type ConfiguredProject, samePath } from "./canonicalize.js";

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface WorkspaceRecord {
  id: string;
  branch: string;
  baseCommit: string;
  locationKey: string;
  directoryIdentity?: string;
}

export class WorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

function unavailable() {
  return new WorkspaceError(
    "workspace_unavailable",
    "The saved Git worktree is unavailable at its approved location. Check the host.",
  );
}

async function canonicalDirectory(path: string) {
  if (!isAbsolute(path)) return;
  try {
    const actual = await realpath(path);
    return (await stat(actual)).isDirectory() ? actual : undefined;
  } catch {
    return;
  }
}

async function unchangedDirectory(path: string) {
  const actual = await canonicalDirectory(path);
  return Boolean(actual && samePath(actual, path));
}

async function findGit(env: NodeJS.ProcessEnv) {
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
  for (const value of searchPath?.split(delimiter) ?? []) {
    const directory = value.replace(/^"|"$/g, "");
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, process.platform === "win32" ? "git.exe" : "git");
    try {
      const executable = await realpath(candidate);
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      // Search only absolute host PATH entries.
    }
  }
  throw new WorkspaceError("workspace_git_unavailable", "Git is required on the Fieldwork host.");
}

export function createWorktreeManager(env = process.env) {
  const gitEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const gitOptions = [
    "-c",
    `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
  ];
  const provisioning = new Set<string>();

  async function git(
    executable: string,
    cwd: string,
    args: string[],
    timeout = 10_000,
  ): Promise<string> {
    const { stdout } = await exec(executable, [...gitOptions, ...args], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      maxBuffer: 256 * 1024,
      timeout,
      windowsHide: true,
      shell: false,
    });
    return stdout;
  }

  async function repository(executable: string, directory: string) {
    try {
      const output = await git(executable, directory, [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--git-dir",
      ]);
      const [top, common, local] = output.trimEnd().split(/\r?\n/);
      if (
        !top ||
        !common ||
        !local ||
        !isAbsolute(top) ||
        !isAbsolute(common) ||
        !isAbsolute(local)
      )
        return;
      const [root, commonDirectory, localDirectory] = await Promise.all(
        [top, common, local].map(canonicalDirectory),
      );
      if (root && samePath(root, directory) && commonDirectory && localDirectory)
        return { common: commonDirectory, local: localDirectory };
      return undefined;
    } catch {
      return;
    }
  }

  async function locations(project: ConfiguredProject) {
    if (!project.worktreeRoot)
      throw new WorkspaceError(
        "workspace_disabled",
        "Isolated worktrees are disabled for this project.",
      );
    const { worktreeRoot: root, path: source } = project;
    const [unchangedRoot, unchangedSource, executable] = await Promise.all([
      unchangedDirectory(root),
      unchangedDirectory(source),
      findGit(env),
    ]);
    if (!unchangedRoot || !unchangedSource) throw unavailable();
    const original = await repository(executable, source);
    if (!original)
      throw new WorkspaceError(
        "workspace_not_repository",
        "Isolated worktrees require the allowlisted path to be a Git repository root.",
      );
    const comparisonPaths = [root, source, original.common].map((path) =>
      process.platform === "win32" ? path.toLowerCase() : path,
    );
    const locationKey = createHash("sha256").update(JSON.stringify(comparisonPaths)).digest("hex");
    return { root, source, executable, common: original.common, locationKey };
  }

  async function checkoutOptions(executable: string, destination: string) {
    // Conditional includes can select different filters in the new branch and Git directory.
    const keys = await git(executable, destination, [
      "config",
      "--includes",
      "--null",
      "--name-only",
      "--list",
    ]);
    return [...new Set(keys.split("\0"))].flatMap((key) => {
      const match = /^filter\..+\.(clean|process|smudge|required)$/s.exec(key);
      return match ? ["-c", `${key}=${match[1] === "required" ? "false" : ""}`] : [];
    });
  }

  async function verifyWorktree(
    current: Awaited<ReturnType<typeof locations>>,
    record: WorkspaceRecord,
  ) {
    if (!uuid.test(record.id) || current.locationKey !== record.locationKey) throw unavailable();
    const path = join(current.root, record.id);
    if (!(await unchangedDirectory(path))) throw unavailable();
    const gitfile = await lstat(join(path, ".git")).catch(() => undefined);
    if (!gitfile?.isFile()) throw unavailable();
    const linked = await repository(current.executable, path);
    if (
      !linked ||
      !samePath(linked.common, current.common) ||
      !samePath(dirname(linked.local), join(current.common, "worktrees"))
    )
      throw unavailable();
    const backlinkPath = join(linked.local, "gitdir");
    const backlinkFile = await lstat(backlinkPath).catch(() => undefined);
    if (!backlinkFile?.isFile() || backlinkFile.size > 8192) throw unavailable();
    const backlink = await readFile(backlinkPath, "utf8").catch(() => "");
    if (!backlink || !samePath(resolve(linked.local, backlink.trimEnd()), join(path, ".git")))
      throw unavailable();
    const directories = await Promise.all(
      [current.root, path, linked.common, linked.local].map((directory) =>
        lstat(directory, { bigint: true }).catch(() => undefined),
      ),
    );
    const identities = directories.map((directory) => {
      if (!directory?.isDirectory() || directory.ino === 0n) throw unavailable();
      return [directory.dev.toString(), directory.ino.toString()];
    });
    const directoryIdentity = createHash("sha256").update(JSON.stringify(identities)).digest("hex");
    if (record.directoryIdentity && record.directoryIdentity !== directoryIdentity)
      throw unavailable();
    return { path, directoryIdentity };
  }

  return {
    async create(
      project: ConfiguredProject,
      recordBeforeCheckout: (record: WorkspaceRecord) => void,
    ) {
      const current = await locations(project);
      const repositoryKey =
        process.platform === "win32" ? current.common.toLowerCase() : current.common;
      if (provisioning.has(repositoryKey))
        throw new WorkspaceError(
          "workspace_busy",
          "A Git worktree is being created for this repository. Try again shortly.",
          503,
        );
      provisioning.add(repositoryKey);
      try {
        const baseCommit = await git(current.executable, current.source, [
          "rev-parse",
          "--verify",
          "HEAD^{commit}",
        ]).then(
          (output) => output.trim(),
          () => "",
        );
        if (!commitId.test(baseCommit))
          throw new WorkspaceError(
            "workspace_no_commit",
            "The Git repository has no committed HEAD.",
          );
        const id = randomUUID();
        const record = {
          id,
          branch: `fieldwork/${id}`,
          baseCommit,
          locationKey: current.locationKey,
        };
        const path = join(current.root, id);
        try {
          const [unchangedRoot, unchangedSource] = await Promise.all([
            unchangedDirectory(current.root),
            unchangedDirectory(current.source),
          ]);
          if (!unchangedRoot || !unchangedSource) throw unavailable();
          const sourceGit = await repository(current.executable, current.source);
          if (!sourceGit || !samePath(sourceGit.common, current.common)) throw unavailable();
          const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          if (existing) throw unavailable();
          recordBeforeCheckout(record);
          await git(
            current.executable,
            current.source,
            ["worktree", "add", "--no-checkout", "-b", record.branch, "--", path, baseCommit],
            120_000,
          );
          const registered = await verifyWorktree(current, record);
          const options = await checkoutOptions(current.executable, registered.path);
          await verifyWorktree(current, {
            ...record,
            directoryIdentity: registered.directoryIdentity,
          });
          await git(
            current.executable,
            registered.path,
            [
              ...options,
              "read-tree",
              "-m",
              "-u",
              "--no-sparse-checkout",
              "--no-recurse-submodules",
              baseCommit,
            ],
            120_000,
          );
          return await verifyWorktree(current, {
            ...record,
            directoryIdentity: registered.directoryIdentity,
          });
        } catch (error) {
          if (error instanceof WorkspaceError) throw error;
          throw new WorkspaceError(
            "workspace_create_failed",
            "Git could not create the isolated worktree. Check the host for any retained files.",
            502,
          );
        }
      } finally {
        provisioning.delete(repositoryKey);
      }
    },
    async reopen(project: ConfiguredProject, record: WorkspaceRecord) {
      if (!record.directoryIdentity) throw unavailable();
      return (await verifyWorktree(await locations(project), record)).path;
    },
  };
}
