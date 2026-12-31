import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeRuntimeSupervisor } from "../src/fake-runtime.js";
import { createHostApp } from "../src/index.js";
import { canonicalizeConfiguredProjects } from "../src/projects/canonicalize.js";
import { InMemoryHostStore, SQLiteHostStore } from "../src/store.js";

function provide(root: string, kind: string, target: string, file: string): string {
  // Hosted Windows runners can expose TEMP via an 8.3 alias. Pass the canonical path.
  const tool = fileURLToPath(new URL("../../../scripts/provide-files.mjs", import.meta.url));
  return JSON.parse(
    execFileSync(process.execPath, [tool, realpathSync.native(root), kind, target, file], {
      encoding: "utf8",
    }),
  ).id;
}
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe("Attachments vault & artifact download security", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("uploads PNG/text drafts, pins to turn, serves with OWASP headers, and rejects active/malicious files", async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "rac-att-"));
    const vaultDir = mkdtempSync(join(realpathSync.native(tmpdir()), "rac-vault-test-"));
    dirs.push(root, vaultDir);
    writeFileSync(join(root, "report.txt"), "hello artifact", "utf8");
    const outsideFile = join(vaultDir, "secret.txt");
    writeFileSync(outsideFile, "outside", "utf8");

    const projects = await canonicalizeConfiguredProjects([
      { id: "proj-1", displayName: "Proj 1", path: root },
    ]);
    const app = await createHostApp({
      store: new InMemoryHostStore(),
      projects,
      vaultDirectory: vaultDir,
      supervisor: createFakeRuntimeSupervisor({ projects }),
      machineId: "test-host",
    });

    try {
      const s1 = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "c1", projectId: "proj-1", runtimeId: "fake" },
      });
      const s2 = await app.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "c2", projectId: "proj-1", runtimeId: "fake" },
      });
      const sessionId = (s1.json() as { session: { id: string } }).session.id;
      const otherSessionId = (s2.json() as { session: { id: string } }).session.id;

      // Reject HTML/SVG/EXE/empty
      const htmlRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/attachments`,
        headers: { "content-type": "text/html", "x-rac-filename": "evil.html" },
        payload: Buffer.from("<html><script>alert(1)</script></html>"),
      });
      expect(htmlRes.statusCode).toBe(415);

      const svgRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/attachments`,
        headers: { "content-type": "image/svg+xml", "x-rac-filename": "icon.svg" },
        payload: Buffer.from("<svg onload=alert(1)></svg>"),
      });
      expect(svgRes.statusCode).toBe(415);

      const emptyRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/attachments`,
        headers: { "content-type": "text/plain", "x-rac-filename": "empty.txt" },
        payload: Buffer.alloc(0),
      });
      expect(emptyRes.statusCode).toBe(400);

      // Upload valid PNG with traversal filename -> sanitized
      const pngRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/attachments`,
        headers: { "content-type": "image/png", "x-rac-filename": "../../shot:zone.png" },
        payload: PNG_HEADER,
      });
      expect(pngRes.statusCode).toBe(201);
      const { attachment } = pngRes.json() as {
        attachment: { id: string; displayName: string; mimeType: string; state: string };
      };
      expect(attachment.mimeType).toBe("image/png");
      expect(attachment.displayName).not.toContain("..");
      expect(attachment.displayName).not.toContain(":");
      expect(attachment.state).toBe("draft");

      // Cross-session IDOR download rejected
      const idorRes = await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${otherSessionId}/attachments/${attachment.id}/download`,
      });
      expect(idorRes.statusCode).toBe(404);

      // Attachment-only prompt pins attachment to turn
      const promptRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/prompts`,
        payload: { requestId: "p1", text: "", attachmentIds: [attachment.id] },
      });
      expect(promptRes.statusCode).toBe(202);

      // Download with OWASP security headers
      const dlRes = await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/attachments/${attachment.id}/download`,
      });
      expect(dlRes.statusCode).toBe(200);
      expect(dlRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(dlRes.headers["content-security-policy"]).toContain("sandbox");
      expect(dlRes.headers["content-disposition"]).toContain("attachment");

      // Neither external nor allowlisted project paths can be registered over HTTP.
      const escapeRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/artifacts`,
        payload: { path: outsideFile },
      });
      expect(escapeRes.statusCode).toBe(403);

      const artRes = await app.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/artifacts`,
        payload: { path: "report.txt" },
      });
      expect(artRes.statusCode).toBe(403);
      const list = `/api/v1/sessions/${sessionId}/artifacts`;
      expect((await app.inject({ url: list })).json().artifacts).toEqual([]);
      const artifact = {
        id: provide(vaultDir, "--attachment", attachment.id, join(root, "report.txt")),
      };
      expect((await app.inject({ url: list })).json().artifacts).toMatchObject([
        { id: artifact.id, displayName: "report.txt" },
      ]);
      const other = `/api/v1/sessions/${otherSessionId}/artifacts`;
      expect((await app.inject({ url: other })).json().artifacts).toEqual([]);
      expect((await app.inject({ url: `${other}/${artifact.id}/download` })).statusCode).toBe(404);
      writeFileSync(join(root, "report.txt"), "changed original");
      const artDl = await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/artifacts/${artifact.id}/download`,
      });
      expect(artDl.statusCode).toBe(200);
      expect(artDl.body).toBe("hello artifact");
      writeFileSync(join(vaultDir, "agent-outputs", `${artifact.id}.bin`), "HELLO ARTIFACT");
      expect((await app.inject({ url: `${list}/${artifact.id}/download` })).statusCode).toBe(404);
      writeFileSync(join(root, "viewer.html"), "<html>offline</html>");
      const viewer = provide(vaultDir, "--session", sessionId, join(root, "viewer.html"));
      const download = await app.inject({ url: `${list}/${viewer}/download` });
      expect(download.headers["content-type"]).toContain("application/octet-stream");
      expect(download.headers["content-security-policy"]).toContain("sandbox");
      expect(download.headers["content-disposition"]).toContain("attachment");
    } finally {
      await app.close();
    }
  }, 30_000);

  it("retains SQLite attachments and locally published files across host restarts", async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "rac-att-persist-"));
    const data = mkdtempSync(join(realpathSync.native(tmpdir()), "rac-vault-persist-"));
    const vaultDir = join(data, "vault");
    const dbFile = join(data, "host.sqlite");
    dirs.push(root, data);
    writeFileSync(join(root, "summary.txt"), "persisted artifact body", "utf8");

    const projects = await canonicalizeConfiguredProjects([
      { id: "proj-1", displayName: "Proj 1", path: root },
    ]);
    let sessionId = "";
    let attachmentId = "";
    let artifactId = "";

    const app1 = await createHostApp({
      store: new SQLiteHostStore({ filename: dbFile, projects }),
      projects,
      vaultDirectory: vaultDir,
      supervisor: createFakeRuntimeSupervisor({ projects }),
      machineId: "test-host",
    });
    try {
      const created = await app1.inject({
        method: "POST",
        url: "/api/v1/sessions",
        payload: { requestId: "persist-1", projectId: "proj-1", runtimeId: "fake" },
      });
      sessionId = created.json<{ session: { id: string } }>().session.id;

      artifactId = provide(vaultDir, "--session", sessionId, join(root, "summary.txt"));
      const draftRes = await app1.inject({
        method: "POST",
        url: `/api/v1/sessions/${sessionId}/attachments`,
        headers: { "content-type": "image/png", "x-rac-filename": "persisted.png" },
        payload: PNG_HEADER,
      });
      expect(draftRes.statusCode).toBe(201);
      attachmentId = draftRes.json<{ attachment: { id: string } }>().attachment.id;
    } finally {
      await app1.close();
    }

    const app2 = await createHostApp({
      store: new SQLiteHostStore({ filename: dbFile, projects }),
      projects,
      vaultDirectory: vaultDir,
      supervisor: createFakeRuntimeSupervisor({ projects }),
      machineId: "test-host",
    });
    try {
      const attDl = await app2.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/attachments/${attachmentId}/download`,
      });
      expect(attDl.statusCode).toBe(200);
      expect(attDl.rawPayload).toEqual(PNG_HEADER);

      const artifactsRes = await app2.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/artifacts`,
      });
      expect(artifactsRes.statusCode).toBe(200);
      expect(artifactsRes.json<{ artifacts: Array<{ id: string }> }>().artifacts).toHaveLength(1);

      const artDl = await app2.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/artifacts/${artifactId}/download`,
      });
      expect(artDl.statusCode).toBe(200);
      expect(artDl.body).toBe("persisted artifact body");
    } finally {
      await app2.close();
    }
  }, 30_000);
});
