import type { HostClient, RuntimeSummary } from "@remote-agent-console/client-sdk";
import type {
  AccountUsage,
  LocalUsageActivity,
  SessionUsage,
  UsageOverview,
  usageCommand,
} from "@remote-agent-console/contracts";
import { useEffect, useRef, useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import { type AppearanceSettings, presentation } from "./appearance";
import { RuntimeMark } from "./workspace";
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

type Limit = AccountUsage["limits"][number];

function Allowance({ limit, current }: { limit: Limit; current: boolean }) {
  const label = limitLabel(limit);
  const percent = limit.remainingPercent;
  return (
    <li className="usage-metric">
      <p className="usage-measure">
        <span>{label}</span>
        <strong>
          {percent === undefined
            ? "Unknown remaining"
            : `${percent.toLocaleString(undefined, { maximumFractionDigits: 1 })}% remaining`}
        </strong>
      </p>
      {current && percent !== undefined && (
        <progress aria-label={`${label} remaining`} value={percent} max={100} />
      )}
      {limit.resetsAt && (
        <p className="field-help">
          Resets <time dateTime={limit.resetsAt}>{stamp(limit.resetsAt)}</time>
        </p>
      )}
    </li>
  );
}

function AccountDetails({ account }: { account?: AccountUsage | undefined }) {
  const current = account?.state === "observed";
  const groups = new Map<string, Limit[]>();
  for (const limit of account?.limits ?? []) {
    const separator = account?.provider === "Google Antigravity" ? limit.label.indexOf(" · ") : -1;
    const group = separator > 0 ? limit.label.slice(0, separator) : "";
    const entry = group ? { ...limit, label: limit.label.slice(separator + 3) } : limit;
    const limits = groups.get(group) ?? [];
    limits.push(entry);
    groups.set(group, limits);
  }
  return (
    <>
      {account?.state === "unsupported" && (
        <p className="field-help">This runtime does not report account allowance to Fieldwork.</p>
      )}
      {(!account || account.state === "unavailable") && (
        <p className="field-help">Account allowance unavailable.</p>
      )}
      {account?.state === "stale" && <p className="field-help">Last known allowance</p>}
      {[...groups].map(([name, limits]) => {
        const list = (
          <ul className="usage-metrics" key={name}>
            {limits.map((limit) => (
              <Allowance key={limit.label} limit={limit} current={current} />
            ))}
          </ul>
        );
        return name ? (
          <details
            className="inspector-disclosure"
            key={name}
            open={groups.size === 1 || undefined}
          >
            <summary>{name}</summary>
            {list}
          </details>
        ) : (
          <div key={name}>{list}</div>
        );
      })}
      {(account?.observedAt ||
        account?.credits !== undefined ||
        account?.lifetimeTokens !== undefined) && (
        <details className="inspector-disclosure">
          <summary>Account details</summary>
          {account.observedAt && (
            <p>
              Checked <time dateTime={account.observedAt}>{stamp(account.observedAt)}</time>
            </p>
          )}
          {account.credits !== undefined && <p>Credit balance {account.credits} ChatGPT credits</p>}
          {account.lifetimeTokens !== undefined && (
            <p>Account lifetime tokens {account.lifetimeTokens.toLocaleString()}</p>
          )}
        </details>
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
    <details className="inspector-disclosure">
      <summary>OpenCode local activity</summary>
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
    </details>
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
  settings,
  systemScheme,
  runtimes,
  sessionIdentity,
}: {
  client: HostClient;
  runtimeId?: string;
  usage?: SessionUsage | undefined;
  connected: boolean;
  request?: { view: View } | undefined;
  settings: AppearanceSettings;
  systemScheme: Parameters<typeof presentation>[1];
  runtimes: RuntimeSummary[];
  sessionIdentity?: string | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<{ view: View; refresh?: boolean }>();
  const [dismissed, setDismissed] = useState<typeof request>();
  const [overview, setOverview] = useState<UsageOverview>();
  const [failure, setFailure] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const external = request !== dismissed ? request : undefined;
  const view = opened?.view ?? external?.view;
  const enabled = Boolean(runtimeId || view);
  const includeActivity = view === "all";
  const refresh = opened?.refresh ? opened : external?.view === "refresh" ? external : undefined;
  useEffect(() => {
    if (!connected || !enabled) {
      setRefreshing(false);
      return;
    }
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
      } finally {
        if (alive && force) setRefreshing(false);
      }
    }
    setRefreshing(Boolean(refresh));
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
          <span className={percent === undefined || !connected ? "usage-unavailable" : undefined}>
            {percent !== undefined && connected
              ? `${(context?.quality === "estimated" ? "~" : "") + percent}% context`
              : "Context unavailable"}
            {" · "}
          </span>
        )}
        {accountCurrent && limiting !== undefined ? `${Math.round(limiting)}% allowance` : "Usage"}
      </button>
      {view && (
        <WorkspaceSheet
          title="Usage"
          className="adaptive-inspector-sheet usage-sheet"
          header={{
            mark:
              view !== "all" && sessionIdentity ? <RuntimeMark id={sessionIdentity} /> : undefined,
          }}
          onClose={() => close(true)}
          onNativeClose={() => close(false)}
        >
          <div className="usage-details">
            {runtimeId && (
              <fieldset className="usage-actions">
                <legend className="sr-only">Usage scope</legend>
                <button
                  type="button"
                  className="quiet-action"
                  aria-pressed={view !== "all"}
                  onClick={() => setOpened({ view: "usage" })}
                >
                  This session
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  aria-pressed={view === "all"}
                  onClick={() => setOpened({ view: "all" })}
                >
                  All harnesses
                </button>
              </fieldset>
            )}
            {failure && (
              <p className="field-help" role="status">
                Usage refresh failed. Showing saved observations where available.
              </p>
            )}
            {view === "all" ? (
              <>
                <div className="inspector-actions">
                  <h3>All harnesses</h3>
                  <button
                    type="button"
                    className="quiet-action"
                    disabled={!connected || refreshing}
                    onClick={() => setOpened({ view, refresh: true })}
                  >
                    {refreshing ? "Refreshing…" : "Refresh account usage"}
                  </button>
                </div>
                {overview?.length ? (
                  overview.map(({ id, name, account, localActivity }) => {
                    const identity = id === "command-code-cloud" ? "command-code" : id;
                    const runtime = runtimes.find((item) => item.id === identity);
                    const theme = presentation(settings, systemScheme, runtime, identity);
                    return (
                      <section
                        key={id}
                        className="usage-harness"
                        style={theme.identity ? theme.style : undefined}
                        data-harness={theme.identity}
                      >
                        <h4 className="adaptive-panel-title">
                          {theme.identity && <RuntimeMark id={identity} />}
                          {name}
                        </h4>
                        <AccountDetails account={accountForDisplay(account)} />
                        {localActivity && (
                          <LocalActivityDetails
                            activity={localActivity}
                            online={connected && !failure}
                          />
                        )}
                      </section>
                    );
                  })
                ) : (
                  <p className="field-help">
                    {connected && !failure ? "Loading usage…" : "Usage overview unavailable."}
                  </p>
                )}
              </>
            ) : (
              <>
                {view !== "limits" && (
                  <section className="usage-metric">
                    <div className="usage-measure">
                      <h3>Context window</h3>
                      {connected && percent !== undefined && (
                        <strong>
                          {context?.quality === "estimated" ? "~" : ""}
                          {percent}% used
                        </strong>
                      )}
                    </div>
                    {connected && percent !== undefined && (
                      <progress
                        aria-label={
                          context?.quality === "estimated"
                            ? "Estimated context usage"
                            : "Context usage"
                        }
                        value={Math.min(percent, 100)}
                        max={100}
                      />
                    )}
                    <p className="field-help">
                      {context ? (
                        <>
                          {context.used.toLocaleString()}
                          {context.size ? ` of ${context.size.toLocaleString()}` : ""} tokens
                          {" · "}
                          {!connected
                            ? "Last known"
                            : context.quality === "estimated"
                              ? "Estimated"
                              : "Reported"}
                        </>
                      ) : (
                        "Context occupancy unavailable."
                      )}
                    </p>
                    {connected && percent !== undefined && percent >= 85 && (
                      <p>Context is near the reported window size.</p>
                    )}
                    {(usage?.provider || usage?.contextAt || usage?.compactedAt) && (
                      <details className="inspector-disclosure">
                        <summary>Context details</summary>
                        {usage.provider && <p>Provider {usage.provider}</p>}
                        {usage.contextAt && (
                          <p>
                            Measured{" "}
                            <time dateTime={usage.contextAt}>{stamp(usage.contextAt)}</time>
                          </p>
                        )}
                        {usage.compactedAt && (
                          <p>
                            Compacted{" "}
                            <time dateTime={usage.compactedAt}>{stamp(usage.compactedAt)}</time>
                          </p>
                        )}
                      </details>
                    )}
                  </section>
                )}
                {view !== "context" && view !== "session" && (
                  <section className="usage-metric">
                    <div className="inspector-actions">
                      <h3>Account allowance</h3>
                      <button
                        type="button"
                        className="quiet-action"
                        disabled={!connected || refreshing || account?.state === "unsupported"}
                        onClick={() => setOpened({ view, refresh: true })}
                      >
                        {refreshing ? "Refreshing…" : "Refresh allowance"}
                      </button>
                    </div>
                    <AccountDetails account={account} />
                    {accountCurrent && limiting !== undefined && limiting <= 15 && (
                      <p>Account allowance is low.</p>
                    )}
                  </section>
                )}
                {view !== "context" && view !== "limits" && (
                  <section className="usage-metric">
                    <div className="usage-measure">
                      <h3>Session tokens</h3>
                      {total?.total !== undefined && (
                        <strong>{total.total.toLocaleString()} total</strong>
                      )}
                    </div>
                    <p className="field-help">
                      {usage?.total
                        ? "Runtime cumulative tokens"
                        : total
                          ? "Tokens recorded by Fieldwork"
                          : "Session token consumption unavailable."}
                    </p>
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
                    {total && (
                      <details className="inspector-disclosure">
                        <summary>Token breakdown</summary>
                        <TokenDetails tokens={total} />
                      </details>
                    )}
                    {usage?.latest && (
                      <details className="inspector-disclosure">
                        <summary>
                          {usage.latest.scope === "turn"
                            ? "Latest reported turn"
                            : "Latest reported model call"}
                          {usage.latest.tokens.total !== undefined &&
                            ` · ${usage.latest.tokens.total.toLocaleString()} tokens`}
                        </summary>
                        <TokenDetails tokens={usage.latest.tokens} />
                      </details>
                    )}
                    {usage && usage.history.length > 1 && (
                      <details className="inspector-disclosure">
                        <summary>Recent usage observations</summary>
                        <ul className="usage-metrics">
                          {[...usage.history].reverse().map(({ id, scope, tokens }) => (
                            <li key={id}>
                              <details className="inspector-disclosure">
                                <summary>
                                  {scope === "turn" ? "Turn" : "Model call"} ·{" "}
                                  {tokens.total?.toLocaleString() ?? "Unknown total"} tokens
                                </summary>
                                <TokenDetails tokens={tokens} />
                              </details>
                            </li>
                          ))}
                        </ul>
                      </details>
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
