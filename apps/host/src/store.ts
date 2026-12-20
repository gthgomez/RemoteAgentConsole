import type {
  ArtifactSummary,
  AttachmentSummary,
  EventEnvelope,
  SessionSummary,
} from "@remote-agent-console/contracts";
import {
  applyUsage,
  missionSchema,
  type SessionUsage,
  sessionUsageSchema,
} from "@remote-agent-console/contracts";
import Database from "better-sqlite3";
import type { AuthStore, DeviceRecord, PairingRecord } from "./auth/device-auth.js";
import { DeviceInbox } from "./inbox.js";
import type { MissionRecord } from "./missions.js";
import type { RuntimeSessionPort } from "./ports.js";

export interface HostProject {
  id: string;
  displayName: string;
  path: string;
  cloudRepository?: string;
}

export interface StoredSession {
  summary: SessionSummary;
  usage?: SessionUsage;
  runtimeSession: RuntimeSessionPort | null;
  modeRevisionRequired?: boolean;
}

export interface StoredTurn {
  id: string;
  sessionId: string;
  prompt: string;
  status: "running" | "completed" | "failed" | "interrupted" | "unconfirmed";
  createdAt: string;
}

export interface StoredPermission {
  sessionId: string;
  turnId: string;
  options: readonly { optionId: string }[];
  resolved: boolean;
  outcomeRecorded?: boolean;
}

export interface IdempotencyResult {
  fingerprint: string;
  statusCode: number;
  body: unknown;
}
export interface PersistedAttachmentRecord {
  summary: AttachmentSummary;
  filePath: string;
}

export interface PersistedArtifactRecord {
  summary: ArtifactSummary;
  filePath: string;
}

export type StoreReceipt = {
  key: string;
  result: IdempotencyResult;
  buildResult?: () => IdempotencyResult;
};

export interface HostStore {
  readonly inbox?: DeviceInbox;
  readonly missions: Map<string, MissionRecord>;
  saveMission(record: MissionRecord): void;
  readonly projects: Map<string, HostProject>;
  readonly sessions: Map<string, StoredSession>;
  readonly turns: Map<string, StoredTurn>;
  readonly events: Map<string, EventEnvelope[]>;
  readonly idempotency: Map<string, IdempotencyResult>;
  readonly permissions: Map<string, StoredPermission>;
  replaceProjects(projects: readonly HostProject[]): void;
  createTurn(turn: StoredTurn): void;
  nextSequence(sessionId: string): number;
  oldestEventSequence(sessionId: string): number | null;
  appendEvent(sessionId: string, event: EventEnvelope, receipt?: StoreReceipt): void;
  discardUnlaunchedSession(sessionId: string): void;
  saveAttachmentRecord(record: PersistedAttachmentRecord): void;
  deleteAttachmentRecord(id: string): void;
  listAttachmentRecords(): PersistedAttachmentRecord[];
  saveArtifactRecord(record: PersistedArtifactRecord): void;
  listArtifactRecords(): PersistedArtifactRecord[];
  getIdempotency(key: string): IdempotencyResult | undefined;
  saveIdempotency(key: string, result: IdempotencyResult): void;
  deleteIdempotency(key: string): void;
  subscribe(
    sessionId: string,
    afterSequence: number,
    listener: (event: EventEnvelope) => void,
  ): { replay: EventEnvelope[]; close: () => void };
  close?(): void;
}

abstract class BaseHostStore implements HostStore {
  readonly missions = new Map<string, MissionRecord>();
  saveMission(record: MissionRecord) {
    this.missions.set(record.item.input.id, record);
  }
  readonly projects = new Map<string, HostProject>();
  readonly sessions = new Map<string, StoredSession>();
  readonly turns = new Map<string, StoredTurn>();
  readonly events = new Map<string, EventEnvelope[]>();
  readonly idempotency = new Map<string, IdempotencyResult>();
  readonly permissions = new Map<string, StoredPermission>();
  protected readonly attachmentRecords = new Map<string, PersistedAttachmentRecord>();
  protected readonly artifactRecords = new Map<string, PersistedArtifactRecord>();

  close(): void {}

  protected readonly listeners = new Map<string, Set<(event: EventEnvelope) => void>>();

  replaceProjects(projects: readonly HostProject[]): void {
    this.projects.clear();
    for (const project of projects) this.projects.set(project.id, project);
  }

  createTurn(turn: StoredTurn): void {
    this.turns.set(turn.id, turn);
  }

  nextSequence(sessionId: string): number {
    return (this.events.get(sessionId)?.at(-1)?.sequence ?? 0) + 1;
  }

  oldestEventSequence(sessionId: string): number | null {
    return this.events.get(sessionId)?.[0]?.sequence ?? null;
  }

  appendEvent(sessionId: string, event: EventEnvelope, receipt?: StoreReceipt): void {
    if (event.eventType === "usage.updated") {
      const stored = this.sessions.get(sessionId);
      if (stored) stored.usage = applyUsage(stored.usage, event.payload, event.timestamp);
    }
    if (receipt) this.saveIdempotency(receipt.key, receipt.buildResult?.() ?? receipt.result);
    if (event.eventType === "cloud.updated" && event.payload.settledTurn) {
      const turn = this.turns.get(event.payload.settledTurn.id);
      if (turn && turn.sessionId === sessionId) turn.status = event.payload.settledTurn.status;
    }
    if (
      event.eventType === "turn.started" ||
      event.eventType === "turn.completed" ||
      event.eventType === "turn.failed"
    ) {
      const turn = this.turns.get(event.payload.turnId);
      if (turn && turn.sessionId === sessionId) {
        turn.status =
          event.eventType === "turn.completed"
            ? "completed"
            : event.eventType === "turn.failed"
              ? "failed"
              : "running";
      }
    }
    const stream = this.events.get(sessionId) ?? [];
    stream.push(event);
    this.events.set(sessionId, stream);
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }

  discardUnlaunchedSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.events.delete(sessionId);
    for (const [turnId, turn] of this.turns) {
      if (turn.sessionId === sessionId) this.turns.delete(turnId);
    }
    for (const [permissionId, permission] of this.permissions) {
      if (permission.sessionId === sessionId) this.permissions.delete(permissionId);
    }
  }

  saveAttachmentRecord(record: PersistedAttachmentRecord): void {
    this.attachmentRecords.set(record.summary.id, record);
  }

  deleteAttachmentRecord(id: string): void {
    this.attachmentRecords.delete(id);
  }

  listAttachmentRecords(): PersistedAttachmentRecord[] {
    return [...this.attachmentRecords.values()];
  }

  saveArtifactRecord(record: PersistedArtifactRecord): void {
    this.artifactRecords.set(record.summary.id, record);
  }

  listArtifactRecords(): PersistedArtifactRecord[] {
    return [...this.artifactRecords.values()];
  }

  saveIdempotency(key: string, result: IdempotencyResult): void {
    this.idempotency.set(key, result);
  }

  getIdempotency(key: string): IdempotencyResult | undefined {
    return this.idempotency.get(key);
  }

  deleteIdempotency(key: string): void {
    this.idempotency.delete(key);
  }

  subscribe(sessionId: string, afterSequence: number, listener: (event: EventEnvelope) => void) {
    const listeners = this.listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    const replay = (this.events.get(sessionId) ?? []).filter(
      (event) => event.sequence > afterSequence,
    );
    return {
      replay,
      close: () => {
        listeners.delete(listener);
        if (listeners.size === 0) this.listeners.delete(sessionId);
      },
    };
  }
}

/** Ephemeral test/development store. Event append completes before listeners are invoked. */
export class InMemoryHostStore extends BaseHostStore {}

interface SQLiteHostStoreOptions {
  filename: string;
  projects?: readonly HostProject[];
  /** Completed-session event/transcript replay window. Expired cursors receive HTTP 410. */
  maxEventsPerSession?: number;
  /** Idempotency replay lifetime; expired keys can no longer protect against very late retries. */
  idempotencyRetentionMs?: number;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

/** Local durable store. Persisted transcripts remain a remote-control event log, not runtime authority. */
export class SQLiteHostStore extends BaseHostStore implements AuthStore {
  readonly inbox: DeviceInbox;
  private readonly database: Database.Database;
  private readonly maxEventsPerSession: number;
  private readonly idempotencyRetentionMs: number;
  private readonly idempotencyCreatedAt = new Map<string, number>();

  constructor(options: SQLiteHostStoreOptions) {
    super();
    this.maxEventsPerSession = positiveInteger(
      options.maxEventsPerSession ?? 10_000,
      "maxEventsPerSession",
    );
    this.idempotencyRetentionMs = positiveInteger(
      options.idempotencyRetentionMs ?? 7 * 24 * 60 * 60 * 1000,
      "idempotencyRetentionMs",
    );
    this.database = new Database(options.filename);
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("synchronous = FULL");
    this.database.pragma("foreign_keys = ON");
    this.database.pragma("busy_timeout = 5000");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        owner TEXT,
        scope TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        item_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        path TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        summary_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_usage (
        session_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turns_session_idx ON turns(session_id);
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        request_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        body_json TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS permissions (
        permission_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        options_json TEXT NOT NULL,
        resolved INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS permissions_session_idx ON permissions(session_id);
      CREATE TABLE IF NOT EXISTS pairings (
        code_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        credential_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        file_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attachments_session_idx ON attachments(session_id);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        file_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_session_idx ON artifacts(session_id);
    `);
    this.inbox = new DeviceInbox(this.database);
    this.ensureIdempotencyTimestampColumn();
    this.purgeExpiredIdempotency(Date.now());
    this.load();
    if (options.projects) this.replaceProjects(options.projects);
  }

  override saveMission(record: MissionRecord) {
    const { owner, scope, fingerprint, item } = record;
    this.database
      .prepare(
        "INSERT INTO missions(id,owner,scope,fingerprint,item_json) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET item_json=excluded.item_json",
      )
      .run(item.input.id, owner, scope, fingerprint, JSON.stringify(item));
    super.saveMission(record);
  }

  private load(): void {
    for (const row of this.database
      .prepare("SELECT * FROM missions ORDER BY rowid")
      .all() as Array<{
      id: string;
      owner: string | null;
      scope: string;
      fingerprint: string;
      item_json: string;
    }>) {
      const item = missionSchema.parse(JSON.parse(row.item_json));
      if (item.input.id !== row.id) throw new Error("Invalid mission identity");
      this.missions.set(row.id, {
        item,
        owner: row.owner,
        scope: row.scope,
        fingerprint: row.fingerprint,
      });
    }
    const projectRows = this.database
      .prepare("SELECT id, display_name, path FROM projects")
      .all() as Array<{ id: string; display_name: string; path: string }>;
    for (const row of projectRows) {
      this.projects.set(row.id, {
        id: row.id,
        displayName: row.display_name,
        path: row.path,
      });
    }

    const sessionRows = this.database
      .prepare("SELECT id, summary_json FROM sessions")
      .all() as Array<{
      id: string;
      summary_json: string;
    }>;
    for (const row of sessionRows) {
      this.sessions.set(row.id, {
        summary: JSON.parse(row.summary_json) as SessionSummary,
        runtimeSession: null,
      });
    }

    const usageRows = this.database
      .prepare("SELECT session_id, snapshot_json FROM session_usage")
      .all() as Array<{ session_id: string; snapshot_json: string }>;
    for (const row of usageRows) {
      const stored = this.sessions.get(row.session_id);
      if (!stored) continue;
      try {
        const usage = sessionUsageSchema.safeParse(JSON.parse(row.snapshot_json));
        if (usage.success) stored.usage = usage.data;
      } catch {
        // Session history remains available if its usage snapshot cannot be decoded.
      }
    }

    const turnRows = this.database
      .prepare("SELECT id, session_id, prompt, status, created_at FROM turns")
      .all() as Array<{
      id: string;
      session_id: string;
      prompt: string;
      status: StoredTurn["status"];
      created_at: string;
    }>;
    for (const row of turnRows) {
      this.turns.set(row.id, {
        id: row.id,
        sessionId: row.session_id,
        prompt: row.prompt,
        status: row.status,
        createdAt: row.created_at,
      });
    }

    const eventRows = this.database
      .prepare("SELECT session_id, event_json FROM events ORDER BY session_id, sequence")
      .all() as Array<{ session_id: string; event_json: string }>;
    for (const row of eventRows) {
      const stream = this.events.get(row.session_id) ?? [];
      stream.push(JSON.parse(row.event_json) as EventEnvelope);
      this.events.set(row.session_id, stream);
    }

    const idempotencyRows = this.database
      .prepare(
        "SELECT request_key, fingerprint, status_code, body_json, created_at FROM idempotency_keys",
      )
      .all() as Array<{
      request_key: string;
      fingerprint: string;
      status_code: number;
      body_json: string;
      created_at: number;
    }>;
    for (const row of idempotencyRows) {
      this.idempotencyCreatedAt.set(row.request_key, row.created_at);
      this.idempotency.set(row.request_key, {
        fingerprint: row.fingerprint,
        statusCode: row.status_code,
        body: JSON.parse(row.body_json) as unknown,
      });
    }

    const permissionRows = this.database
      .prepare("SELECT permission_id, session_id, turn_id, options_json, resolved FROM permissions")
      .all() as Array<{
      permission_id: string;
      session_id: string;
      turn_id: string;
      options_json: string;
      resolved: number;
    }>;
    for (const row of permissionRows) {
      this.permissions.set(row.permission_id, {
        sessionId: row.session_id,
        turnId: row.turn_id,
        options: JSON.parse(row.options_json) as Array<{ optionId: string }>,
        resolved: row.resolved !== 0,
      });
    }

    const attachmentRows = this.database
      .prepare("SELECT summary_json, file_path FROM attachments")
      .all() as Array<{ summary_json: string; file_path: string }>;
    for (const row of attachmentRows) {
      try {
        const summary = JSON.parse(row.summary_json) as AttachmentSummary;
        this.attachmentRecords.set(summary.id, { summary, filePath: row.file_path });
      } catch {
        // Skip corrupt attachment metadata row cleanly.
      }
    }

    const artifactRows = this.database
      .prepare("SELECT summary_json, file_path FROM artifacts")
      .all() as Array<{ summary_json: string; file_path: string }>;
    for (const row of artifactRows) {
      try {
        const summary = JSON.parse(row.summary_json) as ArtifactSummary;
        this.artifactRecords.set(summary.id, { summary, filePath: row.file_path });
      } catch {
        // Skip corrupt artifact metadata row cleanly.
      }
    }
  }

  override replaceProjects(projects: readonly HostProject[]): void {
    const replace = this.database.transaction(() => {
      this.database.prepare("DELETE FROM projects").run();
      const insert = this.database.prepare(
        "INSERT INTO projects(id, display_name, path) VALUES (?, ?, ?)",
      );
      for (const project of projects) insert.run(project.id, project.displayName, project.path);
    });
    replace();
    super.replaceProjects(projects);
  }

  override createTurn(turn: StoredTurn): void {
    super.createTurn(turn);
  }

  override nextSequence(sessionId: string): number {
    const row = this.database
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM events WHERE session_id = ?",
      )
      .get(sessionId) as { next_sequence: number };
    return row.next_sequence;
  }

  override oldestEventSequence(sessionId: string): number | null {
    const row = this.database
      .prepare("SELECT MIN(sequence) AS oldest_sequence FROM events WHERE session_id = ?")
      .get(sessionId) as { oldest_sequence: number | null };
    return row.oldest_sequence;
  }

  override appendEvent(sessionId: string, event: EventEnvelope, receipt?: StoreReceipt): void {
    const expectedSequence = this.nextSequence(sessionId);
    if (event.sequence !== expectedSequence) {
      throw new Error(`Event sequence must be ${expectedSequence} for session ${sessionId}`);
    }
    const storedSession = this.sessions.get(sessionId);
    let prunedThrough = 0;
    const now = Date.now();
    const transaction = this.database.transaction(() => {
      this.database
        .prepare("INSERT INTO events(session_id, sequence, event_json) VALUES (?, ?, ?)")
        .run(sessionId, event.sequence, JSON.stringify(event));
      if (storedSession) {
        this.database
          .prepare("INSERT OR REPLACE INTO sessions(id, summary_json) VALUES (?, ?)")
          .run(sessionId, JSON.stringify(storedSession.summary));
      }
      if (event.eventType === "usage.updated" && storedSession) {
        const usage = applyUsage(storedSession.usage, event.payload, event.timestamp);
        this.database
          .prepare("INSERT OR REPLACE INTO session_usage(session_id, snapshot_json) VALUES (?, ?)")
          .run(sessionId, JSON.stringify(usage));
      }
      if (event.eventType === "turn.started") {
        const turn = this.turns.get(event.payload.turnId);
        if (turn && turn.sessionId === sessionId) {
          this.database
            .prepare(
              "INSERT OR REPLACE INTO turns(id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'running', ?)",
            )
            .run(turn.id, turn.sessionId, turn.prompt, turn.createdAt);
        }
        this.database
          .prepare("UPDATE turns SET status = 'running' WHERE id = ? AND session_id = ?")
          .run(event.payload.turnId, sessionId);
      } else if (event.eventType === "turn.completed") {
        this.database
          .prepare("UPDATE turns SET status = 'completed' WHERE id = ? AND session_id = ?")
          .run(event.payload.turnId, sessionId);
      } else if (event.eventType === "turn.failed") {
        this.database
          .prepare("UPDATE turns SET status = 'failed' WHERE id = ? AND session_id = ?")
          .run(event.payload.turnId, sessionId);
      } else if (event.eventType === "cloud.updated" && event.payload.settledTurn) {
        this.database
          .prepare("UPDATE turns SET status = ? WHERE id = ? AND session_id = ?")
          .run(event.payload.settledTurn.status, event.payload.settledTurn.id, sessionId);
      }
      this.database.prepare("DELETE FROM permissions WHERE session_id = ?").run(sessionId);
      const insertPermission = this.database.prepare(
        "INSERT INTO permissions(permission_id, session_id, turn_id, options_json, resolved) VALUES (?, ?, ?, ?, ?)",
      );
      for (const [permissionId, permission] of this.permissions) {
        if (permission.sessionId === sessionId) {
          insertPermission.run(
            permissionId,
            sessionId,
            permission.turnId,
            JSON.stringify(permission.options),
            permission.resolved ? 1 : 0,
          );
        }
      }
      if (storedSession) this.inbox.capture(event, storedSession.summary);
      prunedThrough = this.pruneSessionEvents(sessionId, event);
      const resolvedReceipt = receipt ? (receipt.buildResult?.() ?? receipt.result) : undefined;
      if (receipt && resolvedReceipt) this.writeIdempotency(receipt.key, resolvedReceipt, now);
    });
    transaction();
    if (receipt) {
      const resolvedReceipt = receipt.buildResult?.() ?? receipt.result;
      this.idempotencyCreatedAt.set(receipt.key, now);
      super.saveIdempotency(receipt.key, resolvedReceipt);
    }
    super.appendEvent(sessionId, event);
    if (prunedThrough > 0) {
      this.events.set(
        sessionId,
        (this.events.get(sessionId) ?? []).filter(
          (storedEvent) => storedEvent.sequence > prunedThrough,
        ),
      );
    }
  }

  override discardUnlaunchedSession(sessionId: string): void {
    const clean = this.database.transaction(() => {
      this.database.prepare("DELETE FROM permissions WHERE session_id = ?").run(sessionId);
      this.database.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId);
      this.database.prepare("DELETE FROM events WHERE session_id = ?").run(sessionId);
      this.database.prepare("DELETE FROM session_usage WHERE session_id = ?").run(sessionId);
      this.database.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    });
    clean();
    super.discardUnlaunchedSession(sessionId);
  }

  override saveAttachmentRecord(record: PersistedAttachmentRecord): void {
    this.database
      .prepare(
        "INSERT OR REPLACE INTO attachments(id, session_id, summary_json, file_path) VALUES (?, ?, ?, ?)",
      )
      .run(
        record.summary.id,
        record.summary.sessionId,
        JSON.stringify(record.summary),
        record.filePath,
      );
    super.saveAttachmentRecord(record);
  }

  override deleteAttachmentRecord(id: string): void {
    this.database.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    super.deleteAttachmentRecord(id);
  }

  override saveArtifactRecord(record: PersistedArtifactRecord): void {
    this.database
      .prepare(
        "INSERT OR REPLACE INTO artifacts(id, session_id, summary_json, file_path) VALUES (?, ?, ?, ?)",
      )
      .run(
        record.summary.id,
        record.summary.sessionId,
        JSON.stringify(record.summary),
        record.filePath,
      );
    super.saveArtifactRecord(record);
  }

  override saveIdempotency(key: string, result: IdempotencyResult): void {
    const now = Date.now();
    this.purgeExpiredIdempotency(now);
    this.writeIdempotency(key, result, now);
    this.idempotencyCreatedAt.set(key, now);
    super.saveIdempotency(key, result);
  }

  private writeIdempotency(key: string, result: IdempotencyResult, now: number): void {
    this.database
      .prepare(
        "INSERT OR REPLACE INTO idempotency_keys(request_key, fingerprint, status_code, body_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(key, result.fingerprint, result.statusCode, JSON.stringify(result.body), now);
  }

  override getIdempotency(key: string): IdempotencyResult | undefined {
    const receipt = super.getIdempotency(key);
    // Paid launches remain bound to their session across restarts and ordinary receipt expiry.
    if (key.startsWith("cloud-launch:") && receipt?.statusCode === 201) return receipt;
    const createdAt = this.idempotencyCreatedAt.get(key);
    if (createdAt !== undefined && createdAt <= Date.now() - this.idempotencyRetentionMs) {
      this.deleteIdempotency(key);
      return undefined;
    }
    return receipt;
  }

  override deleteIdempotency(key: string): void {
    this.database.prepare("DELETE FROM idempotency_keys WHERE request_key = ?").run(key);
    this.idempotencyCreatedAt.delete(key);
    super.deleteIdempotency(key);
  }

  override close(): void {
    this.database.close();
  }

  private ensureIdempotencyTimestampColumn(): void {
    const columns = this.database.prepare("PRAGMA table_info(idempotency_keys)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === "created_at")) {
      // Existing keys start their retention window at migration time, avoiding surprise mass expiry.
      this.database.exec(
        "ALTER TABLE idempotency_keys ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0",
      );
      this.database
        .prepare("UPDATE idempotency_keys SET created_at = ? WHERE created_at = 0")
        .run(Date.now());
    }
  }

  private purgeExpiredIdempotency(now: number): void {
    const cutoff = now - this.idempotencyRetentionMs;
    this.database
      .prepare(
        "DELETE FROM idempotency_keys WHERE created_at <= ? AND NOT (request_key GLOB 'cloud-launch:*' AND status_code = 201)",
      )
      .run(cutoff);
    for (const [key, createdAt] of this.idempotencyCreatedAt) {
      const retained =
        key.startsWith("cloud-launch:") && this.idempotency.get(key)?.statusCode === 201;
      if (createdAt <= cutoff && !retained) {
        this.idempotencyCreatedAt.delete(key);
        this.idempotency.delete(key);
      }
    }
  }

  private pruneSessionEvents(sessionId: string, incoming: EventEnvelope): number {
    const stream = [...(this.events.get(sessionId) ?? []), incoming];
    const stored = this.sessions.get(sessionId);
    const activeTurnId = stored?.summary.activeTurnId ?? null;
    const pendingPermissionIds = new Set(
      [...this.permissions]
        .filter(([, permission]) => permission.sessionId === sessionId && !permission.resolved)
        .map(([permissionId]) => permissionId),
    );
    const protectedSequences: number[] = [];
    if (activeTurnId) {
      const turnStart = stream.find(
        (event) => event.eventType === "turn.started" && event.payload.turnId === activeTurnId,
      );
      // If the active turn's beginning is unknown, retain its whole stream rather than lose context.
      if (!turnStart) return 0;
      protectedSequences.push(turnStart.sequence);
    }
    for (const permissionId of pendingPermissionIds) {
      const request = stream.find(
        (event) =>
          event.eventType === "permission.requested" && event.payload.permissionId === permissionId,
      );
      // An unresolved request with no matching event is inconsistent state; retain all history.
      if (!request) return 0;
      protectedSequences.push(request.sequence);
    }
    const oldestProtected = protectedSequences.length ? Math.min(...protectedSequences) : null;
    const excess = stream.length - this.maxEventsPerSession;
    if (excess <= 0) return 0;

    // Old event payloads are discarded beyond this replay window. Protected active work may exceed
    // the limit by design; the session and turn records themselves are never removed here.
    let removeThrough = stream[excess - 1]?.sequence ?? 0;
    if (oldestProtected !== null) removeThrough = Math.min(removeThrough, oldestProtected - 1);
    if (removeThrough <= 0) return 0;
    this.database
      .prepare("DELETE FROM events WHERE session_id = ? AND sequence <= ?")
      .run(sessionId, removeThrough);
    return removeThrough;
  }

  putPairing(record: PairingRecord): void {
    this.database
      .prepare("INSERT OR REPLACE INTO pairings(code_hash, expires_at) VALUES (?, ?)")
      .run(record.codeHash, record.expiresAt);
  }

  purgeExpiredPairings(now: number): void {
    this.database.prepare("DELETE FROM pairings WHERE expires_at <= ?").run(now);
  }

  pairDevice(codeHash: string, now: number, record: DeviceRecord): boolean {
    const pairDevice = this.database.transaction(() => {
      const row = this.database
        .prepare("SELECT code_hash, expires_at FROM pairings WHERE code_hash = ?")
        .get(codeHash) as { code_hash: string; expires_at: number } | undefined;
      if (!row || row.expires_at <= now) {
        this.database.prepare("DELETE FROM pairings WHERE code_hash = ?").run(codeHash);
        return false;
      }
      this.database.prepare("DELETE FROM pairings WHERE code_hash = ?").run(codeHash);
      this.putDevice(record);
      return true;
    });
    return pairDevice.immediate();
  }

  putDevice(record: DeviceRecord): void {
    this.database
      .prepare(
        "INSERT OR REPLACE INTO devices(id, display_name, credential_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        record.id,
        record.displayName,
        record.credentialHash,
        record.createdAt,
        record.lastSeenAt,
        record.revokedAt,
      );
  }

  listDeviceRecords(): DeviceRecord[] {
    const rows = this.database
      .prepare(
        "SELECT id, display_name, credential_hash, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at, id",
      )
      .all() as Array<{
      id: string;
      display_name: string;
      credential_hash: string;
      created_at: number;
      last_seen_at: number | null;
      revoked_at: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      credentialHash: row.credential_hash,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
    }));
  }

  revokeDevice(id: string, revokedAt: number): boolean {
    const result = this.database
      .prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(revokedAt, id);
    return result.changes > 0;
  }

  touchDevice(id: string, lastSeenAt: number): void {
    this.database
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(lastSeenAt, id);
  }
}
