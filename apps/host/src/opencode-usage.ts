import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type LocalUsageActivity,
  localUsageActivitySchema,
  nativeTokens,
  usageObject,
} from "@remote-agent-console/contracts";
import type { Launch } from "./runtime-launch.js";

const exec = promisify(execFile);
const refreshInterval = 5 * 60_000;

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
  let pending: Promise<LocalUsageActivity> | undefined;
  let nextRead = 0;
  let failures = 0;
  let snapshot: LocalUsageActivity = { state: "unavailable" };
  const controller = new AbortController();
  return {
    async close() {
      controller.abort();
      await pending;
    },
    read(): Promise<LocalUsageActivity> {
      if (pending) return pending;
      if (controller.signal.aborted || Date.now() < nextRead) return Promise.resolve(snapshot);
      pending = (async () => {
        let exited: Promise<void> | undefined;
        try {
          const job = exec(
            launch.command,
            [...launch.args, "stats", "--standalone", "--days", "7", "--cost", "--json"],
            {
              env,
              shell: false,
              windowsHide: true,
              timeout: 8000,
              maxBuffer: 512 * 1024,
              signal: controller.signal,
              killSignal: "SIGKILL",
            },
          );
          exited = new Promise<void>((resolve) => job.child.once("close", () => resolve()));
          const { stdout } = await job;
          snapshot = normalizeOpenCodeActivity(JSON.parse(stdout), new Date().toISOString());
          failures = 0;
        } catch {
          failures += 1;
          snapshot = { ...snapshot, state: snapshot.observedAt ? "stale" : "unavailable" };
        } finally {
          await exited;
          nextRead = Date.now() + refreshInterval * 2 ** Math.min(failures, 3);
          pending = undefined;
        }
        return snapshot;
      })();
      return pending;
    },
  };
}
