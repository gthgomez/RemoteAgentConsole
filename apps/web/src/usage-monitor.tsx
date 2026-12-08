import type { HostClient } from "@remote-agent-console/client-sdk";
import type {
  AccountUsage,
  LocalUsageActivity,
  SessionUsage,
  UsageOverview,
  usageCommand,
} from "@remote-agent-console/contracts";
import { useEffect, useRef, useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import "./usage-monitor.css";

type View = NonNullable<ReturnType<typeof usageCommand>>;

function stamp(value: string) {
  return new Date(value).toLocaleString();
}

function limitLabel(limit: AccountUsage["limits"][number]) {
  const minutes = limit.windowMinutes;
  if (minutes === 10080) return `${limit.label} (weekly)`;
  if (minutes && minutes % 60 === 0) return `${limit.label} (${minutes / 60} hours)`;
  return minutes ? `${limit.label} (${minutes} minutes)` : limit.label;
}

function AccountDetails({ account }: { account?: AccountUsage | undefined }) {
  return (
    <>
      <p>
        {account?.provider && `${account.provider} · `}
        {account?.state ?? "unavailable"}
        {account?.observedAt && ` · ${stamp(account.observedAt)}`}
      </p>
      {account?.limits.length ? (
        <ul>
          {account.limits.map((limit) => (
            <li key={limit.label}>
              {limitLabel(limit)} ·{" "}
              {limit.remainingPercent === undefined
                ? "Unknown remaining"
                : limit.remainingPercent.toLocaleString(undefined, { maximumFractionDigits: 1 }) +
                  "% remaining"}
              {limit.resetsAt && ` · Resets ${stamp(limit.resetsAt)}`}
            </li>
          ))}
        </ul>
      ) : null}
      {account?.credits !== undefined && <p>Credit balance {account.credits} ChatGPT credits</p>}
      {account?.lifetimeTokens !== undefined && (
        <p>Account lifetime tokens {account.lifetimeTokens.toLocaleString()}</p>
      )}
    </>
  );
}

function LocalActivityDetails({
  activity,
  online,
}: {
  activity: LocalUsageActivity;
  online: boolean;
}) {
  const state = !online && activity.state === "observed" ? "stale" : activity.state;
  return (
    <>
      <h4>OpenCode local activity</h4>
      <p>
        {state}
        {activity.from && activity.to && (
          <>
            {" "}
            · {stamp(activity.from)} to {stamp(activity.to)}
          </>
        )}
      </p>
      {activity.observedAt && <p>Checked {stamp(activity.observedAt)}</p>}
      {activity.sessions !== undefined && <p>{activity.sessions.toLocaleString()} sessions</p>}
      {activity.tokens && <TokenDetails tokens={activity.tokens} />}
      {activity.cost && (
        <p>
          Recorded cost{" "}
          {activity.cost.amount.toLocaleString(undefined, {
            style: "currency",
            currency: activity.cost.currency,
            maximumFractionDigits: 6,
          })}
        </p>
      )}
    </>
  );
}

function TokenDetails({ tokens }: { tokens: NonNullable<SessionUsage["total"]> }) {
  const fields = [
    ["Total", tokens.total],
    ["Input", tokens.input],
    ["Output", tokens.output],
    ["Reasoning", tokens.reasoning],
    ["Cache read", tokens.cacheRead],
    ["Cache write", tokens.cacheWrite],
  ] as const;
  return (
    <dl>
      {fields
        .filter(([, value]) => value !== undefined)
        .map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value?.toLocaleString()}</dd>
          </div>
        ))}
    </dl>
  );
}

export function UsageMonitor({
  client,
  runtimeId,
  usage,
  connected,
  request,
}: {
  client: HostClient;
  runtimeId?: string;
  usage?: SessionUsage | undefined;
  connected: boolean;
  request?: { view: View } | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<{ view: View; refresh?: boolean }>();
  const [dismissed, setDismissed] = useState<typeof request>();
  const [overview, setOverview] = useState<UsageOverview>();
  const [failure, setFailure] = useState(false);
  const external = request !== dismissed ? request : undefined;
  const view = opened?.view ?? external?.view;
  const enabled = Boolean(runtimeId || view);
  const includeActivity = view === "all";
  const refresh = opened?.refresh ? opened : external?.view === "refresh" ? external : undefined;
  useEffect(() => {
    if (!connected || !enabled) return;
    let alive = true;
    async function read(force: boolean) {
      try {
        const response = await client.getUsage(force, includeActivity);
        if (alive) {
          setOverview(response);
          setFailure(false);
        }
      } catch {
        if (alive) setFailure(true);
      }
    }
    void read(Boolean(refresh));
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") void read(false);
    }, 60_000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [client, connected, enabled, includeActivity, refresh]);

  function accountForDisplay(account: AccountUsage) {
    return (!connected || failure) && account.state === "observed"
      ? { ...account, state: "stale" as const }
      : account;
  }
  const matchingAccount =
    runtimeId === "codex" && usage?.provider !== "openai"
      ? undefined
      : overview?.find((row) => row.id === runtimeId)?.account;
  const account = matchingAccount && accountForDisplay(matchingAccount);
  const context = usage?.context;
  const percent = context?.size ? Math.round((context.used / context.size) * 100) : undefined;
  const allowances = (account?.limits ?? []).filter(
    (limit) => limit.remainingPercent !== undefined,
  );
  const limiting = allowances.reduce<number | undefined>(
    (lowest, limit) =>
      lowest === undefined
        ? limit.remainingPercent
        : Math.min(lowest, limit.remainingPercent ?? lowest),
    undefined,
  );
  const accountCurrent = account?.state === "observed" && !failure && connected;
  const caution =
    (connected && percent !== undefined && percent >= 85) ||
    (accountCurrent && limiting !== undefined && limiting <= 15);
  const total = usage?.total ?? usage?.recordedTotal;
  function close(restoreFocus: boolean) {
    setDismissed(request);
    setOpened(undefined);
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus());
  }
  return (
    <div className="usage-monitor">
      <button
        ref={trigger}
        type="button"
        className="secondary usage-trigger"
        data-caution={caution || undefined}
        aria-haspopup="dialog"
        onClick={() => setOpened({ view: runtimeId ? "usage" : "all" })}
      >
        {runtimeId && (
          <>
            {percent !== undefined && connected
              ? `${(context?.quality === "estimated" ? "~" : "") + percent}% context`
              : "Context unavailable"}
            {" · "}
          </>
        )}
        {accountCurrent && limiting !== undefined ? `${Math.round(limiting)}% allowance` : "Usage"}
      </button>
      {view && (
        <WorkspaceSheet
          title="Usage"
          className="adaptive-inspector-sheet usage-sheet"
          onClose={() => close(true)}
          onNativeClose={() => close(false)}
        >
          <div className="usage-details">
            <div className="usage-actions">
              <button type="button" className="secondary" onClick={() => close(true)}>
                Close
              </button>
              {runtimeId && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setOpened({ view: view === "all" ? "usage" : "all" })}
                >
                  {view === "all" ? "This session" : "All harnesses"}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                disabled={!connected}
                onClick={() => setOpened({ view, refresh: true })}
              >
                Refresh account usage
              </button>
            </div>
            {failure && (
              <p role="status">Usage refresh failed. Showing saved observations where available.</p>
            )}
            {view === "all" ? (
              overview?.length ? (
                overview.map(({ id, name, account, localActivity }) => (
                  <section key={id}>
                    <h3>{name}</h3>
                    <AccountDetails account={accountForDisplay(account)} />
                    {localActivity && (
                      <LocalActivityDetails
                        activity={localActivity}
                        online={connected && !failure}
                      />
                    )}
                  </section>
                ))
              ) : (
                <p>Usage overview unavailable.</p>
              )
            ) : (
              <>
                {view !== "limits" && (
                  <section>
                    <h3>Context</h3>
                    <p>
                      {context ? (
                        <>
                          {context.used.toLocaleString()}{" "}
                          {context.size ? `/ ${context.size.toLocaleString()}` : ""} tokens
                          {" · "}
                          {connected ? context.quality : "stale"}
                          {usage?.contextAt && ` · ${stamp(usage.contextAt)}`}
                        </>
                      ) : (
                        "Context occupancy unavailable."
                      )}
                    </p>
                    {connected && percent !== undefined && percent >= 85 && (
                      <p>Context is near the reported window size.</p>
                    )}
                    {usage?.provider && <p>Provider {usage.provider}</p>}
                    {usage?.compactedAt && <p>Context compacted {stamp(usage.compactedAt)}</p>}
                  </section>
                )}
                {view !== "context" && view !== "limits" && (
                  <section>
                    <h3>Session consumption</h3>
                    {total ? (
                      <>
                        <p>
                          {usage?.total
                            ? "Runtime cumulative tokens"
                            : "Tokens recorded by Fieldwork"}
                        </p>
                        <TokenDetails tokens={total} />
                      </>
                    ) : (
                      <p>Session token consumption unavailable.</p>
                    )}
                    {usage?.cost && (
                      <p>
                        Runtime session cost{" "}
                        {usage.cost.amount.toLocaleString(undefined, {
                          style: "currency",
                          currency: usage.cost.currency,
                          maximumFractionDigits: 6,
                        })}
                      </p>
                    )}
                    {usage?.latest && (
                      <>
                        <h4>
                          {usage.latest.scope === "turn"
                            ? "Latest reported turn"
                            : "Latest reported model call"}
                        </h4>
                        <TokenDetails tokens={usage.latest.tokens} />
                      </>
                    )}
                    {usage && usage.history.length > 1 && (
                      <details>
                        <summary>Recent usage observations</summary>
                        <ol>
                          {usage.history.map(({ id, scope, tokens }) => (
                            <li key={id}>
                              {scope === "turn" ? "Turn" : "Model call"} ·{" "}
                              {tokens.total?.toLocaleString() ?? "Unknown total"} tokens
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </section>
                )}
                {view !== "context" && view !== "session" && (
                  <section>
                    <h3>Account allowance</h3>
                    <AccountDetails account={account} />
                    {accountCurrent && limiting !== undefined && limiting <= 15 && (
                      <p>Account allowance is low.</p>
                    )}
                  </section>
                )}
              </>
            )}
          </div>
        </WorkspaceSheet>
      )}
    </div>
  );
}
