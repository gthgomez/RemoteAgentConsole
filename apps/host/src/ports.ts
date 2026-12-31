import type {
  AccountUsage,
  Capacity,
  ChangeSessionControl,
  CodexExecutionSettings,
  EventEnvelope,
  LocalUsageActivity,
  ModelCatalog,
  NativeSessionSummary,
  RuntimeSummary,
  SessionControls,
} from "@remote-agent-console/contracts";
import type { RuntimePromptAttachment } from "@remote-agent-console/runtime-core";
import type { HostProject } from "./store.js";

/** Runtime-neutral event input emitted by the injected session adapter. */
export type RuntimeEvent = EventEnvelope extends infer E
  ? E extends EventEnvelope
    ? Omit<E, "eventId" | "sequence" | "machineId" | "sessionId" | "timestamp">
    : never
  : never;

export class NativeSessionBusyError extends Error {}

export interface RuntimeSessionPort {
  readonly resumable?: boolean;
  readonly nativeSessionId?: string;
  close?(): Promise<void>;
  readAccountUsage?(refresh: boolean): Promise<AccountUsage>;
  getControls?(): SessionControls | Promise<SessionControls>;
  setControl?(input: ChangeSessionControl): Promise<SessionControls>;
  prompt(
    turnId: string,
    text: string,
    attachments?: readonly RuntimePromptAttachment[],
  ): Promise<void>;
  cancel(turnId: string): Promise<void>;
  /** A successful response is reported through the session's onEvent callback. */
  respondPermission(permissionId: string, optionId: string): Promise<void>;
}

/** Narrow seam for a runtime-core adapter; ACP details stay behind this port. */
export interface RuntimeSupervisorPort {
  capacity?(): Pick<
    Capacity,
    "connected" | "running" | "reserved" | "limit" | "ceiling" | "reason"
  >;
  readModelCatalog?(runtimeId: string): Promise<ModelCatalog | null>;
  runtimes(): readonly RuntimeSummary[] | Promise<readonly RuntimeSummary[]>;
  readAccountUsage?(runtimeId: string, refresh: boolean): Promise<AccountUsage | undefined>;
  readUsageActivity?(runtimeId: string): Promise<LocalUsageActivity | undefined>;
  updateProjects?(projects: readonly HostProject[]): void;
  close?(): Promise<void>;
  listNativeSessions?(input: {
    projectId: string;
    runtimeId: string;
  }): Promise<NativeSessionSummary[]>;
  createSession(input: {
    sessionId: string;
    projectId: string;
    projectPath: string;
    runtimeId: string;
    nativeSessionId?: string;
    retainHistory?: boolean;
    isActive?: () => boolean;
    codexExecution?: CodexExecutionSettings;
    onEvent: (event: RuntimeEvent) => void;
  }): Promise<RuntimeSessionPort>;
}
