import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync, statSync } from "node:fs";
import { mkdir, open, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type ArtifactSummary,
  type AttachmentDisposition,
  type AttachmentSummary,
  attachmentLimits,
} from "@remote-agent-console/contracts";
import type { HostStore } from "../store.js";

export class AttachmentVaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

const blockedExtensions = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".msi",
  ".dll",
  ".scr",
  ".hta",
  ".jar",
  ".com",
  ".pif",
  ".html",
  ".htm",
  ".svg",
]);

const reservedWindowsNames = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export function sanitizeFilename(raw: string): string {
  const base = [...basename(raw.replace(/\\/g, "/"))]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f || '<>:"/\\|?*'.includes(ch) ? "_" : ch;
    })
    .join("")
    .trim();
  const safe =
    !base || base === "." || base === ".." || reservedWindowsNames.test(base)
      ? `file-${randomUUID().slice(0, 8)}`
      : base;
  return safe.slice(0, 200);
}

function isLikelyText(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false;
  }
  const head = sample.toString("utf8").trimStart().slice(0, 256).toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<svg")) {
    return false;
  }
  return true;
}

export function detectSafeMimeType(
  buf: Buffer,
  filename: string,
  declaredMime?: string,
): { mimeType: string; isImage: boolean } {
  const ext = extname(filename).toLowerCase();
  if (blockedExtensions.has(ext) && ext !== ".js") {
    throw new AttachmentVaultError("blocked_file_type", `File type '${ext}' is not permitted`, 415);
  }
  const normalizedDeclared = declaredMime?.toLowerCase().split(";", 1)[0]?.trim();
  if (normalizedDeclared === "text/html" || normalizedDeclared === "image/svg+xml") {
    throw new AttachmentVaultError(
      "blocked_file_type",
      "Active HTML/SVG uploads are not permitted",
      415,
    );
  }

  // Magic-byte signatures
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: "image/png", isImage: true };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", isImage: true };
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return { mimeType: "image/gif", isImage: true };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", isImage: true };
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { mimeType: "application/pdf", isImage: false };
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05)
  ) {
    const officeMap: Record<string, string> = {
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ".zip": "application/zip",
    };
    return { mimeType: officeMap[ext] ?? "application/zip", isImage: false };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return { mimeType: "audio/wav", isImage: false };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return { mimeType: "audio/ogg", isImage: false };
  }
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0)
  ) {
    return { mimeType: "audio/mpeg", isImage: false };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return { mimeType: ext === ".m4a" ? "audio/mp4" : "video/mp4", isImage: false };
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mimeType: "video/webm", isImage: false };
  }
  if (isLikelyText(buf)) {
    const textMimes: Record<string, string> = {
      ".md": "text/markdown",
      ".csv": "text/csv",
      ".json": "application/json",
      ".ts": "text/plain",
      ".tsx": "text/plain",
      ".js": "text/plain",
      ".py": "text/plain",
      ".log": "text/plain",
      ".txt": "text/plain",
    };
    return { mimeType: textMimes[ext] ?? "text/plain", isImage: false };
  }

  throw new AttachmentVaultError(
    "unsupported_media_type",
    "Unsupported or malformed file content",
    415,
  );
}

export interface StoredAttachmentRecord {
  summary: AttachmentSummary;
  filePath: string;
}

export interface StoredArtifactRecord {
  summary: ArtifactSummary;
  filePath: string;
}

function sameFilePath(a: string, b: string) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

function storedFile(dir: string, record: StoredAttachmentRecord | StoredArtifactRecord) {
  try {
    const { id, sizeBytes } = record.summary;
    if (!/^[a-f\d-]{36}$/i.test(id)) return undefined;
    const directory = realpathSync(dir);
    const expected = join(realpathSync(dirname(dir)), basename(dir));
    const file = realpathSync(record.filePath);
    if (!sameFilePath(directory, expected) || !sameFilePath(file, join(expected, `${id}.bin`)))
      return undefined;
    const info = statSync(file);
    return info.isFile() && info.nlink === 1 && info.size === sizeBytes
      ? { file, info }
      : undefined;
  } catch {
    return undefined;
  }
}

export class AttachmentVault {
  private readonly attachments = new Map<string, StoredAttachmentRecord>();
  private readonly artifacts = new Map<string, StoredArtifactRecord>();
  private readonly attachmentsDir: string;
  private readonly artifactsDir: string;
  private readonly store: HostStore | undefined;

  constructor(rootDir: string, store?: HostStore) {
    this.attachmentsDir = join(rootDir, "attachments");
    this.artifactsDir = join(rootDir, "artifacts");
    this.store = store;
    if (store) {
      for (const record of store.listAttachmentRecords()) {
        if (storedFile(this.attachmentsDir, record)) {
          this.attachments.set(record.summary.id, { ...record });
        }
      }
      for (const record of store.listArtifactRecords()) {
        if (storedFile(this.artifactsDir, record)) {
          this.artifacts.set(record.summary.id, { ...record });
        }
      }
    }
  }

  async saveDraft(input: {
    sessionId: string;
    projectId: string;
    filename: string;
    declaredMime?: string;
    data: Buffer;
    dispositionHint?: AttachmentDisposition;
  }): Promise<AttachmentSummary> {
    const displayName = sanitizeFilename(input.filename);
    const { mimeType, isImage } = detectSafeMimeType(input.data, displayName, input.declaredMime);
    const maxBytes = isImage ? attachmentLimits.maxImageBytes : attachmentLimits.maxDocumentBytes;
    if (input.data.length === 0) {
      throw new AttachmentVaultError("empty_file", "Empty files cannot be attached", 400);
    }
    if (input.data.length > maxBytes) {
      throw new AttachmentVaultError(
        "file_too_large",
        `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
        413,
      );
    }

    const id = randomUUID();
    const sha256 = createHash("sha256").update(input.data).digest("hex");
    await mkdir(this.attachmentsDir, { recursive: true });
    const tmpPath = join(this.attachmentsDir, `${id}.tmp`);
    const finalPath = join(this.attachmentsDir, `${id}.bin`);
    await writeFile(tmpPath, input.data, { mode: 0o600 });
    await rename(tmpPath, finalPath);

    const disposition: AttachmentDisposition =
      input.dispositionHint ??
      (isImage
        ? "model-image"
        : mimeType.startsWith("text/") || mimeType === "application/json"
          ? "embedded-context"
          : "staged-file");

    const summary: AttachmentSummary = {
      id,
      sessionId: input.sessionId,
      projectId: input.projectId,
      displayName,
      mimeType,
      sizeBytes: input.data.length,
      sha256,
      state: "draft",
      disposition,
      createdAt: new Date().toISOString(),
    };
    const record = { summary, filePath: finalPath };
    this.attachments.set(id, record);
    this.store?.saveAttachmentRecord(record);
    return summary;
  }

  pinToTurn(
    sessionId: string,
    attachmentIds: readonly string[],
    turnId: string,
  ): StoredAttachmentRecord[] {
    if (attachmentIds.length > attachmentLimits.maxPerTurn) {
      throw new AttachmentVaultError(
        "too_many_attachments",
        `At most ${attachmentLimits.maxPerTurn} attachments per turn are allowed`,
        400,
      );
    }
    const seen = new Set<string>();
    const records: StoredAttachmentRecord[] = [];
    let totalBytes = 0;
    for (const id of attachmentIds) {
      if (seen.has(id)) {
        throw new AttachmentVaultError("duplicate_attachment", "Duplicate attachment ID", 400);
      }
      seen.add(id);
      const record = this.attachments.get(id);
      if (
        !record ||
        record.summary.sessionId !== sessionId ||
        !storedFile(this.attachmentsDir, record)
      ) {
        throw new AttachmentVaultError("attachment_not_found", "Attachment was not found", 404);
      }
      if (record.summary.state !== "draft") {
        throw new AttachmentVaultError(
          "attachment_already_bound",
          "Attachment is already bound to a turn or expired",
          409,
        );
      }
      totalBytes += record.summary.sizeBytes;
      if (totalBytes > attachmentLimits.maxTurnTotalBytes) {
        throw new AttachmentVaultError(
          "turn_attachments_too_large",
          "Combined attachments exceed the 50 MiB per-turn limit",
          413,
        );
      }
      records.push(record);
    }
    for (const record of records) {
      record.summary = { ...record.summary, state: "accepted", turnId };
      this.store?.saveAttachmentRecord(record);
    }
    return records;
  }

  async deleteDraft(sessionId: string, attachmentId: string): Promise<boolean> {
    const record = this.attachments.get(attachmentId);
    if (!record || record.summary.sessionId !== sessionId) return false;
    if (record.summary.state !== "draft") {
      throw new AttachmentVaultError(
        "attachment_not_removable",
        "Accepted attachments cannot be deleted as drafts",
        409,
      );
    }
    this.attachments.delete(attachmentId);
    this.store?.deleteAttachmentRecord(attachmentId);
    await unlink(record.filePath).catch(() => {});
    return true;
  }

  getAttachment(sessionId: string, attachmentId: string): StoredAttachmentRecord | undefined {
    const record = this.attachments.get(attachmentId);
    if (!record || record.summary.sessionId !== sessionId) return undefined;
    return record;
  }

  async registerArtifact(input: {
    sessionId: string;
    projectId: string;
    projectRoot: string;
    requestedPath: string;
    displayName?: string | undefined;
  }): Promise<ArtifactSummary> {
    if (input.requestedPath.includes("\0")) {
      throw new AttachmentVaultError("invalid_path", "Invalid artifact path", 400);
    }
    const canonicalRoot = await realpath(input.projectRoot).catch(() => "");
    if (!sameFilePath(canonicalRoot, resolve(input.projectRoot))) {
      throw new AttachmentVaultError(
        "project_changed",
        "The approved project directory changed",
        409,
      );
    }
    const candidate = isAbsolute(input.requestedPath)
      ? resolve(input.requestedPath)
      : resolve(canonicalRoot, input.requestedPath);
    let canonicalFile: string;
    try {
      canonicalFile = await realpath(candidate);
    } catch {
      throw new AttachmentVaultError("artifact_not_found", "Artifact file was not found", 404);
    }
    const normRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    const normFile = process.platform === "win32" ? canonicalFile.toLowerCase() : canonicalFile;
    const rel = relative(normRoot, normFile);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new AttachmentVaultError(
        "artifact_outside_project",
        "Artifact path escapes the authorized project directory",
        403,
      );
    }
    const handle = await open(canonicalFile, readFlags).catch(() => undefined);
    if (!handle)
      throw new AttachmentVaultError("artifact_not_found", "Artifact file was not found", 404);
    let buf: Buffer;
    try {
      const info = await handle.stat();
      const currentPath = await realpath(candidate).catch(() => "");
      const current = await stat(currentPath).catch(() => undefined);
      const currentRoot = await realpath(input.projectRoot).catch(() => "");
      if (
        !sameFilePath(currentRoot, canonicalRoot) ||
        !sameFilePath(currentPath, canonicalFile) ||
        !current ||
        current.dev !== info.dev ||
        current.ino !== info.ino
      ) {
        throw new AttachmentVaultError(
          "artifact_changed",
          "Artifact location changed while opening",
          409,
        );
      }
      if (!info.isFile() || info.nlink !== 1)
        throw new AttachmentVaultError(
          "invalid_artifact",
          "Artifact must be an ordinary file",
          400,
        );
      if (info.size > attachmentLimits.maxDocumentBytes)
        throw new AttachmentVaultError("artifact_too_large", "Artifact exceeds size limit", 413);
      const chunks: Buffer[] = [];
      for await (const chunk of handle.createReadStream({
        end: attachmentLimits.maxDocumentBytes,
        autoClose: false,
      }))
        chunks.push(chunk);
      buf = Buffer.concat(chunks);
      if (buf.length > attachmentLimits.maxDocumentBytes)
        throw new AttachmentVaultError("artifact_too_large", "Artifact exceeds size limit", 413);
    } finally {
      await handle.close();
    }
    const displayName = sanitizeFilename(input.displayName ?? basename(canonicalFile));
    const ext = extname(displayName).toLowerCase();
    const mimeType =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".pdf"
            ? "application/pdf"
            : ext === ".zip"
              ? "application/zip"
              : "application/octet-stream";

    const id = randomUUID();
    const sha256 = createHash("sha256").update(buf).digest("hex");
    await mkdir(this.artifactsDir, { recursive: true });
    const finalPath = join(this.artifactsDir, `${id}.bin`);
    await writeFile(finalPath, buf, { mode: 0o600 });
    const summary: ArtifactSummary = {
      id,
      sessionId: input.sessionId,
      projectId: input.projectId,
      displayName,
      mimeType,
      sizeBytes: buf.length,
      sha256,
      createdAt: new Date().toISOString(),
    };
    const record = { summary, filePath: finalPath };
    this.artifacts.set(id, record);
    this.store?.saveArtifactRecord(record);
    return summary;
  }

  listArtifacts(sessionId: string): ArtifactSummary[] {
    return [...this.artifacts.values()]
      .filter((item) => item.summary.sessionId === sessionId)
      .map((item) => item.summary);
  }

  getArtifact(sessionId: string, artifactId: string): StoredArtifactRecord | undefined {
    const record = this.artifacts.get(artifactId);
    if (!record || record.summary.sessionId !== sessionId) return undefined;
    return record;
  }

  async openDownload(record: StoredAttachmentRecord | StoredArtifactRecord) {
    const dir = "state" in record.summary ? this.attachmentsDir : this.artifactsDir;
    const checked = storedFile(dir, record);
    if (!checked) return undefined;
    const handle = await open(checked.file, readFlags).catch(() => undefined);
    if (!handle) return undefined;
    try {
      const info = await handle.stat();
      const current = storedFile(dir, record);
      if (
        current &&
        info.dev === current.info.dev &&
        info.ino === current.info.ino &&
        info.isFile() &&
        info.nlink === 1 &&
        info.size === record.summary.sizeBytes
      ) {
        return handle.createReadStream();
      }
    } catch {
      // The file became unavailable between validation and open.
    }
    await handle.close().catch(() => {});
    return undefined;
  }
}
