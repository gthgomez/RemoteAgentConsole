import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import fastifyStatic from "@fastify/static";
import type {
  EventEnvelope,
  SessionControls,
  SessionSummary,
  UpdateStatus,
} from "@remote-agent-console/contracts";
import {
  type AccountUsage,
  activityPresentationHeader,
  apiErrorSchema,
  attachmentLimits,
  type CloudReadiness,
  type CreateSessionRequest,
  cancelAcceptedResponseSchema,
  cancelTurnRequestSchema,
  capacitySchema,
  changeSessionControlSchema,
  cloudBranchSchema,
  cloudDetailsHeader,
  cloudDiscoverySchema,
  cloudGrantRequestSchema,
  cloudHeader,
  cloudProjectSchema,
  cloudReadinessSchema,
  cloudReconcileSchema,
  cloudReviewSchema,
  cloudSettingsSchema,
  cloudStopSchema,
  createSessionRequestSchema,
  defaultCodexExecution,
  discoverProjectsResponseSchema,
  eventEnvelopeSchema,
  eventHeartbeatHeader,
  eventReplayThroughHeader,
  executionControlsHeader,
  expectedConfigurationRevisionHeader,
  expectedModeRevisionHeader,
  healthResponseSchema,
  hostSnapshotSchema,
  modelCatalogSchema,
  nativeResumeAvailabilityHeader,
  nativeSessionBusyCode,
  nativeSessionSummarySchema,
  permissionAcceptedResponseSchema,
  permissionResponseRequestSchema,
  projectRegistryResponseSchema,
  projectsResponseSchema,
  promptAcceptedResponseSchema,
  promptRequestSchema,
  reduceSessionSnapshot,
  registerArtifactRequestSchema,
  registerProjectRequestSchema,
  runtimeSummarySchema,
  runtimesResponseSchema,
  type SessionActivity,
  sessionActivitySchema,
  sessionConfigurationHeader,
  sessionControlsSchema,
  sessionResponseSchema,
  sessionSchema,
  sessionSnapshotSchema,
  sessionsResponseSchema,
  type UsageOverview,
  updateProjectRequestSchema,
  usageCommand,
  usageOverviewSchema,
  usagePresentationHeader,
} from "@remote-agent-console/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  AttachmentVault,
  AttachmentVaultError,
  type StoredAttachmentRecord,
} from "./attachments/vault.js";
import {
  InMemoryRateLimiter,
  type PairingAuthService,
  type RateLimitResult,
} from "./auth/device-auth.js";
import { canReadCloud, createCloudSessions } from "./cloud-sessions.js";
import { CloudError, type CommandCloud } from "./command-cloud.js";
import { createHostSampler } from "./host-sampler.js";
import { registerInbox } from "./inbox.js";
import { registerMissions } from "./missions.js";
import {
  NativeSessionBusyError,
  type RuntimeEvent,
  type RuntimeSessionPort,
  type RuntimeSupervisorPort,
} from "./ports.js";
import {
  ProjectRegistryError,
  ProjectRegistryService,
  type RegisteredProject,
} from "./projects/registry.js";
import { RuntimeCapacityError } from "./runtime-supervisor.js";
import {
  type HostProject,
  type HostStore,
  type IdempotencyResult,
  InMemoryHostStore,
  type StoredSession,
  type StoreReceipt,
} from "./store.js";

declare module "fastify" {
  interface FastifyRequest {
    authenticatedDeviceId: string | null;
  }
}

export type { HostProject } from "./store.js";

export interface HostAdmission {
  draining: boolean;
  activationHold: boolean;
  isQuiescent(): boolean;
}

export interface HostAppOptions {
  idleGraceMinutes?: number;
  admission?: HostAdmission;
  updateStatus?: () => Promise<UpdateStatus>;
  machineId: string;
  projects: readonly HostProject[];
  registeredProjects?: readonly RegisteredProject[];
  supervisor: RuntimeSupervisorPort;
  cloud?: CommandCloud;
  store?: HostStore;
  pairingAuth?: PairingAuthService;
  rateLimiter?: InMemoryRateLimiter;
  pairingRateLimit?: { limit: number; windowMs: number };
  authFailureRateLimit?: { limit: number; windowMs: number };
  mutationRateLimit?: { limit: number; windowMs: number };
  sseConnectionLimits?: { global: number; perDevice: number };
  /** Override the response writer for transport tests; production uses ServerResponse.write. */
  sseWrite?: (response: ServerResponse, chunk: string) => boolean;
  webRoot?: string;
  vaultDirectory?: string;
  projectsFilePath?: string;
  ownerRoots?: readonly string[];
  isOwnerRequest?: (request: FastifyRequest) => boolean;
  makeId?: (kind: "session" | "turn" | "event") => string;
}

const emptyError = (code: string, message: string) =>
  apiErrorSchema.parse({ error: { code, message } });
const heartbeatIntervalMs = 15_000;
const activeStatuses = new Set(["running", "waiting_permission", "waiting_input", "stopping"]);

export function createHostApp(options: HostAppOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: attachmentLimits.maxDocumentBytes + 1024 * 1024,
  });
  app.addContentTypeParser(
    /^(?:application\/(?:octet-stream|pdf)|image\/|audio\/|video\/|text\/)/,
    { parseAs: "buffer" },
    (_request, body, done) => {
      done(null, body);
    },
  );
  app.decorateRequest("authenticatedDeviceId", null);
  if (options.webRoot) {
    app.register(fastifyStatic, {
      root: options.webRoot,
      prefix: "/",
      index: false,
      wildcard: false,
      dotfiles: "deny",
    });
    app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split("?", 1)[0] ?? "/";
      const isReadRequest = request.method === "GET" || request.method === "HEAD";
      const isApiPath = pathname === "/api" || pathname.startsWith("/api/");
      const isAppRoute = pathname === "/" || extname(pathname) === "";
      const acceptsHtml = request.headers.accept?.includes("text/html") ?? false;
      if (isReadRequest && !isApiPath && isAppRoute && (pathname === "/" || acceptsHtml)) {
        return reply.type("text/html; charset=utf-8").sendFile("index.html");
      }
      return reply.code(404).send({ statusCode: 404, error: "Not Found", message: "Not Found" });
    });
  }
  const store: HostStore = options.store ?? new InMemoryHostStore();
  const vaultDirectory = options.vaultDirectory ?? mkdtempSync(join(tmpdir(), "rac-vault-"));
  const vault = new AttachmentVault(vaultDirectory, store);
  const sampleHost = createHostSampler(vaultDirectory);
  const sseLimits = options.sseConnectionLimits ?? { global: 64, perDevice: 4 };
  for (const [name, value] of Object.entries(sseLimits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`sseConnectionLimits.${name} must be a positive safe integer`);
    }
  }
  let activeSseCount = 0;
  const sseCountByDevice = new Map<string, number>();
  const activeSseReleases = new Map<() => void, string>();
  const viewed = new Map<() => void, string>();
  const closingIdle = new Set<Promise<void>>();
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter();
  const pairingRateLimit = options.pairingRateLimit ?? { limit: 5, windowMs: 60_000 };
  const authFailureRateLimit = options.authFailureRateLimit ?? { limit: 20, windowMs: 60_000 };
  const mutationRateLimit = options.mutationRateLimit ?? { limit: 60, windowMs: 60_000 };
  store.replaceProjects(options.projects);
  const makeId = options.makeId ?? ((kind: string) => `${kind}-${randomUUID()}`);
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const projectRegistry = new ProjectRegistryService({
    initialProjects: options.registeredProjects ?? options.projects,
    ...(options.projectsFilePath && { projectsFilePath: options.projectsFilePath }),
    ...(options.ownerRoots && { ownerRoots: options.ownerRoots }),
    onProjectsChanged(activeProjects) {
      projects.clear();
      for (const project of activeProjects) projects.set(project.id, project);
      store.replaceProjects(activeProjects);
      options.supervisor.updateProjects?.(activeProjects);
    },
  });
  const isOwnerRequest = (request: FastifyRequest) => {
    if (options.isOwnerRequest) return options.isOwnerRequest(request);
    if (!options.pairingAuth) return true;
    const forwarded =
      request.headers["x-forwarded-for"] ||
      request.headers["x-real-ip"] ||
      request.headers.forwarded ||
      request.headers["x-forwarded-host"] ||
      request.headers["x-forwarded-proto"];
    if (forwarded) return false;
    const ip = request.ip;
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  };
  const cloudSubmissions = new Set<Promise<unknown>>();
  app.addHook("preClose", async () => {
    clearInterval(cleanupTimer);
    await Promise.allSettled(closingIdle);
    for (const disconnect of [...activeSseReleases.keys()]) disconnect();
    cloudSessions?.close();
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled(cloudSubmissions);
    if (options.supervisor.close) await options.supervisor.close();
    store.close?.();
  });
  const changingControls = new Set<string>();
  const configurationGenerations = new WeakMap<StoredSession, string>();
  const attachmentTokens = new WeakMap<StoredSession, symbol>();
  const reattachedSessions = new WeakSet<StoredSession>();
  const negotiatesConfiguration = (request: FastifyRequest, stored: StoredSession) =>
    request.headers[sessionConfigurationHeader] === "1" &&
    Boolean(stored.runtimeSession?.getControls && stored.runtimeSession.setControl);
  const requiresConfigurationRevision = (request: FastifyRequest, stored: StoredSession) =>
    negotiatesConfiguration(request, stored) ||
    (reattachedSessions.has(stored) &&
      Boolean(stored.runtimeSession?.getControls && stored.runtimeSession.setControl));
  function configurationGeneration(stored: StoredSession) {
    let generation = configurationGenerations.get(stored);
    if (!generation) {
      generation = randomUUID();
      configurationGenerations.set(stored, generation);
    }
    return generation;
  }
  function configurationRevision(stored: StoredSession, controls: SessionControls) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          configurationGeneration(stored),
          controls.modelEffortState,
          controls.model?.current,
          ...(controls.model &&
          !controls.model.choices.some((choice) => choice.value === controls.model?.current)
            ? ["model-unavailable"]
            : []),
          controls.effort?.current,
          controls.mode?.current,
          controls.mode?.revision,
          controls.codexExecution,
          controls.collaboration?.requested,
          controls.collaboration?.confirmed,
          controls.collaboration?.revision,
        ]),
      )
      .digest("hex");
  }
  function sendControls(
    request: FastifyRequest,
    reply: FastifyReply,
    stored: StoredSession,
    controls: SessionControls,
  ) {
    const {
      mode,
      codexExecution,
      collaboration,
      modelCatalogComplete,
      modelEffortState,
      effortResolution,
      effortNotice,
      ...legacy
    } = sessionControlsSchema.parse(controls);
    const result: SessionControls = {
      model: legacy.model,
      effort: legacy.effort,
      commands: legacy.commands,
    };
    if (request.headers[executionControlsHeader] === "1")
      Object.assign(result, { mode, codexExecution, collaboration });
    if (request.headers[sessionConfigurationHeader] === "1")
      Object.assign(result, {
        ...(negotiatesConfiguration(request, stored) && {
          configurationRevision: configurationRevision(stored, controls),
        }),
        modelCatalogComplete,
        modelEffortState,
        effortResolution,
        effortNotice,
      });
    return reply
      .header("vary", `${executionControlsHeader}, ${sessionConfigurationHeader}`)
      .send(result);
  }
  const staleConfiguration = (reply: FastifyReply) =>
    reply
      .code(409)
      .send(
        emptyError(
          "stale_configuration",
          "Session settings changed. Review the current settings and try again.",
        ),
      );
  const validConfigurationRevision = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const createInFlight = new Map<
    string,
    { fingerprint: string; promise: Promise<IdempotencyResult> }
  >();

  const resumeInFlight = new Set<string>();

  const drainResponse = (reply: FastifyReply) =>
    reply
      .code(503)
      .send(emptyError("host_draining", "Fieldwork is finishing active work before an update."));
  if (options.admission) {
    options.admission.isQuiescent = () =>
      createInFlight.size === 0 &&
      closingIdle.size === 0 &&
      !missions.busy() &&
      changingControls.size === 0 &&
      cloudSubmissions.size === 0 &&
      ![...store.sessions.values()].some(
        ({ summary }) =>
          !summary.cloud && (summary.activeTurnId || activeStatuses.has(summary.status)),
      );
  }

  app.setErrorHandler((error, _request, reply) => {
    if (typeof error === "object" && error !== null && "validation" in error) {
      return reply
        .code(400)
        .send(emptyError("validation_error", "Request did not match the API schema"));
    }
    app.log.error(error);
    return reply.code(400).send(emptyError("bad_request", "Request could not be parsed"));
  });

  const rateLimited = (result: RateLimitResult, reply: FastifyReply) => {
    if (result.allowed) return false;
    reply
      .header("retry-after", String(Math.ceil(result.retryAfterMs / 1_000)))
      .code(429)
      .send(emptyError("rate_limited", "Too many requests; try again later"));
    return true;
  };

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0];
    if (options.admission?.activationHold && path?.startsWith("/api/") && path !== "/api/v1/health")
      return reply
        .code(503)
        .send(emptyError("activation_pending", "Fieldwork is verifying this release."));
    if (!options.pairingAuth) return;
    if (
      options.webRoot &&
      (request.method === "GET" || request.method === "HEAD") &&
      path &&
      !path.startsWith("/api/")
    ) {
      return;
    }
    if (request.method === "GET" && path === "/api/v1/health") return;
    if (request.method === "POST" && path === "/api/v1/devices/pair") {
      if (
        rateLimited(
          rateLimiter.consume(
            `pair:${request.ip}`,
            pairingRateLimit.limit,
            pairingRateLimit.windowMs,
          ),
          reply,
        )
      ) {
        return;
      }
      return;
    }

    const authHeader = request.headers.authorization;
    const match =
      typeof authHeader === "string" ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authHeader) : null;
    const credential = match?.[1];
    const denyAuth = () =>
      rateLimited(
        rateLimiter.consume(
          `auth:${request.ip}`,
          authFailureRateLimit.limit,
          authFailureRateLimit.windowMs,
        ),
        reply,
      );
    if (!credential) {
      if (denyAuth()) return;
      return reply
        .code(401)
        .send(emptyError("auth_required", "A paired device credential is required"));
    }
    const device = options.pairingAuth.authenticate(credential);
    if (!device) {
      if (denyAuth()) return;
      return reply
        .code(401)
        .send(emptyError("auth_required", "A paired device credential is required"));
    }
    request.authenticatedDeviceId = device.id;
    if (request.method !== "GET" && request.method !== "HEAD") {
      if (
        rateLimited(
          rateLimiter.consume(
            request.routeOptions.url === "/api/v1/inbox"
              ? `inbox:${device.id}`
              : `mutation:${device.id}`,
            mutationRateLimit.limit,
            mutationRateLimit.windowMs,
          ),
          reply,
        )
      ) {
        return;
      }
    }
  });

  if (store.inbox && options.pairingAuth)
    registerInbox(
      app,
      store.inbox,
      (device) => options.pairingAuth?.hasCurrentDevice(device) === true,
      (id) => availableSession(id)?.summary,
      (item) => {
        const request = item.permissionId && store.permissions.get(item.permissionId);
        const stored = item.sessionId ? store.sessions.get(item.sessionId) : undefined;
        return !!(
          request &&
          stored?.runtimeSession &&
          !request.resolved &&
          request.sessionId === item.sessionId &&
          request.turnId === item.turnId &&
          stored.summary.activeTurnId === item.turnId
        );
      },
      () => !!(options.admission?.draining || options.admission?.activationHold),
    );
  const expirePendingPermissions = (sessionId: string, turnId: string) => {
    for (const permission of store.permissions.values()) {
      if (
        permission.sessionId === sessionId &&
        permission.turnId === turnId &&
        !permission.resolved
      ) {
        permission.resolved = true;
      }
    }
  };

  const append = (
    sessionId: string,
    input: RuntimeEvent,
    receipt?: StoreReceipt,
  ): EventEnvelope | null => {
    const stored = store.sessions.get(sessionId);
    if (!stored) return null;
    const sequence = store.nextSequence(sessionId);
    let event: EventEnvelope;
    try {
      event = eventEnvelopeSchema.parse({
        ...input,
        eventId: makeId("event"),
        sequence,
        machineId: options.machineId,
        sessionId,
        timestamp: new Date().toISOString(),
      });
    } catch {
      if (input.eventType === "session.error") return null;
      return append(sessionId, {
        eventType: "session.error",
        payload: { message: "Runtime emitted an invalid event" },
      });
    }
    // Adapter retries must not reopen a settled decision or overwrite the first outcome.
    if (
      event.eventType === "permission.requested" &&
      store.permissions.has(event.payload.permissionId)
    )
      return null;
    if (event.eventType === "permission.expired" || event.eventType === "permission.resolved") {
      const approval = store.permissions.get(event.payload.permissionId);
      if (
        !approval ||
        approval.outcomeRecorded ||
        approval.sessionId !== sessionId ||
        approval.turnId !== stored.summary.activeTurnId
      )
        return null;
    }
    if (
      !stored.summary.cloud &&
      (event.eventType === "turn.completed" || event.eventType === "turn.failed")
    ) {
      const turn = store.turns.get(event.payload.turnId);
      if (!turn || turn.sessionId !== sessionId || turn.status !== "running") return null;
    }
    if (event.eventType !== "usage.updated") stored.summary.updatedAt = event.timestamp;
    let interruptedTurnId: string | null = null;
    if (event.eventType === "permission.requested") {
      if (stored.summary.activeTurnId !== event.payload.turnId) return null;
      store.permissions.set(event.payload.permissionId, {
        sessionId,
        turnId: event.payload.turnId,
        options: event.payload.options,
        resolved: false,
      });
      if (stored.summary.status !== "stopping") stored.summary.status = "waiting_permission";
    } else if (
      event.eventType === "permission.resolved" ||
      event.eventType === "permission.expired"
    ) {
      const permission = store.permissions.get(event.payload.permissionId);
      if (permission) {
        permission.resolved = true;
        permission.outcomeRecorded = true;
      }
      if (
        permission &&
        permission.turnId === stored.summary.activeTurnId &&
        stored.summary.status === "waiting_permission"
      ) {
        const remaining = [...store.permissions.values()].some(
          (item) =>
            item.sessionId === sessionId && item.turnId === permission.turnId && !item.resolved,
        );
        if (!remaining) stored.summary.status = "running";
      }
    } else if (event.eventType === "turn.completed") {
      expirePendingPermissions(sessionId, event.payload.turnId);
      if (stored.summary.activeTurnId === event.payload.turnId) {
        stored.summary.activeTurnId = null;
        stored.summary.status = "idle";
      }
    } else if (event.eventType === "turn.failed") {
      expirePendingPermissions(sessionId, event.payload.turnId);
      if (stored.summary.activeTurnId === event.payload.turnId) {
        stored.summary.activeTurnId = null;
        stored.summary.status = "failed";
      }
    } else if (event.eventType === "session.error") {
      interruptedTurnId = stored.summary.activeTurnId;
      if (interruptedTurnId) expirePendingPermissions(sessionId, interruptedTurnId);
      stored.summary.activeTurnId = null;
      stored.summary.status = "failed";
    } else if (event.eventType === "session.status_changed") {
      stored.summary.status = event.payload.status;
    } else if (event.eventType === "cloud.updated") {
      const { cloud, status, activeTurnId, nativeSessionId } = event.payload;
      stored.summary.cloud = cloud;
      stored.summary.status = status;
      stored.summary.activeTurnId = activeTurnId;
      if (nativeSessionId && !stored.summary.nativeSessionId) {
        stored.summary.nativeSessionId = nativeSessionId;
        stored.summary.nativeOrigin = "created";
      }
    }
    store.appendEvent(sessionId, event, receipt);
    if (event.eventType === "session.error" && interruptedTurnId) {
      append(sessionId, {
        eventType: "turn.failed",
        payload: { turnId: interruptedTurnId, message: event.payload.message },
      });
    }
    return event;
  };

  const usageCommandResponse = (reply: FastifyReply) =>
    reply
      .code(422)
      .send(
        emptyError(
          "fieldwork_usage_command",
          "Open Usage in the composer or dashboard to inspect telemetry without sending a prompt.",
        ),
      );

  const summary = (stored: StoredSession): SessionSummary => sessionSchema.parse(stored.summary);
  const cloud = options.cloud;
  const cloudSessions = cloud && createCloudSessions(cloud, store, append);
  const cloudVary = `${cloudHeader}, ${cloudDetailsHeader}`;
  const optedIn = (request: FastifyRequest) => request.headers[cloudHeader] === "1";
  const hasCloudDetails = (request: FastifyRequest) =>
    optedIn(request) && request.headers[cloudDetailsHeader] === "1";
  function projectSession(request: FastifyRequest, session: SessionSummary) {
    if (!optedIn(request)) return legacySession(session);
    return !hasCloudDetails(request) && session.cloud
      ? { ...session, cloud: withoutCloudDetails(session.cloud) }
      : session;
  }
  const isAuthorized = (request: FastifyRequest) =>
    !options.pairingAuth || options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId);
  function requireCloudProject(project: HostProject) {
    const active = projects.get(project.id);
    if (
      !active ||
      active.path !== project.path ||
      active.cloudRepository !== project.cloudRepository
    )
      throw new CloudError("Cloud access for this project changed. Check Settings → Projects.");
  }
  const availableSession = (id: string, includeCloud = false) => {
    const stored = store.sessions.get(id);
    if (!stored || !projects.has(stored.summary.projectId)) return;
    if (
      stored.summary.cloud &&
      (!includeCloud || !canReadCloud(stored, projects.get(stored.summary.projectId)))
    )
      return;
    return stored;
  };
  const cloudFailure = (error: unknown) => {
    const problem =
      error instanceof CloudError
        ? error
        : new CloudError("The Cloud controller could not complete the request.", 502);
    const code =
      problem.status === 401
        ? "auth_required"
        : problem.uncertain
          ? "cloud_outcome_unknown"
          : "cloud_rejected";
    return { status: problem.status, body: emptyError(code, problem.message) };
  };
  const idemKey = (scope: string, requestId: string) => `${scope}:${requestId}`;
  const replayIdempotency = (
    key: string,
    fingerprint: string,
    reply: { code: (status: number) => typeof reply; send: (body: unknown) => unknown },
  ): boolean => {
    const previous = store.getIdempotency(key);
    if (!previous) return false;
    if (previous.fingerprint !== fingerprint) {
      reply
        .code(409)
        .send(
          emptyError("idempotency_conflict", "Request ID was already used with different input"),
        );
    } else {
      reply.code(previous.statusCode).send(previous.body);
    }
    return true;
  };
  const saveIdempotency = (key: string, fingerprint: string, statusCode: number, body: unknown) => {
    const result: IdempotencyResult = { fingerprint, statusCode, body };
    store.saveIdempotency(key, result);
  };

  // Runtime child processes are not restored by this host. Preserve history and mark any
  // in-flight work interrupted so the client cannot mistake a stale turn for live execution.
  for (const [sessionId, stored] of store.sessions) {
    if (stored.summary.cloud) {
      cloudSessions?.restore(stored);
      continue;
    }
    if (stored.runtimeSession) continue;
    const activeTurnId = stored.summary.activeTurnId;
    if (activeTurnId) {
      append(sessionId, {
        eventType: "turn.failed",
        payload: { turnId: activeTurnId, message: "Host restarted during the active turn" },
      });
    } else if (stored.summary.status === "creating") {
      append(sessionId, { eventType: "session.status_changed", payload: { status: "failed" } });
    } else if (stored.summary.status === "idle") {
      append(sessionId, {
        eventType: "session.status_changed",
        payload: { status: "disconnected" },
      });
    }
  }

  app.get("/api/v1/health", async () => healthResponseSchema.parse({ status: "ok" }));

  app.get("/api/v1/updates", async (request, reply) => {
    try {
      const status = (await options.updateStatus?.()) ?? null;
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      return reply.header("cache-control", "no-store").send(status);
    } catch {
      return reply
        .code(503)
        .send(emptyError("update_status_unavailable", "Update status is unavailable"));
    }
  });

  app.post<{ Body: { code?: unknown; displayName?: unknown } }>(
    "/api/v1/devices/pair",
    async (request, reply) => {
      if (!options.pairingAuth)
        return reply.code(404).send(emptyError("not_found", "Pairing is unavailable"));
      const { code, displayName } = request.body ?? {};
      if (typeof code !== "string" || typeof displayName !== "string" || displayName.length > 120) {
        return reply.code(400).send(emptyError("validation_error", "Invalid pairing request"));
      }
      const paired = options.pairingAuth.exchangePairingCode(code, displayName);
      if (!paired)
        return reply
          .code(401)
          .send(emptyError("pairing_invalid", "Pairing code is invalid or expired"));
      return reply.code(201).send(paired);
    },
  );

  app.get("/api/v1/devices", async (_request, reply) => {
    if (!options.pairingAuth)
      return reply.code(404).send(emptyError("not_found", "Device management is unavailable"));
    return reply.send({ devices: options.pairingAuth.listDevices() });
  });

  app.delete<{ Params: { deviceId: string } }>(
    "/api/v1/devices/:deviceId",
    async (request, reply) => {
      if (!options.pairingAuth)
        return reply.code(404).send(emptyError("not_found", "Device management is unavailable"));
      if (!options.pairingAuth.revokeDevice(request.params.deviceId))
        return reply.code(404).send(emptyError("device_not_found", "Device was not found"));
      for (const [disconnect, deviceId] of activeSseReleases) {
        if (deviceId === request.params.deviceId) disconnect();
      }
      return reply.code(204).send();
    },
  );

  app.get("/api/v1/projects", async (request, reply) => {
    const enhanced = hasCloudDetails(request);
    reply.header("vary", cloudVary);
    const result = projectsResponseSchema.parse({
      ...(enhanced && { launchWithPrompt: true }),
      projects: [...projects.values()].map((project) =>
        enhanced
          ? {
              id: project.id,
              displayName: project.displayName,
              ...(project.cloudRepository
                ? { cloudRepository: project.cloudRepository, cloudGranted: true }
                : { cloudGranted: false }),
            }
          : { id: project.id, displayName: project.displayName },
      ),
    });
    return reply.send(result);
  });

  app.get<{ Querystring: { includeArchived?: string } }>(
    "/api/v1/projects/registry",
    async (request, reply) => {
      const includeArchived = request.query.includeArchived === "1";
      const list = await projectRegistry.listSummaries(includeArchived);
      const roots = isOwnerRequest(request) ? [...(await projectRegistry.ensureRoots())] : [];
      return reply.send(
        projectRegistryResponseSchema.parse({
          revision: projectRegistry.getRevision(),
          ownerRoots: roots,
          projects: list,
        }),
      );
    },
  );

  app.get<{ Querystring: { root?: string } }>(
    "/api/v1/projects/discover",
    async (request, reply) => {
      if (!isOwnerRequest(request)) {
        return reply
          .code(403)
          .send(
            emptyError("owner_required", "Owner authorization is required to discover projects"),
          );
      }
      try {
        const result = await projectRegistry.discover(request.query.root);
        return reply.send(discoverProjectsResponseSchema.parse(result));
      } catch (error) {
        if (error instanceof ProjectRegistryError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.post("/api/v1/projects", async (request, reply) => {
    if (!isOwnerRequest(request)) {
      return reply
        .code(403)
        .send(emptyError("owner_required", "Owner authorization is required to register projects"));
    }
    const parsed = registerProjectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(emptyError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid project"));
    }
    try {
      const result = await projectRegistry.register(parsed.data);
      return reply.code(201).send(result);
    } catch (error) {
      if (error instanceof ProjectRegistryError) {
        return reply.code(error.statusCode).send(emptyError(error.code, error.message));
      }
      throw error;
    }
  });

  app.patch<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId",
    async (request, reply) => {
      if (!isOwnerRequest(request)) {
        return reply
          .code(403)
          .send(emptyError("owner_required", "Owner authorization is required to update projects"));
      }
      const parsed = updateProjectRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(emptyError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid update"));
      }
      try {
        const result = await projectRegistry.update(request.params.projectId, parsed.data);
        return reply.send(result);
      } catch (error) {
        if (error instanceof ProjectRegistryError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.put<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/cloud-grant",
    async (request, reply) => {
      if (!isOwnerRequest(request)) {
        return reply
          .code(403)
          .send(
            emptyError("owner_required", "Owner authorization is required to grant Cloud access"),
          );
      }
      const parsed = cloudGrantRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(emptyError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid grant"));
      }
      try {
        const result = await projectRegistry.setCloudGrant(request.params.projectId, parsed.data);
        return reply.send(result);
      } catch (error) {
        if (error instanceof ProjectRegistryError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.get<{ Querystring: { refresh?: string; activity?: string } }>(
    "/api/v1/usage",
    async (request, reply) => {
      if (options.admission?.draining) return drainResponse(reply);
      const runtimes = await options.supervisor.runtimes();
      const refresh = request.query.refresh === "1";
      const read = async (id: string): Promise<AccountUsage> => {
        const session = [...store.sessions.values()].find(
          (item) => item.summary.runtimeId === id && item.runtimeSession?.readAccountUsage,
        );
        return (
          session?.runtimeSession?.readAccountUsage?.(refresh) ??
          (await options.supervisor.readAccountUsage?.(id, refresh)) ?? {
            state: id === "codex" ? "unavailable" : "unsupported",
            limits: [],
          }
        );
      };
      const overview: UsageOverview = await Promise.all(
        runtimes.map(async (runtime) => {
          const [account, localActivity] = await Promise.all([
            read(runtime.id),
            request.query.activity === "1"
              ? options.supervisor.readUsageActivity?.(runtime.id)
              : undefined,
          ]);
          return { id: runtime.id, name: runtime.displayName, account, localActivity };
        }),
      );
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      if (optedIn(request))
        overview.push({
          id: "command-code-cloud",
          name: "Command Code Cloud",
          account: { state: "unsupported", limits: [] },
        });
      return reply
        .header("cache-control", "no-store")
        .header("vary", cloudVary)
        .send(usageOverviewSchema.parse(overview));
    },
  );

  app.get("/api/v1/host-snapshot", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const resources = await sampleHost();
    const runtimes = await options.supervisor.runtimes();
    if (!isAuthorized(request))
      return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
    const adapters = runtimes.map((runtime) => ({
      runtime,
      connected: [...store.sessions.values()].filter(
        (item) => item.runtimeSession && item.summary.runtimeId === runtime.id,
      ).length,
    }));
    return reply.send(hostSnapshotSchema.parse({ ...resources, adapters }));
  });

  app.get("/api/v1/runtimes", async (request, reply) => {
    const includeActivity = request.headers[activityPresentationHeader] === "1";
    const result = runtimesResponseSchema.parse({
      runtimes: (await options.supervisor.runtimes()).map((runtime) => {
        if (!includeActivity && !optedIn(request) && runtime.installed) {
          const { appearance: _appearance, authentication: _authentication, ...legacy } = runtime;
          return runtimeSummarySchema.parse(legacy);
        }
        if (!includeActivity && runtime.installed && runtime.appearance) {
          const {
            reducedMotion: _reducedMotion,
            workSpinner: _workSpinner,
            ...colors
          } = runtime.appearance;
          return runtimeSummarySchema.parse({ ...runtime, appearance: colors });
        }
        return runtimeSummarySchema.parse(runtime);
      }),
    });
    return reply.header("vary", `${activityPresentationHeader}, ${cloudHeader}`).send(result);
  });

  app.get<{ Params: { runtimeId: string }; Querystring: { projectId?: string } }>(
    "/api/v1/runtimes/:runtimeId/native-sessions",
    async (request, reply) => {
      const projectId = request.query.projectId;
      if (!projectId || !projects.has(projectId)) {
        return reply.code(404).send(emptyError("project_not_found", "Project is not allowlisted"));
      }
      const runtimeId = request.params.runtimeId;
      const runtime = (await options.supervisor.runtimes()).find((item) => item.id === runtimeId);
      if (
        !runtime?.installed ||
        !runtime.capabilities.sessions.list ||
        !options.supervisor.listNativeSessions
      ) {
        return reply
          .code(409)
          .send(emptyError("runtime_unsupported", "Runtime cannot list native sessions"));
      }
      try {
        const sessions = await options.supervisor.listNativeSessions({ projectId, runtimeId });
        if (
          options.pairingAuth &&
          !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
        ) {
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        }
        const visible =
          request.headers[nativeResumeAvailabilityHeader] === "1"
            ? sessions
            : sessions.filter((session) => !session.unavailableReason);
        return reply
          .header("vary", nativeResumeAvailabilityHeader)
          .send({ sessions: nativeSessionSummarySchema.array().parse(visible) });
      } catch {
        return reply
          .code(502)
          .send(emptyError("runtime_error", "Runtime could not list native sessions"));
      }
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { branch?: string } }>(
    "/api/v1/projects/:projectId/cloud",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project)
        return reply.code(404).send(emptyError("project_not_found", "Project is not allowlisted"));
      const requestedBranch =
        typeof request.query.branch === "string" && request.query.branch.trim()
          ? request.query.branch.trim()
          : undefined;
      if (requestedBranch !== undefined && !cloudBranchSchema.safeParse(requestedBranch).success)
        return reply.code(400).send(emptyError("validation_error", "Invalid branch name"));
      const details = cloud
        ? await cloud.project(project, requestedBranch)
        : {
            available: false,
            code: "controller_missing" as const,
            checkedAt: new Date().toISOString(),
            reason: "The Command Code Cloud controller is unavailable.",
          };
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      try {
        requireCloudProject(project);
      } catch (error) {
        const failure = cloudFailure(error);
        return reply.code(failure.status).send(failure.body);
      }
      const result = cloudProjectSchema.parse(details);
      const legacy = result.available
        ? {
            available: true,
            repository: result.repository,
            branch: result.branch,
            dirty: result.dirty,
            version: result.version,
            models: result.models,
          }
        : { available: false, reason: result.reason };
      return reply.header("vary", cloudVary).send(hasCloudDetails(request) ? result : legacy);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/cloud/sessions",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project || !cloud)
        return reply
          .code(404)
          .send(emptyError("project_not_found", "Cloud project is unavailable"));
      try {
        const { repository } = await cloud.target(project, undefined, false);
        const results = await cloud.list(repository, true);
        if (!isAuthorized(request)) throw new CloudError("Device access was revoked.", 401);
        requireCloudProject(project);
        return reply.send(
          cloudDiscoverySchema.parse({
            sessions: results.map(({ id, state }) => ({ id, state })),
          }),
        );
      } catch (error) {
        const failure = cloudFailure(error);
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  app.get("/api/v1/cloud/readiness", async (request, reply) => {
    const summaries = await projectRegistry.listSummaries(false);
    const approved = [...projects.values()].filter((p) => Boolean(p.cloudRepository)).length;
    const eligible = summaries.filter((s) => Boolean(s.cloudRepository)).length;
    if (!cloud?.readiness) {
      const checkedAt = new Date().toISOString();
      const unavailable: CloudReadiness = {
        checkedAt,
        controller: {
          status: "unavailable",
          source: "none",
          message: "The Command Code Cloud controller is unavailable.",
        },
        authentication: { state: "unavailable" },
        githubAccount: {
          state: "unconfirmed",
          detail: "Install the Command Code Cloud controller to verify status.",
        },
        eligibility: { state: "unknown" },
        repositoryAccess: {
          approvedProjectsCount: approved,
          eligibleProjectsCount: eligible,
          appAccessState: "unknown_until_task",
          detail: `${approved} GitHub repo(s) authorized on this host.`,
        },
        capacity: {
          hostActiveProcesses: 0,
          hostMaxProcesses: 4,
          providerUsageState: "unavailable_via_cli",
        },
        availability: "unavailable",
        recoveryActions: [
          {
            id: "install-controller",
            label: "Install Cloud 1.94 controller",
            href: "https://commandcode.ai/docs/cloud#before-your-first-session",
          },
        ],
      };
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      return reply.send(cloudReadinessSchema.parse(unavailable));
    }
    const status = await cloud.readiness({ approved, eligible });
    if (!isAuthorized(request))
      return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
    return reply.send(cloudReadinessSchema.parse(status));
  });

  async function launchLocal(
    input: CreateSessionRequest,
    project: HostProject,
    key: string,
    fingerprint: string,
    supportsReattach: boolean,
    authorized: () => boolean,
  ): Promise<IdempotencyResult> {
    const localNativeId = input.nativeSessionId;
    const runtime = (await options.supervisor.runtimes()).find(
      (item) => item.id === input.runtimeId,
    );
    if (!runtime)
      return {
        fingerprint,
        statusCode: 404,
        body: emptyError("runtime_not_found", "Runtime is not available"),
      };
    if (!runtime.installed)
      return {
        fingerprint,
        statusCode: 409,
        body: emptyError("runtime_unavailable", "Runtime is not installed"),
      };
    if (input.nativeSessionId && !runtime.capabilities.sessions.resume) {
      return {
        fingerprint,
        statusCode: 409,
        body: emptyError("runtime_unsupported", "Runtime cannot resume native sessions"),
      };
    }
    if (!authorized()) {
      return {
        fingerprint,
        statusCode: 401,
        body: emptyError("auth_required", "Device access was revoked"),
      };
    }
    const existing = localNativeId
      ? [...store.sessions.values()].filter(
          ({ summary }) =>
            !summary.cloud &&
            summary.runtimeId === runtime.id &&
            summary.nativeSessionId === localNativeId &&
            summary.projectId === project.id,
        )
      : [];
    const attached = existing.find(({ runtimeSession }) => runtimeSession);
    const targetId = input.resumeFieldworkId;

    if (!supportsReattach && (targetId || (attached && reattachedSessions.has(attached))))
      return {
        fingerprint,
        statusCode: 409,
        body: emptyError(
          "client_update_required",
          "Refresh Fieldwork before resuming this conversation.",
        ),
      };
    const retained = targetId
      ? existing.find(({ summary }) => summary.id === targetId)
      : (attached ??
        (supportsReattach
          ? existing.sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt))[0]
          : undefined));
    if (targetId && !retained)
      return {
        fingerprint,
        statusCode: 404,
        body: emptyError(
          "not_found",
          "The selected Fieldwork conversation is unavailable for this project and agent.",
        ),
      };
    if (attached && retained !== attached)
      return {
        fingerprint,
        statusCode: 409,
        body: emptyError(
          "session_already_open",
          "This native conversation is already attached to another Fieldwork record.",
        ),
      };
    if (retained?.runtimeSession) {
      if (input.codexExecution)
        return {
          fingerprint,
          statusCode: 409,
          body: emptyError(
            "session_already_open",
            "This conversation is already open. Change permissions inside the session.",
          ),
        };
      const body = sessionResponseSchema.parse({ session: summary(retained) });
      saveIdempotency(key, fingerprint, 201, body);
      return { fingerprint, statusCode: 201, body };
    }
    const sessionId = retained?.summary.id ?? makeId("session");
    const createdAt = new Date().toISOString();
    const stored: StoredSession = retained ?? {
      summary: sessionSchema.parse({
        id: sessionId,
        machineId: options.machineId,
        projectId: project.id,
        runtimeId: runtime.id,
        status: "creating",
        createdAt,
        updatedAt: createdAt,
        activeTurnId: null,
      }),
      runtimeSession: null,
    };
    const registerSession = () => {
      store.sessions.set(sessionId, stored);
      try {
        append(sessionId, {
          eventType: "session.created",
          payload: { projectId: project.id, runtimeId: runtime.id },
        });
      } catch (error) {
        store.sessions.delete(sessionId);
        throw error;
      }
    };
    const recordFailedAttachment = () => {
      if (!store.sessions.has(sessionId)) registerSession();
      append(sessionId, {
        eventType: "session.status_changed",
        payload: { status: retained ? "disconnected" : "failed" },
      });
    };
    if (retained) {
      append(sessionId, { eventType: "session.status_changed", payload: { status: "creating" } });
    }
    let result: IdempotencyResult;
    let attachment: RuntimeSessionPort | undefined;
    let sendInitialPrompt: (() => void) | undefined;
    const token = Symbol();
    attachmentTokens.set(stored, token);
    const openingEvents: RuntimeEvent[] = [];
    let opened = false;
    const codexExecution =
      input.codexExecution ??
      (existing.length && runtime.id === "codex"
        ? ({ ...defaultCodexExecution, sandbox: "read-only", approvalPolicy: "never" } as const)
        : undefined);
    try {
      attachment = await options.supervisor.createSession({
        sessionId,
        projectId: project.id,
        projectPath: project.path,
        runtimeId: runtime.id,
        ...(localNativeId && { nativeSessionId: localNativeId }),
        ...(retained && { retainHistory: true }),
        // Hold the startup slot through handoff, including an atomic initial prompt.
        isActive: () => !opened || Boolean(stored.summary.activeTurnId),
        ...(codexExecution && { codexExecution }),
        onEvent(event) {
          if (attachmentTokens.get(stored) !== token) return;
          if (!opened) {
            openingEvents.push(event);
            return;
          }
          if (event.eventType === "session.error") {
            attachmentTokens.delete(stored);
            stored.runtimeSession = null;
            append(sessionId, event);
            if (stored.summary.nativeSessionId)
              append(sessionId, {
                eventType: "session.status_changed",
                payload: { status: "disconnected" },
              });
          } else append(sessionId, event);
        },
      });
      if (
        !authorized() ||
        (localNativeId && attachment.nativeSessionId !== localNativeId) ||
        openingEvents.some(({ eventType }) => eventType === "session.error")
      ) {
        attachmentTokens.delete(stored);
        const rejected = attachment;
        attachment = undefined;
        await rejected.close?.();
        if (!authorized()) {
          recordFailedAttachment();
          return {
            fingerprint,
            statusCode: 401,
            body: emptyError("auth_required", "Device access was revoked"),
          };
        }
        throw new Error("Runtime did not confirm the selected native conversation");
      }
      // Opening events are buffered above. A refused start must never publish a chat.
      if (!retained) registerSession();
      stored.runtimeSession = attachment;
      configurationGenerations.delete(stored);
      delete stored.modeRevisionRequired;
      if (retained) reattachedSessions.add(stored);
      opened = true;
      if (attachment.nativeSessionId && !retained) {
        stored.summary.nativeSessionId = attachment.nativeSessionId;
        stored.summary.nativeOrigin = localNativeId ? "resumed" : "created";
      }
      for (const event of openingEvents) append(sessionId, event);
      openingEvents.length = 0;
      append(sessionId, { eventType: "session.status_changed", payload: { status: "idle" } });
      if (input.initialPrompt !== undefined) {
        const turnId = makeId("turn");
        const promptText = input.initialPrompt;
        const startedAt = new Date().toISOString();
        stored.summary.title ??= promptText.replace(/\s+/g, " ").trim().slice(0, 120);
        stored.summary.activeTurnId = turnId;
        stored.summary.status = "running";
        stored.summary.updatedAt = startedAt;
        store.createTurn({
          id: turnId,
          sessionId,
          prompt: promptText,
          status: "running",
          createdAt: startedAt,
        });
        append(sessionId, { eventType: "turn.started", payload: { turnId } });
        append(sessionId, {
          eventType: "message.user",
          payload: { turnId, text: promptText },
        });
        append(sessionId, {
          eventType: "session.status_changed",
          payload: { status: "running" },
        });
        const runtime = attachment;
        sendInitialPrompt = () => {
          void Promise.resolve()
            .then(() => runtime.prompt(turnId, promptText))
            .catch(() => {
              if (stored.summary.activeTurnId === turnId)
                append(sessionId, {
                  eventType: "turn.failed",
                  payload: { turnId, message: "Runtime rejected the prompt" },
                });
            });
        };
      }
      result = {
        fingerprint,
        statusCode: 201,
        body: sessionResponseSchema.parse({ session: summary(stored) }),
      };
    } catch (error) {
      attachmentTokens.delete(stored);
      stored.runtimeSession = null;
      await attachment?.close?.().catch(() => {
        app.log.warn("Could not close the failed session attachment");
      });
      const busy = localNativeId && error instanceof NativeSessionBusyError;
      if (retained || (!busy && !(error instanceof RuntimeCapacityError))) {
        recordFailedAttachment();
      }
      if (busy) {
        result = {
          fingerprint,
          statusCode: 409,
          body: emptyError(nativeSessionBusyCode, "Open in another Codex app."),
        };
      } else if (error instanceof RuntimeCapacityError) {
        const slots = error.occupancy;
        const action =
          slots?.reason === "connections"
            ? "Connection limit reached. Reuse a connected session or disconnect an idle one."
            : slots && slots.reason !== "ceiling"
              ? "Wait for host resources to recover."
              : "Wait for an active turn to finish or queue your work.";
        result = {
          fingerprint,
          statusCode: 503,
          body: emptyError(
            "runtime_capacity",
            slots
              ? `${slots.running} active, ${slots.connected} connected, ${slots.starting} starting. Limit ${slots.limit} of ${slots.ceiling}. ${action}`
              : action,
          ),
        };
      } else {
        result = {
          fingerprint,
          statusCode: 502,
          body: emptyError("runtime_error", "Runtime could not create a session"),
        };
      }
    }
    store.saveIdempotency(key, result);
    if (result.statusCode === 201) sendInitialPrompt?.();
    return result;
  }
  function beginPrompt(
    stored: StoredSession,
    text: string,
    attachmentIds: string[],
    requestId: string,
  ) {
    // Check after asynchronous control reads and before pinning files or recording a turn.
    if (!stored.summary.cloud && stored.summary.runtimeId !== "fake") {
      const slots = options.supervisor.capacity?.();
      if (slots && slots.running + slots.reserved >= slots.limit) throw new RuntimeCapacityError();
    }
    const sessionId = stored.summary.id;
    const turnId = makeId("turn");
    let pinnedAttachments: StoredAttachmentRecord[] = [];
    if (attachmentIds.length > 0) {
      pinnedAttachments = vault.pinToTurn(sessionId, attachmentIds, turnId);
    }
    stored.summary.title ??= (
      text.replace(/\s+/g, " ").trim() ||
      pinnedAttachments[0]?.summary.displayName ||
      "Attachment"
    ).slice(0, 120);
    stored.summary.activeTurnId = turnId;
    stored.summary.status = "running";
    stored.summary.updatedAt = new Date().toISOString();
    store.createTurn({
      id: turnId,
      sessionId: sessionId,
      prompt: text,
      status: "running",
      createdAt: stored.summary.updatedAt,
    });
    append(sessionId, { eventType: "turn.started", payload: { turnId } });
    append(sessionId, {
      eventType: "message.user",
      payload: {
        turnId,
        text: text,
        ...(pinnedAttachments.length > 0
          ? { attachments: pinnedAttachments.map((item) => item.summary) }
          : {}),
      },
    });
    append(sessionId, {
      eventType: "session.status_changed",
      payload: { status: "running" },
    });
    const body = promptAcceptedResponseSchema.parse({
      accepted: true,
      requestId: requestId,
      turnId,
    });

    return { body, turnId, pinnedAttachments };
  }
  const missions = registerMissions(app, {
    store,
    projects,
    authorized: (owner) =>
      options.pairingAuth ? options.pairingAuth.hasCurrentDevice(owner) : owner === null,
    draining: () => !!(options.admission?.activationHold || options.admission?.draining),
    capacity: () => options.supervisor.capacity?.(),
    writing: (sessionId) =>
      changingControls.has(sessionId) || [...writing.values()].includes(sessionId),
    supports: (input) => {
      if (usageCommand(input.objective)) return false;
      if (!input.followUp) return true;
      const target = availableSession(input.followUp.sessionId);
      return (
        !!target &&
        !target.summary.cloud &&
        target.summary.runtimeId === input.runtimeId &&
        target.summary.projectId === input.projectId
      );
    },
    async start(input, key, allowed) {
      const project = projects.get(input.projectId);
      if (!project || !allowed()) return { reason: "Check project and device access." };
      const destination = (await options.supervisor.runtimes()).find(
        (r) => r.id === input.runtimeId,
      );
      if (
        !destination?.installed ||
        destination.authentication === "required" ||
        (!input.followUp && !destination.capabilities.sessions.create) ||
        !allowed()
      ) {
        return { reason: "Check the destination harness, sign-in and session support." };
      }
      if (createInFlight.size) return { reason: "Waiting for local starts.", retry: true };
      let sessionId = input.followUp?.sessionId;
      if (!sessionId) {
        const launch = {
          requestId: key,
          projectId: project.id,
          runtimeId: input.runtimeId,
          ...(input.codexExecution && { codexExecution: input.codexExecution }),
        };
        const result = await launchLocal(
          launch,
          project,
          key,
          JSON.stringify(launch),
          true,
          allowed,
        );
        if (result.statusCode === 503) return { reason: "Waiting for capacity.", retry: true };
        if (result.statusCode !== 201)
          return { reason: "Launch refused. Review the project, harness and device." };
        sessionId = sessionResponseSchema.parse(result.body).session.id;
      }
      const stored = availableSession(sessionId);
      const runtime = stored?.runtimeSession;
      if (
        !stored ||
        stored.summary.cloud ||
        !runtime ||
        stored.summary.runtimeId !== input.runtimeId ||
        stored.summary.projectId !== project.id
      )
        return { reason: "Reconnect the intended session and review its settings." };
      if (
        changingControls.has(sessionId) ||
        stored.summary.activeTurnId ||
        stored.summary.status !== "idle"
      )
        return { reason: "Session unavailable. Review the intended session." };
      changingControls.add(sessionId);
      let accepted = false;
      try {
        let controls = await runtime.getControls?.();
        if (input.pin && !input.followUp && controls?.model?.current !== input.pin) {
          if (
            !allowed() ||
            !runtime.setControl ||
            !controls?.model?.choices.some((choice) => choice.value === input.pin)
          )
            return { reason: "Pinned model unavailable. Check the harness." };
          await runtime.setControl({ kind: "model", value: input.pin });
          controls = await runtime.getControls?.();
        }
        if (
          input.pin &&
          (controls?.model?.current !== input.pin ||
            !controls.model.choices.some((c) => c.value === input.pin))
        )
          return { reason: "Pinned model unconfirmed. Check settings." };
        if (controls?.modelEffortState === "unconfirmed")
          return { reason: "Settings unconfirmed. Review before launching." };
        if (
          input.followUp &&
          (!controls ||
            configurationRevision(stored, controls) !== input.followUp.configurationRevision)
        )
          return { reason: "Settings changed. Cancel and queue with reviewed settings." };
        if (input.codexExecution) {
          const expected = input.codexExecution;
          const actual = controls?.codexExecution;
          if (
            actual?.sandbox !== expected.sandbox ||
            actual.approvalPolicy !== expected.approvalPolicy ||
            actual.approvalReviewer !== expected.approvalReviewer
          )
            return { reason: "Execution settings could not be confirmed." };
        }
        if (
          !allowed() ||
          stored.runtimeSession !== runtime ||
          stored.summary.status !== "idle" ||
          stored.summary.activeTurnId
        )
          return { reason: "Session or project changed. Check before starting." };
        if (createInFlight.size) return { reason: "Waiting for local starts.", retry: true };
        const { turnId, pinnedAttachments } = beginPrompt(
          stored,
          input.objective,
          input.followUp?.attachmentIds ?? [],
          key,
        );
        accepted = true;
        void Promise.resolve()
          .then(() =>
            runtime.prompt(
              turnId,
              input.objective,
              pinnedAttachments.length ? pinnedAttachments : undefined,
            ),
          )
          .catch(() => {
            if (stored.summary.activeTurnId === turnId)
              append(stored.summary.id, {
                eventType: "turn.failed",
                payload: { turnId, message: "Runtime rejected the prompt" },
              });
          });
        return { sessionId, turnId };
      } catch (error) {
        if (error instanceof RuntimeCapacityError)
          return { reason: "Waiting for local capacity.", retry: true };
        if (error instanceof AttachmentVaultError)
          return { reason: "Check the attachments and queue again." };
        throw error;
      } finally {
        changingControls.delete(sessionId);
        if (
          !accepted &&
          !input.followUp &&
          stored.runtimeSession === runtime &&
          !stored.summary.activeTurnId &&
          stored.summary.status === "idle"
        )
          await detach(stored);
      }
    },
  });
  const writing = new Map<object, string>();
  const lastView = new WeakMap<StoredSession, number>();
  // Protect uploads as soon as authentication completes, before buffering the body.
  app.addHook("onRequest", async (request) => {
    const { sessionId } = (request.params ?? {}) as { sessionId?: string };
    if (
      sessionId &&
      request.method !== "GET" &&
      !request.routeOptions.url?.endsWith("/release-idle")
    )
      writing.set(request, sessionId);
  });
  app.addHook("onResponse", async (request) => {
    writing.delete(request);
  });
  app.addHook("onRequestAbort", async (request) => {
    writing.delete(request);
  });
  function eligibleIdle() {
    const protectedIds = new Set(viewed.values());
    for (const id of writing.values()) protectedIds.add(id);
    for (const p of store.permissions.values()) if (!p.resolved) protectedIds.add(p.sessionId);
    for (const a of store.listAttachmentRecords())
      if (!a.summary.turnId) protectedIds.add(a.summary.sessionId);
    for (const t of store.turns.values())
      if (t.status === "running" || t.status === "unconfirmed") protectedIds.add(t.sessionId);
    return [...store.sessions.values()]
      .filter(
        ({ summary: s, runtimeSession: r }) =>
          r?.resumable &&
          r.close &&
          s.nativeSessionId &&
          r.nativeSessionId === s.nativeSessionId &&
          s.status === "idle" &&
          !s.activeTurnId &&
          !protectedIds.has(s.id) &&
          !missions.protects(s.id) &&
          !changingControls.has(s.id) &&
          availableSession(s.id) &&
          !resumeInFlight.has(JSON.stringify([s.runtimeId, s.nativeSessionId])),
      )
      .sort((a, b) => a.summary.updatedAt.localeCompare(b.summary.updatedAt));
  }
  function idleRevision(s: StoredSession) {
    return `${configurationGeneration(s)}-${store.nextSequence(s.summary.id)}`;
  }
  async function detach(s: StoredSession) {
    const runtime = s.runtimeSession;
    if (!runtime?.close) return;
    attachmentTokens.delete(s);
    s.runtimeSession = null;
    try {
      append(s.summary.id, {
        eventType: "session.status_changed",
        payload: { status: "disconnected" },
      });
    } finally {
      const closing = runtime.close();
      closingIdle.add(closing);
      try {
        await closing;
      } finally {
        closingIdle.delete(closing);
      }
    }
  }
  const grace = options.idleGraceMinutes ?? 0;
  if (!Number.isInteger(grace) || grace < 0 || grace > 1440)
    throw new Error("Invalid idle grace period");
  if (grace > 0)
    app.addHook("onReady", async () => {
      cleanupTimer = setInterval(() => {
        if (closingIdle.size || options.admission?.draining || options.admission?.activationHold)
          return;
        const oldest = eligibleIdle().find((session) => {
          const activeAt = Math.max(
            Date.parse(session.summary.updatedAt),
            lastView.get(session) ?? 0,
          );
          return (
            Date.now() - activeAt >= grace * 60000 &&
            [...store.turns.values()].some(
              (t) => t.sessionId === session.summary.id && t.status === "completed",
            )
          );
        });
        if (oldest)
          void detach(oldest).catch(() => app.log.warn("Idle detach could not be confirmed"));
      }, 30000);
      cleanupTimer.unref();
    });

  app.get("/api/v1/sessions", async (request, reply) => {
    const entries = [...store.sessions.values()].filter(({ summary }) =>
      availableSession(summary.id, optedIn(request)),
    );
    cloudSessions?.refreshDashboard(entries);
    reply.header("vary", `${cloudVary}, ${activityPresentationHeader}, x-rac-missions`);
    const result = sessionsResponseSchema.parse({
      sessions: entries.map((stored) => projectSession(request, summary(stored))),
    });
    if (request.headers[activityPresentationHeader] !== "2") return reply.send(result);
    const approvals = new Map<string, number>();
    for (const permission of store.permissions.values()) {
      const { sessionId, turnId, resolved } = permission;
      const current = store.sessions.get(sessionId);
      if (
        !resolved &&
        current?.runtimeSession &&
        current.summary.status === "waiting_permission" &&
        current.summary.activeTurnId === turnId
      ) {
        approvals.set(sessionId, (approvals.get(sessionId) ?? 0) + 1);
      }
    }
    const slots = options.supervisor.capacity?.();
    const attached = entries.filter((s) => s.runtimeSession && !s.summary.cloud);
    return reply.header("Cache-Control", "no-store").send({
      ...(slots && {
        capacity: capacitySchema.parse({
          ...slots,
          ...(request.headers["x-rac-missions"] === "1" && { queued: missions.queued() }),
          idle: attached.filter((s) => s.summary.status === "idle").length,
          releasable: eligibleIdle().map((s) => ({
            sessionId: s.summary.id,
            revision: idleRevision(s),
          })),
        }),
      }),
      sessions: result.sessions.map((session) => {
        const events = store.events.get(session.id) ?? [];
        let latest: SessionActivity["latest"];
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i];
          if (!event) continue;
          if (event.eventType === "permission.requested") {
            const permission = store.permissions.get(event.payload.permissionId);
            if (
              !approvals.has(session.id) ||
              !permission ||
              permission.resolved ||
              permission.sessionId !== session.id ||
              permission.turnId !== session.activeTurnId
            )
              continue;
          } else if (
            event.eventType !== "turn.completed" &&
            event.eventType !== "turn.failed" &&
            event.eventType !== "session.error"
          )
            continue;
          latest = { kind: event.eventType, sequence: event.sequence, timestamp: event.timestamp };
          break;
        }
        return {
          ...session,
          activity: sessionActivitySchema.parse({
            approvals: approvals.get(session.id) ?? 0,
            latest,
          }),
        };
      }),
    });
  });

  const createdPayload = async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (reply.statusCode !== 201 && reply.statusCode !== 200) return payload;
    reply.header("vary", cloudVary);
    return { session: projectSession(request, sessionResponseSchema.parse(payload).session) };
  };
  app.post("/api/v1/sessions", { preSerialization: createdPayload }, async (request, reply) => {
    const parsed = createSessionRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send(emptyError("validation_error", "Invalid session request"));
    const { execution: requestedExecution, projectId: requestedProjectId } = parsed.data;
    const directCloud = requestedExecution && parsed.data.initialPrompt !== undefined;
    const key = idemKey(directCloud ? "cloud-launch" : "create-session", parsed.data.requestId);
    const { reconcileOnly, ...launchInput } = parsed.data;
    const requestJson = JSON.stringify(launchInput);
    const fingerprint = directCloud
      ? createHash("sha256").update(requestJson).digest("hex")
      : requestJson;
    const project = projects.get(parsed.data.projectId);
    if (!project)
      return reply.code(404).send(emptyError("project_not_found", "Project is not allowlisted"));
    function canReturnCloudSession(result: IdempotencyResult) {
      if (!requestedExecution || result.statusCode !== 201) return true;
      const body = sessionResponseSchema.safeParse(result.body);
      const stored = body.success ? availableSession(body.data.session.id, true) : undefined;
      return !!stored?.summary.cloud && stored.summary.projectId === requestedProjectId;
    }
    const pending = createInFlight.get(key);
    if (pending) {
      if (pending.fingerprint !== fingerprint)
        return reply
          .code(409)
          .send(
            emptyError("idempotency_conflict", "Request ID was already used with different input"),
          );
      const result = await pending.promise;
      if (
        options.pairingAuth &&
        !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
      ) {
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      }
      if (!canReturnCloudSession(result))
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      return reply.code(result.statusCode).send(result.body);
    }
    const cached = store.getIdempotency(key);
    if (cached?.fingerprint === fingerprint && !canReturnCloudSession(cached))
      return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
    if (directCloud && cached?.fingerprint === fingerprint && cached.statusCode === 201) {
      const { session } = sessionResponseSchema.parse(cached.body);
      const stored = availableSession(session.id, true);
      if (stored)
        return reply.code(201).send(sessionResponseSchema.parse({ session: summary(stored) }));
    }
    if (replayIdempotency(key, fingerprint, reply)) return;
    if (reconcileOnly)
      return reply
        .code(409)
        .send(
          emptyError(
            "cloud_receipt_missing",
            "No launch receipt was found. Check Command Code Cloud for an existing run before starting another task.",
          ),
        );
    if (parsed.data.initialPrompt !== undefined && usageCommand(parsed.data.initialPrompt))
      return usageCommandResponse(reply);
    if (options.admission?.draining) return drainResponse(reply);
    if (!requestedExecution && missions.reserving(project.id))
      return reply
        .code(409)
        .send(emptyError("project_busy", "Queued work is starting. Check Missions."));
    const localNativeId = requestedExecution ? undefined : parsed.data.nativeSessionId;
    const resumeKey = localNativeId
      ? JSON.stringify([parsed.data.runtimeId, localNativeId])
      : undefined;
    if (resumeKey && resumeInFlight.has(resumeKey))
      return reply
        .code(409)
        .send(emptyError("resume_pending", "This native conversation is already opening."));
    if (resumeKey) resumeInFlight.add(resumeKey);
    const promise = Promise.resolve().then(async (): Promise<IdempotencyResult> => {
      const execution = parsed.data.execution;
      if (execution) {
        try {
          if (
            !cloudSessions ||
            parsed.data.runtimeId !== "command-code" ||
            parsed.data.nativeSessionId
          )
            throw new CloudError("Cloud location is available only for Command Code.", 400);
          const initialPrompt = parsed.data.initialPrompt;
          if (initialPrompt !== undefined) {
            if (execution.sessionId)
              throw new CloudError("Initial prompts apply only to new cloud sessions.", 400);
            cloudSessions.checkPromptText(initialPrompt);
          }
          const prepared = await cloudSessions.prepare(project, execution);
          if (!isAuthorized(request)) throw new CloudError("Device access was revoked.", 401);
          requireCloudProject(project);
          const entries = prepared.nativeId ? [...store.sessions.values()] : [];
          const existing =
            prepared.nativeId &&
            entries.find(
              (entry) =>
                entry.summary.cloud?.repository === prepared.cloud.repository &&
                entry.summary.nativeSessionId === prepared.nativeId,
            );
          if (
            !existing &&
            entries.some(
              ({ summary }) =>
                summary.cloud?.repository === prepared.cloud.repository &&
                summary.cloud.state === "submitting" &&
                !summary.nativeSessionId,
            )
          )
            throw new CloudError("Wait for the pending Cloud submission before attaching.");
          const stored = existing || {
            summary: sessionSchema.parse({
              id: makeId("session"),
              machineId: options.machineId,
              projectId: project.id,
              runtimeId: "command-code",
              status: cloudSessions.status(prepared.cloud),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeTurnId: null,
              cloud: prepared.cloud,
              ...(prepared.nativeId && {
                nativeSessionId: prepared.nativeId,
                nativeOrigin: "resumed",
              }),
            }),
            runtimeSession: null,
          };
          if (existing && stored.summary.projectId !== project.id)
            throw new CloudError("Open this cloud session from its originally approved project.");
          if (!existing) {
            store.sessions.set(stored.summary.id, stored);
            append(stored.summary.id, {
              eventType: "session.created",
              payload: { projectId: project.id, runtimeId: "command-code" },
            });
            append(stored.summary.id, {
              eventType: "cloud.updated",
              payload: {
                cloud: prepared.cloud,
                status: stored.summary.status,
                activeTurnId: null,
                ...(prepared.nativeId && { nativeSessionId: prepared.nativeId }),
              },
            });
            if (initialPrompt !== undefined) {
              const turnId = makeId("turn");
              const createdTurnAt = new Date().toISOString();
              stored.summary.title ??= initialPrompt.replace(/\s+/g, " ").trim().slice(0, 120);
              stored.summary.activeTurnId = turnId;
              stored.summary.status = "running";
              stored.summary.updatedAt = createdTurnAt;
              store.createTurn({
                id: turnId,
                sessionId: stored.summary.id,
                prompt: initialPrompt,
                status: "running",
                createdAt: createdTurnAt,
              });
              append(stored.summary.id, { eventType: "turn.started", payload: { turnId } });
              append(stored.summary.id, {
                eventType: "message.user",
                payload: { turnId, text: initialPrompt },
              });
              append(stored.summary.id, {
                eventType: "session.status_changed",
                payload: { status: "running" },
              });
              const receipt = {
                key,
                result: { fingerprint, statusCode: 201, body: null },
                buildResult: () => ({
                  fingerprint,
                  statusCode: 201,
                  body: sessionResponseSchema.parse({ session: summary(stored) }),
                }),
              };
              const submitPromise = cloudSessions.submit(
                stored,
                initialPrompt,
                () => isAuthorized(request),
                receipt,
                { expectedSha: execution.expectedSha, recoveryReceipt: receipt },
              );
              cloudSubmissions.add(submitPromise);
              try {
                await submitPromise;
              } catch (error) {
                const failure = cloudFailure(error);
                if (error instanceof CloudError && error.uncertain) {
                  const unconfirmedBody = sessionResponseSchema.parse({
                    session: summary(stored),
                  });
                  saveIdempotency(key, fingerprint, 201, unconfirmedBody);
                  return { fingerprint, statusCode: 201, body: unconfirmedBody };
                }
                store.discardUnlaunchedSession(stored.summary.id);
                saveIdempotency(key, fingerprint, failure.status, failure.body);
                return { fingerprint, statusCode: failure.status, body: failure.body };
              } finally {
                cloudSubmissions.delete(submitPromise);
              }
              const acceptedBody =
                store.getIdempotency(key)?.body ??
                sessionResponseSchema.parse({ session: summary(stored) });
              saveIdempotency(key, fingerprint, 201, acceptedBody);
              return { fingerprint, statusCode: 201, body: acceptedBody };
            }
          } else await cloudSessions.refresh(stored, true);
          const body = sessionResponseSchema.parse({ session: summary(stored) });
          saveIdempotency(key, fingerprint, 201, body);
          return { fingerprint, statusCode: 201, body };
        } catch (error) {
          const result = cloudFailure(error);
          return { fingerprint, statusCode: result.status, body: result.body };
        }
      }
      return launchLocal(
        parsed.data,
        project,
        key,
        fingerprint,
        request.headers[sessionConfigurationHeader] === "1",
        () => isAuthorized(request),
      );
    });
    createInFlight.set(key, { fingerprint, promise });
    try {
      const result = await promise;
      if (
        options.pairingAuth &&
        !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
      ) {
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      }
      if (!canReturnCloudSession(result))
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      return reply.code(result.statusCode).send(result.body);
    } finally {
      createInFlight.delete(key);
      if (resumeKey) resumeInFlight.delete(resumeKey);
    }
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      return reply.header("vary", cloudVary).send(
        sessionResponseSchema.parse({
          session: projectSession(request, summary(stored)),
        }),
      );
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/snapshot",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const includeActivityDetails = request.headers[activityPresentationHeader] === "1";
      const sessionSummary = projectSession(request, summary(stored));
      const retained = store.events.get(request.params.sessionId) ?? [];
      const events = hasCloudDetails(request) ? retained : retained.map(withoutCloudEventDetails);
      const includeUsage = request.headers[usagePresentationHeader] === "1";
      const snapshot = reduceSessionSnapshot(sessionSummary, events, { includeActivityDetails });
      if (!includeUsage) delete snapshot.snapshot.usage;
      else if (stored.usage) snapshot.snapshot.usage = stored.usage;
      return reply
        .header("vary", `${cloudVary}, ${activityPresentationHeader}, ${usagePresentationHeader}`)
        .send(sessionSnapshotSchema.parse(snapshot));
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/attachments",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      if (stored.summary.cloud) {
        return reply
          .code(400)
          .send(
            emptyError(
              "attachments_unsupported_cloud",
              "Command Code Cloud does not support binary attachments yet.",
            ),
          );
      }
      const rawFilename = String(request.headers["x-rac-filename"] ?? "attachment");
      let filename = rawFilename;
      try {
        filename = decodeURIComponent(rawFilename);
      } catch {
        filename = rawFilename;
      }
      const headerDeclaredMime =
        typeof request.headers["x-rac-declared-mime"] === "string"
          ? request.headers["x-rac-declared-mime"].split(";", 1)[0]?.trim()
          : undefined;
      let declaredMime =
        headerDeclaredMime ??
        (typeof request.headers["content-type"] === "string"
          ? request.headers["content-type"].split(";", 1)[0]?.trim()
          : undefined);
      let data: Buffer;
      if (Buffer.isBuffer(request.body)) {
        data = request.body;
      } else if (request.body && typeof request.body === "object") {
        const body = request.body as { filename?: unknown; mimeType?: unknown; base64?: unknown };
        if (typeof body.filename === "string") filename = body.filename;
        if (typeof body.mimeType === "string") declaredMime = body.mimeType;
        if (typeof body.base64 !== "string") {
          return reply
            .code(400)
            .send(emptyError("invalid_upload", "Expected binary body or base64 payload"));
        }
        data = Buffer.from(body.base64, "base64");
      } else {
        return reply.code(400).send(emptyError("invalid_upload", "Missing attachment body"));
      }
      try {
        const attachment = await vault.saveDraft({
          sessionId: stored.summary.id,
          projectId: stored.summary.projectId,
          filename,
          ...(declaredMime ? { declaredMime } : {}),
          data,
        });
        return reply.code(201).send({ attachment });
      } catch (error) {
        if (error instanceof AttachmentVaultError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { sessionId: string; attachmentId: string } }>(
    "/api/v1/sessions/:sessionId/attachments/:attachmentId/download",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const record = vault.getAttachment(stored.summary.id, request.params.attachmentId);
      if (!record) return reply.code(404).send(emptyError("not_found", "Attachment was not found"));
      const stream = await vault.openDownload(record);
      if (!stream) return reply.code(404).send(emptyError("not_found", "Attachment was not found"));
      if (!isAuthorized(request) || !availableSession(stored.summary.id, optedIn(request))) {
        stream.destroy();
        return reply.code(404).send(emptyError("not_found", "Attachment was not found"));
      }
      const safeName = record.summary.displayName.replace(/["\\\r\n]/g, "_");
      return reply
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("content-disposition", `attachment; filename="${safeName}"`)
        .type(record.summary.mimeType)
        .send(stream);
    },
  );

  app.delete<{ Params: { sessionId: string; attachmentId: string } }>(
    "/api/v1/sessions/:sessionId/attachments/:attachmentId",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      try {
        const deleted = await vault.deleteDraft(stored.summary.id, request.params.attachmentId);
        if (!deleted)
          return reply.code(404).send(emptyError("not_found", "Attachment was not found"));
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof AttachmentVaultError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/artifacts",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      return reply.send({ artifacts: vault.listArtifacts(stored.summary.id) });
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/artifacts",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const project = projects.get(stored.summary.projectId);
      if (!project)
        return reply.code(404).send(emptyError("project_not_found", "Project is not allowlisted"));
      const parsed = registerArtifactRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(emptyError("invalid_request", "Invalid artifact request"));
      }
      try {
        const artifact = await vault.registerArtifact({
          sessionId: stored.summary.id,
          projectId: stored.summary.projectId,
          projectRoot: project.path,
          requestedPath: parsed.data.path,
          displayName: parsed.data.displayName,
        });
        return reply.code(201).send({ artifact });
      } catch (error) {
        if (error instanceof AttachmentVaultError) {
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { sessionId: string; artifactId: string } }>(
    "/api/v1/sessions/:sessionId/artifacts/:artifactId/download",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const record = vault.getArtifact(stored.summary.id, request.params.artifactId);
      if (!record) return reply.code(404).send(emptyError("not_found", "Artifact was not found"));
      const stream = await vault.openDownload(record);
      if (!stream) return reply.code(404).send(emptyError("not_found", "Artifact was not found"));
      if (!isAuthorized(request) || !availableSession(stored.summary.id, optedIn(request))) {
        stream.destroy();
        return reply.code(404).send(emptyError("not_found", "Artifact was not found"));
      }
      const safeName = record.summary.displayName.replace(/["\\\r\n]/g, "_");
      return reply
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("content-disposition", `attachment; filename="${safeName}"`)
        .type(record.summary.mimeType)
        .send(stream);
    },
  );

  app.put<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/settings",
    { preSerialization: createdPayload },
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, true);
      if (!cloudSessions || !stored?.summary.cloud)
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      const input = cloudSettingsSchema.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid cloud settings"));
      try {
        await cloudSessions.settings(stored, input.data, () => isAuthorized(request));
        return reply.send(sessionResponseSchema.parse({ session: summary(stored) }));
      } catch (error) {
        const failure = cloudFailure(error);
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/refresh",
    { preSerialization: createdPayload },
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, true);
      if (!cloudSessions || !stored?.summary.cloud)
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      await cloudSessions.refresh(stored, true);
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      return reply.send(sessionResponseSchema.parse({ session: summary(stored) }));
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/reviewed",
    { preSerialization: createdPayload },
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, true);
      if (!cloudSessions || !stored?.summary.cloud)
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      try {
        const parsed = cloudReviewSchema.safeParse(request.body);
        if (!parsed.success)
          return reply
            .code(400)
            .send(
              emptyError("validation_error", "Review the current Cloud history before continuing"),
            );
        await cloudSessions.acknowledgeFollowUp(stored, parsed.data.expectedSequence, () =>
          isAuthorized(request),
        );
        return reply.send(sessionResponseSchema.parse({ session: summary(stored) }));
      } catch (error) {
        const failure = cloudFailure(error);
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/reconcile",
    { preSerialization: createdPayload },
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, true);
      if (!cloudSessions || !stored?.summary.cloud)
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      try {
        const parsed = cloudReconcileSchema.safeParse(request.body);
        if (!parsed.success)
          return reply
            .code(400)
            .send(emptyError("validation_error", "Choose how to reconcile this Cloud session."));
        await cloudSessions.reconcile(stored, parsed.data, () => isAuthorized(request));
        return reply.send(sessionResponseSchema.parse({ session: summary(stored) }));
      } catch (error) {
        const failure = cloudFailure(error);
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/stop",
    { preSerialization: createdPayload },
    async (request, reply) => {
      const { sessionId } = request.params;
      const stored = availableSession(sessionId, true);
      if (!cloudSessions || !stored?.summary.cloud)
        return reply.code(404).send(emptyError("not_found", "Cloud session was not found"));
      const parsed = cloudStopSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid cloud stop request"));
      const key = idemKey(`cloud-stop:${sessionId}`, parsed.data.requestId);
      const fingerprint = JSON.stringify(parsed.data);
      if (replayIdempotency(key, fingerprint, reply)) return;
      saveIdempotency(
        key,
        fingerprint,
        409,
        emptyError("cloud_pending", "Cloud stop has not been confirmed."),
      );
      try {
        await cloudSessions.stop(stored, () => isAuthorized(request));
        if (!isAuthorized(request)) throw new CloudError("Device access was revoked.", 401);
        const result = sessionResponseSchema.parse({ session: summary(stored) });
        saveIdempotency(key, fingerprint, 200, result);
        return reply.send(result);
      } catch (error) {
        const failure = cloudFailure(error);
        saveIdempotency(key, fingerprint, failure.status, failure.body);
        return reply.code(failure.status).send(failure.body);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/model-catalog",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const stored = availableSession(request.params.sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const runtime = stored.runtimeSession;
      if (!runtime) return reply.type("application/json").send("null");
      const catalog = await options.supervisor.readModelCatalog?.(stored.summary.runtimeId);
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      if (runtime !== stored.runtimeSession || !catalog)
        return reply.type("application/json").send("null");
      return reply.send(modelCatalogSchema.parse(catalog));
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/controls",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const runtime = stored.runtimeSession;
      const negotiated = negotiatesConfiguration(request, stored);
      const generation = negotiated ? configurationGeneration(stored) : undefined;
      if (negotiated && changingControls.has(request.params.sessionId))
        return staleConfiguration(reply);
      try {
        const controls = (await runtime?.getControls?.()) ?? { commands: [] };
        if (!isAuthorized(request))
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        if (
          negotiated &&
          (runtime !== stored.runtimeSession ||
            changingControls.has(request.params.sessionId) ||
            generation !== configurationGeneration(stored))
        )
          return staleConfiguration(reply);
        return sendControls(request, reply, stored, controls);
      } catch {
        return reply.code(502).send(emptyError("runtime_error", "Could not load session controls"));
      }
    },
  );

  app.put<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/controls",
    async (request, reply) => {
      const { sessionId } = request.params;
      const input = changeSessionControlSchema.safeParse(request.body);
      if (!input.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid session setting"));
      const stored = availableSession(sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const runtime = stored.runtimeSession;
      if (!runtime?.setControl)
        return reply
          .code(409)
          .send(emptyError("runtime_unsupported", "This session does not expose settings"));
      if (
        stored.summary.activeTurnId ||
        activeStatuses.has(stored.summary.status) ||
        changingControls.has(sessionId)
      ) {
        return reply
          .code(409)
          .send(emptyError("session_busy", "Wait for the session to finish the current action"));
      }
      if (options.admission?.draining) return drainResponse(reply);
      const expectedRevision = request.headers[expectedConfigurationRevisionHeader];
      if (expectedRevision === undefined && requiresConfigurationRevision(request, stored))
        return staleConfiguration(reply);
      if (expectedRevision !== undefined && !validConfigurationRevision(expectedRevision))
        return reply
          .code(400)
          .send(emptyError("validation_error", "Invalid configuration revision"));
      changingControls.add(sessionId);
      try {
        const current =
          expectedRevision !== undefined || input.data.kind === "mode"
            ? await runtime.getControls?.()
            : undefined;
        if (!isAuthorized(request))
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        if (options.admission?.draining) return drainResponse(reply);
        if (runtime !== stored.runtimeSession) return staleConfiguration(reply);
        if (
          expectedRevision !== undefined &&
          (!current || expectedRevision !== configurationRevision(stored, current))
        )
          return staleConfiguration(reply);
        if (input.data.kind === "mode") {
          const mode = current?.mode;
          if (!mode)
            return reply
              .code(409)
              .send(
                emptyError("runtime_unsupported", "This session does not expose a native mode"),
              );
          if (mode.revision !== input.data.expectedRevision)
            return reply
              .code(409)
              .send(
                emptyError(
                  "settings_changed",
                  "The native mode changed. Review the current setting and try again.",
                ),
              );
          stored.modeRevisionRequired = true;
        }
        // Even a rejected runtime call can have applied part of a settings change.
        configurationGenerations.set(stored, randomUUID());
        const controls = await runtime.setControl(input.data);
        if (!isAuthorized(request))
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        if (runtime !== stored.runtimeSession) return staleConfiguration(reply);
        return sendControls(request, reply, stored, controls);
      } catch {
        return reply
          .code(502)
          .send(
            emptyError(
              "runtime_error",
              "The runtime could not apply this setting. Refresh to check the current selection.",
            ),
          );
      } finally {
        changingControls.delete(sessionId);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/release-idle",
    async (request, reply) => {
      const body = request.body;
      if (options.admission?.draining) return drainResponse(reply);
      if (
        !body ||
        typeof body !== "object" ||
        !("revision" in body) ||
        typeof body.revision !== "string"
      )
        return reply.code(400).send(emptyError("validation_error", "Missing connection revision"));
      const stored = eligibleIdle().find((s) => s.summary.id === request.params.sessionId);
      if (!stored || idleRevision(stored) !== body.revision)
        return reply
          .code(409)
          .send(emptyError("idle_changed", "This session changed. Refresh and check again."));
      await detach(stored);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/disconnect",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      if (
        changingControls.has(request.params.sessionId) ||
        stored.summary.status === "creating" ||
        stored.summary.activeTurnId ||
        activeStatuses.has(stored.summary.status)
      ) {
        return reply
          .code(409)
          .send(
            emptyError("active_turn", "Cancel or wait for the current turn before disconnecting"),
          );
      }
      await detach(stored);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/prompts",
    async (request, reply) => {
      const parsed = promptRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid prompt request"));
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const key = idemKey(`prompt:${request.params.sessionId}`, parsed.data.requestId);
      const { reconcileOnly, ...submission } = parsed.data;
      const fingerprint = JSON.stringify(submission);
      if (replayIdempotency(key, fingerprint, reply)) return;
      if (!reconcileOnly && usageCommand(parsed.data.text)) return usageCommandResponse(reply);
      if (changingControls.has(request.params.sessionId)) {
        return reply
          .code(409)
          .send(emptyError("session_busy", "Wait for the session settings to finish updating"));
      }
      if (reconcileOnly)
        return reply
          .code(409)
          .send(
            stored.summary.cloud
              ? emptyError(
                  "cloud_receipt_missing",
                  "Fieldwork has no saved receipt for this submission. Check the existing cloud sessions before sending any new task.",
                )
              : emptyError(
                  "prompt_receipt_missing",
                  "Fieldwork has no saved receipt for this prompt. Check the session history before sending any new task.",
                ),
          );
      if (options.admission?.draining) return drainResponse(reply);
      if (stored.summary.activeTurnId || activeStatuses.has(stored.summary.status)) {
        return reply
          .code(409)
          .send(emptyError("active_turn", "Session already has an active turn"));
      }
      if (missions.reserving(stored.summary.projectId))
        return reply
          .code(409)
          .send(emptyError("project_busy", "Queued work is starting. Check Missions."));
      const cloudPrompt = cloudSessions && stored.summary.cloud;
      if (!stored.runtimeSession && !cloudPrompt)
        return reply
          .code(409)
          .send(emptyError("session_unavailable", "Session runtime is unavailable"));
      const attachmentIds = parsed.data.attachmentIds ?? [];
      if (cloudPrompt && attachmentIds.length > 0) {
        return reply
          .code(400)
          .send(
            emptyError(
              "attachments_unsupported_cloud",
              "Command Code Cloud does not support binary attachments yet.",
            ),
          );
      }
      const expectedModeRevision = request.headers[expectedModeRevisionHeader];
      const expectedConfigurationRevision = request.headers[expectedConfigurationRevisionHeader];
      if (
        expectedConfigurationRevision === undefined &&
        requiresConfigurationRevision(request, stored)
      )
        return staleConfiguration(reply);
      if (
        expectedConfigurationRevision !== undefined &&
        !validConfigurationRevision(expectedConfigurationRevision)
      )
        return reply
          .code(400)
          .send(emptyError("validation_error", "Invalid configuration revision"));
      if (
        stored.runtimeSession &&
        (stored.modeRevisionRequired ||
          expectedModeRevision !== undefined ||
          expectedConfigurationRevision !== undefined)
      ) {
        const modeChanged = () =>
          reply
            .code(409)
            .send(
              emptyError(
                "settings_changed",
                "Execution mode changed. Review the current mode before sending.",
              ),
            );
        if (stored.modeRevisionRequired && expectedModeRevision === undefined) return modeChanged();
        if (
          expectedModeRevision !== undefined &&
          (typeof expectedModeRevision !== "string" ||
            !/^\d+$/.test(expectedModeRevision) ||
            !Number.isSafeInteger(Number(expectedModeRevision)))
        ) {
          return reply
            .code(400)
            .send(emptyError("validation_error", "Invalid execution mode revision"));
        }
        const runtime = stored.runtimeSession;
        changingControls.add(request.params.sessionId);
        try {
          const controls = await runtime.getControls?.();
          if (!isAuthorized(request))
            return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
          if (options.admission?.draining) return drainResponse(reply);
          if (
            expectedModeRevision !== undefined &&
            (runtime !== stored.runtimeSession ||
              controls?.mode?.revision !== Number(expectedModeRevision))
          )
            return modeChanged();
          if (
            expectedConfigurationRevision !== undefined &&
            (runtime !== stored.runtimeSession ||
              !controls ||
              expectedConfigurationRevision !== configurationRevision(stored, controls))
          )
            return staleConfiguration(reply);
          if (controls?.modelEffortState === "unconfirmed")
            return reply
              .code(409)
              .send(
                emptyError(
                  "settings_unconfirmed",
                  "The runtime has not confirmed its settings. Refresh or reconnect the session before sending.",
                ),
              );
        } catch {
          return expectedConfigurationRevision === undefined
            ? modeChanged()
            : staleConfiguration(reply);
        } finally {
          changingControls.delete(request.params.sessionId);
        }
      }
      if (cloudPrompt) {
        try {
          cloudSessions.checkPrompt(stored, parsed.data.text);
        } catch (error) {
          const failure = cloudFailure(error);
          return reply.code(failure.status).send(failure.body);
        }
      }

      let started: ReturnType<typeof beginPrompt>;
      try {
        started = beginPrompt(stored, parsed.data.text, attachmentIds, parsed.data.requestId);
      } catch (error) {
        if (error instanceof RuntimeCapacityError)
          return reply
            .code(503)
            .send(
              emptyError(
                "runtime_capacity",
                "No active slot available. Wait or queue this prompt.",
              ),
            );
        if (error instanceof AttachmentVaultError)
          return reply.code(error.statusCode).send(emptyError(error.code, error.message));
        throw error;
      }
      const { turnId, pinnedAttachments, body } = started;
      if (cloudPrompt) {
        saveIdempotency(
          key,
          fingerprint,
          409,
          emptyError("cloud_pending", "Cloud submission has not been confirmed."),
        );
        const pending = cloudSessions
          .submit(stored, parsed.data.text, () => isAuthorized(request), {
            key,
            result: { fingerprint, statusCode: 202, body },
          })
          .then(
            () => ({ status: 202, body }),
            (error: unknown) => {
              const failure = cloudFailure(error);
              saveIdempotency(key, fingerprint, failure.status, failure.body);
              return failure;
            },
          );
        cloudSubmissions.add(pending);
        try {
          const result = await pending;
          if (!isAuthorized(request))
            return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
          return reply.code(result.status).send(result.body);
        } finally {
          cloudSubmissions.delete(pending);
        }
      }
      saveIdempotency(key, fingerprint, 202, body);
      try {
        await stored.runtimeSession?.prompt(
          turnId,
          parsed.data.text,
          pinnedAttachments.length > 0 ? pinnedAttachments : undefined,
        );
      } catch {
        append(request.params.sessionId, {
          eventType: "turn.failed",
          payload: { turnId, message: "Runtime rejected the prompt" },
        });
      }
      return reply.code(202).send(body);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cancel",
    async (request, reply) => {
      const parsed = cancelTurnRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid cancellation request"));
      const stored = availableSession(request.params.sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const key = idemKey(`cancel:${request.params.sessionId}`, parsed.data.requestId);
      const fingerprint = JSON.stringify(parsed.data);
      if (replayIdempotency(key, fingerprint, reply)) return;
      if (stored.summary.activeTurnId !== parsed.data.turnId) {
        return reply
          .code(409)
          .send(emptyError("turn_mismatch", "Turn is not active in this session"));
      }
      if (!stored.runtimeSession)
        return reply
          .code(409)
          .send(emptyError("session_unavailable", "Session runtime is unavailable"));
      const body = cancelAcceptedResponseSchema.parse({
        accepted: true,
        requestId: parsed.data.requestId,
        turnId: parsed.data.turnId,
      });
      saveIdempotency(key, fingerprint, 202, body);
      stored.summary.status = "stopping";
      stored.summary.updatedAt = new Date().toISOString();
      append(request.params.sessionId, {
        eventType: "session.status_changed",
        payload: { status: "stopping" },
      });
      try {
        await stored.runtimeSession.cancel(parsed.data.turnId);
      } catch {
        store.deleteIdempotency(key);
        if (
          stored.summary.activeTurnId === parsed.data.turnId &&
          stored.summary.status === "stopping"
        ) {
          const waiting = [...store.permissions.values()].some(
            (permission) =>
              permission.sessionId === request.params.sessionId &&
              permission.turnId === parsed.data.turnId &&
              !permission.resolved,
          );
          append(request.params.sessionId, {
            eventType: "session.status_changed",
            payload: { status: waiting ? "waiting_permission" : "running" },
          });
        }
        return reply
          .code(502)
          .send(emptyError("runtime_error", "Runtime could not confirm cancellation"));
      }
      return reply.code(202).send(body);
    },
  );

  app.post<{ Params: { permissionId: string } }>(
    "/api/v1/permissions/:permissionId/respond",
    async (request, reply) => {
      const parsed = permissionResponseRequestSchema
        .omit({ permissionId: true })
        .safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send(emptyError("validation_error", "Invalid permission response"));
      const permissionId = request.params.permissionId;
      const key = idemKey(`permission:${permissionId}`, parsed.data.requestId);
      const fingerprint = JSON.stringify(parsed.data);
      if (replayIdempotency(key, fingerprint, reply)) return;
      const permission = store.permissions.get(permissionId);
      if (!permission || permission.resolved)
        return reply
          .code(404)
          .send(emptyError("permission_not_found", "Permission is not pending"));
      const expected = request.headers["x-rac-decision"];
      if (expected !== undefined) {
        const event = store.events
          .get(permission.sessionId)
          ?.slice()
          .reverse()
          .find(
            (e) =>
              e.eventType === "permission.requested" &&
              e.payload.permissionId === permissionId &&
              e.payload.turnId === permission.turnId,
          );
        if (
          !event ||
          expected !==
            encodeURIComponent(
              JSON.stringify([permission.sessionId, permission.turnId, event.timestamp]),
            )
        )
          return reply
            .code(409)
            .send(
              emptyError("decision_changed", "This decision changed. Check the current session."),
            );
      }
      if (!permission.options.some((option) => option.optionId === parsed.data.optionId)) {
        return reply
          .code(400)
          .send(
            emptyError("invalid_permission_option", "Option ID was not provided by the runtime"),
          );
      }
      const stored = availableSession(permission.sessionId);
      if (!stored?.runtimeSession)
        return reply
          .code(409)
          .send(emptyError("session_unavailable", "Session runtime is unavailable"));
      if (
        stored.summary.activeTurnId !== permission.turnId ||
        stored.summary.status !== "waiting_permission"
      ) {
        return reply
          .code(409)
          .send(
            emptyError("permission_not_pending", "This turn is no longer waiting for approval"),
          );
      }
      const body = permissionAcceptedResponseSchema.parse({
        accepted: true as const,
        requestId: parsed.data.requestId,
        permissionId,
        optionId: parsed.data.optionId,
      });
      permission.resolved = true;
      try {
        await stored.runtimeSession.respondPermission(permissionId, parsed.data.optionId);
      } catch {
        const failure = emptyError("runtime_error", "Permission delivery could not be confirmed");
        append(permission.sessionId, {
          eventType: "permission.expired",
          payload: { permissionId },
        });
        saveIdempotency(key, fingerprint, 502, failure);
        return reply.code(502).send(failure);
      }
      saveIdempotency(key, fingerprint, 200, body);
      return reply.code(200).send(body);
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/events",
    async (request, reply) => {
      const header = request.headers["last-event-id"];
      let afterSequence = 0;
      if (header !== undefined) {
        if (
          typeof header !== "string" ||
          !/^\d+$/.test(header) ||
          !Number.isSafeInteger(Number(header))
        ) {
          return reply
            .code(400)
            .send(
              emptyError("invalid_event_cursor", "Last-Event-ID must be a non-negative integer"),
            );
        }
        afterSequence = Number(header);
      }
      const sessionId = request.params.sessionId;
      const streamSession = availableSession(sessionId, optedIn(request));
      if (!streamSession)
        return reply.code(404).send(emptyError("not_found", "Session was not found"));
      const oldestSequence = store.oldestEventSequence(sessionId) ?? 1;
      const latestSequence = store.nextSequence(sessionId) - 1;
      const includeUsage = request.headers[usagePresentationHeader] === "1";
      const replayThrough = includeUsage
        ? latestSequence
        : (store.events
            .get(sessionId)
            ?.filter((event) => event.eventType !== "usage.updated")
            .at(-1)?.sequence ?? afterSequence);
      const cursorAhead = afterSequence > latestSequence;
      if (cursorAhead || afterSequence < oldestSequence - 1) {
        return reply.code(410).send(
          apiErrorSchema.parse({
            error: {
              code: "event_history_expired",
              message: cursorAhead
                ? "This event cursor is ahead of the stored history. Reconnect from the retained history."
                : "This event cursor is older than the retained replay history. Reconnect from the retained history.",
              oldestSequence,
            },
          }),
        );
      }

      const deviceId = request.authenticatedDeviceId ?? "unauthenticated";
      const deviceCount = sseCountByDevice.get(deviceId) ?? 0;
      if (activeSseCount >= sseLimits.global || deviceCount >= sseLimits.perDevice) {
        return reply
          .header("retry-after", "1")
          .code(429)
          .send(
            emptyError(
              "sse_connection_limit",
              "Active event stream limit reached; retry after an existing stream closes",
            ),
          );
      }

      let subscription: ReturnType<HostStore["subscribe"]> | undefined;
      let releaseCloud: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        subscription?.close();
        releaseCloud?.();
        clearInterval(heartbeat);
        activeSseCount -= 1;
        const currentDeviceCount = sseCountByDevice.get(deviceId) ?? 0;
        if (currentDeviceCount <= 1) sseCountByDevice.delete(deviceId);
        else sseCountByDevice.set(deviceId, currentDeviceCount - 1);
        activeSseReleases.delete(disconnect);
        viewed.delete(disconnect);
        lastView.set(streamSession, Date.now());
      };
      const disconnect = () => {
        release();
        reply.raw.destroy();
      };
      activeSseCount += 1;
      sseCountByDevice.set(deviceId, deviceCount + 1);
      activeSseReleases.set(disconnect, deviceId);
      viewed.set(disconnect, sessionId);
      reply.raw.once("close", release);
      reply.raw.once("error", release);
      request.raw.once("aborted", release);

      try {
        const includeActivity = request.headers[activityPresentationHeader] === "1";
        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          [eventReplayThroughHeader]: replayThrough,
          [eventHeartbeatHeader]: heartbeatIntervalMs,
        });
        reply.raw.flushHeaders();
        const writeFrame = (frame: string) => {
          if (released || reply.raw.writableEnded) return false;
          const accepted = options.sseWrite
            ? options.sseWrite(reply.raw, frame)
            : reply.raw.write(frame);
          if (accepted) return true;
          // Node accepted the last frame into its buffer. Stop queuing frames and let
          // this bounded batch drain so replay can advance past a large event.
          subscription?.close();
          const timeout = setTimeout(disconnect, 2_000);
          timeout.unref();
          reply.raw.once("close", () => clearTimeout(timeout));
          reply.raw.end();
          return false;
        };
        const writeEvent = (event: EventEnvelope) => {
          if (!includeUsage && event.eventType === "usage.updated") return true;
          const cloudEvent = hasCloudDetails(request) ? event : withoutCloudEventDetails(event);
          const projected = includeActivity ? cloudEvent : withoutActivityDetails(cloudEvent);
          return writeFrame(`id: ${event.sequence}\ndata: ${JSON.stringify(projected)}\n\n`);
        };
        subscription = store.subscribe(sessionId, afterSequence, writeEvent);
        for (const event of subscription.replay) {
          if (!writeEvent(event)) break;
        }
        if (!released && !reply.raw.writableEnded) {
          heartbeat = setInterval(() => {
            try {
              writeFrame(": heartbeat\n\n");
            } catch {
              disconnect();
            }
          }, heartbeatIntervalMs);
          heartbeat.unref();
          if (streamSession.summary.cloud) releaseCloud = cloudSessions?.watch(streamSession);
        }
      } catch (error) {
        release();
        reply.raw.destroy(error instanceof Error ? error : undefined);
      }
    },
  );

  return app;
}

function legacySession(session: SessionSummary): SessionSummary {
  const {
    title: _title,
    nativeSessionId: _nativeId,
    nativeOrigin: _nativeOrigin,
    cloud: _cloud,
    ...legacy
  } = session;
  return legacy;
}

function withoutCloudDetails(cloud: NonNullable<SessionSummary["cloud"]>) {
  const { targetSha: _targetSha, stopRequestedAt: _stopRequestedAt, ...legacy } = cloud;
  return legacy;
}

function withoutCloudEventDetails(event: EventEnvelope): EventEnvelope {
  return event.eventType === "cloud.updated"
    ? { ...event, payload: { ...event.payload, cloud: withoutCloudDetails(event.payload.cloud) } }
    : event;
}

// An installed PWA can keep its previous bundle open during a host upgrade.
function withoutActivityDetails(event: EventEnvelope): EventEnvelope {
  if (event.eventType === "tool.updated" && event.payload.details) {
    const { details: _details, ...payload } = event.payload;
    return { ...event, payload };
  }
  if (event.eventType === "message.delta" && event.payload.messageId) {
    const { messageId: _messageId, ...payload } = event.payload;
    return { ...event, payload };
  }
  if (
    event.eventType === "message.user" &&
    (event.payload.attachments || event.payload.messageId)
  ) {
    const { attachments: _attachments, messageId: _messageId, ...payload } = event.payload;
    return { ...event, payload };
  }
  return event;
}

export { createFakeRuntimeSupervisor } from "./fake-runtime.js";
export type { RuntimeEvent, RuntimeSessionPort, RuntimeSupervisorPort } from "./ports.js";
export { createRuntimeSupervisor } from "./runtime-supervisor.js";
export { InMemoryHostStore, SQLiteHostStore } from "./store.js";
