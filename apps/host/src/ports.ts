import type {
  ChangeSessionControl,
  CodexExecutionSettings,
  EventEnvelope,
  NativeSessionSummary,
  RuntimeSummary,
  SessionControls,
} from "@remote-agent-console/contracts";

/** Runtime-neutral event input emitted by the injected session adapter. */
export type RuntimeEvent = EventEnvelope extends infer E
  ? E extends EventEnvelope
    ? Omit<E, "eventId" | "sequence" | "machineId" | "sessionId" | "timestamp">
    : never
  : never;

export interface RuntimeSessionPort {
  readonly nativeSessionId?: string;
  close?(): Promise<void>;
  getControls?(): SessionControls | Promise<SessionControls>;
  setControl?(input: ChangeSessionControl): Promise<SessionControls>;
  prompt(turnId: string, text: string): Promise<void>;
  cancel(turnId: string): Promise<void>;
  /** A successful response is reported through the session's onEvent callback. */
  respondPermission(permissionId: string, optionId: string): Promise<void>;
}

/** Narrow seam for a runtime-core adapter; ACP details stay behind this port. */
export interface RuntimeSupervisorPort {
  runtimes(): readonly RuntimeSummary[] | Promise<readonly RuntimeSummary[]>;
  close?(): Promise<void>;
  listNativeSessions?(input: {
    projectId: string;
    runtimeId: string;
  }): Promise<NativeSessionSummary[]>;
  createSession(input: {
    sessionId: string;
    projectId: string;
    projectPath: string;
    /** Supplied only by the host for a verified worktree associated with this project. */
    resolveWorkspace?: () => Promise<string>;
    runtimeId: string;
    nativeSessionId?: string;
    codexExecution?: CodexExecutionSettings;
    onEvent: (event: RuntimeEvent) => void;
  }): Promise<RuntimeSessionPort>;
}
