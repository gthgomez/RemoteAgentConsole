import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export interface ConfiguredProject {
  id: string;
  displayName: string;
  path: string;
  cloudRepository?: string;
  worktreeRoot?: string;
}

export function samePath(left: string, right: string): boolean {
  return relative(left, right) === "";
}

function containsPath(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return !isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`);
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
    let worktreeRoot: string | undefined;
    if (project.worktreeRoot !== undefined) {
      if (!isAbsolute(project.worktreeRoot))
        throw new Error(`Configured worktree root for ID '${id}' must be absolute`);
      worktreeRoot = await realpath(project.worktreeRoot).catch(() => "");
      if (!worktreeRoot || !(await stat(worktreeRoot).catch(() => undefined))?.isDirectory())
        throw new Error(`Configured worktree root for ID '${id}' must be an existing directory`);
      if (!samePath(worktreeRoot, project.worktreeRoot))
        throw new Error(`Configured worktree root for ID '${id}' must use its canonical path`);
    }
    canonicalProjects.push({
      ...project,
      id,
      displayName,
      path: canonicalPath,
      ...(worktreeRoot && { worktreeRoot }),
    });
  }

  for (const { id, worktreeRoot } of canonicalProjects) {
    if (
      worktreeRoot &&
      canonicalProjects.some(
        ({ path }) => containsPath(path, worktreeRoot) || containsPath(worktreeRoot, path),
      )
    )
      throw new Error(
        `Configured worktree root for ID '${id}' must be outside the allowlisted project directories`,
      );
  }

  return canonicalProjects;
}
