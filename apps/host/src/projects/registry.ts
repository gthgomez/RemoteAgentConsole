import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DiscoveredProject, ProjectSummary } from "@remote-agent-console/contracts";
import type { HostProject } from "../store.js";

export interface RegisteredProject extends HostProject {
  archived?: boolean;
  cloudGranted?: boolean;
}

export class ProjectRegistryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

function isUnsafeWindowsPath(rawPath: string): boolean {
  if (rawPath.includes("\0")) return true;
  if (/^\\\\[?.]\\/.test(rawPath) || /^\/\/[?.]\//.test(rawPath)) return true;
  if (/^(\\\\|\/\/)[^\\/]/.test(rawPath)) return true;
  if (rawPath.split(/[\\/]/).some((segment) => segment === "..")) return true;
  return false;
}

function isSubpath(candidate: string, root: string): boolean {
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function parseGitHubOrigin(url: string): string | undefined {
  const trimmed = url.trim();
  const match =
    /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}?)(?:\.git)?\/?$/i.exec(
      trimmed,
    ) ?? /^git@github\.com:([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}?)(?:\.git)?$/i.exec(trimmed);
  return match?.[1]?.toLowerCase();
}

function readGitOriginSync(dir: string): string | undefined {
  const res = spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 4_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) return undefined;
  return parseGitHubOrigin(res.stdout);
}

function sanitizeId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "project";
}

function computeRevision(projects: readonly RegisteredProject[]): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(projects));
  return hash.digest("hex").slice(0, 16);
}

export interface ProjectRegistryOptions {
  initialProjects: readonly RegisteredProject[];
  projectsFilePath?: string;
  ownerRoots?: readonly string[];
  onProjectsChanged?: (activeProjects: HostProject[]) => void;
}

export class ProjectRegistryService {
  private projects: RegisteredProject[];
  private revision: string;
  private readonly projectsFilePath: string | undefined;
  private ownerRoots: string[] = [];
  private readonly initPromise: Promise<void>;
  private readonly onProjectsChanged: ((activeProjects: HostProject[]) => void) | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ProjectRegistryOptions) {
    this.projects = options.initialProjects.map((p) => ({ ...p }));
    this.revision = computeRevision(this.projects);
    this.projectsFilePath = options.projectsFilePath;
    this.onProjectsChanged = options.onProjectsChanged;
    const rawRoots =
      options.ownerRoots && options.ownerRoots.length > 0
        ? options.ownerRoots
        : this.projects.map((p) => dirname(p.path));
    this.initPromise = this.initRoots(rawRoots);
  }

  private async initRoots(rawRoots: readonly string[]) {
    const resolved: string[] = [];
    for (const root of rawRoots) {
      if (!root || !isAbsolute(root) || isUnsafeWindowsPath(root)) continue;
      try {
        const canonical = await realpath(root);
        if ((await stat(canonical)).isDirectory()) {
          const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
          if (!resolved.some((r) => (process.platform === "win32" ? r.toLowerCase() : r) === key)) {
            resolved.push(canonical);
          }
        }
      } catch {
        // Ignore unavailable roots.
      }
    }
    this.ownerRoots = resolved;
  }

  async ensureRoots(): Promise<readonly string[]> {
    await this.initPromise;
    return this.ownerRoots;
  }

  getRevision(): string {
    return this.revision;
  }

  async activeHostProjects(): Promise<HostProject[]> {
    const ready = new Set(
      (await this.listSummaries())
        .filter((item) => item.readiness === "ready")
        .map((item) => item.id),
    );
    return this.projects
      .filter((p) => ready.has(p.id))
      .map(({ id, displayName, path, cloudRepository, cloudGranted }) => ({
        id,
        displayName,
        path,
        ...(cloudRepository && cloudGranted !== false ? { cloudRepository } : {}),
      }));
  }

  async listSummaries(includeArchived = false): Promise<ProjectSummary[]> {
    const items = includeArchived ? this.projects : this.projects.filter((p) => !p.archived);
    return Promise.all(
      items.map(async (project) => {
        let readiness: "ready" | "missing" | "invalid" = "ready";
        try {
          const actual = await realpath(project.path);
          const same =
            process.platform === "win32"
              ? actual.toLowerCase() === project.path.toLowerCase()
              : actual === project.path;
          if (!same || !(await stat(actual)).isDirectory()) readiness = "invalid";
        } catch {
          readiness = "missing";
        }
        return {
          id: project.id,
          displayName: project.displayName,
          ...(project.archived ? { archived: true } : {}),
          ...(project.cloudRepository ? { cloudRepository: project.cloudRepository } : {}),
          ...(project.cloudRepository ? { cloudGranted: project.cloudGranted !== false } : {}),
          readiness,
        };
      }),
    );
  }

  async discover(
    requestedRoot?: string,
  ): Promise<{ roots: string[]; candidates: DiscoveredProject[] }> {
    const roots = [...(await this.ensureRoots())];
    if (
      requestedRoot !== undefined &&
      (isUnsafeWindowsPath(requestedRoot) || !isAbsolute(requestedRoot))
    ) {
      throw new ProjectRegistryError("invalid_root", "Root path is not permitted", 400);
    }
    const scanRoots = requestedRoot ? [resolve(requestedRoot)] : roots;
    const registeredPaths = new Set(
      this.projects.map((p) => (process.platform === "win32" ? p.path.toLowerCase() : p.path)),
    );
    const candidates: DiscoveredProject[] = [];
    const skipped = new Set([
      "node_modules",
      ".git",
      "dist",
      "build",
      ".next",
      ".turbo",
      "coverage",
    ]);

    for (const root of scanRoots) {
      if (isUnsafeWindowsPath(root) || !isAbsolute(root)) {
        throw new ProjectRegistryError("invalid_root", "Root path is not permitted", 400);
      }
      let canonicalRoot: string;
      try {
        canonicalRoot = await realpath(root);
      } catch {
        if (requestedRoot) {
          throw new ProjectRegistryError("root_not_found", "Requested root does not exist", 404);
        }
        continue;
      }
      if (!roots.some((allowed) => isSubpath(canonicalRoot, allowed))) {
        throw new ProjectRegistryError(
          "root_not_authorized",
          "Discovery root is outside owner-authorized workspace roots",
          403,
        );
      }

      const queue: Array<{ dir: string; depth: number }> = [{ dir: canonicalRoot, depth: 0 }];
      while (queue.length > 0 && candidates.length < 100) {
        const next = queue.shift();
        if (!next) continue;
        let entries: Dirent[];
        try {
          entries = await readdir(next.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        const hasGit = entries.some((e) => e.name === ".git");
        if (hasGit) {
          const canonicalDir = await realpath(next.dir).catch(() => next.dir);
          if (isSubpath(canonicalDir, canonicalRoot)) {
            const pathKey =
              process.platform === "win32" ? canonicalDir.toLowerCase() : canonicalDir;
            const gitOrigin = readGitOriginSync(canonicalDir);
            candidates.push({
              suggestedId: sanitizeId(basename(canonicalDir)),
              displayName: basename(canonicalDir),
              relativePath: relative(canonicalRoot, canonicalDir) || ".",
              path: canonicalDir,
              ...(gitOrigin ? { gitOrigin } : {}),
              alreadyRegistered: registeredPaths.has(pathKey),
            });
          }
          continue;
        }
        if (next.depth >= 3) continue;
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || skipped.has(entry.name)) continue;
          if (entry.name.startsWith(".")) continue;
          queue.push({ dir: join(next.dir, entry.name), depth: next.depth + 1 });
        }
      }
    }
    return { roots, candidates };
  }

  private async persistAtomic(nextProjects: RegisteredProject[]): Promise<void> {
    if (!this.projectsFilePath) return;
    const dir = dirname(this.projectsFilePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.projectsFilePath}.${process.pid}.${Date.now()}.tmp`;
    const bakPath = `${this.projectsFilePath}.bak`;
    const serialized = JSON.stringify(nextProjects, null, 2);
    await writeFile(tmpPath, serialized, "utf8");
    try {
      await copyFile(this.projectsFilePath, bakPath);
    } catch {
      // No existing projects.json yet.
    }
    await rename(tmpPath, this.projectsFilePath);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async register(input: {
    id?: string | undefined;
    displayName: string;
    path: string;
    cloudRepository?: string | undefined;
    expectedRevision?: string | undefined;
  }): Promise<{ revision: string; project: ProjectSummary }> {
    return this.enqueue(async () => {
      if (input.expectedRevision && input.expectedRevision !== this.revision) {
        throw new ProjectRegistryError(
          "revision_conflict",
          "Project registry changed; refresh before retrying",
          409,
        );
      }
      if (!isAbsolute(input.path) || isUnsafeWindowsPath(input.path)) {
        throw new ProjectRegistryError("invalid_path", "Project path is invalid or unsafe", 400);
      }
      let canonicalPath: string;
      try {
        canonicalPath = await realpath(input.path);
        if (!(await stat(canonicalPath)).isDirectory()) {
          throw new Error("not a directory");
        }
      } catch {
        throw new ProjectRegistryError("path_not_found", "Project directory does not exist", 400);
      }

      const roots = await this.ensureRoots();
      if (roots.length === 0 || !roots.some((root) => isSubpath(canonicalPath, root))) {
        throw new ProjectRegistryError(
          "path_not_authorized",
          "Project directory is outside owner-authorized roots",
          403,
        );
      }

      const pathKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
      const existingByPath = this.projects.find(
        (p) => (process.platform === "win32" ? p.path.toLowerCase() : p.path) === pathKey,
      );
      if (existingByPath) {
        throw new ProjectRegistryError(
          "duplicate_path",
          `Directory is already registered as '${existingByPath.id}'`,
          409,
        );
      }

      const baseId = sanitizeId(input.id ?? basename(canonicalPath));
      let id = baseId;
      let suffix = 2;
      while (this.projects.some((p) => p.id === id)) {
        if (input.id) {
          throw new ProjectRegistryError(
            "duplicate_id",
            `Project ID '${id}' already exists and cannot be retargeted`,
            409,
          );
        }
        id = `${baseId.slice(0, 58)}-${suffix++}`;
      }

      const detectedOrigin = readGitOriginSync(canonicalPath);
      const cloudRepository = input.cloudRepository?.toLowerCase();
      if (cloudRepository && detectedOrigin && cloudRepository !== detectedOrigin) {
        throw new ProjectRegistryError(
          "origin_mismatch",
          `Configured GitHub repository '${cloudRepository}' does not match origin '${detectedOrigin}'`,
          400,
        );
      }

      const created: RegisteredProject = {
        id,
        displayName: input.displayName.trim(),
        path: canonicalPath,
        ...(cloudRepository ? { cloudRepository, cloudGranted: true } : {}),
      };
      const next = [...this.projects, created];
      await this.persistAtomic(next);
      this.projects = next;
      this.revision = computeRevision(next);
      this.onProjectsChanged?.(await this.activeHostProjects());
      const [summary] = await this.listSummaries(true).then((list) =>
        list.filter((item) => item.id === id),
      );
      if (!summary) {
        throw new ProjectRegistryError("project_not_found", "Project was not found", 404);
      }
      return { revision: this.revision, project: summary };
    });
  }

  async update(
    projectId: string,
    input: {
      displayName?: string | undefined;
      archived?: boolean | undefined;
      expectedRevision?: string | undefined;
    },
  ): Promise<{ revision: string; project: ProjectSummary }> {
    return this.enqueue(async () => {
      if (input.expectedRevision && input.expectedRevision !== this.revision) {
        throw new ProjectRegistryError("revision_conflict", "Project registry changed", 409);
      }
      const index = this.projects.findIndex((p) => p.id === projectId);
      const current = index >= 0 ? this.projects[index] : undefined;
      if (!current) {
        throw new ProjectRegistryError("project_not_found", "Project was not found", 404);
      }
      const updated: RegisteredProject = {
        ...current,
        ...(input.displayName !== undefined ? { displayName: input.displayName.trim() } : {}),
        ...(input.archived !== undefined ? { archived: input.archived } : {}),
      };
      const next = this.projects.slice();
      next[index] = updated;
      await this.persistAtomic(next);
      this.projects = next;
      this.revision = computeRevision(next);
      this.onProjectsChanged?.(await this.activeHostProjects());
      const [summary] = await this.listSummaries(true).then((list) =>
        list.filter((item) => item.id === projectId),
      );
      if (!summary) {
        throw new ProjectRegistryError("project_not_found", "Project was not found", 404);
      }
      return { revision: this.revision, project: summary };
    });
  }

  async setCloudGrant(
    projectId: string,
    input: {
      enabled: boolean;
      repository?: string | undefined;
      expectedRevision?: string | undefined;
    },
  ): Promise<{ revision: string; project: ProjectSummary }> {
    return this.enqueue(async () => {
      if (input.expectedRevision && input.expectedRevision !== this.revision) {
        throw new ProjectRegistryError("revision_conflict", "Project registry changed", 409);
      }
      const index = this.projects.findIndex((p) => p.id === projectId);
      const current = index >= 0 ? this.projects[index] : undefined;
      if (!current) {
        throw new ProjectRegistryError("project_not_found", "Project was not found", 404);
      }
      const origin = readGitOriginSync(current.path);
      const repository = (input.repository ?? current.cloudRepository ?? origin)?.toLowerCase();
      if (input.enabled && !repository) {
        throw new ProjectRegistryError(
          "missing_origin",
          "Project has no verified GitHub origin for Cloud execution",
          400,
        );
      }
      if (input.enabled && origin && repository !== origin) {
        throw new ProjectRegistryError(
          "origin_mismatch",
          `Requested repository '${repository}' does not match canonical Git origin '${origin}'`,
          400,
        );
      }
      const updated: RegisteredProject = {
        ...current,
        ...(repository ? { cloudRepository: repository } : {}),
        cloudGranted: input.enabled,
      };
      const next = this.projects.slice();
      next[index] = updated;
      await this.persistAtomic(next);
      this.projects = next;
      this.revision = computeRevision(next);
      this.onProjectsChanged?.(await this.activeHostProjects());
      const [summary] = await this.listSummaries(true).then((list) =>
        list.filter((item) => item.id === projectId),
      );
      if (!summary) {
        throw new ProjectRegistryError("project_not_found", "Project was not found", 404);
      }
      return { revision: this.revision, project: summary };
    });
  }
}

export async function readProjectsFile(filePath: string): Promise<RegisteredProject[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RegisteredProject[]) : [];
  } catch {
    return [];
  }
}
