import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeRuntimeSupervisor } from "../src/fake-runtime.js";
import { createHostApp } from "../src/index.js";
import { ProjectRegistryService } from "../src/projects/registry.js";
import { InMemoryHostStore } from "../src/store.js";

describe("ProjectRegistryService & host registry routes", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers git repos, registers atomically, enforces revisions, and live-reloads", async () => {
    const root = mkdtempSync(join(tmpdir(), "rac-registry-"));
    dirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    mkdirSync(join(repoA, ".git"), { recursive: true });
    mkdirSync(join(repoB, ".git"), { recursive: true });

    const projectsFile = join(root, "projects.json");
    const initial = [{ id: "repo-a", displayName: "Repo A", path: repoA }];
    const store = new InMemoryHostStore();
    const supervisor = createFakeRuntimeSupervisor({ projects: initial });
    const app = await createHostApp({
      store,
      projects: initial,
      projectsFilePath: projectsFile,
      ownerRoots: [root],
      supervisor,
      machineId: "test-host",
    });

    try {
      const discoverRes = await app.inject({ method: "GET", url: "/api/v1/projects/discover" });
      expect(discoverRes.statusCode).toBe(200);
      const discovered = discoverRes.json() as {
        candidates: Array<{ displayName: string; path: string; alreadyRegistered: boolean }>;
      };
      expect(discovered.candidates.length).toBe(2);
      const candidateB = discovered.candidates.find((c) => c.displayName === "repo-b");
      expect(candidateB?.alreadyRegistered).toBe(false);

      const regRes = await app.inject({ method: "GET", url: "/api/v1/projects/registry" });
      expect(regRes.statusCode).toBe(200);
      const { revision } = regRes.json() as { revision: string };

      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { displayName: "Repo B", path: candidateB!.path, expectedRevision: revision },
      });
      expect(createRes.statusCode).toBe(201);

      // Stale revision is rejected
      const staleRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { displayName: "Dup", path: repoB, expectedRevision: revision },
      });
      expect(staleRes.statusCode).toBe(409);

      // Live reload makes repo-b immediately available on /api/v1/projects without restart
      const projectsRes = await app.inject({ method: "GET", url: "/api/v1/projects" });
      expect(projectsRes.statusCode).toBe(200);
      const list = projectsRes.json() as { projects: Array<{ id: string; displayName: string }> };
      expect(list.projects.some((p) => p.displayName === "Repo B")).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("rejects traversal and unauthorized roots", async () => {
    const root = mkdtempSync(join(tmpdir(), "rac-registry-sec-"));
    dirs.push(root);
    const service = new ProjectRegistryService({
      initialProjects: [],
      ownerRoots: [root],
    });
    await expect(
      service.register({ displayName: "Bad", path: "\\\\server\\share" }),
    ).rejects.toThrow(/invalid or unsafe/i);
    await expect(service.discover(join(root, "..", "outside"))).rejects.toThrow(/does not exist/i);
    await expect(service.discover(join(root, ".."))).rejects.toThrow(
      /outside owner-authorized workspace roots/i,
    );
  });
});
