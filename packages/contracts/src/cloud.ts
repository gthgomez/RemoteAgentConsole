import { z } from "zod";

export const cloudHeader = "x-rac-execution";
export const cloudDetailsHeader = "x-rac-cloud-details";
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
    targetSha: z
      .string()
      .regex(/^[a-f\d]{40,64}$/i)
      .optional(),
    localChangesExcluded: z.boolean().optional(),
    agentBranch: cloudBranchSchema.optional(),
    state: cloudStateSchema,
    settings: cloudSettingsSchema,
    lastSyncAt: z.iso.datetime().optional(),
    stopRequestedAt: z.iso.datetime().optional(),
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
    expectedSha: z
      .string()
      .regex(/^[a-f\d]{40,64}$/i)
      .optional(),
    sessionId: cloudIdSchema.optional(),
    settings: cloudSettingsSchema.optional(),
  })
  .strict();
export type CloudCreate = z.infer<typeof cloudCreateSchema>;

export const cloudSyncStateSchema = z
  .object({
    workingTreeDirty: z.boolean(),
    untrackedFiles: z.boolean(),
    unpushedCommits: z.number().int().nonnegative().nullable(),
    behindCommits: z.number().int().nonnegative().nullable(),
    diverged: z.boolean(),
    localOnlyBranch: z.boolean(),
    remoteBranchMissing: z.boolean(),
    remoteVerified: z.boolean(),
    resolvedSha: z
      .string()
      .regex(/^[a-f\d]{40,64}$/i)
      .optional(),
    verificationError: z.string().max(320).optional(),
  })
  .strict();
export type CloudSyncState = z.infer<typeof cloudSyncStateSchema>;

export const cloudBranchEntrySchema = z
  .object({
    name: cloudBranchSchema,
    sha: z
      .string()
      .regex(/^[a-f\d]{40,64}$/i)
      .optional(),
    isDefault: z.boolean().optional(),
    isLocalCurrent: z.boolean().optional(),
  })
  .strict();
export type CloudBranchEntry = z.infer<typeof cloudBranchEntrySchema>;

export const cloudUnavailableCodeSchema = z.enum([
  "missing_grant",
  "not_git_root",
  "origin_mismatch",
  "controller_missing",
  "auth_required",
  "env_blocked",
  "directory_changed",
  "unknown",
]);
export type CloudUnavailableCode = z.infer<typeof cloudUnavailableCodeSchema>;

export const cloudProjectSchema = z.discriminatedUnion("available", [
  z
    .object({
      available: z.literal(false),
      reason: z.string().max(320),
      code: cloudUnavailableCodeSchema.optional(),
      checkedAt: z.iso.datetime().optional(),
      detectedRepository: cloudRepositorySchema.optional(),
    })
    .strict(),
  z
    .object({
      available: z.literal(true),
      repository: cloudRepositorySchema,
      branch: cloudBranchSchema.nullable(),
      defaultBranch: cloudBranchSchema.nullable().optional(),
      defaultBranchSource: z.enum(["remote", "local_origin_head", "unknown"]).optional(),
      localBranch: cloudBranchSchema.nullable().optional(),
      branches: z.array(cloudBranchEntrySchema).max(250).optional(),
      sync: cloudSyncStateSchema.optional(),
      checkedAt: z.iso.datetime().optional(),
      dirty: z.boolean(),
      version: z.string().max(40),
      models: z
        .array(z.object({ id: cloudModelSchema, label: z.string().max(120) }).strict())
        .max(500),
    })
    .strict(),
]);
export type CloudProject = z.infer<typeof cloudProjectSchema>;

export const cloudReadinessSchema = z
  .object({
    checkedAt: z.iso.datetime(),
    controller: z
      .object({
        status: z.enum(["ready", "unavailable", "version_mismatch", "env_blocked", "unknown"]),
        version: z.string().max(40).optional(),
        source: z.enum(["configured", "host_controller", "path", "none"]),
        message: z.string().max(320).optional(),
      })
      .strict(),
    authentication: z
      .object({
        state: z.enum(["confirmed", "required", "expired", "unavailable", "unknown"]),
        user: z.string().max(120).optional(),
        provider: z.string().max(80).optional(),
        message: z.string().max(320).optional(),
      })
      .strict(),
    githubAccount: z
      .object({
        state: z.enum(["unknown", "required", "unconfirmed", "confirmed"]),
        detail: z.string().max(320).optional(),
      })
      .strict(),
    eligibility: z
      .object({
        state: z.enum(["unknown", "unavailable", "confirmed"]),
        detail: z.string().max(320).optional(),
      })
      .strict(),
    repositoryAccess: z
      .object({
        approvedProjectsCount: z.number().int().nonnegative(),
        eligibleProjectsCount: z.number().int().nonnegative(),
        appAccessState: z.enum(["unknown_until_task", "unavailable", "confirmed"]),
        detail: z.string().max(320).optional(),
      })
      .strict(),
    capacity: z
      .object({
        hostActiveProcesses: z.number().int().nonnegative(),
        hostMaxProcesses: z.number().int().positive(),
        providerUsageState: z.enum(["unavailable_via_cli", "limit_reported"]),
        detail: z.string().max(320).optional(),
      })
      .strict(),
    availability: z.enum(["ready", "setup_required", "unavailable", "unconfirmed"]),
    recoveryActions: z
      .array(
        z
          .object({
            id: z.string().max(64),
            label: z.string().max(120),
            detail: z.string().max(320).optional(),
            href: z.url().optional(),
          })
          .strict(),
      )
      .max(8),
  })
  .strict();
export type CloudReadiness = z.infer<typeof cloudReadinessSchema>;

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
export const cloudReconcileSchema = z
  .object({
    action: z.enum(["attach", "clear"]),
    nativeSessionId: cloudIdSchema.optional(),
    expectedSequence: z.number().int().positive().optional(),
  })
  .strict()
  .refine((value) => value.action !== "attach" || Boolean(value.nativeSessionId), {
    message: "Select a remote session ID to attach.",
    path: ["nativeSessionId"],
  });
export type CloudReconcile = z.infer<typeof cloudReconcileSchema>;
export const cloudPromptLimit = 8_000;

export function cloudStopCanRetry(cloud: CloudSession) {
  return Boolean(
    cloud.state === "stopping" &&
      cloud.stopRequestedAt &&
      cloud.lastSyncAt &&
      Date.parse(cloud.lastSyncAt) > Date.parse(cloud.stopRequestedAt),
  );
}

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
