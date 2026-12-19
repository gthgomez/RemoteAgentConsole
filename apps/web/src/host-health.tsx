import { useEffect, useRef, useState } from "react";
import { client } from "./workspace";

type Snapshot = Awaited<ReturnType<typeof client.getHostSnapshot>>;
const gib = (mib: number | null) => (mib === null ? "unknown" : `${(mib / 1024).toFixed(1)} GiB`);

function features({ runtime }: Snapshot["adapters"][number]) {
  if (!runtime.installed) return [];
  const c = runtime.capabilities;
  return Object.entries({
    create: c.sessions.create,
    resume: c.sessions.resume,
    list: c.sessions.list,
    cancel: c.interaction.cancel,
    permissions: c.interaction.permissions,
    questions: c.interaction.questions,
    models: c.models.selectable,
    effort: c.models.effort,
    modes: c.modes,
    plans: c.plans,
    commands: c.commands,
    images: c.images,
    files: c.files,
  })
    .filter(([, supported]) => supported)
    .map(([name]) => name);
}
function compare(next: Snapshot, previous: Snapshot | undefined) {
  if (!previous) return [];
  const changes: string[] = [];
  for (const entry of next.adapters) {
    const r = entry.runtime;
    const old = previous.adapters.find((a) => a.runtime.id === r.id);
    if (!old) {
      changes.push(
        `${r.displayName} added to registry · ${r.installed ? "available" : "unavailable"}`,
      );
      continue;
    }
    if (r.installed !== old.runtime.installed) {
      changes.push(r.displayName + (r.installed ? " became available" : " became unavailable"));
      continue;
    }
    if (r.version !== old.runtime.version)
      changes.push(
        `${r.displayName} version ${old.runtime.version ?? "unknown"} → ${r.version ?? "unknown"}`,
      );
    const before = features(old),
      after = features(entry);
    for (const option of after)
      if (!before.includes(option)) changes.push(`${r.displayName} added ${option}`);
    for (const option of before)
      if (!after.includes(option)) changes.push(`${r.displayName} dropped ${option}`);
  }
  for (const { runtime } of previous.adapters)
    if (!next.adapters.some((a) => a.runtime.id === runtime.id))
      changes.push(`${runtime.displayName} removed from registry`);
  return changes;
}

export function HostHealth({ online }: { online: boolean }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [updates, setUpdates] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!online) {
      active.current?.abort();
      setLoading(false);
      setFailed(true);
    }
  }, [online]);
  async function read() {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setLoading(true);
    try {
      const current = await client.getHostSnapshot(request.signal);
      if (request.signal.aborted) return;
      setUpdates(compare(current, snapshot));
      setSnapshot(current);
      setFailed(false);
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }
  return (
    <details
      className="host-health slot-status"
      onToggle={(event) => {
        if (online && event.target === event.currentTarget && event.currentTarget.open) void read();
      }}
    >
      <summary>Host and harness health</summary>
      <button
        className="quiet-action"
        type="button"
        onClick={() => void read()}
        disabled={loading || !online}
      >
        {loading ? "Checking host…" : "Refresh workload"}
      </button>
      {failed && (
        <p role="status">
          Host readings unavailable. Previous readings may be stale. Check the connection and host
          version.
        </p>
      )}
      {snapshot && (
        <>
          <p>
            Measured {new Date(snapshot.observedAt).toLocaleString()} · CPU{" "}
            {snapshot.cpuPercent === null ? "unknown" : `${snapshot.cpuPercent}%`} · RAM free{" "}
            {gib(snapshot.freeMiB)} of {gib(snapshot.totalMiB)} · Storage free{" "}
            {gib(snapshot.diskFreeMiB)} · GPU unknown
          </p>
          {updates.length > 0 && <p role="status">{updates.join(" · ")}</p>}
          <p>
            Installed versions and sign-in checks come from host startup on{" "}
            {new Date(snapshot.hostStartedAt).toLocaleString()}. Account identity unknown. Session
            options can differ from adapter features.
          </p>
          {snapshot.adapters.map((entry) => {
            const r = entry.runtime;
            return (
              <details key={r.id}>
                <summary>
                  {r.displayName} · {r.installed ? (r.version ?? "version unknown") : "unavailable"}{" "}
                  · {entry.connected} connected
                </summary>
                {!r.installed ? (
                  <p>Installation or version check failed. Check executable access on the host.</p>
                ) : (
                  <>
                    <p>
                      Sign-in {r.authentication ?? "unknown"}.{" "}
                      {r.authentication === "required"
                        ? "Sign in on the host before starting work."
                        : r.authentication !== "authenticated"
                          ? "Check access in the harness on the host."
                          : ""}
                    </p>
                    <p>Adapter features · {features(entry).join(", ") || "none reported"}</p>
                    <p>
                      {r.id === "codex"
                        ? "Native model list"
                        : "ACP session options and CLI comparison"}
                      . Open model settings in a connected session to check current choices.
                    </p>
                  </>
                )}
              </details>
            );
          })}
        </>
      )}
    </details>
  );
}
