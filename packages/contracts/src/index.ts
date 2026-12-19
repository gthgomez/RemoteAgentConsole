import { z } from "zod";
import { attachmentLimits, attachmentSummarySchema } from "./attachments.js";
import {
  cloudCreateSchema,
  cloudPromptLimit,
  cloudRepositorySchema,
  cloudSessionSchema,
} from "./cloud.js";
import { usageUpdateSchema } from "./usage.js";

export * from "./attachments.js";
export * from "./cloud.js";

const nonEmpty = z.string().trim().min(1);
const exactNonEmpty = z
  .string()
  .refine((value) => value.trim().length > 0, "Must not be empty or whitespace-only");
export const sessionStatusSchema = z.enum([
  "creating",
  "idle",
  "running",
  "waiting_permission",
  "waiting_input",
  "stopping",
  "disconnected",
  "failed",
  "completed",
  "closed",
]);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const codexExecutionSettingsSchema = z
  .object({
    sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]),
    approvalPolicy: z.enum(["untrusted", "on-request", "never"]),
    approvalReviewer: z.enum(["user", "auto_review"]),
  })
  .strict();
export type CodexExecutionSettings = z.infer<typeof codexExecutionSettingsSchema>;

export const defaultCodexExecution: CodexExecutionSettings = {
  sandbox: "workspace-write",
  approvalPolicy: "on-request",
  approvalReviewer: "user",
};

export const codexExecutionPresets = [
  {
    id: "read-only",
    label: "Read-only",
    description: "Read project files. Codex cannot write through the sandbox.",
    settings: { ...defaultCodexExecution, sandbox: "read-only", approvalPolicy: "never" },
  },
  {
    id: "workspace",
    label: "Workspace with approvals",
    description: "Edit project files. You review requests to run outside the sandbox.",
    settings: defaultCodexExecution,
  },
  {
    id: "review",
    label: "Automatic review",
    description: "Edit project files. Codex reviews approval requests under the native policy.",
    settings: { ...defaultCodexExecution, approvalReviewer: "auto_review" },
  },
  {
    id: "unattended",
    label: "Restricted unattended",
    description: "Edit project files. Operations that require approval cannot run.",
    settings: { ...defaultCodexExecution, approvalPolicy: "never" },
  },
  {
    id: "full",
    label: "Full access",
    description: "Run commands and write files with your Windows account’s permissions.",
    settings: { ...defaultCodexExecution, sandbox: "danger-full-access", approvalPolicy: "never" },
  },
] as const satisfies readonly {
  id: string;
  label: string;
  description: string;
  settings: CodexExecutionSettings;
}[];

export function sameCodexExecution(
  a: CodexExecutionSettings | undefined,
  b: CodexExecutionSettings | undefined,
): boolean {
  return (
    a?.sandbox === b?.sandbox &&
    a?.approvalPolicy === b?.approvalPolicy &&
    a?.approvalReviewer === b?.approvalReviewer
  );
}

export const createSessionRequestSchema = z
  .object({
    requestId: nonEmpty,
    projectId: nonEmpty,
    runtimeId: nonEmpty,
    nativeSessionId: nonEmpty.max(256).optional(),
    resumeFieldworkId: nonEmpty.max(256).optional(),
    execution: cloudCreateSchema.optional(),
    codexExecution: codexExecutionSettingsSchema.optional(),
    initialPrompt: exactNonEmpty.optional(),
    reconcileOnly: z.literal(true).optional(),
  })
  .strict()
  .refine((input) => !input.codexExecution || (input.runtimeId === "codex" && !input.execution), {
    message: "Codex execution settings require a local Codex session",
    path: ["codexExecution"],
  })
  .refine((input) => !input.resumeFieldworkId || (input.nativeSessionId && !input.execution), {
    message: "A retained Fieldwork session requires a local native conversation",
    path: ["resumeFieldworkId"],
  })
  .refine((input) => !input.reconcileOnly || (input.execution && input.initialPrompt), {
    message: "Only an initial Cloud launch can be checked by request ID.",
    path: ["reconcileOnly"],
  })
  .refine(
    (input) => !input.initialPrompt || (!input.nativeSessionId && !input.execution?.sessionId),
    {
      message: "Initial prompts apply only to new sessions.",
      path: ["initialPrompt"],
    },
  )
  .refine(
    (input) =>
      !input.execution || !input.initialPrompt || input.initialPrompt.length <= cloudPromptLimit,
    {
      message: `Cloud prompts are limited to ${cloudPromptLimit} characters.`,
      path: ["initialPrompt"],
    },
  );
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

const controlValue = nonEmpty.max(256);
const sessionSelectorSchema = z
  .object({
    current: controlValue,
    choices: z
      .array(
        z
          .object({
            value: controlValue,
            label: nonEmpty.max(256),
            description: nonEmpty.max(400).optional(),
          })
          .strict(),
      )
      .max(1500),
  })
  .strict();
export const modelCatalogSchema = z
  .object({
    source: nonEmpty.max(64),
    observedAt: z.string().datetime(),
    choices: sessionSelectorSchema.shape.choices.min(1),
  })
  .strict();
export type ModelCatalog = z.infer<typeof modelCatalogSchema>;

export const sessionControlsSchema = z
  .object({
    configurationRevision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    modelCatalogComplete: z.boolean().optional(),
    modelEffortState: z.enum(["runtime", "next-turn", "unconfirmed"]).optional(),
    effortResolution: z
      .enum(["explicit", "remembered", "default", "inherited", "runtime"])
      .optional(),
    effortNotice: nonEmpty.max(400).optional(),
    model: sessionSelectorSchema.optional(),
    codexExecution: codexExecutionSettingsSchema.optional(),
    effort: sessionSelectorSchema.optional(),
    mode: sessionSelectorSchema.extend({ revision: z.number().int().nonnegative() }).optional(),
    collaboration: sessionSelectorSchema
      .omit({ current: true })
      .extend({
        revision: z.number().int().nonnegative(),
        requested: controlValue.optional(),
        confirmed: controlValue.optional(),
      })
      .optional(),
    commands: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_:./-]{0,79}$/),
            description: z.string().max(400),
            hint: z.string().max(160).optional(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();
export type SessionControls = z.infer<typeof sessionControlsSchema>;
export const changeSessionControlSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["model", "effort"]), value: controlValue }).strict(),
  z
    .object({
      kind: z.enum(["mode", "collaboration"]),
      value: controlValue,
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
]);
export const executionControlsHeader = "x-rac-execution-controls";
export const expectedModeRevisionHeader = "x-rac-mode-revision";
export const sessionConfigurationHeader = "x-rac-session-configuration";
export const nativeResumeAvailabilityHeader = "x-rac-native-resume-availability";
export const nativeSessionBusyCode = "native_session_busy";
export const expectedConfigurationRevisionHeader = "x-rac-configuration-revision";
export type ChangeSessionControl = z.infer<typeof changeSessionControlSchema>;

export const promptRequestSchema = z
  .object({
    requestId: nonEmpty,
    text: z.string(),
    attachmentIds: z.array(z.uuid()).max(attachmentLimits.maxPerTurn).optional(),
    reconcileOnly: z.literal(true).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.text.trim().length === 0 && (!data.attachmentIds || data.attachmentIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Prompt text or at least one attachment is required",
        path: ["text"],
      });
    }
  });
export type PromptRequest = z.infer<typeof promptRequestSchema>;
export const cancelTurnRequestSchema = z.object({ requestId: nonEmpty, turnId: nonEmpty }).strict();
export type CancelTurnRequest = z.infer<typeof cancelTurnRequestSchema>;
export const permissionResponseRequestSchema = z
  .object({ requestId: nonEmpty, permissionId: nonEmpty, optionId: exactNonEmpty })
  .strict();
export type PermissionResponseRequest = z.infer<typeof permissionResponseRequestSchema>;

export const sessionSchema = z
  .object({
    id: nonEmpty,
    machineId: nonEmpty,
    projectId: nonEmpty,
    runtimeId: nonEmpty,
    status: sessionStatusSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    activeTurnId: nonEmpty.nullable(),
    title: nonEmpty.max(120).optional(),
    nativeSessionId: nonEmpty.optional(),
    nativeOrigin: z.enum(["created", "resumed"]).optional(),
    cloud: cloudSessionSchema.optional(),
  })
  .strict();
export type Session = z.infer<typeof sessionSchema>;

export type SessionSummary = Session;

export const sessionsResponseSchema = z.object({ sessions: z.array(sessionSchema) }).strict();

export const sessionActivitySchema = z
  .object({
    approvals: z.number().int().nonnegative(),
    latest: z
      .object({
        sequence: z.number().int().positive(),
        kind: z.enum(["turn.completed", "turn.failed", "session.error", "permission.requested"]),
        timestamp: nonEmpty,
      })
      .strict()
      .optional(),
  })
  .strict();
export type SessionActivity = z.infer<typeof sessionActivitySchema>;

export const capacitySchema = z
  .object({
    queued: z.number().int().nonnegative().optional(),
    connected: z.number().int().nonnegative(),
    reserved: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    ceiling: z.number().int().positive(),
    reason: z.string().min(1).max(48),
    running: z.number().int().nonnegative(),
    idle: z.number().int().nonnegative(),
    releasable: z.array(z.object({ sessionId: nonEmpty, revision: nonEmpty }).strict()).max(12),
  })
  .strict();
export type Capacity = z.infer<typeof capacitySchema>;
const pushSubscriptionSchema = z
  .object({
    endpoint: z
      .string()
      .max(4096)
      .refine((v) =>
        /^https:\/\/(?:fcm\.googleapis\.com\/(?:fcm\/send|wp)\/|updates\.push\.services\.mozilla\.com\/wpush\/v[12]\/|web\.push\.apple\.com\/)[a-zA-Z0-9_:=.-]+$/.test(
          v,
        ),
      ),
    keys: z
      .object({ auth: z.string().regex(/^[\w-]{22}$/), p256dh: z.string().regex(/^[\w-]{87}$/) })
      .strict(),
    expirationTime: z.number().nullable().optional(),
  })
  .strict();
export type PushTarget = z.infer<typeof pushSubscriptionSchema>;
export const alertPreferencesSchema = z
  .object({
    finished: z.boolean(),
    mutedProjects: z.array(nonEmpty.max(256)).max(100),
    mutedSessions: z.array(nonEmpty.max(256)).max(100),
    quiet: z
      .object({
        from: z.number().int().min(0).max(23),
        until: z.number().int().min(0).max(23),
        zone: nonEmpty.max(128).refine((zone) => {
          try {
            new Intl.DateTimeFormat("en", { timeZone: zone });
            return true;
          } catch {
            return false;
          }
        }),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type AlertPreferences = z.infer<typeof alertPreferencesSchema>;
export const noticeSchema = z
  .object({
    id: z.string().uuid(),
    kind: z.enum(["permission.requested", "turn.completed", "turn.failed", "test"]),
    sessionId: nonEmpty.nullable(),
    turnId: nonEmpty.nullable(),
    permissionId: nonEmpty.nullable(),
    at: z.number(),
    state: z.enum(["pending", "resolved", "expired", "event"]),
    delivery: z.enum(["inbox", "pending", "accepted", "unavailable"]),
    opened: z.number().nullable(),
    displayed: z.number().nullable(),
  })
  .strict();
export type Notice = z.infer<typeof noticeSchema>;
export const inboxSchema = z
  .object({
    items: z.array(noticeSchema),
    enabled: z.boolean(),
    preferences: alertPreferencesSchema,
    contact: z.number(),
  })
  .strict();
export type Inbox = z.infer<typeof inboxSchema>;
export const noticeActionSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.enum(["subscribe", "renew"]), subscription: pushSubscriptionSchema })
    .strict(),
  z
    .object({
      action: z.literal("preferences"),
      preferences: alertPreferencesSchema,
      expected: alertPreferencesSchema,
    })
    .strict(),
  z.object({ action: z.literal("receipts"), ids: z.array(z.string().uuid()).max(100) }).strict(),
  z.object({ action: z.enum(["test", "unsubscribe", "key"]) }).strict(),
  z.object({ action: z.enum(["opened", "displayed"]), id: z.string().uuid() }).strict(),
]);
export type NoticeAction = z.infer<typeof noticeActionSchema>;
export const noticeResultSchema = z
  .object({ publicKey: z.string().optional(), item: noticeSchema.optional() })
  .strict();

const missionId = z.string().uuid();
export const missionInputSchema = z
  .object({
    id: missionId,
    projectId: nonEmpty.max(256),
    runtimeId: nonEmpty.max(128),
    objective: z
      .string()
      .max(16000)
      .refine((v) => v.trim().length > 0),
    dueAt: z.string().datetime(),
    timezone: nonEmpty.max(128).refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
    missed: z.enum(["pause", "run"]),
    dependsOn: missionId.optional(),
    pin: controlValue.optional(),
    codexExecution: codexExecutionSettingsSchema.optional(),
    followUp: z
      .object({
        sessionId: nonEmpty.max(256),
        configurationRevision: z.string().regex(/^[0-9a-f]{64}$/),
        attachmentIds: z.array(nonEmpty.max(256)).max(10),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (input) =>
      !input.codexExecution ||
      (input.runtimeId === "codex" &&
        input.codexExecution.sandbox !== "danger-full-access" &&
        input.codexExecution.approvalReviewer === "user" &&
        (input.codexExecution.sandbox === "read-only" ||
          input.codexExecution.approvalPolicy !== "never")),
  )
  .refine((input) => input.runtimeId !== "codex" || !!input.codexExecution);
export type MissionInput = z.infer<typeof missionInputSchema>;
export const missionSchema = z
  .object({
    input: missionInputSchema,
    revision: z.number().int().positive(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    status: z.enum([
      "queued",
      "paused",
      "starting",
      "working",
      "waiting",
      "blocked",
      "interrupted",
      "failed",
      "cancelled",
      "review",
      "verified",
    ]),
    reason: nonEmpty.max(250),
    sessionId: nonEmpty.optional(),
    turnId: nonEmpty.optional(),
    checkpoint: z.string().max(2000).optional(),
  })
  .strict();
export type Mission = z.infer<typeof missionSchema>;
export const missionActionSchema = z
  .object({
    revision: z.number().int().positive(),
    action: z.enum(["pause", "resume", "cancel", "verify", "edit", "checkpoint"]),
    objective: z
      .string()
      .max(16000)
      .refine((v) => v.trim().length > 0)
      .optional(),
    dueAt: z.string().datetime().optional(),
    checkpoint: z.string().trim().max(2000).optional(),
  })
  .strict();
export type MissionAction = z.infer<typeof missionActionSchema>;

export const sessionResponseSchema = z.object({ session: sessionSchema }).strict();
export const promptAcceptedResponseSchema = z
  .object({ accepted: z.literal(true), requestId: nonEmpty, turnId: nonEmpty })
  .strict();
export const cancelAcceptedResponseSchema = z
  .object({ accepted: z.literal(true), requestId: nonEmpty, turnId: nonEmpty })
  .strict();
export const permissionAcceptedResponseSchema = z
  .object({
    accepted: z.literal(true),
    requestId: nonEmpty,
    permissionId: nonEmpty,
    optionId: exactNonEmpty,
  })
  .strict();
export const updateStatusSchema = z
  .object({
    schemaVersion: z.literal(1),
    installedRevision: z.string().regex(/^[a-f0-9]{40}$/),
    candidateRevision: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable(),
    phase: z.enum([
      "idle",
      "requested",
      "validating",
      "draining",
      "backing-up",
      "activating",
      "committed",
      "rolling-back",
      "restored",
      "activated",
      "rolled-back",
      "recovery-needed",
    ]),
    validation: z.enum(["pending", "passed", "failed"]).optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type UpdateStatus = z.infer<typeof updateStatusSchema>;

export const healthResponseSchema = z.object({ status: z.literal("ok") }).strict();

export const projectSummarySchema = z
  .object({
    id: nonEmpty,
    displayName: nonEmpty,
    archived: z.boolean().optional(),
    cloudRepository: cloudRepositorySchema.optional(),
    cloudGranted: z.boolean().optional(),
    readiness: z.enum(["ready", "missing", "invalid"]).optional(),
  })
  .strict();
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

export const discoveredProjectSchema = z
  .object({
    suggestedId: nonEmpty,
    displayName: nonEmpty,
    relativePath: z.string(),
    path: nonEmpty,
    gitOrigin: cloudRepositorySchema.optional(),
    alreadyRegistered: z.boolean(),
  })
  .strict();
export type DiscoveredProject = z.infer<typeof discoveredProjectSchema>;

export const projectRegistryResponseSchema = z
  .object({
    revision: nonEmpty,
    ownerRoots: z.array(nonEmpty),
    projects: z.array(projectSummarySchema),
  })
  .strict();
export type ProjectRegistryResponse = z.infer<typeof projectRegistryResponseSchema>;

export const discoverProjectsResponseSchema = z
  .object({
    roots: z.array(nonEmpty),
    candidates: z.array(discoveredProjectSchema),
  })
  .strict();
export type DiscoverProjectsResponse = z.infer<typeof discoverProjectsResponseSchema>;

export const registerProjectRequestSchema = z
  .object({
    id: nonEmpty.max(64).optional(),
    displayName: nonEmpty.max(120),
    path: nonEmpty,
    cloudRepository: cloudRepositorySchema.optional(),
    expectedRevision: nonEmpty.optional(),
  })
  .strict();
export type RegisterProjectRequest = z.infer<typeof registerProjectRequestSchema>;

export const updateProjectRequestSchema = z
  .object({
    displayName: nonEmpty.max(120).optional(),
    archived: z.boolean().optional(),
    expectedRevision: nonEmpty.optional(),
  })
  .strict();
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;

export const cloudGrantRequestSchema = z
  .object({
    enabled: z.boolean(),
    repository: cloudRepositorySchema.optional(),
    expectedRevision: nonEmpty.optional(),
  })
  .strict();
export type CloudGrantRequest = z.infer<typeof cloudGrantRequestSchema>;

export const runtimeCapabilitiesSchema = z
  .object({
    sessions: z.object({ create: z.boolean(), resume: z.boolean(), list: z.boolean() }).strict(),
    interaction: z
      .object({ cancel: z.boolean(), permissions: z.boolean(), questions: z.boolean() })
      .strict(),
    models: z.object({ selectable: z.boolean(), effort: z.boolean() }).strict(),
    modes: z.boolean(),
    plans: z.boolean(),
    collaboration: sessionSelectorSchema
      .omit({ current: true })
      .extend({
        revision: z.number().int().nonnegative(),
        requested: controlValue.optional(),
        confirmed: controlValue.optional(),
      })
      .optional(),
    commands: z.boolean(),
    images: z.boolean(),
    files: z.boolean(),
  })
  .strict();
export type RuntimeCapabilities = z.infer<typeof runtimeCapabilitiesSchema>;

const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const palette = z
  .object({
    background: color.optional(),
    surface: color.optional(),
    border: color.optional(),
    text: color.optional(),
    muted: color.optional(),
    accent: color.optional(),
    codeBackground: color.optional(),
    syntaxKeyword: color.optional(),
    syntaxString: color.optional(),
    syntaxComment: color.optional(),
    diffAdded: color.optional(),
    diffRemoved: color.optional(),
  })
  .strict();
export type RuntimePalette = z.infer<typeof palette>;
// These are the OpenCode Mini spinner names, not executable theme definitions.
export const openCodeSpinnerSchema = z.enum([
  "block-soft-slide",
  "block-soft-sweep",
  "block-low-comet",
  "block-low-duet",
  "block-shuttle",
  "block-bridge",
  "block-squeeze",
  "small-toggle",
  "square-toggle",
  "grow-shrink",
  "quadrant-orbit",
  "crosshatch",
  "density-wave",
  "seed",
]);
export type OpenCodeSpinner = z.infer<typeof openCodeSpinnerSchema>;
const appearanceSchema = z
  .object({
    preferred: z.enum(["light", "dark"]).optional(),
    light: palette.optional(),
    dark: palette.optional(),
    reducedMotion: z.boolean().optional(),
    workSpinner: openCodeSpinnerSchema.optional(),
  })
  .strict();
export type RuntimeAppearance = z.infer<typeof appearanceSchema>;
export const nativeSessionSummarySchema = z
  .object({
    id: nonEmpty,
    title: nonEmpty,
    updatedAt: z.iso.datetime(),
    unavailableReason: z.literal("active_writer").optional(),
  })
  .strict();
export type NativeSessionSummary = z.infer<typeof nativeSessionSummarySchema>;

export const runtimeSummarySchema = z.discriminatedUnion("installed", [
  z
    .object({
      id: nonEmpty,
      displayName: nonEmpty,
      installed: z.literal(true),
      version: nonEmpty.optional(),
      capabilities: runtimeCapabilitiesSchema,
      authentication: z.enum(["authenticated", "required", "unknown"]).optional(),
      appearance: appearanceSchema.optional(),
    })
    .strict(),
  z
    .object({
      id: nonEmpty,
      displayName: nonEmpty,
      installed: z.literal(false),
      version: nonEmpty.optional(),
      capabilities: z.null(),
    })
    .strict(),
]);
export type RuntimeSummary = z.infer<typeof runtimeSummarySchema>;

export const hostSnapshotSchema = z
  .object({
    hostStartedAt: z.string().datetime(),
    observedAt: z.string().datetime(),
    cpuPercent: z.number().min(0).max(100).nullable(),
    freeMiB: z.number().nonnegative().nullable(),
    totalMiB: z.number().positive().nullable(),
    diskFreeMiB: z.number().nonnegative().nullable(),
    adapters: z.array(
      z
        .object({ runtime: runtimeSummarySchema, connected: z.number().int().nonnegative() })
        .strict(),
    ),
  })
  .strict();

export const projectsResponseSchema = z
  .object({ projects: z.array(projectSummarySchema), launchWithPrompt: z.literal(true).optional() })
  .strict();
export const runtimesResponseSchema = z
  .object({ runtimes: z.array(runtimeSummarySchema) })
  .strict();

export const sessionCreatedPayloadSchema = z
  .object({ projectId: nonEmpty, runtimeId: nonEmpty })
  .strict();
export const sessionStatusPayloadSchema = z.object({ status: sessionStatusSchema }).strict();
export const cloudUpdatedPayloadSchema = z
  .object({
    cloud: cloudSessionSchema,
    status: sessionStatusSchema,
    activeTurnId: nonEmpty.nullable(),
    nativeSessionId: nonEmpty.optional(),
    settledTurn: z
      .object({
        id: nonEmpty,
        status: z.enum(["completed", "failed", "interrupted", "unconfirmed"]),
      })
      .strict()
      .optional(),
  })
  .strict();
export const turnStartedPayloadSchema = z.object({ turnId: nonEmpty }).strict();
export const messageDeltaPayloadSchema = z
  .object({ turnId: nonEmpty, text: z.string(), messageId: nonEmpty.max(200).optional() })
  .strict();
export const messageUserPayloadSchema = z
  .object({
    turnId: nonEmpty,
    text: z.string(),
    messageId: nonEmpty.max(200).optional(),
    attachments: z.array(attachmentSummarySchema).optional(),
  })
  .strict();
export const activityPresentationHeader = "x-rac-activity";
export const eventReplayThroughHeader = "x-rac-replay-through";
export const eventHeartbeatHeader = "x-rac-heartbeat-ms";
export const toolDetailsSchema = z
  .object({
    kind: z
      .enum(["read", "edit", "delete", "move", "search", "execute", "fetch", "other"])
      .optional(),
    fileCount: z.number().int().nonnegative().max(10_000).optional(),
    changedFileCount: z.number().int().nonnegative().max(10_000).optional(),
    exitCode: z.number().int().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ToolDetails = z.infer<typeof toolDetailsSchema>;
export const toolUpdatedPayloadSchema = z
  .object({
    turnId: nonEmpty,
    toolCallId: nonEmpty,
    title: nonEmpty,
    status: z.enum(["pending", "running", "completed", "failed"]),
    details: toolDetailsSchema.optional(),
  })
  .strict();
export const permissionRequestedPayloadSchema = z
  .object({
    turnId: nonEmpty,
    permissionId: nonEmpty,
    title: nonEmpty,
    options: z
      .array(
        z
          .object({ optionId: exactNonEmpty, name: exactNonEmpty, kind: z.string().optional() })
          .passthrough(),
      )
      .min(1),
  })
  .strict();
export const permissionResolvedPayloadSchema = z
  .object({ permissionId: nonEmpty, optionId: exactNonEmpty })
  .strict();
export const permissionExpiredPayloadSchema = z.object({ permissionId: nonEmpty }).strict();
export const turnCompletedPayloadSchema = z.object({ turnId: nonEmpty }).strict();
export const turnFailedPayloadSchema = z.object({ turnId: nonEmpty, message: nonEmpty }).strict();
export const sessionErrorPayloadSchema = z.object({ message: nonEmpty }).strict();

export const eventTypeSchema = z.enum([
  "usage.updated",
  "session.created",
  "session.status_changed",
  "cloud.updated",
  "turn.started",
  "message.delta",
  "message.user",
  "tool.updated",
  "permission.requested",
  "permission.resolved",
  "permission.expired",
  "turn.completed",
  "turn.failed",
  "session.error",
]);
export type EventType = z.infer<typeof eventTypeSchema>;
const eventPayloadSchemas = {
  "usage.updated": usageUpdateSchema,
  "session.created": sessionCreatedPayloadSchema,
  "session.status_changed": sessionStatusPayloadSchema,
  "cloud.updated": cloudUpdatedPayloadSchema,
  "turn.started": turnStartedPayloadSchema,
  "message.delta": messageDeltaPayloadSchema,
  "message.user": messageUserPayloadSchema,
  "tool.updated": toolUpdatedPayloadSchema,
  "permission.requested": permissionRequestedPayloadSchema,
  "permission.resolved": permissionResolvedPayloadSchema,
  "permission.expired": permissionExpiredPayloadSchema,
  "turn.completed": turnCompletedPayloadSchema,
  "turn.failed": turnFailedPayloadSchema,
  "session.error": sessionErrorPayloadSchema,
} as const;
const commonEventFields = {
  eventId: nonEmpty,
  sequence: z.number().int().positive(),
  machineId: nonEmpty,
  sessionId: nonEmpty,
  timestamp: z.iso.datetime(),
};

export * from "./usage.js";

export const eventEnvelopeSchema = z.discriminatedUnion("eventType", [
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("usage.updated"),
      payload: usageUpdateSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("session.created"),
      payload: sessionCreatedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("session.status_changed"),
      payload: sessionStatusPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("cloud.updated"),
      payload: cloudUpdatedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("turn.started"),
      payload: turnStartedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("message.delta"),
      payload: messageDeltaPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("message.user"),
      payload: messageUserPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("tool.updated"),
      payload: toolUpdatedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("permission.requested"),
      payload: permissionRequestedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("permission.resolved"),
      payload: permissionResolvedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("permission.expired"),
      payload: permissionExpiredPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("turn.completed"),
      payload: turnCompletedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("turn.failed"),
      payload: turnFailedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...commonEventFields,
      eventType: z.literal("session.error"),
      payload: sessionErrorPayloadSchema,
    })
    .strict(),
]);
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

export const acceptedResponseSchema = z
  .object({ accepted: z.literal(true), requestId: nonEmpty })
  .strict();
export type AcceptedResponse = z.infer<typeof acceptedResponseSchema>;
export const apiErrorSchema = z
  .object({
    error: z
      .object({
        code: nonEmpty,
        message: nonEmpty,
        oldestSequence: z.number().int().positive().optional(),
      })
      .strict(),
  })
  .strict();
export type ApiError = z.infer<typeof apiErrorSchema>;

export * from "./snapshot.js";
export { eventPayloadSchemas };
