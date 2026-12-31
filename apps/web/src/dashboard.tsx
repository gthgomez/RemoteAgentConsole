import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import type { Capacity } from "@remote-agent-console/contracts";
import { useState } from "react";
import { ActivityGlyph, useActivityAnimation } from "./activity-motion";
import {
  SessionBrowser,
  type SessionBrowserState,
  type SessionListEntry,
  type SessionPreferences,
  WorkspaceIcon,
} from "./adaptive-navigation";
import { type AppearanceSettings, presentation, runtimeAccent } from "./appearance";
import { UsageMonitor } from "./usage-monitor";
import {
  client,
  draftText,
  FieldworkMark,
  formatDate,
  RuntimeMark,
  storageText,
} from "./workspace";
import "./dashboard.css";
import { HostHealth } from "./host-health";
import { InboxPanel } from "./inbox";
import { MissionBoard } from "./missions";

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });

function SessionTime({ timestamp, checked }: { timestamp: string; checked: boolean }) {
  const date = new Date(timestamp);
  const seconds = (date.getTime() - Date.now()) / 1_000;
  const absolute = Math.abs(seconds);
  const [divisor, unit] =
    absolute < 60
      ? ([1, "second"] as const)
      : absolute < 3_600
        ? ([60, "minute"] as const)
        : absolute < 86_400
          ? ([3_600, "hour"] as const)
          : ([86_400, "day"] as const);
  const exact = formatDate.format(date);

  return (
    <time dateTime={timestamp} title={exact}>
      <span aria-hidden="true">
        {checked && "Checked "}
        {relativeTime.format(Math.trunc(seconds / divisor), unit)}
      </span>
      <span className="sr-only">
        {checked ? "Last checked" : "Last activity"} {exact}
      </span>
    </time>
  );
}

type DashboardProps = {
  capacity: Capacity | null;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  sessions: SessionSummary[];
  preferences: SessionPreferences;
  hostOnline: boolean;
  hostname: string;
  settings: AppearanceSettings;
  systemScheme: Parameters<typeof presentation>[1];
  onSelect(id: string): void;
  onNew(): void;
  onResume(): void;
  onSettings(): void;
  onRetry(): void;
  browserState: SessionBrowserState;
  launchNote: string;
};

function SessionRow({
  entry,
  settings,
  hostOnline,
  scheme,
  onSelect,
}: {
  entry: SessionListEntry;
  settings: AppearanceSettings;
  hostOnline: boolean;
  scheme: Parameters<typeof presentation>[1];
  onSelect: DashboardProps["onSelect"];
}) {
  const { item, agent, project, title, runtime, status, statusKey, group, preference } = entry;
  const accent = runtimeAccent(scheme, runtime, item.runtimeId);
  const motion = presentation(settings, scheme, runtime, item.runtimeId).motion;
  const working = group === "Active" && statusKey !== "stopping";
  const activity = useActivityAnimation<HTMLSpanElement>(working && motion.animate);
  const tone =
    group === "Needs attention"
      ? "attention"
      : !hostOnline
        ? "neutral"
        : statusKey === "failed"
          ? "failure"
          : statusKey === "completed"
            ? "positive"
            : "neutral";

  return (
    <button
      type="button"
      className="quiet-session-row"
      style={{ color: "inherit", "--session-accent": accent } as React.CSSProperties}
      onClick={() => onSelect(item.id)}
    >
      <RuntimeMark id={item.runtimeId} />
      <span className="quiet-session-title">
        <strong title={title}>
          {preference?.pinned && (
            <span className="quiet-session-pin" role="img" aria-label="Pinned">
              ✦
            </span>
          )}
          {title}
        </strong>
        <span className="quiet-session-meta">
          {entry.unread && <span>Unread</span>}
          {item.status === "idle" && item.activity?.latest?.kind === "turn.completed" && (
            <span>Turn completed</span>
          )}
          {hostOnline && Boolean(item.activity?.approvals) && (
            <span>{item.activity?.approvals} pending</span>
          )}
          <span>{agent}</span>
          <span>{project}</span>
          <span>{entry.execution}</span>
          {item.cloud && <span title={item.cloud.repository}>{item.cloud.repository}</span>}
          {!item.cloud && runtime && !runtime.installed && <span>Agent unavailable</span>}
        </span>
      </span>
      <span className="quiet-session-details">
        <span className="quiet-session-status" data-tone={tone} ref={activity}>
          {working && <ActivityGlyph profile={motion.profile} />}
          <span>{status}</span>
        </span>
        <SessionTime
          timestamp={item.cloud?.lastSyncAt ?? item.updatedAt}
          checked={Boolean(item.cloud?.lastSyncAt)}
        />
      </span>
      <span className="quiet-session-chevron">
        <WorkspaceIcon name="chevron" />
      </span>
    </button>
  );
}

function canRelease(id: string) {
  return !draftText(`rac-draft:${id}`) && !storageText(`rac-local-request:${id}`);
}

function SlotStatus({
  slots,
  sessions,
  refresh,
}: {
  slots: Capacity;
  sessions: SessionSummary[];
  refresh(): void;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState<Capacity["releasable"][number]>();
  const current = slots.releasable.some(
    (item) => item.sessionId === target?.sessionId && item.revision === target.revision,
  );
  const session = sessions.find((s) => s.id === target?.sessionId);
  const occupied = slots.running + slots.reserved;
  async function release() {
    if (pending || !target || !current || message) return;
    setPending(true);
    try {
      if (!canRelease(target.sessionId)) throw new Error();
      await client.releaseIdle(target.sessionId, target.revision);
      setMessage("Disconnected. History retained.");
    } catch {
      setMessage("Could not confirm release. Check the refreshed session list.");
    } finally {
      refresh();
      setPending(false);
    }
  }
  return (
    <details
      className="slot-status"
      onToggle={(event) => {
        if (event.currentTarget.open && !pending) {
          setMessage("");
          setTarget(slots.releasable.find((item) => canRelease(item.sessionId)));
        }
      }}
    >
      <summary>
        {occupied} of {slots.limit} local slots occupied · {slots.running} active · {slots.idle}{" "}
        idle · {slots.reserved} starting · {slots.queued ?? 0} queued
      </summary>
      <p>
        {slots.connected} connected. Idle sessions use no slots. Turns awaiting approval stay
        active.
      </p>
      {slots.reason !== "ceiling" && (
        <p>
          Configured limit {slots.ceiling}.{" "}
          {slots.reason === "connections"
            ? "Connection limit reached. You can still use an idle session."
            : slots.reason === "connection_memory"
              ? "Low memory for new connections. You can still use an idle session."
              : slots.reason === "pressure"
                ? "Waiting for host resources."
                : slots.reason === "recovering"
                  ? "Host capacity is recovering."
                  : "Resource readings unavailable."}
        </p>
      )}
      {message ? (
        <p role="status">{message} Close and reopen local slots to check again.</p>
      ) : session && current ? (
        <button type="button" className="quiet-action" disabled={pending} onClick={release}>
          Disconnect oldest idle · {session.projectDisplayName} ·{" "}
          {session.title || session.runtimeId}
        </button>
      ) : (
        <p>No idle session is safe to release. Only inactive, resumable sessions qualify.</p>
      )}
    </details>
  );
}

export function Dashboard({
  capacity,
  projects,
  runtimes,
  sessions,
  preferences,
  hostOnline,
  hostname,
  settings,
  systemScheme,
  onSelect,
  onNew,
  onResume,
  onSettings,
  onRetry,
  browserState,
  launchNote,
}: DashboardProps) {
  const scheme = settings.scheme === "system" ? systemScheme : settings.scheme;
  return (
    <div className="quiet-dashboard" data-motion={settings.motion.mode}>
      <header className="quiet-dashboard-header">
        <div className="quiet-dashboard-brand">
          <FieldworkMark />
          <h1>Fieldwork</h1>
        </div>
        <div className="quiet-dashboard-connection">
          <UsageMonitor
            client={client}
            connected={hostOnline}
            settings={settings}
            systemScheme={systemScheme}
            runtimes={runtimes}
          />
          <span className="quiet-host" data-live={hostOnline} role="status">
            <strong>{hostname}</strong>
            <span>{hostOnline ? "Host online" : "Host unavailable"}</span>
          </span>
          <button
            type="button"
            className="session-tool-button"
            aria-label="Settings"
            title="Settings"
            onClick={onSettings}
          >
            <WorkspaceIcon name="settings" />
          </button>
        </div>
      </header>
      <main className="quiet-dashboard-main">
        {!hostOnline && (
          <div className="notice" role="status">
            <span>Could not reach your host. Session status may be out of date.</span>
            <button type="button" className="text-button" onClick={onRetry}>
              Retry
            </button>
          </div>
        )}
        <div className="quiet-dashboard-heading">
          <h2>Your sessions</h2>
          <div className="quiet-dashboard-actions">
            <button type="button" className="primary" disabled={!hostOnline} onClick={onNew}>
              <WorkspaceIcon name="plus" /> New session
            </button>
            <button
              type="button"
              className="quiet-action quiet-resume"
              disabled={!hostOnline}
              onClick={onResume}
            >
              <WorkspaceIcon name="resume" /> Resume session
            </button>
          </div>
        </div>
        {launchNote && (
          <p className="field-help" role="status">
            {launchNote}
          </p>
        )}
        {hostOnline && capacity && (
          <SlotStatus slots={capacity} sessions={sessions} refresh={onRetry} />
        )}
        {capacity && <HostHealth key={hostname} online={hostOnline} />}
        {hostOnline && capacity && <MissionBoard select={onSelect} />}
        <InboxPanel online={hostOnline} select={onSelect} sessions={sessions} />
        <SessionBrowser
          browserState={browserState}
          projects={projects}
          runtimes={runtimes}
          sessions={sessions}
          preferences={preferences}
          hostOnline={hostOnline}
          renderEntry={(entry) => (
            <SessionRow
              entry={entry}
              settings={settings}
              scheme={scheme}
              hostOnline={hostOnline}
              onSelect={onSelect}
            />
          )}
        />
      </main>
    </div>
  );
}
