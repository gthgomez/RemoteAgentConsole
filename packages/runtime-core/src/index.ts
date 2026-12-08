import type {
  AccountUsage,
  AttachmentSummary,
  ChangeSessionControl,
  CodexExecutionSettings,
  NativeSessionSummary,
  RuntimeCapabilities,
  SessionControls,
  ToolDetails,
  UsageUpdate,
} from "@remote-agent-console/contracts";

export interface RuntimePromptAttachment {
  summary: AttachmentSummary;
  filePath: string;
}

export type RuntimeEvent =
  | { type: "usage.updated"; usage: UsageUpdate }
  | { type: "message.delta"; turnId: string; text: string; messageId?: string }
  | { type: "message.user"; turnId: string; text: string }
  | {
      type: "tool.updated";
      turnId: string;
      toolCallId: string;
      title: string;
      status: "pending" | "running" | "completed" | "failed";
      details?: ToolDetails;
    }
  | {
      type: "permission.requested";
      turnId: string;
      permissionId: string;
      title: string;
      options: readonly RuntimePermissionOption[];
    }
  | { type: "permission.resolved"; permissionId: string; optionId: string }
  | { type: "permission.expired"; permissionId: string }
  | { type: "turn.completed"; turnId: string }
  | { type: "turn.failed"; turnId: string; message: string }
  | { type: "session.error"; message: string };

export interface RuntimePermissionOption {
  optionId: string;
  name: string;
  kind?: string;
  [field: string]: unknown;
}

export interface RuntimeSession {
  readonly id: string;
  readonly capabilities: RuntimeCapabilities;
  readonly history?: readonly RuntimeEvent[];
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  readAccountUsage?(refresh: boolean): Promise<AccountUsage>;
  getControls?(): SessionControls | Promise<SessionControls>;
  setControl?(input: ChangeSessionControl): Promise<SessionControls>;
  prompt(text: string, attachments?: readonly RuntimePromptAttachment[]): Promise<void>;
  cancel(): Promise<void>;
  resolvePermission(permissionId: string, optionId: string): Promise<void>;
  close(): Promise<void>;
}

export interface RuntimeConnection {
  readonly capabilities: RuntimeCapabilities;
  createSession(
    nativeSessionId?: string,
    codexExecution?: CodexExecutionSettings,
  ): Promise<RuntimeSession>;
  listSessions?(): Promise<NativeSessionSummary[]>;
  close(): Promise<void>;
}

export interface RuntimeAdapter {
  readonly id: string;
  readonly displayName: string;
  close?(): Promise<void>;
  readAccountUsage?(projectId: string, refresh: boolean): Promise<AccountUsage>;
  listSessions?(input: { projectId: string }): Promise<NativeSessionSummary[]>;
  connect(input: { projectId: string }): Promise<RuntimeConnection>;
}
