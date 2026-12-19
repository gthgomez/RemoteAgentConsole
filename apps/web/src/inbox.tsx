import type { SessionSummary } from "@remote-agent-console/client-sdk";
import {
  type AlertPreferences,
  type Inbox,
  type Notice,
  noticeActionSchema,
} from "@remote-agent-console/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { client, formatDate, saveText, storageText } from "./workspace";

async function enable(renew = false) {
  if (
    !isSecureContext ||
    !("Notification" in window) ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  )
    throw Error();
  if (
    Notification.permission !== "granted" &&
    (await Notification.requestPermission()) !== "granted"
  )
    throw Error();
  const { publicKey } = await client.notify({ action: "key" });
  if (!publicKey) throw Error();
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) throw Error();
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: publicKey,
    }));
  const request = noticeActionSchema.parse({
    action: renew ? "renew" : "subscribe",
    subscription: subscription.toJSON(),
  });
  await client.notify(request);
  localStorage.setItem("rac-push-optin", "yes");
}
async function disable() {
  await client.notify({ action: "unsubscribe" });
  localStorage.removeItem("rac-push-optin");
  const registration = await navigator.serviceWorker?.getRegistration();
  await (await registration?.pushManager?.getSubscription())?.unsubscribe();
}

export function useDelivery(online: boolean) {
  useEffect(() => {
    if (!online || !("serviceWorker" in navigator)) return;
    const report = (id: string) => client.notify({ action: "displayed", id }).catch(() => {});
    const receive = (event: MessageEvent) => {
      if (event.data?.type === "fieldwork-displayed") void report(event.data.id);
    };
    navigator.serviceWorker.addEventListener("message", receive);
    void (async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration || !("Notification" in window)) return;
      if (Notification.permission === "granted") {
        const ids = (await registration.getNotifications())
          .filter((m) => m.tag.startsWith("fieldwork-") && m.data?.id)
          .map((m) => String(m.data.id))
          .slice(-100);
        if (ids.length) await client.notify({ action: "receipts", ids });
      }
      if (localStorage.getItem("rac-push-optin") !== "yes") return;
      if (Notification.permission !== "granted") await disable();
      else if ((await client.inbox()).enabled) await enable(true);
    })().catch(() => {});
    return () => navigator.serviceWorker.removeEventListener("message", receive);
  }, [online]);
}

const labels = {
  "permission.requested": "Approval",
  "turn.failed": "Turn failed",
  "turn.completed": "Turn finished",
  test: "Test notification",
};
function toggle(values: string[], id: string) {
  return values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
}
export function InboxPanel({
  sessions,
  select,
  online,
}: {
  sessions: SessionSummary[];
  select(id: string): void;
  online: boolean;
}) {
  const [incoming, setIncoming] = useState(
    () => location.hash.match(/^#notice=([\da-f-]{36})$/)?.[1],
  );
  const [open, setOpen] = useState(!!incoming);
  useEffect(() => {
    const change = () => {
      const id = location.hash.match(/^#notice=([\da-f-]{36})$/)?.[1];
      setIncoming(id);
      if (id) setOpen(true);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const [value, setValue] = useState<Inbox>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [last, setLast] = useState(() => storageText("rac-notice-contact"));
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    const result = await client.inbox();
    if (request !== sequence.current) return;
    setValue(result);
    const stamp = formatDate.format(new Date(result.contact));
    setLast(stamp);
    saveText("rac-notice-contact", stamp);
  }, []);
  async function visit(id: string) {
    const before = location.href;
    const { item } = await client.notify({ action: "opened", id });
    if (location.href !== before) return;
    if (!item) throw Error();
    if (incoming) {
      history.replaceState(history.state, "", location.pathname);
      setIncoming(undefined);
    }
    if (!item.sessionId || item.state === "expired" || item.state === "resolved") {
      setError(
        item.sessionId ? "This decision is no longer pending." : "Test notification opened.",
      );
      await refresh();
      return;
    }
    select(item.sessionId);
    if (item.permissionId)
      history.replaceState(
        { ...history.state, reviewPermission: item.permissionId, reviewTurn: item.turnId },
        "",
        location.href,
      );
  }
  const visitRef = useRef(visit);
  visitRef.current = visit;
  useEffect(() => {
    if (!online || !open) return;
    let pending = false;
    async function update() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        if (incoming) await visitRef.current(incoming);
        else await refresh();
      } catch {
        setError("Inbox unavailable. Check pairing and the private connection.");
      } finally {
        pending = false;
      }
    }
    void update();
    const timer = setInterval(update, 15000);
    document.addEventListener("visibilitychange", update);
    return () => {
      sequence.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [open, online, incoming, refresh]);
  async function run(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    sequence.current++;
    try {
      await fn();
      await refresh();
    } catch {
      setError(
        "Update unavailable. Check notification permission, browser support and pairing. Your inbox works without push.",
      );
    } finally {
      setBusy(false);
    }
  }
  const prefs = value?.preferences;
  const update = (changes: Partial<AlertPreferences>) =>
    prefs &&
    run(() =>
      client.notify({
        action: "preferences",
        expected: prefs,
        preferences: { ...prefs, ...changes },
      }),
    );
  const groups = new Map<string, Notice[]>();
  for (const item of value?.items ?? []) {
    const id = item.sessionId ?? "";
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }
  return (
    <details
      className="mission-panel"
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>Inbox and notifications</summary>
      <p>Last inbox contact · {last || "Unknown"}. A stopped host cannot send alerts.</p>
      {error && <p role="status">{error}</p>}
      {incoming && (
        <button
          type="button"
          onClick={() => {
            history.replaceState(history.state, "", location.pathname);
            setIncoming(undefined);
          }}
        >
          Stay in inbox
        </button>
      )}
      <fieldset disabled={!online || busy}>
        <button type="button" onClick={() => run(refresh)}>
          Refresh inbox
        </button>
        {value && prefs && (
          <>
            <p>
              Opt in to route generic alerts through your browser’s push service. Open Fieldwork on
              your private connection to review details. Acceptance does not prove phone delivery.
            </p>
            <button type="button" onClick={() => run(value.enabled ? disable : enable)}>
              {value.enabled ? "Turn off push" : "Enable push on this device"}
            </button>
            {value.enabled && (
              <button type="button" onClick={() => run(() => client.notify({ action: "test" }))}>
                Send test notification
              </button>
            )}
            <label>
              <input
                type="checkbox"
                checked={prefs.finished}
                onChange={(e) => update({ finished: e.target.checked })}
              />
              Include finished turns
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!prefs.quiet}
                onChange={(e) =>
                  update({
                    quiet: e.target.checked
                      ? {
                          from: 22,
                          until: 7,
                          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                        }
                      : null,
                  })
                }
              />
              Quiet hours · 10 pm to 7 am {prefs.quiet?.zone}
            </label>
            {groups.size === 0 && <p>No recent alerts.</p>}
            {[...groups].map(([id, items]) => {
              const session = sessions.find((s) => s.id === id);
              return (
                <article key={id}>
                  <strong>
                    {session
                      ? `${session.projectDisplayName ?? session.projectId} · ${session.title ?? session.runtimeId} · ${session.runtimeId}`
                      : "Fieldwork"}
                  </strong>
                  {session && (
                    <div>
                      <button
                        type="button"
                        onClick={() =>
                          update({ mutedProjects: toggle(prefs.mutedProjects, session.projectId) })
                        }
                      >
                        {prefs.mutedProjects.includes(session.projectId)
                          ? "Unmute project"
                          : "Mute project"}
                      </button>
                      <button
                        type="button"
                        onClick={() => update({ mutedSessions: toggle(prefs.mutedSessions, id) })}
                      >
                        {prefs.mutedSessions.includes(id) ? "Unmute session" : "Mute session"}
                      </button>
                    </div>
                  )}
                  {items.map((item) => (
                    <div key={item.id}>
                      <button type="button" onClick={() => run(() => visit(item.id))}>
                        {!item.opened ? "Unread · " : ""}
                        {labels[item.kind]} ·{" "}
                        {item.state === "event" ? formatDate.format(new Date(item.at)) : item.state}
                      </button>
                      <p>
                        {item.delivery}
                        {item.displayed ? " · browser displayed" : ""}
                        {item.opened ? " · opened" : ""}
                      </p>
                    </div>
                  ))}
                </article>
              );
            })}
          </>
        )}
      </fieldset>
    </details>
  );
}
