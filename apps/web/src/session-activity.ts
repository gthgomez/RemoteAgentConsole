import type { SessionSummary } from "@remote-agent-console/client-sdk";
import { useEffect } from "react";

function key(s: SessionSummary) {
  return `rac-read:${JSON.stringify([s.machineId, s.id])}`;
}
function baseline(machine: string) {
  return `rac-activity-initialized:${machine}`;
}
export function isUnread(s: SessionSummary) {
  const event = s.activity?.latest;
  if (!event) return false;
  try {
    const seen = localStorage.getItem(key(s));
    if (seen === null)
      return (
        event.kind === "permission.requested" || localStorage.getItem(baseline(s.machineId)) === "1"
      );
    return Number(seen) < event.sequence;
  } catch {
    return false;
  }
}
export function useObservedActivity(
  session: SessionSummary | undefined | null,
  sequence: number,
  obscured: boolean,
) {
  useEffect(() => {
    if (!session || !sequence || obscured) return;
    const id = key(session);
    function record() {
      if (document.hidden) return;
      try {
        if (Number(localStorage.getItem(id)) < sequence) localStorage.setItem(id, String(sequence));
      } catch {
        // Reading a session works even if the browser refuses local storage.
      }
    }
    record();
    document.addEventListener("visibilitychange", record);
    return () => document.removeEventListener("visibilitychange", record);
  }, [session, sequence, obscured]);
}

export function useSessionActivity(sessions: SessionSummary[], connected: boolean) {
  useEffect(() => {
    if (!connected) return;
    const decisions = sessions.reduce((n, s) => n + (s.activity?.approvals ?? 0), 0);
    if (decisions) void navigator.setAppBadge?.(decisions).catch(() => {});
    else void navigator.clearAppBadge?.().catch(() => {});
    try {
      const machines = new Set(sessions.filter((s) => s.activity).map((s) => s.machineId));
      for (const machine of machines) {
        if (localStorage.getItem(baseline(machine)) === "1") continue;
        for (const s of sessions) {
          if (s.machineId !== machine || !s.activity) continue;
          const event = s.activity.latest;
          const id = key(s);
          if (localStorage.getItem(id) === null)
            localStorage.setItem(
              id,
              String(event?.kind === "permission.requested" ? 0 : (event?.sequence ?? 0)),
            );
        }
        localStorage.setItem(baseline(machine), "1");
      }
    } catch {
      // Unread markers are optional on storage-restricted devices.
    }
  }, [sessions, connected]);
}
