import {
  type AcceptedResponse,
  type ArtifactSummary,
  type AttachmentSummary,
  activityPresentationHeader,
  apiErrorSchema,
  artifactSummarySchema,
  attachmentSummarySchema,
  type Capacity,
  type ChangeSessionControl,
  type CloudBranchEntry,
  type CloudDiscovery,
  type CloudGrantRequest,
  type CloudProject,
  type CloudReadiness,
  type CloudReconcile,
  type CloudSettings,
  type CloudSyncState,
  type CloudUnavailableCode,
  type CreateSessionRequest,
  capacitySchema,
  cloudDetailsHeader,
  cloudDiscoverySchema,
  cloudHeader,
  cloudProjectSchema,
  cloudReadinessSchema,
  type DiscoverProjectsResponse,
  discoverProjectsResponseSchema,
  type EventEnvelope,
  eventEnvelopeSchema,
  eventHeartbeatHeader,
  eventReplayThroughHeader,
  executionControlsHeader,
  expectedConfigurationRevisionHeader,
  expectedModeRevisionHeader,
  hostSnapshotSchema,
  inboxSchema,
  type Mission,
  type MissionAction,
  type MissionInput,
  missionSchema,
  modelCatalogSchema,
  type NativeSessionSummary,
  type NoticeAction,
  nativeResumeAvailabilityHeader,
  nativeSessionSummarySchema,
  noticeResultSchema,
  type ProjectRegistryResponse,
  type ProjectSummary,
  type PromptRequest,
  projectRegistryResponseSchema,
  projectsResponseSchema,
  type RegisterProjectRequest,
  type RuntimeSummary,
  runtimeSummarySchema,
  type Session,
  type SessionActivity,
  type SessionControls,
  type SessionSnapshot,
  sessionActivitySchema,
  sessionConfigurationHeader,
  sessionControlsSchema,
  sessionSchema,
  sessionSnapshotSchema,
  type UpdateProjectRequest,
  type UpdateStatus,
  type UsageOverview,
  updateStatusSchema,
  usageOverviewSchema,
  usagePresentationHeader,
} from "@remote-agent-console/contracts";

export type {
  ArtifactSummary,
  AttachmentSummary,
  ChangeSessionControl,
  CloudBranchEntry,
  CloudProject,
  CloudReadiness,
  CloudReconcile,
  CloudSyncState,
  CloudUnavailableCode,
  DiscoverProjectsResponse,
  ProjectRegistryResponse,
  SessionControls,
  SessionSnapshot,
};

export interface SessionSummary extends Session {
  activity?: SessionActivity;
  projectDisplayName?: string;
}

export interface SessionCreated extends Session {}

export class HostApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "HostApiError";
  }
}

function parseContract<T>(
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new HostApiError(
      `The host returned an unexpected ${label}. Check that the host and client versions match.`,
      502,
      "invalid_response",
    );
  }
  return parsed.data;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function isDeviceCredential(value: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const finalCharacter = value.at(-1);
  // A 32-byte value encodes to 43 base64url characters. Its final 6-bit
  // symbol contains four data bits and two zero padding bits.
  return finalCharacter !== undefined && BASE64URL_ALPHABET.indexOf(finalCharacter) % 4 === 0;
}

export interface DeviceCredentialStore {
  get(): Promise<string | null>;
  set(credential: string): Promise<void>;
  clear(): Promise<void>;
  clearIfMatches(credential: string): Promise<boolean>;
}

export interface PairedDeviceSummary {
  id: string;
  displayName: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export interface HostClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  credentialStore?: DeviceCredentialStore;
  onAuthenticationRequired?: (error: HostApiError) => void;
}

export class HostClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly credentialStore: DeviceCredentialStore | undefined;
  private readonly onAuthenticationRequired: ((error: HostApiError) => void) | undefined;

  constructor(options: HostClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
    this.fetcher = (options.fetch ?? globalThis.fetch).bind(globalThis);
    this.credentialStore = options.credentialStore;
    this.onAuthenticationRequired = options.onAuthenticationRequired;
  }

  async getProjects(): Promise<ProjectSummary[]> {
    return (await this.getProjectDirectory()).projects;
  }

  async getProjectDirectory() {
    const value = await this.request<unknown>("/api/v1/projects");
    return parseContract(projectsResponseSchema, value, "project list");
  }

  async getProjectRegistry(includeArchived = false): Promise<ProjectRegistryResponse> {
    const query = includeArchived ? "?includeArchived=1" : "";
    const value = await this.request<unknown>(`/api/v1/projects/registry${query}`);
    return parseContract(projectRegistryResponseSchema, value, "project registry");
  }

  async discoverProjects(root?: string): Promise<DiscoverProjectsResponse> {
    const query = root ? `?root=${encodeURIComponent(root)}` : "";
    const value = await this.request<unknown>(`/api/v1/projects/discover${query}`);
    return parseContract(discoverProjectsResponseSchema, value, "project discovery result");
  }

  async registerProject(
    input: RegisterProjectRequest,
  ): Promise<{ revision: string; project: ProjectSummary }> {
    return this.request("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async updateProject(
    projectId: string,
    input: UpdateProjectRequest,
  ): Promise<{ revision: string; project: ProjectSummary }> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  async setProjectCloudGrant(
    projectId: string,
    input: CloudGrantRequest,
  ): Promise<{ revision: string; project: ProjectSummary }> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/cloud-grant`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  async getCloudProject(
    projectId: string,
    options?: AbortSignal | { branch?: string; signal?: AbortSignal },
  ): Promise<CloudProject> {
    const signal = options && "aborted" in options ? options : options?.signal;
    const branch = options && !("aborted" in options) ? options.branch : undefined;
    const query = branch ? `?branch=${encodeURIComponent(branch)}` : "";
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/cloud${query}`;
    return parseContract(
      cloudProjectSchema,
      await this.request(path, signal ? { signal } : {}),
      "cloud project status",
    );
  }

  async getCloudReadiness(refresh = false, signal?: AbortSignal): Promise<CloudReadiness> {
    const query = refresh ? "?refresh=1" : "";
    const value = await this.request<unknown>(
      `/api/v1/cloud/readiness${query}`,
      signal ? { signal } : {},
    );
    return parseContract(cloudReadinessSchema, value, "cloud readiness summary");
  }

  async getCloudSessions(projectId: string, signal?: AbortSignal): Promise<CloudDiscovery> {
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/cloud/sessions`;
    return parseContract(
      cloudDiscoverySchema,
      await this.request(path, signal ? { signal } : {}),
      "cloud sessions list",
    );
  }

  async getUsage(refresh = false, includeActivity = false): Promise<UsageOverview> {
    const query = new URLSearchParams();
    if (refresh) query.set("refresh", "1");
    if (includeActivity) query.set("activity", "1");
    const path = query.size ? `/api/v1/usage?${query.toString()}` : "/api/v1/usage";
    return usageOverviewSchema.parse(await this.request<unknown>(path));
  }

  async getHostSnapshot(signal?: AbortSignal) {
    return hostSnapshotSchema.parse(
      await this.request<unknown>("/api/v1/host-snapshot", signal ? { signal } : {}),
    );
  }

  async getRuntimes(): Promise<RuntimeSummary[]> {
    const value = await this.request<{ runtimes?: unknown }>("/api/v1/runtimes", {
      headers: { [activityPresentationHeader]: "1" },
    });
    return parseContract(runtimeSummarySchema.array(), value?.runtimes, "runtime catalog");
  }

  async getNativeSessions(
    runtimeId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<NativeSessionSummary[]> {
    const value = await this.request<{ sessions?: unknown }>(
      "/api/v1/runtimes/" +
        encodeURIComponent(runtimeId) +
        "/native-sessions?projectId=" +
        encodeURIComponent(projectId),
      { headers: { [nativeResumeAvailabilityHeader]: "1" }, ...(signal && { signal }) },
    );
    return parseContract(nativeSessionSummarySchema.array(), value?.sessions, "native sessions");
  }

  async missions(): Promise<Mission[]> {
    const value = await this.request<{ missions?: unknown }>("/api/v1/missions");
    return parseContract(missionSchema.array(), value?.missions, "mission list");
  }
  async enqueue(input: MissionInput): Promise<Mission> {
    const value = await this.request("/api/v1/missions", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return parseContract(missionSchema, value, "mission receipt");
  }
  async changeMission(id: string, action: MissionAction): Promise<Mission> {
    const value = await this.request(`/api/v1/missions/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(action),
    });
    return parseContract(missionSchema, value, "mission update");
  }
  async inbox() {
    return parseContract(inboxSchema, await this.request("/api/v1/inbox"), "inbox");
  }
  async notify(input: NoticeAction) {
    return parseContract(
      noticeResultSchema,
      await this.request("/api/v1/inbox", { method: "POST", body: JSON.stringify(input) }),
      "notification update",
    );
  }
  async getSessions(): Promise<SessionSummary[]> {
    return (await this.getSessionDirectory()).sessions;
  }
  async releaseIdle(sessionId: string, revision: string) {
    await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/release-idle`, {
      method: "POST",
      body: JSON.stringify({ revision }),
    });
  }
  async getSessionDirectory(): Promise<{ sessions: SessionSummary[]; capacity: Capacity | null }> {
    const value = await this.request<{ sessions?: unknown; capacity?: unknown }>(
      "/api/v1/sessions",
      {
        headers: { [activityPresentationHeader]: "2", "x-rac-missions": "1" },
      },
    );
    if (!Array.isArray(value?.sessions))
      throw new HostApiError("Host returned an invalid session list.", 502, "invalid_response");
    const sessions = value.sessions.map((item: unknown) => {
      if (!item || typeof item !== "object")
        throw new HostApiError("Host returned an invalid session entry.", 502, "invalid_response");
      const { projectDisplayName, activity, ...session } = item as Record<string, unknown>;
      return {
        ...parseContract(sessionSchema, session, "session entry"),
        ...(activity !== undefined && {
          activity: parseContract(sessionActivitySchema, activity, "session activity"),
        }),
        ...(typeof projectDisplayName === "string" ? { projectDisplayName } : {}),
      };
    });
    return {
      sessions,
      capacity:
        value.capacity === undefined
          ? null
          : parseContract(capacitySchema, value.capacity, "session capacity"),
    };
  }

  async createSession(input: CreateSessionRequest, signal?: AbortSignal): Promise<SessionCreated> {
    const value = await this.request<{ session?: unknown }>("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify(input),
      headers: { [sessionConfigurationHeader]: "1" },
      ...(signal && { signal }),
    });
    return parseContract(sessionSchema, value?.session, "created session");
  }

  async getSession(sessionId: string): Promise<Session> {
    const value = await this.request<{ session?: unknown }>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    );
    return parseContract(sessionSchema, value?.session, "session details");
  }

  async getSessionSnapshot(sessionId: string, signal?: AbortSignal): Promise<SessionSnapshot> {
    const value = await this.request<unknown>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`,
      {
        headers: { [activityPresentationHeader]: "1", [usagePresentationHeader]: "1" },
        ...(signal ? { signal } : {}),
      },
    );
    return parseContract(sessionSnapshotSchema, value, "session snapshot");
  }

  async setCloudSettings(sessionId: string, input: CloudSettings): Promise<Session> {
    return this.cloudSessionAction(sessionId, "settings", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  }

  async refreshCloudSession(sessionId: string): Promise<Session> {
    return this.cloudSessionAction(sessionId, "refresh", { method: "POST" });
  }

  async acknowledgeCloudFollowUp(sessionId: string, expectedSequence: number): Promise<Session> {
    return this.cloudSessionAction(sessionId, "reviewed", {
      method: "POST",
      body: JSON.stringify({ expectedSequence }),
    });
  }

  async reconcileCloudSession(sessionId: string, input: CloudReconcile): Promise<Session> {
    return this.cloudSessionAction(sessionId, "reconcile", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async stopCloudSession(sessionId: string, requestId: string): Promise<Session> {
    return this.cloudSessionAction(sessionId, "stop", {
      method: "POST",
      body: JSON.stringify({ requestId }),
    });
  }

  private async cloudSessionAction(
    sessionId: string,
    action: "settings" | "refresh" | "reviewed" | "reconcile" | "stop",
    init: RequestInit,
  ): Promise<Session> {
    const path = `/api/v1/sessions/${encodeURIComponent(sessionId)}/cloud/${action}`;
    const value = await this.request<{ session?: unknown }>(path, init);
    const session = parseContract(sessionSchema, value?.session, "cloud session");
    if (session.id !== sessionId || !session.cloud)
      throw new HostApiError("Host returned a different cloud session.", 502, "invalid_response");
    return session;
  }

  async getUpdateStatus(signal?: AbortSignal): Promise<UpdateStatus | null> {
    const value = await this.request("/api/v1/updates", signal ? { signal } : {});
    return parseContract(updateStatusSchema.nullable(), value, "update status");
  }

  async getModelCatalog(sessionId: string, signal: AbortSignal) {
    const value = await this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/model-catalog`,
      { signal },
    );
    return parseContract(modelCatalogSchema.nullable(), value, "model catalog");
  }

  async getSessionControls(sessionId: string, signal?: AbortSignal): Promise<SessionControls> {
    const value = await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/controls`, {
      headers: { [executionControlsHeader]: "1", [sessionConfigurationHeader]: "1" },
      ...(signal ? { signal } : {}),
    });
    return parseContract(sessionControlsSchema, value, "session controls");
  }

  async setSessionControl(
    sessionId: string,
    input: ChangeSessionControl,
    expectedConfigurationRevision?: string,
  ): Promise<SessionControls> {
    const value = await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/controls`, {
      method: "PUT",
      headers: {
        [executionControlsHeader]: "1",
        [sessionConfigurationHeader]: "1",
        ...(expectedConfigurationRevision !== undefined && {
          [expectedConfigurationRevisionHeader]: expectedConfigurationRevision,
        }),
      },
      body: JSON.stringify(input),
    });
    return parseContract(sessionControlsSchema, value, "updated session controls");
  }

  async disconnectSession(sessionId: string): Promise<void> {
    await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/disconnect`, {
      method: "POST",
    });
  }

  async sendPrompt(
    sessionId: string,
    input: PromptRequest,
    expectedModeRevision?: number,
    expectedConfigurationRevision?: string,
  ): Promise<AcceptedResponse & { turnId: string }> {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/prompts`, {
      method: "POST",
      body: JSON.stringify(input),
      headers: {
        [sessionConfigurationHeader]: "1",
        ...(expectedModeRevision !== undefined && {
          [expectedModeRevisionHeader]: String(expectedModeRevision),
        }),
        ...(expectedConfigurationRevision !== undefined && {
          [expectedConfigurationRevisionHeader]: expectedConfigurationRevision,
        }),
      },
    });
  }

  async uploadAttachment(sessionId: string, file: File): Promise<AttachmentSummary> {
    const buffer = await file.arrayBuffer();
    const credential = (await this.credentialStore?.get()) ?? null;
    const headers = new Headers({
      "content-type": "application/octet-stream",
      "x-rac-filename": encodeURIComponent(file.name || "attachment"),
      ...(file.type ? { "x-rac-declared-mime": file.type } : {}),
    });
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    const response = await this.fetcher(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/attachments`,
      {
        method: "POST",
        headers,
        body: buffer,
      },
    );
    if (!response.ok) {
      const parsed = apiErrorSchema.safeParse(await response.json().catch(() => undefined));
      throw new HostApiError(
        parsed.success ? parsed.data.error.message : "Could not upload attachment",
        response.status,
        parsed.success ? parsed.data.error.code : "upload_failed",
      );
    }
    const data = (await response.json().catch(() => undefined)) as
      | { attachment?: unknown }
      | undefined;
    return parseContract(attachmentSummarySchema, data?.attachment, "uploaded attachment");
  }

  async deleteDraftAttachment(sessionId: string, attachmentId: string): Promise<void> {
    await this.request(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  }

  async getSessionArtifacts(sessionId: string): Promise<ArtifactSummary[]> {
    const data = await this.request<{ artifacts?: unknown }>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifacts`,
    );
    return parseContract(artifactSummarySchema.array(), data?.artifacts, "session artifacts");
  }

  async downloadAuthenticatedFile(url: string): Promise<Blob> {
    const credential = (await this.credentialStore?.get()) ?? null;
    const headers = new Headers();
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    const response = await this.fetcher(`${this.baseUrl}${url}`, { headers });
    if (!response.ok) throw new HostApiError("Download failed", response.status, "download_failed");
    return response.blob();
  }

  async cancelTurn(
    sessionId: string,
    requestId: string,
    turnId: string,
  ): Promise<AcceptedResponse> {
    return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ requestId, turnId }),
    });
  }

  async respondToPermission(
    permissionId: string,
    requestId: string,
    optionId: string,
    expected?: { sessionId: string; turnId: string; requestedAt: string },
  ): Promise<AcceptedResponse> {
    return this.request(`/api/v1/permissions/${encodeURIComponent(permissionId)}/respond`, {
      method: "POST",
      ...(expected && {
        headers: {
          "x-rac-decision": encodeURIComponent(
            JSON.stringify([expected.sessionId, expected.turnId, expected.requestedAt]),
          ),
        },
      }),
      body: JSON.stringify({ requestId, optionId }),
    });
  }

  async pairDevice(
    code: string,
    displayName: string,
  ): Promise<{ id: string; displayName: string }> {
    if (!this.credentialStore) throw new Error("Secure credential storage is unavailable");
    const value = await this.request<{ credential?: unknown; device?: unknown }>(
      "/api/v1/devices/pair",
      {
        method: "POST",
        body: JSON.stringify({ code, displayName }),
      },
      false,
    );
    const credential = value.credential;
    const device = value.device as { id?: unknown; displayName?: unknown } | undefined;
    if (
      typeof credential !== "string" ||
      !isDeviceCredential(credential) ||
      typeof device?.id !== "string" ||
      typeof device.displayName !== "string"
    ) {
      throw new TypeError("Host returned an invalid pairing response");
    }
    await this.credentialStore.set(credential);
    return { id: device.id, displayName: device.displayName };
  }

  async getDevices(): Promise<PairedDeviceSummary[]> {
    const value = await this.request<{ devices?: unknown }>("/api/v1/devices");
    if (
      !Array.isArray(value.devices) ||
      !value.devices.every(
        (device): device is PairedDeviceSummary =>
          device !== null &&
          typeof device === "object" &&
          typeof device.id === "string" &&
          device.id.length > 0 &&
          typeof device.displayName === "string" &&
          typeof device.createdAt === "number" &&
          Number.isFinite(device.createdAt) &&
          (device.lastSeenAt === null ||
            (typeof device.lastSeenAt === "number" && Number.isFinite(device.lastSeenAt))) &&
          (device.revokedAt === null ||
            (typeof device.revokedAt === "number" && Number.isFinite(device.revokedAt))),
      )
    ) {
      throw new HostApiError("The host returned an invalid device list", 502, "invalid_response");
    }
    return value.devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.request<void>(`/api/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
  }

  subscribe(
    sessionId: string,
    handlers: {
      afterSequence?: number;
      onEvent(event: EventEnvelope): void;
      onReconnect(): void;
      onOpen?(hasReplayBoundary: boolean): void;
      onReplay?(): void;
      onHistoryGap?(
        kind: "retention" | "restored",
      ): number | undefined | Promise<number | undefined>;
    },
  ): () => void {
    const controller = new AbortController();
    const path = `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/events`;
    let lastEventId: string | null =
      typeof handlers.afterSequence === "number" &&
      Number.isSafeInteger(handlers.afterSequence) &&
      handlers.afterSequence >= 0
        ? String(handlers.afterSequence)
        : null;
    let stopped = false;
    let halted = false;
    let historyRecoveries = 0;
    const maxHistoryRecoveries = 3;
    const reconnectDelayMs = 750;
    const maxReconnectDelayMs = 30_000;
    const maxRetryAfterMs = 60_000;
    let transientFailures = 0;

    const nextBackoff = () => {
      const delay = Math.min(reconnectDelayMs * 2 ** transientFailures, maxReconnectDelayMs);
      transientFailures += 1;
      return delay;
    };

    const connect = async () => {
      while (!stopped && !halted) {
        const headers = new Headers({
          Accept: "text/event-stream",
          [activityPresentationHeader]: "1",
          [usagePresentationHeader]: "1",
          [cloudHeader]: "1",
          [cloudDetailsHeader]: "1",
        });
        if (lastEventId !== null) headers.set("Last-Event-ID", lastEventId);
        let retryDelayMs = reconnectDelayMs;
        try {
          const credential = (await this.credentialStore?.get()) ?? null;
          if (credential) headers.set("Authorization", `Bearer ${credential}`);
          const response = await this.fetcher(path, { headers, signal: controller.signal });
          if (response.status === 401) {
            await this.handleAuthenticationRejected(response, undefined, credential);
            handlers.onReconnect();
            return;
          }
          if (response.status === 410) {
            const body = await response.json().catch(() => undefined);
            const parsed = apiErrorSchema.safeParse(body);
            const oldestSequence = parsed.success ? parsed.data.error.oldestSequence : undefined;
            if (
              !parsed.success ||
              parsed.data.error.code !== "event_history_expired" ||
              oldestSequence === undefined ||
              !Number.isSafeInteger(oldestSequence) ||
              oldestSequence < 1 ||
              historyRecoveries >= maxHistoryRecoveries
            ) {
              halted = true;
              handlers.onReconnect();
              return;
            }
            const kind = Number(lastEventId ?? 0) >= oldestSequence ? "restored" : "retention";
            const recoveredSequence = await handlers.onHistoryGap?.(kind);
            if (stopped) return;
            lastEventId =
              typeof recoveredSequence === "number" && recoveredSequence >= oldestSequence - 1
                ? String(recoveredSequence)
                : String(oldestSequence - 1);
            historyRecoveries += 1;
          } else if (response.status === 429) {
            retryDelayMs =
              parseRetryAfter(response.headers.get("Retry-After"), Date.now(), maxRetryAfterMs) ??
              nextBackoff();
          } else if (response.status >= 400 && response.status < 500) {
            halted = true;
            handlers.onReconnect();
            return;
          } else {
            if (!response.ok || !response.body) throw new Error("Event stream unavailable");
            transientFailures = 0;
            // An older host has no replay boundary, so retain its open semantics.
            const boundary = response.headers.get(eventReplayThroughHeader);
            const replayThrough = Number(boundary);
            let replayed = Number(lastEventId ?? 0) >= replayThrough;
            if (replayed) handlers.onOpen?.(boundary !== null);
            else handlers.onReplay?.();
            const heartbeatMs = Number(response.headers.get(eventHeartbeatHeader));
            const idleTimeout =
              Number.isSafeInteger(heartbeatMs) && heartbeatMs >= 1_000 && heartbeatMs <= 60_000
                ? heartbeatMs * 3
                : undefined;
            await readEventStream(
              response.body,
              controller.signal,
              (id, data) => {
                if (id) lastEventId = id;
                try {
                  const event = eventEnvelopeSchema.parse(JSON.parse(data));
                  historyRecoveries = 0;
                  handlers.onEvent(event);
                  if (!replayed && event.sequence >= replayThrough) {
                    replayed = true;
                    handlers.onOpen?.(true);
                  }
                } catch {
                  // Ignore malformed frames and keep the connection alive for later events.
                }
              },
              idleTimeout,
            );
          }
          if (!stopped) handlers.onReconnect();
        } catch {
          if (stopped) return;
          retryDelayMs = nextBackoff();
          handlers.onReconnect();
        }
        if (!stopped) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    };

    void connect();
    return () => {
      stopped = true;
      controller.abort();
    };
  }

  private async request<T>(path: string, init: RequestInit = {}, authenticated = true): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (authenticated) {
      headers.set(cloudHeader, "1");
      headers.set(cloudDetailsHeader, "1");
    }
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const credential = authenticated ? ((await this.credentialStore?.get()) ?? null) : null;
    if (credential) headers.set("Authorization", `Bearer ${credential}`);
    const response = await this.fetcher(`${this.baseUrl}${path}`, { ...init, headers });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = body as { error?: { code?: string; message?: string } } | undefined;
      const hostError = new HostApiError(
        error?.error?.message ?? `Host request failed (${response.status})`,
        response.status,
        error?.error?.code,
      );
      if (authenticated && response.status === 401) {
        await this.handleAuthenticationRejected(response, hostError, credential);
      }
      throw hostError;
    }
    return body as T;
  }

  private async handleAuthenticationRejected(
    response: Response,
    existingError?: HostApiError,
    rejectedCredential: string | null = null,
  ): Promise<void> {
    const body = existingError
      ? undefined
      : ((await response
          .clone()
          .json()
          .catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined);
    const error =
      existingError ??
      new HostApiError(
        body?.error?.message ?? "Device authentication is required",
        response.status,
        body?.error?.code,
      );
    try {
      if (rejectedCredential !== null) {
        const cleared = await this.credentialStore?.clearIfMatches(rejectedCredential);
        if (!cleared) return;
      } else if ((await this.credentialStore?.get()) != null) {
        return;
      }
    } catch {
      // Still require pairing if local storage cannot clear a revoked credential.
    }
    this.onAuthenticationRequired?.(error);
  }
}

function parseRetryAfter(
  value: string | null,
  nowMs: number,
  maximumMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.min(seconds * 1_000, maximumMs);
    return undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.min(Math.max(timestamp - nowMs, 0), maximumMs);
}

async function readEventStream(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onFrame: (id: string, data: string) => void,
  idleTimeout?: number,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventId = "";
  let data: string[] = [];

  const dispatch = () => {
    if (data.length > 0) onFrame(eventId, data.join("\n"));
    data = [];
  };
  const parseLines = () => {
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const rawLine = buffer.slice(0, newline);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        dispatch();
      } else if (!line.startsWith(":")) {
        const separator = line.indexOf(":");
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
        if (field === "id" && !value.includes("\0")) eventId = value;
        if (field === "data") data.push(value);
      }
      newline = buffer.indexOf("\n");
    }
  };

  try {
    while (!signal.aborted) {
      let timedOut = false;
      const watchdog =
        idleTimeout === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              void reader.cancel().catch(() => {});
            }, idleTimeout);
      const { value, done } = await reader.read().finally(() => clearTimeout(watchdog));
      // Preserve the last complete frame when the transport stops mid-event.
      if (timedOut) return;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      parseLines();
    }
  } finally {
    reader.releaseLock();
  }
}

export function makeRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export type { EventEnvelope, ProjectSummary, RuntimeSummary };
