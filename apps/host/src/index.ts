import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { extname } from "node:path";
import fastifyStatic from "@fastify/static";
import type {
  EventEnvelope,
  SessionControls,
  SessionSummary,
  UpdateStatus,
} from "@remote-agent-console/contracts";
import {
  activityPresentationHeader,
  apiErrorSchema,
  cancelAcceptedResponseSchema,
  cancelTurnRequestSchema,
  changeSessionControlSchema,
  cloudDiscoverySchema,
  cloudHeader,
  cloudProjectSchema,
  cloudReviewSchema,
  cloudSettingsSchema,
  cloudStopSchema,
  createSessionRequestSchema,
  defaultCodexExecution,
  eventEnvelopeSchema,
  eventHeartbeatHeader,
  eventReplayThroughHeader,
  executionControlsHeader,
  expectedModeRevisionHeader,
  healthResponseSchema,
  nativeSessionSummarySchema,
  permissionAcceptedResponseSchema,
  permissionResponseRequestSchema,
  projectsResponseSchema,
  promptAcceptedResponseSchema,
  promptRequestSchema,
  runtimeSummarySchema,
  runtimesResponseSchema,
  sessionControlsSchema,
  sessionResponseSchema,
  sessionSchema,
  sessionsResponseSchema,
  workspacesHeader,
} from "@remote-agent-console/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  InMemoryRateLimiter,
  type PairingAuthService,
  type RateLimitResult,
} from "./auth/device-auth.js";
import { canReadCloud, createCloudSessions } from "./cloud-sessions.js";
import { CloudError, type CommandCloud } from "./command-cloud.js";
import type { RuntimeEvent, RuntimeSupervisorPort } from "./ports.js";
import { createWorktreeManager, WorkspaceError } from "./projects/worktree.js";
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
  admission?: HostAdmission;
  updateStatus?: () => Promise<UpdateStatus>;
  machineId: string;
  projects: readonly HostProject[];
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
  makeId?: (kind: "session" | "turn" | "event") => string;
}

const emptyError = (code: string, message: string) =>
  apiErrorSchema.parse({ error: { code, message } });
const heartbeatIntervalMs = 15_000;
const activeStatuses = new Set(["running", "waiting_permission", "waiting_input", "stopping"]);

export function createHostApp(options: HostAppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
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
  const store = options.store ?? new InMemoryHostStore();
  const sseLimits = options.sseConnectionLimits ?? { global: 64, perDevice: 4 };
  for (const [name, value] of Object.entries(sseLimits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`sseConnectionLimits.${name} must be a positive safe integer`);
    }
  }
  let activeSseCount = 0;
  const sseCountByDevice = new Map<string, number>();
  const activeSseReleases = new Map<() => void, string>();
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter();
  const pairingRateLimit = options.pairingRateLimit ?? { limit: 5, windowMs: 60_000 };
  const authFailureRateLimit = options.authFailureRateLimit ?? { limit: 20, windowMs: 60_000 };
  const mutationRateLimit = options.mutationRateLimit ?? { limit: 60, windowMs: 60_000 };
  store.replaceProjects(options.projects);
  const makeId = options.makeId ?? ((kind: string) => `${kind}-${randomUUID()}`);
  const projects = new Map(options.projects.map((project) => [project.id, project]));
  const worktrees = createWorktreeManager();
  const cloudSubmissions = new Set<Promise<unknown>>();
  app.addHook("preClose", async () => {
    for (const disconnect of [...activeSseReleases.keys()]) disconnect();
    cloudSessions?.close();
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled(cloudSubmissions);
    if (options.supervisor.close) await options.supervisor.close();
    store.close?.();
  });
  const changingControls = new Set<string>();
  const createInFlight = new Map<
    string,
    { fingerprint: string; promise: Promise<IdempotencyResult> }
  >();

  const drainResponse = (reply: FastifyReply) =>
    reply
      .code(503)
      .send(emptyError("host_draining", "Fieldwork is finishing active work before an update."));
  if (options.admission) {
    options.admission.isQuiescent = () =>
      createInFlight.size === 0 &&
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
            `mutation:${device.id}`,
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
    stored.summary.updatedAt = new Date().toISOString();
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
      if (permission) permission.resolved = true;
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

  const summary = ({ summary, workspace }: StoredSession): SessionSummary =>
    sessionSchema.parse({
      ...summary,
      ...(workspace && {
        workspace: { id: workspace.id, branch: workspace.branch, baseCommit: workspace.baseCommit },
      }),
    });
  const cloud = options.cloud;
  const cloudSessions = cloud && createCloudSessions(cloud, store, append);
  const optedIn = (request: FastifyRequest) => request.headers[cloudHeader] === "1";
  const includesWorkspaces = (request: FastifyRequest) => request.headers[workspacesHeader] === "1";
  const sessionForClient = (request: FastifyRequest, session: SessionSummary) => {
    const compatible = optedIn(request) ? session : legacySession(session);
    const { workspace, ...rest } = compatible;
    return includesWorkspaces(request) && workspace ? { ...rest, workspace } : rest;
  };
  const isAuthorized = (request: FastifyRequest) =>
    !options.pairingAuth || options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId);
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
      if (stored.workspace && stored.summary.nativeSessionId)
        append(sessionId, {
          eventType: "session.status_changed",
          payload: { status: "disconnected" },
        });
    } else if (stored.summary.status === "creating") {
      append(sessionId, { eventType: "session.status_changed", payload: { status: "failed" } });
    } else if (
      stored.summary.status === "idle" ||
      (stored.summary.status === "failed" && stored.workspace && stored.summary.nativeSessionId)
    ) {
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
    const result = projectsResponseSchema.parse({
      projects: [...projects.values()].map(({ id, displayName, worktreeRoot }) => ({
        id,
        displayName,
        ...(includesWorkspaces(request) && worktreeRoot && { worktrees: true }),
      })),
    });
    return reply.header("vary", workspacesHeader).send(result);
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
        return reply.send({ sessions: nativeSessionSummarySchema.array().parse(sessions) });
      } catch {
        return reply
          .code(502)
          .send(emptyError("runtime_error", "Runtime could not list native sessions"));
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId/cloud",
    async (request, reply) => {
      const project = projects.get(request.params.projectId);
      if (!project)
        return reply.code(404).send(emptyError("project_not_found", "Project is not allowlisted"));
      const details = cloud
        ? await cloud.project(project)
        : {
            available: false,
            reason: "The Command Code Cloud controller is unavailable.",
          };
      if (!isAuthorized(request))
        return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
      return reply.send(cloudProjectSchema.parse(details));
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
        const { repository } = await cloud.target(project);
        const results = await cloud.list(repository, true);
        if (!isAuthorized(request)) throw new CloudError("Device access was revoked.", 401);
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

  app.get("/api/v1/sessions", async (request, reply) => {
    const entries = [...store.sessions.values()].filter(({ summary }) =>
      availableSession(summary.id, optedIn(request)),
    );
    cloudSessions?.refreshDashboard(entries);
    return reply.header("vary", `${cloudHeader}, ${workspacesHeader}`).send(
      sessionsResponseSchema.parse({
        sessions: entries.map((stored) => sessionForClient(request, summary(stored))),
      }),
    );
  });

  const createdPayload = async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (reply.statusCode !== 201) return payload;
    reply.header("vary", `${cloudHeader}, ${workspacesHeader}`);
    return { session: sessionForClient(request, sessionResponseSchema.parse(payload).session) };
  };
  const interruptedWorkspaceLaunch = () =>
    emptyError(
      "workspace_creation_interrupted",
      "Fieldwork could not confirm this launch. Review Sessions before starting a new request.",
    );
  app.post("/api/v1/sessions", { preSerialization: createdPayload }, async (request, reply) => {
    const parsed = createSessionRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send(emptyError("validation_error", "Invalid session request"));
    const { reconcileOnly, ...intent } = parsed.data;
    const { execution: requestedExecution, projectId: requestedProjectId } = intent;
    const key = idemKey("create-session", parsed.data.requestId);
    const fingerprint = JSON.stringify(intent);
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
    if (replayIdempotency(key, fingerprint, reply)) return;
    if (reconcileOnly) return reply.code(409).send(interruptedWorkspaceLaunch());
    if (options.admission?.draining) return drainResponse(reply);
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
          const prepared = await cloudSessions.prepare(project, execution);
          if (!isAuthorized(request)) throw new CloudError("Device access was revoked.", 401);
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
          } else await cloudSessions.refresh(stored, true);
          const body = sessionResponseSchema.parse({ session: summary(stored) });
          saveIdempotency(key, fingerprint, 201, body);
          return { fingerprint, statusCode: 201, body };
        } catch (error) {
          const result = cloudFailure(error);
          return { fingerprint, statusCode: result.status, body: result.body };
        }
      }
      const runtime = (await options.supervisor.runtimes()).find(
        (item) => item.id === parsed.data.runtimeId,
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
      const requestedWorkspace = parsed.data.workspace;
      const previous =
        requestedWorkspace?.mode === "resume"
          ? availableSession(requestedWorkspace.sessionId)
          : undefined;
      if (requestedWorkspace && !project.worktreeRoot)
        return {
          fingerprint,
          statusCode: 409,
          body: emptyError(
            "workspace_disabled",
            "Isolated worktrees are disabled for this project.",
          ),
        };
      if (
        requestedWorkspace?.mode === "resume" &&
        (!previous?.workspace ||
          !previous.summary.nativeSessionId ||
          previous.summary.projectId !== project.id ||
          previous.summary.runtimeId !== runtime.id ||
          previous.runtimeSession ||
          previous.summary.activeTurnId ||
          !["failed", "disconnected"].includes(previous.summary.status))
      )
        return {
          fingerprint,
          statusCode: 409,
          body: emptyError(
            "workspace_not_resumable",
            "This worktree session is unavailable for resume.",
          ),
        };
      const nativeSessionId = previous?.summary.nativeSessionId ?? parsed.data.nativeSessionId;
      if (nativeSessionId && !runtime.capabilities.sessions.resume) {
        return {
          fingerprint,
          statusCode: 409,
          body: emptyError("runtime_unsupported", "Runtime cannot resume native sessions"),
        };
      }
      if (
        options.pairingAuth &&
        !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
      ) {
        return {
          fingerprint,
          statusCode: 401,
          body: emptyError("auth_required", "Device access was revoked"),
        };
      }
      const sessionId = makeId("session");
      const createdAt = new Date().toISOString();
      const stored: StoredSession = {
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
        ...(previous?.workspace && { workspace: previous.workspace }),
      };
      store.sessions.set(sessionId, stored);
      let announced = false;
      const recordCreation = (receipt?: StoreReceipt) => {
        if (announced) return;
        append(
          sessionId,
          {
            eventType: "session.created",
            payload: { projectId: project.id, runtimeId: runtime.id },
          },
          receipt,
        );
        announced = true;
      };
      if (!requestedWorkspace) recordCreation();
      const recordUnconfirmedLaunch = () =>
        recordCreation({
          key,
          result: {
            fingerprint,
            statusCode: 409,
            body: interruptedWorkspaceLaunch(),
          },
        });
      const checkWorkspaceAuthorization = () => {
        if (!isAuthorized(request))
          throw new WorkspaceError("auth_required", "Device access was revoked", 401);
      };
      const codexExecution =
        requestedWorkspace?.mode === "resume" && runtime.id === "codex"
          ? {
              ...defaultCodexExecution,
              sandbox: "read-only" as const,
              approvalPolicy: "never" as const,
            }
          : parsed.data.codexExecution;
      let result: IdempotencyResult;
      try {
        const runtimeSession = await options.supervisor.createSession({
          sessionId,
          projectId: project.id,
          projectPath: project.path,
          runtimeId: runtime.id,
          ...(nativeSessionId && { nativeSessionId }),
          ...(requestedWorkspace && {
            async resolveWorkspace() {
              if (requestedWorkspace.mode === "new") {
                const created = await worktrees.create(project, (record) => {
                  checkWorkspaceAuthorization();
                  stored.workspace = record;
                  recordUnconfirmedLaunch();
                });
                store.qualifyWorkspace(sessionId, created.directoryIdentity);
              }
              if (!stored.workspace) throw new Error("Worktree registration is missing");
              const path = await worktrees.reopen(project, stored.workspace);
              checkWorkspaceAuthorization();
              recordUnconfirmedLaunch();
              return path;
            },
          }),
          ...(codexExecution && { codexExecution }),
          onEvent(event) {
            if (event.eventType === "session.error" && stored.runtimeSession?.nativeSessionId) {
              stored.runtimeSession = null;
              append(sessionId, event);
              append(sessionId, {
                eventType: "session.status_changed",
                payload: { status: "disconnected" },
              });
            } else {
              append(sessionId, event);
            }
          },
        });
        if (requestedWorkspace?.mode === "resume" && runtime.id !== "codex")
          stored.workspaceModeReview = null;
        stored.runtimeSession = runtimeSession;
        if (stored.runtimeSession.nativeSessionId) {
          stored.summary.nativeSessionId = stored.runtimeSession.nativeSessionId;
          stored.summary.nativeOrigin = nativeSessionId ? "resumed" : "created";
        }
        stored.summary.status = "idle";
        stored.summary.updatedAt = new Date().toISOString();
        append(sessionId, { eventType: "session.status_changed", payload: { status: "idle" } });
        result = {
          fingerprint,
          statusCode: 201,
          body: sessionResponseSchema.parse({ session: summary(stored) }),
        };
      } catch (error) {
        recordCreation();
        stored.summary.status = "failed";
        stored.summary.updatedAt = new Date().toISOString();
        append(sessionId, { eventType: "session.status_changed", payload: { status: "failed" } });
        result =
          error instanceof WorkspaceError
            ? {
                fingerprint,
                statusCode: error.status,
                body: emptyError(error.code, error.message),
              }
            : error instanceof RuntimeCapacityError
              ? {
                  fingerprint,
                  statusCode: 503,
                  body: emptyError(
                    "runtime_capacity",
                    "Disconnect an idle session before opening another",
                  ),
                }
              : {
                  fingerprint,
                  statusCode: 502,
                  body: emptyError("runtime_error", "Runtime could not create a session"),
                };
        if (!(error instanceof WorkspaceError && error.code === "workspace_busy")) {
          store.saveIdempotency(key, result);
        }
        return result;
      }
      store.saveIdempotency(key, result);
      return result;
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
    }
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId, optedIn(request));
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      return reply.header("vary", `${cloudHeader}, ${workspacesHeader}`).send(
        sessionResponseSchema.parse({
          session: sessionForClient(request, summary(stored)),
        }),
      );
    },
  );

  app.put<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId/cloud/settings",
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
    "/api/v1/sessions/:sessionId/cloud/stop",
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
    "/api/v1/sessions/:sessionId/controls",
    async (request, reply) => {
      const stored = availableSession(request.params.sessionId);
      if (!stored) return reply.code(404).send(emptyError("not_found", "Session was not found"));
      try {
        const controls = (await stored.runtimeSession?.getControls?.()) ?? { commands: [] };
        if (
          options.pairingAuth &&
          !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
        ) {
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        }
        const { mode, codexExecution, collaboration, ...legacy } =
          sessionControlsSchema.parse(controls);
        const workspaceModeReview = includesWorkspaces(request)
          ? worktreeModeStatus(stored, mode)
          : undefined;
        return reply.header("vary", `${executionControlsHeader}, ${workspacesHeader}`).send({
          ...legacy,
          ...(mode && request.headers[executionControlsHeader] === "1" && { mode }),
          ...(codexExecution &&
            request.headers[executionControlsHeader] === "1" && { codexExecution }),
          ...(collaboration &&
            request.headers[executionControlsHeader] === "1" && { collaboration }),
          ...(workspaceModeReview && { workspaceModeReview }),
        });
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
      changingControls.add(sessionId);
      try {
        if (input.data.kind === "mode") {
          const mode = (await runtime.getControls?.())?.mode;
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
          if (!isAuthorized(request))
            return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
          stored.modeRevisionRequired = true;
        }
        const controls = await runtime.setControl(input.data);
        if (
          options.pairingAuth &&
          !options.pairingAuth.hasCurrentDevice(request.authenticatedDeviceId)
        ) {
          return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
        }
        const { mode, codexExecution, collaboration, ...legacy } =
          sessionControlsSchema.parse(controls);
        if (
          input.data.kind === "mode" &&
          mode?.current === input.data.value &&
          stored.workspaceModeReview !== undefined
        )
          stored.workspaceModeReview = { revision: mode.revision, value: mode.current };
        const workspaceModeReview = includesWorkspaces(request)
          ? worktreeModeStatus(stored, mode)
          : undefined;
        return reply.header("vary", `${executionControlsHeader}, ${workspacesHeader}`).send({
          ...legacy,
          ...(mode && request.headers[executionControlsHeader] === "1" && { mode }),
          ...(codexExecution &&
            request.headers[executionControlsHeader] === "1" && { codexExecution }),
          ...(collaboration &&
            request.headers[executionControlsHeader] === "1" && { collaboration }),
          ...(workspaceModeReview && { workspaceModeReview }),
        });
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
      if (stored.runtimeSession?.close) {
        const runtime = stored.runtimeSession;
        stored.runtimeSession = null;
        append(request.params.sessionId, {
          eventType: "session.status_changed",
          payload: { status: "disconnected" },
        });
        await runtime.close?.();
      }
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
      const cloudPrompt = cloudSessions && stored.summary.cloud;
      if (!stored.runtimeSession && !cloudPrompt)
        return reply
          .code(409)
          .send(emptyError("session_unavailable", "Session runtime is unavailable"));
      const expectedModeRevision = request.headers[expectedModeRevisionHeader];
      if (
        stored.runtimeSession &&
        (stored.modeRevisionRequired ||
          expectedModeRevision !== undefined ||
          stored.workspaceModeReview !== undefined)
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
        const modeUnavailable = () =>
          reply
            .code(409)
            .send(
              emptyError(
                "workspace_mode_unavailable",
                "Fieldwork needs a confirmed native execution mode before sending prompts in this worktree.",
              ),
            );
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
          const mode = (await runtime.getControls?.())?.mode;
          if (!isAuthorized(request))
            return reply.code(401).send(emptyError("auth_required", "Device access was revoked"));
          if (options.admission?.draining) return drainResponse(reply);
          if (runtime !== stored.runtimeSession) return modeChanged();
          const workspaceModeReview = worktreeModeStatus(stored, mode);
          if (workspaceModeReview === "unavailable") return modeUnavailable();
          if (workspaceModeReview === "required") return modeChanged();
          if (
            !mode ||
            expectedModeRevision === undefined ||
            mode.revision !== Number(expectedModeRevision)
          )
            return modeChanged();
        } catch {
          return stored.workspaceModeReview === undefined ? modeChanged() : modeUnavailable();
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

      const turnId = makeId("turn");
      stored.summary.title ??= parsed.data.text.replace(/\s+/g, " ").slice(0, 120);
      stored.summary.activeTurnId = turnId;
      stored.summary.status = "running";
      stored.summary.updatedAt = new Date().toISOString();
      store.createTurn({
        id: turnId,
        sessionId: request.params.sessionId,
        prompt: parsed.data.text,
        status: "running",
        createdAt: stored.summary.updatedAt,
      });
      append(request.params.sessionId, { eventType: "turn.started", payload: { turnId } });
      append(request.params.sessionId, {
        eventType: "message.user",
        payload: { turnId, text: parsed.data.text },
      });
      append(request.params.sessionId, {
        eventType: "session.status_changed",
        payload: { status: "running" },
      });
      const body = promptAcceptedResponseSchema.parse({
        accepted: true,
        requestId: parsed.data.requestId,
        turnId,
      });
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
        await stored.runtimeSession?.prompt(turnId, parsed.data.text);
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
      };
      const disconnect = () => {
        release();
        reply.raw.destroy();
      };
      activeSseCount += 1;
      sseCountByDevice.set(deviceId, deviceCount + 1);
      activeSseReleases.set(disconnect, deviceId);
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
          [eventReplayThroughHeader]: latestSequence,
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
          const projected = includeActivity ? event : withoutActivityDetails(event);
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

function worktreeModeStatus(
  stored: StoredSession,
  mode: SessionControls["mode"],
): SessionControls["workspaceModeReview"] {
  const confirmed = stored.workspaceModeReview;
  if (confirmed === undefined) return undefined;
  if (!mode?.choices.some(({ value }) => value === mode.current)) return "unavailable";
  if (confirmed?.revision !== mode.revision || confirmed?.value !== mode.current) return "required";
  return undefined;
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
  return event;
}

export { createFakeRuntimeSupervisor } from "./fake-runtime.js";
export type { RuntimeEvent, RuntimeSessionPort, RuntimeSupervisorPort } from "./ports.js";
export { createRuntimeSupervisor } from "./runtime-supervisor.js";
export { InMemoryHostStore, SQLiteHostStore } from "./store.js";
