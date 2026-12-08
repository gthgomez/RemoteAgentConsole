import {
  type AccountUsage,
  accountUsageSchema,
  allowanceSchema,
  usageObject,
} from "@remote-agent-console/contracts";
import type { CodexRpc } from "./codex-rpc.js";

type UsageRpc = Pick<CodexRpc, "request">;
type OpenUsageRpc = () => Promise<UsageRpc & { close(): Promise<void> }>;

const provider = "ChatGPT";
const refreshInterval = 60_000;
const staleAfter = 5 * 60_000;

function windowUsage(value: unknown, label: string) {
  const window = usageObject(value);
  const used = window.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return undefined;
  const reset = typeof window.resetsAt === "number" ? new Date(window.resetsAt * 1000) : undefined;
  const minutes = window.windowDurationMins ?? undefined;
  const parsed = allowanceSchema.safeParse({
    label,
    remainingPercent: Math.max(0, 100 - used),
    windowMinutes: minutes,
    resetsAt: reset && Number.isFinite(reset.valueOf()) ? reset.toISOString() : undefined,
  });
  return parsed.success ? parsed.data : undefined;
}

export function createCodexAccountUsage() {
  let snapshot: AccountUsage = { state: "unavailable", provider, limits: [] };
  let pending: Promise<AccountUsage> | undefined;
  let nextRead = 0;
  let failures = 0;
  let generation = 0;
  let notificationRevision = 0;
  let owner: UsageRpc | undefined;
  let accountId: string | undefined;

  function current(): AccountUsage {
    const observed = Date.parse(snapshot.observedAt ?? "");
    const expired = snapshot.limits.some(
      ({ resetsAt }) => resetsAt && Date.parse(resetsAt) <= Date.now(),
    );
    return snapshot.state === "observed" && (expired || Date.now() - observed > staleAfter)
      ? { ...snapshot, state: "stale" }
      : snapshot;
  }

  return {
    invalidate() {
      generation++;
      owner = undefined;
      accountId = undefined;
      nextRead = 0;
      snapshot = { state: "unavailable", provider, limits: [] };
    },
    update(rpc: UsageRpc, input: unknown) {
      const bucket = usageObject(usageObject(input).rateLimits);
      const name = bucket.limitId;
      if (typeof name !== "string") return;
      const patch = [
        windowUsage(bucket.primary, `${name} · primary`),
        windowUsage(bucket.secondary, `${name} · secondary`),
      ].filter((window) => window !== undefined);
      if (!patch.length) return;
      notificationRevision++;
      if (snapshot.state !== "observed") return;
      if (owner !== rpc) {
        snapshot = { ...snapshot, state: "stale" };
        return;
      }
      const limits = new Map(snapshot.limits.map((old) => [old.label, old]));
      for (const window of patch) {
        const old = limits.get(window.label);
        limits.set(window.label, {
          ...window,
          windowMinutes: window.windowMinutes ?? old?.windowMinutes,
          resetsAt: window.resetsAt ?? old?.resetsAt,
        });
      }
      snapshot = { ...snapshot, limits: [...limits.values()].slice(0, 40) };
    },
    read(source: UsageRpc | OpenUsageRpc, refresh: boolean): Promise<AccountUsage> {
      if (pending) return pending;
      if (Date.now() < nextRead || (!refresh && current().state === "observed"))
        return Promise.resolve(current());
      const revision = generation;
      pending = (async () => {
        let temporary: Awaited<ReturnType<OpenUsageRpc>> | undefined;
        try {
          let rpc: UsageRpc;
          if (typeof source === "function") {
            temporary = await source();
            rpc = temporary;
          } else rpc = source;
          const beforeRead = notificationRevision;
          const result = usageObject(
            await rpc.request("account/rateLimits/read", undefined, false),
          );
          const buckets = usageObject(result.rateLimitsByLimitId);
          const fallback = usageObject(result.rateLimits);
          const entries = Object.entries(buckets);
          if (!entries.length)
            entries.push([
              typeof fallback.limitId === "string" ? fallback.limitId : "Codex",
              fallback,
            ]);
          const limits = entries.slice(0, 20).flatMap(([name, raw]) => {
            const bucket = usageObject(raw);
            return [
              windowUsage(bucket.primary, `${name} · primary`),
              windowUsage(bucket.secondary, `${name} · secondary`),
            ].filter((window) => window !== undefined);
          });
          const balance = usageObject(fallback.credits).balance;
          const credits =
            typeof balance === "string" && /^\d{1,20}(\.\d{1,8})?$/.test(balance)
              ? balance
              : undefined;
          if (revision !== generation) return current();
          const observedAccountId =
            typeof result.accountId === "string" ? result.accountId : undefined;
          const sameAccount = observedAccountId !== undefined && accountId === observedAccountId;
          const state = limits.length || credits !== undefined ? "observed" : "unavailable";
          if (beforeRead === notificationRevision || observedAccountId !== accountId) {
            snapshot = accountUsageSchema.parse({
              provider,
              limits,
              credits,
              state,
              observedAt: new Date().toISOString(),
              lifetimeTokens: sameAccount ? snapshot.lifetimeTokens : undefined,
            });
          } else if (snapshot.state === "unavailable") {
            snapshot = {
              provider,
              limits,
              credits,
              state: "stale",
              observedAt: new Date().toISOString(),
            };
          }
          accountId = observedAccountId;
          owner = temporary ? undefined : rpc;
          failures = 0;
          nextRead = Date.now() + refreshInterval;
          if (refresh) {
            const activity = await rpc
              .request("account/usage/read", undefined, false)
              .catch(() => undefined);
            const lifetimeTokens = usageObject(usageObject(activity).summary).lifetimeTokens;
            if (
              revision === generation &&
              lifetimeTokens !== null &&
              lifetimeTokens !== undefined
            ) {
              const next = accountUsageSchema.safeParse({ ...snapshot, lifetimeTokens });
              if (next.success) snapshot = next.data;
            }
          }
        } catch {
          if (revision === generation) {
            failures++;
            nextRead =
              Date.now() + Math.min(30 * 60_000, refreshInterval * 2 ** Math.min(5, failures - 1));
            snapshot = { ...snapshot, state: snapshot.observedAt ? "stale" : "unavailable" };
          }
        } finally {
          await temporary?.close().catch(() => undefined);
        }
        return current();
      })().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
