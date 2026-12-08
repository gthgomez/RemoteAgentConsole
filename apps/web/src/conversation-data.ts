import type { Activity, AuditPermission, ToolActivity } from "./transcript";

export type ResponseItem = Pick<Activity, "id" | "text"> & {
  turnId?: string;
  messageId?: string;
};

export type ReviewConfiguration = {
  harness: string;
  environment: "Local" | "Cloud";
  model?: string | undefined;
  effort?: string | undefined;
  permissions?: string | undefined;
  paths?: readonly string[] | undefined;
  identifiers?: readonly string[] | undefined;
};

const terminalEscape = "\x1b";
const terminalControl = new RegExp(
  `${terminalEscape}(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\|$)|[@-_])`,
  "g",
);

export function redactSecrets(text: string): string {
  return text
    .replace(terminalControl, "")
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
      "[redacted private key]",
    )
    .replace(/\b((?:Bearer|Basic)\s+)[a-z0-9+/_.~=-]{6,}/gi, "$1[redacted]")
    .replace(
      /\b(?:github_pat_[a-z0-9_]{12,}|gh[pousr]_[a-z0-9]{16,}|sk-(?:[a-z0-9_-]{16,})|xox[a-z]-[a-z0-9-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[a-z0-9_-]{25,})\b/gi,
      "[redacted]",
    )
    .replace(
      /(?<![\w-])([\w-]*(?:api[-_]?key|access[-_]?key|token|password|passwd|secret|signature|credential)["']?\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;&"'\x60}\])]+)/gi,
      "$1[redacted]",
    )
    .replace(/(^|\r?\n)(\s*(?:set-)?cookie:\s*)[^\r\n]+/gi, "$1$2[redacted]")
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@");
}

const quotedPath =
  /(["'\x60])(?:[a-z]:[\\/]|\\\\|file:\/\/\/|~[\\/]|\/(?:Users|home|mnt|tmp|var|workspace|private)\/)[^\r\n]*?\1/gi;
const barePath =
  /(^|[\s([=])(?:[a-z]:[\\/]|\\\\|file:\/\/\/|~[\\/]|\/(?:Users|home|mnt|tmp|var|workspace|private)\/)[^\s"'\x60<>,;|)\]}]*/gim;

function reviewText(
  text: string,
  { paths = [], identifiers = [] }: ReviewConfiguration,
  includeLocal: boolean,
) {
  const safe = redactSecrets(text);
  if (includeLocal) return safe;

  let result = safe;
  for (const name of [...paths, ...identifiers]) {
    if (name.length < 3) continue;
    const escaped = name.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(escaped, "gi"), "[local identifier]");
  }
  return result.replace(quotedPath, "$1[local path]$1").replace(barePath, "$1[local path]");
}

function timestamp(row: Activity): string | undefined {
  if (row.kind === "tool") return row.startedAt ?? row.finishedAt;
  return "timestamp" in row && typeof row.timestamp === "string" ? row.timestamp : undefined;
}

function toolSummary(tool: ToolActivity) {
  const first = tool.startedAt && Date.parse(tool.startedAt);
  const last = tool.finishedAt && Date.parse(tool.finishedAt);
  const elapsed =
    typeof first === "number" && typeof last === "number" && last >= first
      ? last - first
      : undefined;
  const duration = tool.details?.durationMs ?? elapsed;
  const details = [
    tool.status,
    tool.details?.exitCode === undefined ? "" : `exit ${tool.details.exitCode}`,
    duration === undefined ? "" : `${duration / 1000}s`,
  ].filter(Boolean);
  return `${tool.text} — ${details.join(" · ")}`;
}

function findTurn(activity: readonly Activity[], item: ResponseItem) {
  return item.turnId
    ? activity.filter((row) => "turnId" in row && row.turnId === item.turnId)
    : activity.filter((row) => row.id === item.id);
}

/** Each row keeps its original chronological position. Copy can join fragments of the same message. */
export function originalResponse(activity: readonly Activity[], item: ResponseItem) {
  const text = findTurn(activity, item)
    .filter((row) => row.kind === "message" && row.messageId === item.messageId)
    .map((row) => row.text)
    .join("");
  return text || item.text;
}

function turnMessages(rows: readonly Activity[]) {
  const prompts = rows.filter((row) => row.kind === "prompt").map((row) => row.text);
  const replies = new Map<string | undefined, string>();
  for (const row of rows) {
    if (row.kind !== "message") continue;
    replies.set(row.messageId, (replies.get(row.messageId) ?? "") + row.text);
  }
  return { prompts, replies: Array.from(replies.values()) };
}

export function originalTurn(activity: readonly Activity[], item: ResponseItem) {
  const { prompts, replies } = turnMessages(findTurn(activity, item));
  return [
    ...(prompts.length ? [`## Original task\n\n${prompts.join("\n\n")}`] : []),
    `## Assistant response\n\n${replies.length ? replies.join("\n\n") : item.text}`,
  ].join("\n\n");
}

export const reviewSections = [
  { key: "task", label: "Original task" },
  { key: "response", label: "Assistant response" },
  { key: "configuration", label: "Execution configuration" },
  { key: "tools", label: "Recorded tool activity" },
  { key: "errors", label: "Errors and reported changes" },
  { key: "verification", label: "Verification and open issues" },
] as const;

export type ReviewSection = (typeof reviewSections)[number]["key"];

export function reviewReport(
  activity: readonly Activity[],
  item: ResponseItem,
  configuration: ReviewConfiguration,
  included: ReadonlySet<ReviewSection>,
  includeLocal: boolean,
) {
  const rows = findTurn(activity, item);
  const { prompts, replies } = turnMessages(rows);
  const tools = rows.filter((row) => row.kind === "tool");
  const outcomes = rows.filter((row) => row.kind === "error" || row.kind === "interrupted");
  const updates = tools.filter((row) => (row.details?.changedFileCount ?? 0) > 0);
  const terminal = rows
    .filter((row) => row.kind === "complete" || row.kind === "error" || row.kind === "interrupted")
    .at(-1);
  const safe = (value: string) => reviewText(value, configuration, includeLocal);
  const sections: Record<ReviewSection, string> = {
    task: `## Original task\n\n${prompts.map(safe).join("\n\n") || "No task text was recorded."}`,
    response:
      "## Assistant response · agent statements\n\n" +
      (replies.length ? replies.map(safe).join("\n\n") : safe(item.text)),
    configuration: [
      "## Execution configuration",
      "",
      `- Harness: ${redactSecrets(configuration.harness)}`,
      `- Environment: ${configuration.environment}`,
      `- Model: ${safe(configuration.model ?? "Unknown for this turn")}`,
      `- Reasoning effort: ${safe(configuration.effort ?? "Unknown for this turn")}`,
      `- Effective permissions: ${safe(configuration.permissions ?? "Unknown for this turn")}`,
      ...(includeLocal
        ? (configuration.paths ?? []).map((path) => `- Workspace: ${safe(path)}`)
        : []),
    ].join("\n"),
    tools: [
      "## Recorded tool activity",
      "",
      ...(tools.length
        ? tools.map((tool) => {
            const at = tool.startedAt ?? tool.finishedAt;
            return `- ${at ? `${at} — ` : ""}${safe(toolSummary(tool))}`;
          })
        : ["No tool activity was retained for this turn."]),
    ].join("\n"),
    errors: [
      "## Errors and reported changes",
      "",
      ...outcomes.map((row) => `- Turn outcome: ${safe(row.text)}`),
      ...tools
        .filter((row) => row.status === "failed")
        .map((tool) => `- Failed tool: ${safe(toolSummary(tool))}`),
      ...updates.map(
        (tool) =>
          "- Reported changes: " +
          safe(tool.text) +
          " reported " +
          tool.details?.changedFileCount +
          " file locations.",
      ),
      ...(!outcomes.length && !tools.some((tool) => tool.status === "failed") && !updates.length
        ? ["No errors or file changes were retained for this turn."]
        : []),
    ].join("\n"),
    verification: [
      "## Verification and open issues",
      "",
      terminal
        ? `Recorded outcome: ${safe(terminal.text)}`
        : "The terminal outcome is unavailable.",
      "Independent verification evidence is unavailable in this transcript.",
      "Tool results document individual operations. Review the claimed task outcome separately.",
    ].join("\n"),
  };
  return [
    "# Fieldwork AI review",
    ...reviewSections.filter(({ key }) => included.has(key)).map(({ key }) => sections[key]),
  ].join("\n\n");
}

export function engineeringAuditDocument(
  activity: readonly Activity[],
  approvals: readonly AuditPermission[],
  configuration: ReviewConfiguration,
  includeLocal: boolean,
) {
  const safe = (value: unknown) =>
    typeof value === "string" ? reviewText(value, configuration, includeLocal) : value;

  return JSON.stringify(
    {
      schemaVersion: 1,
      kind: "fieldwork-engineering-audit",
      scope: "Activity loaded in this browser. At most 512 retained permission events.",
      harness: configuration.harness,
      environment: configuration.environment,
      ...(includeLocal && { identifiers: configuration.identifiers }),
      evidence: activity.flatMap<Record<string, unknown>>((row) => {
        if (row.kind === "tool")
          return [
            {
              source: "recorded-runtime-event",
              type: row.kind,
              operation: row.text,
              status: row.status,
              startedAt: row.startedAt,
              finishedAt: row.finishedAt,
              details: row.details,
              ...(includeLocal && { eventId: row.id, turnId: row.turnId }),
            },
          ];
        if (row.kind === "complete" || row.kind === "error" || row.kind === "interrupted") {
          return [
            {
              source: "recorded-turn-outcome",
              type: row.kind,
              summary: row.text,
              timestamp: row.timestamp,
              durationMs: row.durationMs,
              ...(includeLocal && { eventId: row.id, turnId: row.turnId }),
            },
          ];
        }
        return [];
      }),
      permissions: approvals.map(({ kind, timestamp, title, optionId, permissionId, turnId }) => ({
        source: "recorded-permission-event",
        type: kind,
        timestamp,
        title,
        recordedOption: optionId,
        ...(includeLocal && { permissionId, turnId }),
      })),
      limitations: [
        "This audit summarizes recorded observations. Agent claims remain in the separate conversation export.",
        "Independent test verification, Git revisions, and artifact hashes are unavailable unless established separately.",
        "Raw command arguments, working directories, and stdout or stderr are outside the retained activity record.",
        "Recorded permission events do not establish the effective permission settings of historic turns.",
      ],
    },
    (_, value) => safe(value),
    2,
  );
}

const activityLabels: Record<Activity["kind"], string> = {
  prompt: "User",
  message: "Assistant",
  tool: "Tool",
  complete: "Completed",
  error: "Error",
  interrupted: "Interrupted",
  notice: "Notice",
};

export async function conversationDocument(
  activity: readonly Activity[],
  configuration: ReviewConfiguration,
  plainText?: (text: string) => Promise<string>,
) {
  const prefix = plainText ? "" : "## ";
  const sections = [
    `${plainText ? "" : "# "}Fieldwork conversation · ${configuration.harness}`,
    `Environment: ${configuration.environment}`,
  ];
  for (const item of activity) {
    const at = timestamp(item);
    const label = prefix + activityLabels[item.kind] + (at ? ` · ${at}` : "");
    const text =
      item.kind === "tool"
        ? toolSummary(item)
        : item.kind === "message" && plainText
          ? await plainText(item.text)
          : item.text;
    sections.push(`${label}\n\n${text}`);
  }
  return sections.join("\n\n");
}
