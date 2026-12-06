import { z } from "zod";
import { cloudCreateSchema, cloudSessionSchema } from "./cloud.js";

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
    execution: cloudCreateSchema.optional(),
    codexExecution: codexExecutionSettingsSchema.optional(),
    reconcileOnly: z.literal(true).optional(),
    workspace: z
      .discriminatedUnion("mode", [
        z.object({ mode: z.literal("new") }).strict(),
        z.object({ mode: z.literal("resume"), sessionId: nonEmpty.max(256) }).strict(),
      ])
      .optional(),
  })
  .strict()
  .refine((input) => !input.codexExecution || (input.runtimeId === "codex" && !input.execution), {
    message: "Codex execution settings require a local Codex session",
    path: ["codexExecution"],
  })
  .refine((input) => !input.workspace || (!input.execution && !input.nativeSessionId), {
    message: "Worktree sessions use local execution and a Fieldwork session to resume",
    path: ["workspace"],
  })
  .refine((input) => input.workspace?.mode !== "resume" || !input.codexExecution, {
    message: "Change Codex execution settings after reopening a worktree session",
    path: ["codexExecution"],
  })
  .refine((input) => !input.reconcileOnly || input.workspace !== undefined, {
    message: "Launch receipt reconciliation requires a worktree request",
    path: ["reconcileOnly"],
  });
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;
export const workspacesHeader = "x-rac-workspaces";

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
export const sessionControlsSchema = z
  .object({
    model: sessionSelectorSchema.optional(),
    codexExecution: codexExecutionSettingsSchema.optional(),
    effort: sessionSelectorSchema.optional(),
    mode: sessionSelectorSchema.extend({ revision: z.number().int().nonnegative() }).optional(),
    workspaceModeReview: z.enum(["required", "unavailable"]).optional(),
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
export type ChangeSessionControl = z.infer<typeof changeSessionControlSchema>;

export const promptRequestSchema = z
  .object({
    requestId: nonEmpty,
    text: nonEmpty,
    reconcileOnly: z.literal(true).optional(),
  })
  .strict();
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
    workspace: z
      .object({
        id: z.uuid(),
        branch: nonEmpty,
        baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Session = z.infer<typeof sessionSchema>;

export type SessionSummary = Session;

export const sessionsResponseSchema = z.object({ sessions: z.array(sessionSchema) }).strict();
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
  .object({ id: nonEmpty, displayName: nonEmpty, worktrees: z.literal(true).optional() })
  .strict();
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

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

export const projectsResponseSchema = z
  .object({ projects: z.array(projectSummarySchema) })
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
  "session.created": sessionCreatedPayloadSchema,
  "session.status_changed": sessionStatusPayloadSchema,
  "cloud.updated": cloudUpdatedPayloadSchema,
  "turn.started": turnStartedPayloadSchema,
  "message.delta": messageDeltaPayloadSchema,
  "message.user": messageDeltaPayloadSchema,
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
export const eventEnvelopeSchema = z.discriminatedUnion("eventType", [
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
      payload: messageDeltaPayloadSchema,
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

export { eventPayloadSchemas };
