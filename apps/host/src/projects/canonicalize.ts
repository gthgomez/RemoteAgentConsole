import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface ConfiguredProject {
  id: string;
  displayName: string;
  path: string;
  cloudRepository?: string;
  archived?: boolean;
  cloudGranted?: boolean;
}

export interface StartupProjectsResult {
  active: ConfiguredProject[];
  registered: ConfiguredProject[];
  warnings: string[];
}

/** Validates configured allowlist entries and replaces paths with their canonical directory paths. */
export async function canonicalizeConfiguredProjects(
  projects: readonly ConfiguredProject[],
): Promise<ConfiguredProject[]> {
  const seenIds = new Set<string>();
  const seenPaths = new Map<string, string>();
  const canonicalProjects: ConfiguredProject[] = [];

  for (const project of projects) {
    const id = project.id.trim();
    const displayName = project.displayName.trim();
    if (!id) throw new Error("Configured project IDs must not be empty");
    if (!displayName) throw new Error(`Configured project name for ID '${id}' must not be empty`);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate project ID: ${id}`);
    }
    seenIds.add(id);

    if (!isAbsolute(project.path)) {
      throw new Error(`Configured project path for ID '${id}' must be absolute`);
    }

    let canonicalPath: string;
    try {
      canonicalPath = await realpath(project.path);
    } catch {
      throw new Error(
        `Configured project path for ID '${id}' does not exist or cannot be resolved`,
      );
    }

    let isDirectory: boolean;
    try {
      isDirectory = (await stat(canonicalPath)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new Error(`Configured project path for ID '${id}' must be a directory`);
    }

    const pathKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
    const existingId = seenPaths.get(pathKey);
    if (existingId) {
      throw new Error(
        `Configured projects '${existingId}' and '${id}' resolve to the same canonical path`,
      );
    }
    seenPaths.set(pathKey, id);
    canonicalProjects.push({ ...project, id, displayName, path: canonicalPath });
  }

  return canonicalProjects;
}

/**
 * Resolves configured projects for server startup without aborting on missing folders,
 * while retaining archived projects for restoration and preserving registry metadata.
 */
export async function canonicalizeStartupProjects(
  projects: readonly ConfiguredProject[],
): Promise<StartupProjectsResult> {
  const seenIds = new Set<string>();
  const seenPaths = new Map<string, string>();
  const active: ConfiguredProject[] = [];
  const registered: ConfiguredProject[] = [];
  const warnings: string[] = [];

  for (const project of projects) {
    const id = project.id.trim();
    const displayName = project.displayName.trim();
    if (!id || !displayName || !isAbsolute(project.path)) {
      warnings.push(`Skipped invalid configured project entry '${project.id || "(empty)"}'`);
      continue;
    }
    if (seenIds.has(id)) {
      warnings.push(`Skipped duplicate configured project ID '${id}'`);
      continue;
    }
    seenIds.add(id);

    let canonicalPath = project.path;
    let availableDir = false;
    try {
      const resolved = await realpath(project.path);
      if ((await stat(resolved)).isDirectory()) {
        canonicalPath = resolved;
        availableDir = true;
      } else {
        warnings.push(`Configured project '${id}' path is not a directory: ${project.path}`);
      }
    } catch {
      warnings.push(`Configured project '${id}' path is currently missing: ${project.path}`);
    }

    const pathKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
    const existingId = seenPaths.get(pathKey);
    if (existingId) {
      warnings.push(
        `Configured projects '${existingId}' and '${id}' resolve to the same path; skipped duplicate '${id}'`,
      );
      continue;
    }
    seenPaths.set(pathKey, id);

    const normalized: ConfiguredProject = {
      ...project,
      id,
      displayName,
      path: canonicalPath,
    };
    registered.push(normalized);
    if (availableDir && !normalized.archived) {
      active.push({
        id: normalized.id,
        displayName: normalized.displayName,
        path: normalized.path,
        ...(normalized.cloudRepository && normalized.cloudGranted !== false
          ? { cloudRepository: normalized.cloudRepository }
          : {}),
      });
    }
  }

  return { active, registered, warnings };
}
