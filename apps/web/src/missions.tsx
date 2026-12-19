import type { SessionSummary } from "@remote-agent-console/client-sdk";
import { HostApiError } from "@remote-agent-console/client-sdk";
import {
  defaultCodexExecution,
  type Mission,
  type MissionAction,
  type MissionInput,
} from "@remote-agent-console/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { client, saveText, storageText } from "./workspace";
import "./missions.css";
import { Handoff, invalidFiles, packet, type Transfer, unsafeText } from "./handoff";

function useMissions(open: boolean) {
  const [rows, setRows] = useState<Mission[]>([]);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each action requests a fresh snapshot and invalidates older replies.
  useEffect(() => {
    if (!open) return;
    let live = true;
    let pending = false;
    async function read() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const value = await client.missions();
        if (live) {
          setRows(value);
          setError("");
        }
      } catch {
        if (live) setError("Mission list unavailable. Check the connection and host version.");
      } finally {
        pending = false;
      }
    }
    void read();
    const timer = setInterval(read, 10000);
    document.addEventListener("visibilitychange", read);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [open, revision]);
  return { rows, error, reload: () => refresh((n) => n + 1) };
}
function localValue(value: string) {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function instant(local: string) {
  if (!local) return new Date().toISOString();
  const date = new Date(local).toISOString();
  if (localValue(date) !== local) throw new Error("Invalid local time");
  return date;
}

export function QueueForm({
  projectId,
  runtimeId,
  objective,
  sessions,
  disabled,
  onQueued,
  onLock,
  onExpand,
  onTemplate,
}: {
  projectId: string;
  runtimeId: string;
  objective: string;
  sessions: SessionSummary[];
  disabled: boolean;
  onQueued(): void;
  onLock(lock: boolean): void;
  onExpand(open: boolean): void;
  onTemplate(text: string): void;
}) {
  const [open, setOpen] = useState(false);
  const { rows, error } = useMissions(open);
  const [scheduled, setScheduled] = useState("");
  const [runLate, setRunLate] = useState(false);
  const [pin, setPin] = useState("");
  const [after, setAfter] = useState("");
  const [target, setTarget] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [transfer, setTransfer] = useState<Transfer>({ source: "", notes: {}, reviewed: "" });
  useLayoutEffect(() => {
    onExpand(open || !!transfer.source);
  }, [onExpand, open, transfer.source]);
  const sources = sessions.filter(
    (s) => s.projectId === projectId && !s.cloud && s.runtimeId !== runtimeId,
  );
  const source = sources.find((s) => s.id === transfer.source);
  const text = source ? packet(source, objective, transfer) : objective;
  const reviewKey = JSON.stringify([
    projectId,
    runtimeId,
    transfer.source,
    target,
    text,
    pin,
    readOnly,
    after,
    scheduled,
    runLate,
  ]);
  const invalidTransfer =
    !!transfer.source &&
    (!source ||
      !!target ||
      unsafeText(text) ||
      invalidFiles(transfer) ||
      transfer.reviewed !== reviewKey ||
      text.length > 16000);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [uncertain, setUncertain] = useState(() => storageText("rac-mission-attempt"));
  const templateKey = JSON.stringify(["rac-templates", projectId]);
  const [templates, setTemplates] = useState<string[]>(() => {
    try {
      const parsed: unknown = JSON.parse(storageText(templateKey) || "[]");
      return Array.isArray(parsed)
        ? parsed
            .filter((item): item is string => typeof item === "string" && !!item.trim())
            .slice(0, 10)
        : [];
    } catch {
      return [];
    }
  });
  const legacy = storageText("rac-mission-template");
  function storeTemplates(next: string[]) {
    const value = JSON.stringify(next);
    saveText(templateKey, value);
    if (storageText(templateKey) !== value) {
      setNotice("Could not save templates in this tab.");
      return;
    }
    setTemplates(next);
  }
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onExpand(false);
      onLock(false);
    };
  }, [onExpand, onLock]);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const choices = sessions.filter(
    (s) =>
      !s.cloud &&
      s.runtimeId === runtimeId &&
      s.projectId === projectId &&
      ["idle", "running", "waiting_permission"].includes(s.status),
  );
  async function queue() {
    if (invalidTransfer) return;
    if (busy || uncertain || storageText("rac-mission-attempt") || disabled || !objective.trim())
      return;
    let attempt: string;
    try {
      attempt = crypto.randomUUID();
    } catch {
      setNotice(
        "Cannot create a request ID. Use the secure Fieldwork address in a supported browser.",
      );
      return;
    }
    setBusy(true);
    onLock(true);
    let sending = false;
    function clear() {
      if (storageText("rac-mission-attempt") === attempt) saveText("rac-mission-attempt", "");
    }
    try {
      const followUp = target ? await client.getSessionControls(target) : null;
      if (!mounted.current || storageText("rac-mission-attempt")) return;
      if (target && (!followUp?.configurationRevision || !choices.some((s) => s.id === target)))
        throw new Error();
      const request: MissionInput = {
        id: attempt,
        projectId,
        runtimeId,
        objective: text,
        timezone: zone,
        dueAt: instant(scheduled),
        missed: scheduled && !runLate ? "pause" : "run",
        ...(after && { dependsOn: after }),
        ...(pin.trim() && { pin: pin.trim() }),
        ...(target && followUp?.configurationRevision
          ? {
              followUp: {
                sessionId: target,
                configurationRevision: followUp.configurationRevision,
                attachmentIds: [],
              },
            }
          : {}),
        ...(runtimeId === "codex"
          ? {
              codexExecution: readOnly
                ? { ...defaultCodexExecution, sandbox: "read-only", approvalPolicy: "never" }
                : defaultCodexExecution,
            }
          : {}),
      };
      if (target && request.codexExecution) {
        const actual = followUp?.codexExecution;
        if (
          actual?.sandbox !== request.codexExecution.sandbox ||
          actual.approvalPolicy !== request.codexExecution.approvalPolicy ||
          actual.approvalReviewer !== request.codexExecution.approvalReviewer
        ) {
          setNotice(
            "Open the session and review permissions. Choose matching settings to queue a follow-up.",
          );
          return;
        }
      }
      sending = true;
      saveText("rac-mission-attempt", request.id);
      if (storageText("rac-mission-attempt") !== request.id) {
        setNotice("Cannot preserve the queue receipt in this tab. Check browser storage.");
        return;
      }
      setUncertain(request.id);
      await client.enqueue(request);
      if (!mounted.current) return;
      clear();
      onQueued();
    } catch (reason) {
      if (
        reason instanceof HostApiError &&
        reason.status >= 400 &&
        reason.status < 500 &&
        reason.status !== 409
      ) {
        clear();
        setUncertain("");
        setNotice("Mission refused. Check the project, harness and request.");
        return;
      }
      setNotice(
        sending
          ? "Queue receipt uncertain. Check Missions before sending any other request."
          : "Check the time, session and settings.",
      );
    } finally {
      setBusy(false);
      if (mounted.current) onLock(false);
    }
  }
  return (
    <details
      className="mission-panel"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary>Queue or schedule</summary>
      {error && <p role="alert">{error}</p>}
      {uncertain && !busy && (
        <div role="alert">
          {rows.some((row) => row.input.id === uncertain)
            ? "Mission receipt found. Check Missions."
            : "Previous queue receipt uncertain. Check Missions and session history before sending again."}
          <button
            type="button"
            onClick={() => {
              setUncertain("");
              if (storageText("rac-mission-attempt") === uncertain)
                saveText("rac-mission-attempt", "");
              setNotice("");
              onLock(false);
            }}
          >
            I checked the previous request
          </button>
        </div>
      )}
      <fieldset disabled={busy || disabled || !!uncertain}>
        <label>
          Destination
          <select
            value={target}
            disabled={!!transfer.source}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">New local session</option>
            {choices.map((s) => (
              <option key={s.id} value={s.id}>
                Follow up · {s.title ?? s.id}
              </option>
            ))}
          </select>
        </label>
        {runtimeId === "codex" && (
          <label>
            {target ? "Required current Codex permissions" : "Codex permissions"}
            <select
              value={readOnly ? "read" : "write"}
              onChange={(e) => setReadOnly(e.target.value === "read")}
            >
              <option value="read">Read only</option>
              <option value="write">Workspace write · ask on request</option>
            </select>
          </label>
        )}
        <label>
          Model ID (optional)
          <input
            placeholder="Follow harness"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        </label>
        <label>
          Start after · {zone}
          <input
            type="datetime-local"
            value={scheduled}
            onChange={(e) => setScheduled(e.target.value)}
          />
        </label>
        {scheduled && (
          <label>
            <input
              type="checkbox"
              checked={runLate}
              onChange={(e) => setRunLate(e.target.checked)}
            />
            Run if the host misses the scheduled time
          </label>
        )}
        {rows.length > 0 && (
          <label>
            Dependency
            <select value={after} onChange={(e) => setAfter(e.target.value)}>
              <option value="">Independent</option>
              {rows
                .filter((r) => !["cancelled", "failed"].includes(r.status))
                .map((r) => (
                  <option value={r.input.id} key={r.input.id}>
                    After verification · {r.input.objective.slice(0, 60)}
                  </option>
                ))}
            </select>
          </label>
        )}
        {!target && (
          <Handoff
            sources={sources}
            value={transfer}
            change={setTransfer}
            text={text}
            destination={runtimeId}
            reviewKey={reviewKey}
          />
        )}
        {transfer.source && text.length > 16000 && (
          <p role="alert">Shorten the handoff to 16,000 characters.</p>
        )}
        <p>
          {target ? "Uses this session’s current settings." : "Uses local harness settings."} Starts
          automatically when eligible, even with the phone closed. Provider usage may apply.
        </p>
        <button
          type="button"
          disabled={!objective.trim() || !!error || invalidTransfer}
          onClick={queue}
        >
          Add to mission queue
        </button>
        <button
          type="button"
          disabled={!objective.trim() || templates.includes(objective) || templates.length >= 10}
          onClick={() => {
            storeTemplates([...templates, objective]);
          }}
        >
          Save as tab template
        </button>
        {templates.length > 0 && (
          <details>
            <summary>Project templates in this tab ({templates.length}/10)</summary>
            {templates.map((text, index) => (
              <article key={text}>
                <p>{text.slice(0, 120)}</p>
                <button type="button" disabled={!!objective} onClick={() => onTemplate(text)}>
                  Use template {index + 1}
                </button>
                <button
                  type="button"
                  onClick={() => storeTemplates(templates.filter((t) => t !== text))}
                >
                  Remove template {index + 1}
                </button>
              </article>
            ))}
          </details>
        )}
        {legacy && (
          <button type="button" disabled={!!objective} onClick={() => onTemplate(legacy)}>
            Use saved template from earlier version
          </button>
        )}
      </fieldset>
      {notice && <p role="alert">{notice}</p>}
    </details>
  );
}
function MissionRow({
  row,
  position,
  reload,
  select,
}: {
  row: Mission;
  position: number;
  reload(): void;
  select(id: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [editRevision, setEditRevision] = useState(row.revision);
  const [checkpointRevision, setCheckpointRevision] = useState(row.revision);
  const [objective, setObjective] = useState(row.input.objective);
  const [scheduled, setScheduled] = useState(localValue(row.input.dueAt));
  const [checkpoint, setCheckpoint] = useState(row.checkpoint ?? "");
  const canEdit = ["queued", "paused", "blocked"].includes(row.status);
  async function change(action: MissionAction["action"]) {
    if (busy) return;
    setBusy(true);
    try {
      await client.changeMission(row.input.id, {
        revision:
          action === "edit"
            ? editRevision
            : action === "checkpoint"
              ? checkpointRevision
              : row.revision,
        action,
        ...(action === "edit" && { objective, dueAt: instant(scheduled) }),
        ...(action === "checkpoint" && { checkpoint }),
      });
      setEditing(false);
      setError("");
    } catch {
      setError("Update unconfirmed. Check the time and refreshed state.");
    } finally {
      setBusy(false);
      reload();
    }
  }
  return (
    <article>
      <strong>
        {position > 0 ? `#${position} · ` : ""}
        {row.status} · {row.input.runtimeId} · {row.input.projectId}
      </strong>
      <p>{row.input.objective}</p>
      <p>
        {new Date(row.input.dueAt).toLocaleString(undefined, { timeZone: row.input.timezone })} ·{" "}
        {row.input.timezone} · {row.input.pin || "Follow harness"}
      </p>
      <p>{row.reason}</p>
      {row.checkpoint && <p>Checkpoint · {row.checkpoint}</p>}
      <fieldset disabled={busy}>
        {row.sessionId && (
          <button type="button" onClick={() => select(row.sessionId as string)}>
            Open session
          </button>
        )}
        {row.status === "review" && (
          <button type="button" onClick={() => change("verify")}>
            I verified the objective
          </button>
        )}
        {row.status === "starting" && (
          <button type="button" onClick={() => change("cancel")}>
            Cancel before dispatch
          </button>
        )}
        {canEdit && (
          <>
            {row.status === "queued" ? (
              <button type="button" onClick={() => change("pause")}>
                Pause
              </button>
            ) : (
              <button type="button" onClick={() => change("resume")}>
                Resume queue
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setEditRevision(row.revision);
                setObjective(row.input.objective);
                setScheduled(localValue(row.input.dueAt));
                setEditing(!editing);
              }}
            >
              Edit
            </button>
            <button type="button" onClick={() => change("cancel")}>
              Cancel queued mission
            </button>
            {editing && (
              <>
                <label>
                  Objective
                  <textarea value={objective} onChange={(e) => setObjective(e.target.value)} />
                </label>
                <label>
                  Start after · device time
                  <input
                    type="datetime-local"
                    value={scheduled}
                    onChange={(e) => setScheduled(e.target.value)}
                  />
                </label>
                <button type="button" onClick={() => change("edit")}>
                  Save paused
                </button>
              </>
            )}
          </>
        )}
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) {
              setCheckpointRevision(row.revision);
              setCheckpoint(row.checkpoint ?? "");
            }
          }}
        >
          <summary>Record checkpoint</summary>
          <label>
            Progress
            <textarea
              maxLength={2000}
              value={checkpoint}
              onChange={(e) => setCheckpoint(e.target.value)}
            />
          </label>
          <button type="button" onClick={() => change("checkpoint")}>
            Save checkpoint
          </button>
        </details>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
export function MissionBoard({ select }: { select(id: string): void }) {
  const [open, setOpen] = useState(false);
  const { rows, error, reload } = useMissions(open);
  const queued = rows.filter((r) => r.status === "queued");
  return (
    <details
      className="mission-panel"
      onToggle={(e) => {
        if (e.target === e.currentTarget) setOpen(e.currentTarget.open);
      }}
    >
      <summary>Missions and queue</summary>
      {error && <p role="alert">{error}</p>}
      {!error && rows.length === 0 && <p>Choose Queue or schedule in New session to add work.</p>}
      {rows.map((row) => (
        <MissionRow
          key={row.input.id}
          row={row}
          position={queued.indexOf(row) + 1}
          reload={reload}
          select={select}
        />
      ))}
    </details>
  );
}
