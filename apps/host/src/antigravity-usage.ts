import { type AccountUsage, allowanceSchema, usageObject } from "@remote-agent-console/contracts";
import { createNativeUsageReader } from "./native-usage-reader.js";
import type { Launch } from "./runtime-launch.js";

export function supportsAntigravityUsage(version: string | undefined) {
  const match = /^1\.(\d+)\.(\d+)$/.exec(version ?? "");
  if (!match) return false;
  const minor = Number(match[1]);
  return minor > 5 || (minor === 5 && Number(match[2]) >= 22);
}

const provider = "Google Antigravity";
const windows = new Map([
  ["weekly", 10080],
  ["5h", 300],
]);

export function normalizeAntigravityUsage(input: unknown, observedAt: string): AccountUsage {
  const report = usageObject(input);
  const command = usageObject(report.command);
  const { groups } = usageObject(command.data);
  if (
    report.status !== "SUCCESS" ||
    report.num_turns !== 0 ||
    command.name !== "usage" ||
    !Array.isArray(groups)
  ) {
    throw new Error("Antigravity did not report account quota");
  }

  const limits: AccountUsage["limits"] = [];
  const seen = new Set<string>();
  const labels = new Set<string>();
  for (const item of groups) {
    const { name: group, buckets } = usageObject(item);
    if (typeof group !== "string" || !group.trim() || !Array.isArray(buckets)) continue;
    for (const item of buckets) {
      const bucket = usageObject(item);
      const { id, name, remaining_fraction, reset_time, window } = bucket;
      if (
        typeof id !== "string" ||
        !id ||
        seen.has(id) ||
        typeof name !== "string" ||
        !name.trim() ||
        typeof remaining_fraction !== "number" ||
        remaining_fraction < 0 ||
        remaining_fraction > 1
      )
        continue;

      const label = `${group.trim()} · ${name.trim()}`;
      if (labels.has(label) || /\p{Cc}/u.test(label)) continue;
      const reset =
        typeof reset_time === "string" && /^\d{4}-\d{2}-\d{2}T/.test(reset_time)
          ? Date.parse(reset_time)
          : Number.NaN;
      const parsed = allowanceSchema.safeParse({
        label,
        remainingPercent: remaining_fraction * 100,
        windowMinutes: typeof window === "string" ? windows.get(window) : undefined,
        resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : undefined,
      });
      if (!parsed.success) continue;
      labels.add(label);
      seen.add(id);
      limits.push(parsed.data);
      if (limits.length === 40) break;
    }
    if (limits.length === 40) break;
  }
  if (!limits.length) throw new Error("Antigravity did not report a supported quota bucket");
  return { state: "observed", observedAt, provider, limits };
}

export function createAntigravityUsageReader(launch: Launch, env: NodeJS.ProcessEnv) {
  const reader = createNativeUsageReader<AccountUsage>(
    launch,
    env,
    ["usage", "--json"],
    normalizeAntigravityUsage,
    { state: "unavailable", provider, limits: [] },
  );
  return {
    close: reader.close,
    async read(refresh: boolean): Promise<AccountUsage> {
      const snapshot = await reader.read(refresh);
      if (
        snapshot.state === "observed" &&
        snapshot.limits.some(({ resetsAt }) => resetsAt && Date.parse(resetsAt) <= Date.now())
      )
        return { ...snapshot, state: "stale" };
      return snapshot;
    },
  };
}
