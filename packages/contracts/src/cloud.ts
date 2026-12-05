import { z } from "zod";

export const cloudHeader = "x-rac-execution";
export const cloudIdSchema = z.uuid();
export const cloudRepositorySchema = z
  .string()
  .regex(/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i);
export const cloudBranchSchema = z
  .string()
  .max(160)
  .regex(/^[a-z\d][a-z\d._/-]*$/i)
  .refine(
    (value) =>
      !value.includes("..") &&
      value
        .split("/")
        .every(
          (part) =>
            part.length > 0 &&
            !part.startsWith(".") &&
            !part.endsWith(".") &&
            !part.endsWith(".lock"),
        ),
  );
export const cloudModelSchema = z
  .string()
  .regex(/^[a-z\d][a-z\d._-]*\/[a-z\d][a-z\d._-]*$/i)
  .max(120);
export const cloudEffortSchema = z.enum(["low", "medium", "high", "max"]);
export const cloudSettingsSchema = z
  .object({
    model: cloudModelSchema.optional(),
    effort: cloudEffortSchema.optional(),
  })
  .strict();
export type CloudSettings = z.infer<typeof cloudSettingsSchema>;

export const cloudStateSchema = z.enum([
  "draft",
  "submitting",
  "submitted",
  "provisioning",
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "expired",
  "stopping",
  "unknown",
]);
export type CloudState = z.infer<typeof cloudStateSchema>;

export const cloudSessionSchema = z
  .object({
    location: z.literal("cloud"),
    repository: cloudRepositorySchema,
    baseBranch: cloudBranchSchema.optional(),
    localChangesExcluded: z.boolean().optional(),
    agentBranch: cloudBranchSchema.optional(),
    state: cloudStateSchema,
    settings: cloudSettingsSchema,
    lastSyncAt: z.iso.datetime().optional(),
    prUrl: z.url().optional(),
    issue: z.string().max(320).optional(),
    deliveryUnconfirmed: z.boolean().optional(),
    awaitingFollowUp: z
      .object({ previousState: cloudStateSchema, acceptedAt: z.iso.datetime() })
      .strict()
      .optional(),
  })
  .strict();
export type CloudSession = z.infer<typeof cloudSessionSchema>;

export const cloudCreateSchema = z
  .object({
    location: z.literal("cloud"),
    baseBranch: cloudBranchSchema.optional(),
    sessionId: cloudIdSchema.optional(),
    settings: cloudSettingsSchema.optional(),
  })
  .strict();
export type CloudCreate = z.infer<typeof cloudCreateSchema>;

export const cloudProjectSchema = z.discriminatedUnion("available", [
  z
    .object({
      available: z.literal(false),
      reason: z.string().max(320),
    })
    .strict(),
  z
    .object({
      available: z.literal(true),
      repository: cloudRepositorySchema,
      branch: cloudBranchSchema.nullable(),
      dirty: z.boolean(),
      version: z.string().max(40),
      models: z
        .array(z.object({ id: cloudModelSchema, label: z.string().max(120) }).strict())
        .max(500),
    })
    .strict(),
]);
export type CloudProject = z.infer<typeof cloudProjectSchema>;

export const cloudDiscoverySchema = z
  .object({
    sessions: z.array(z.object({ id: cloudIdSchema, state: cloudStateSchema }).strict()).max(500),
  })
  .strict();
export type CloudDiscovery = z.infer<typeof cloudDiscoverySchema>;

export const cloudStopSchema = z.object({ requestId: z.string().trim().min(1).max(240) }).strict();
export const cloudReviewSchema = z
  .object({ expectedSequence: z.number().int().positive() })
  .strict();
export const cloudPromptLimit = 8_000;

export function cloudIsWorking(state: CloudState) {
  return (
    state === "submitting" ||
    state === "submitted" ||
    state === "provisioning" ||
    state === "starting" ||
    state === "running" ||
    state === "stopping"
  );
}
