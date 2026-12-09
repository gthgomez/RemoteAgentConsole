import {
  type LocalUsageActivity,
  localUsageActivitySchema,
  nativeTokens,
  usageObject,
} from "@remote-agent-console/contracts";
import { createNativeUsageReader } from "./native-usage-reader.js";
import type { Launch } from "./runtime-launch.js";

export function supportsOpenCodeStats(version: string | undefined) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return major === 2 && (minor > 4 || (minor === 4 && patch >= 6));
}

function nativeDate(value: unknown) {
  const date =
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? new Date(value)
      : undefined;
  return date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function normalizeOpenCodeActivity(input: unknown, timestamp: string): LocalUsageActivity {
  const report = usageObject(input);
  const tokens = usageObject(report.tokens);
  const cache = usageObject(tokens.cache);
  const range = usageObject(report.range);
  const from = nativeDate(range.from);
  const to = nativeDate(range.to);
  const parsed = localUsageActivitySchema.safeParse({
    state: "observed",
    observedAt: timestamp,
    from,
    to,
    sessions: report.sessions,
    tokens: nativeTokens({
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      thoughtTokens: tokens.reasoning,
      cachedReadTokens: cache.read,
      cachedWriteTokens: cache.write,
    }),
    cost: typeof report.cost === "number" ? { amount: report.cost, currency: "USD" } : undefined,
  });
  if (!parsed.success || !from || !to || from > to || parsed.data.sessions === undefined)
    throw new Error("OpenCode did not report a covered statistics range");
  return parsed.data;
}

export function createOpenCodeActivityReader(launch: Launch, env: NodeJS.ProcessEnv) {
  return createNativeUsageReader<LocalUsageActivity>(
    launch,
    env,
    ["stats", "--standalone", "--days", "7", "--cost", "--json"],
    normalizeOpenCodeActivity,
    { state: "unavailable" },
  );
}
