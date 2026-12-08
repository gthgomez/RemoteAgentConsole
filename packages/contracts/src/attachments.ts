import { z } from "zod";

export const attachmentStateSchema = z.enum(["draft", "accepted", "rejected", "expired"]);
export type AttachmentState = z.infer<typeof attachmentStateSchema>;

export const attachmentDispositionSchema = z.enum([
  "model-image",
  "embedded-context",
  "staged-file",
  "file-only",
]);
export type AttachmentDisposition = z.infer<typeof attachmentDispositionSchema>;

export const attachmentSummarySchema = z
  .object({
    id: z.uuid(),
    sessionId: z.string().min(1),
    projectId: z.string().min(1),
    displayName: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(128),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    state: attachmentStateSchema,
    disposition: attachmentDispositionSchema,
    createdAt: z.string(),
    turnId: z.string().min(1).optional(),
  })
  .strict();
export type AttachmentSummary = z.infer<typeof attachmentSummarySchema>;

export const uploadReceiptSchema = z
  .object({
    attachment: attachmentSummarySchema,
  })
  .strict();
export type UploadReceipt = z.infer<typeof uploadReceiptSchema>;

export const artifactSummarySchema = z
  .object({
    id: z.uuid(),
    sessionId: z.string().min(1),
    projectId: z.string().min(1),
    displayName: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(128),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.string(),
  })
  .strict();
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export const registerArtifactRequestSchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    displayName: z.string().trim().min(1).max(255).optional(),
  })
  .strict();
export type RegisterArtifactRequest = z.infer<typeof registerArtifactRequestSchema>;

export const attachmentLimits = {
  maxPerTurn: 8,
  maxImageBytes: 10 * 1024 * 1024,
  maxDocumentBytes: 25 * 1024 * 1024,
  maxTurnTotalBytes: 50 * 1024 * 1024,
} as const;
