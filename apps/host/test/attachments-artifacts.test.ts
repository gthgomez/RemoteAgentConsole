import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeRuntimeSupervisor } from "../src/fake-runtime.js";
import { createHostApp } from "../src/index.js";
import { InMemoryHostStore } from "../src/store.js";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe("Attachments vault & artifact download security", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads PNG/text drafts, pins to turn, serves with OWASP headers, and rejects active/malicious files", async () => {
    const root = mkdtempSync(join(tmpdir(), "rac-att-"));
    const vaultDir = mkdtempSync(join(tmpdir(), "rac-vault-test-"));
    dirs.push(root, vaultDir);
    writeFileSync(join(root, "report.txt"), "hello artifact", "utf8");
    const outsideFile = join(vaultDir, "secret.txt");
    writeFileSync(outsideFile, "outside", "utf8");

    const projects = [{ id: "proj-1", displayName: "Proj 1", path: root }];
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

      // Artifact containment: reject escape, allow project file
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
      expect(artRes.statusCode).toBe(201);
      const { artifact } = artRes.json() as { artifact: { id: string; displayName: string } };

      const artDl = await app.inject({
        method: "GET",
        url: `/api/v1/sessions/${sessionId}/artifacts/${artifact.id}/download`,
      });
      expect(artDl.statusCode).toBe(200);
      expect(artDl.body).toBe("hello artifact");
    } finally {
      await app.close();
    }
  });
});
