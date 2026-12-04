import type {
  EventEnvelope,
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { HostApiError, makeRequestId } from "@remote-agent-console/client-sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { type AppearanceSettings, presentation, runtimeName } from "./appearance";
import { type Activity, ActivityItem } from "./conversation";
import { SessionTools } from "./session-tools";
import {
  client,
  errorMessage,
  legacyPrompt,
  projectName,
  RuntimeMark,
  saveText,
  statusText,
  storageText,
  useModalFocus,
} from "./workspace";

type Permission = Extract<EventEnvelope, { eventType: "permission.requested" }>["payload"];
type Conversation = {
  session?: SessionSummary;
  activity: Activity[];
  permissions: Permission[];
  announcement: string;
};
const unavailableStates = new Set(["disconnected", "closed", "creating"]);

function emptyConversation(session?: SessionSummary): Conversation {
  return { ...(session ? { session } : {}), activity: [], permissions: [], announcement: "" };
}

function changeStatus(
  state: Conversation,
  status: SessionSummary["status"],
  turnId = state.session?.activeTurnId ?? null,
) {
  return state.session
    ? { ...state, session: { ...state.session, status, activeTurnId: turnId } }
    : state;
}

function updateItem(items: Activity[], updated: Activity, appendText = false) {
  if (!items.some((item) => item.id === updated.id)) return [...items, updated];
  return items.map((item) => {
    if (item.id !== updated.id) return item;
    return appendText ? { ...updated, text: item.text + updated.text } : updated;
  });
}

function applyEvent(state: Conversation, event: EventEnvelope): Conversation {
  switch (event.eventType) {
    case "message.user":
      return {
        ...state,
        activity: updateItem(
          state.activity,
          {
            id: `prompt-${event.payload.turnId}`,
            kind: "prompt",
            text: event.payload.text,
          },
          true,
        ),
      };
    case "message.delta":
      return {
        ...state,
        activity: updateItem(
          state.activity,
          { id: `message-${event.payload.turnId}`, kind: "message", text: event.payload.text },
          true,
        ),
      };
    case "tool.updated":
      return {
        ...state,
        activity: updateItem(state.activity, {
          id: `tool-${event.payload.turnId}-${event.payload.toolCallId}`,
          kind: "tool",
          text: event.payload.title,
          status: event.payload.status,
        }),
      };
    case "permission.requested":
      if (state.permissions.some((item) => item.permissionId === event.payload.permissionId))
        return state;
      return {
        ...(state.session?.status === "stopping"
          ? state
          : changeStatus(state, "waiting_permission")),
        permissions: [...state.permissions, event.payload],
      };
    case "permission.expired":
    case "permission.resolved": {
      const pending = state.permissions.filter(
        (item) => item.permissionId !== event.payload.permissionId,
      );
      const next =
        pending.length || state.session?.status !== "waiting_permission"
          ? state
          : changeStatus(state, "running");
      return { ...next, permissions: pending };
    }
    case "turn.started":
      return {
        ...changeStatus(state, "running", event.payload.turnId),
        announcement: "Agent started working",
      };
    case "turn.completed":
      return {
        ...changeStatus(state, "idle", null),
        permissions: state.permissions.filter((item) => item.turnId !== event.payload.turnId),
        activity: [
          ...state.activity,
          { id: event.eventId, kind: "complete", text: "Turn completed" },
        ],
        announcement: "The agent completed the turn.",
      };
    case "turn.failed":
    case "session.error": {
      const text = event.payload.message;
      return {
        ...changeStatus(state, "failed", null),
        permissions: [],
        activity:
          state.activity.at(-1)?.kind === "error" && state.activity.at(-1)?.text === text
            ? state.activity
            : [...state.activity, { id: event.eventId, kind: "error", text }],
        announcement: "The agent reported an error. Review the latest activity.",
      };
    }
    case "session.status_changed": {
      const next = changeStatus(state, event.payload.status);
      return unavailableStates.has(event.payload.status) ? { ...next, permissions: [] } : next;
    }
    default:
      return state;
  }
}

export function SessionWorkspace({
  id,
  initial,
  projects,
  runtimes,
  settings,
  systemScheme,
  onBack,
}: {
  id: string;
  initial?: SessionSummary | undefined;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  settings: AppearanceSettings;
  systemScheme: "light" | "dark";
  onBack(): void;
}) {
  const draftKey = `rac-draft:${id}`;
  const lastPromptKey = `rac-last-prompt:${id}`;
  const [{ session, activity, permissions, announcement }, setConversation] = useState(() =>
    emptyConversation(initial),
  );
  const [hiddenPermissionId, setHiddenPermissionId] = useState("");
  const [prompt, setPrompt] = useState(() => storageText(draftKey));
  const [sentPrompt, setSentPrompt] = useState(
    () => storageText(lastPromptKey) || legacyPrompt(id),
  );
  const [connected, setConnected] = useState(false);
  const [reachable, setReachable] = useState(Boolean(initial));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [followStream, setFollowStream] = useState(true);
  const transcript = useRef<HTMLElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const permission = permissions[0];
  const showApproval = Boolean(
    permission && permission.permissionId !== hiddenPermissionId && session?.status !== "stopping",
  );
  useModalFocus(showApproval, dialog);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry replaces the session snapshot and event subscription.
  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let lastSequence = 0;
    setConnected(false);
    setHiddenPermissionId("");
    void client
      .getSession(id)
      .then((value) => {
        if (!active) return;
        setConversation(emptyConversation(value));
        setReachable(true);
        unsubscribe = client.subscribe(id, {
          onEvent(event) {
            if (!active || event.sequence <= lastSequence) return;
            lastSequence = event.sequence;
            setConversation((current) => applyEvent(current, event));
          },
          onOpen: () => active && setConnected(true),
          onReconnect: () => active && setConnected(false),
        });
      })
      .catch((reason) => {
        if (!active) return;
        setReachable(false);
        setError(errorMessage(reason, "Could not load session"));
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [id, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: New transcript content changes the scroll extent.
  useLayoutEffect(() => {
    if (followStream && transcript.current)
      transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [activity, sentPrompt, followStream]);

  useEffect(() => {
    const node = transcript.current;
    if (!node || !followStream) return;
    const observer = new ResizeObserver(() => {
      node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    if (transcriptContent.current) observer.observe(transcriptContent.current);
    return () => observer.disconnect();
  }, [followStream]);

  const runtime = runtimes.find((item) => item.id === session?.runtimeId);
  const theme = presentation(settings, systemScheme, runtime, session?.runtimeId);
  const agent = session ? runtimeName(session.runtimeId, runtime) : "Agent";
  const name = session
    ? projectName(session.projectId, projects, initial?.projectDisplayName)
    : "Loading session";
  const stopped = Boolean(session && unavailableStates.has(session.status));
  const activeTurn = session?.activeTurnId;
  const canCancel = Boolean(activeTurn && (runtime?.capabilities?.interaction.cancel ?? true));
  const canSend = Boolean(session && reachable && !activeTurn && !stopped);
  const showLegacyPrompt = sentPrompt && !activity.some((item) => item.kind === "prompt");

  async function send() {
    const text = prompt.trim();
    if (!text || !canSend || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.sendPrompt(id, { requestId: makeRequestId(), text });
      setSentPrompt(text);
      saveText(lastPromptKey, text);
      if (storageText(draftKey).trim() === text) saveText(draftKey, "");
      setPrompt((value) => (value.trim() === text ? "" : value));
    } catch (reason) {
      setError(
        reason instanceof HostApiError && reason.status > 0 && reason.status < 500
          ? reason.message
          : "Prompt delivery is unconfirmed. Check the conversation before sending again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function respond(optionId: string) {
    if (!permission || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.respondToPermission(permission.permissionId, makeRequestId(), optionId);
      setConversation((current) => ({
        ...current,
        permissions: current.permissions.filter(
          (item) => item.permissionId !== permission.permissionId,
        ),
      }));
    } catch (reason) {
      setError(errorMessage(reason, "Could not respond to the approval request"));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!session || activeTurn || stopped || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.disconnectSession(id);
      setConversation((state) => changeStatus(state, "disconnected", null));
    } catch (reason) {
      setError(errorMessage(reason, "Could not disconnect this session"));
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    if (!activeTurn || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.cancelTurn(id, makeRequestId(), activeTurn);
    } catch (reason) {
      setError(errorMessage(reason, "Could not stop this turn"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="workspace" style={theme.style} data-scheme={theme.scheme}>
      <div className="shell session-page">
        <header className="session-topbar">
          <button
            type="button"
            className="icon-button"
            aria-label="Back to sessions"
            onClick={onBack}
          >
            ←
          </button>
          {session && <RuntimeMark id={session.runtimeId} />}
          <div className="session-context">
            <span className="runtime-name">{agent}</span>
            <h1>{name}</h1>
          </div>
          <div className="session-execution">
            <span className="connection" data-live={connected}>
              <i />
              {connected ? "Live" : "Reconnecting"}
            </span>
            {session && (
              <span data-status={connected ? session.status : undefined}>
                {connected || !activeTurn ? statusText(session.status) : "Status unknown"}
              </span>
            )}
          </div>
        </header>
        {(session?.title || session?.nativeOrigin === "resumed") && (
          <p className="session-origin">
            {session.nativeOrigin === "resumed" ? "Resumed CLI session" : "Task"}
            {session.title && " · "}
            {session.title}
          </p>
        )}
        {!connected && (
          <div className="notice reconnect-banner" role="status">
            <span>Reconnecting to session…</span>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setError("");
                setRefresh((value) => value + 1);
              }}
            >
              Retry
            </button>
          </div>
        )}
        {stopped && (
          <div className="notice">
            <span>
              {session?.status === "disconnected"
                ? "This session is disconnected. Its saved messages are available below."
                : "This session is not ready for prompts."}
            </span>
          </div>
        )}
        {error && !showApproval && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {permissions.length > 0 && !showApproval && session?.status !== "stopping" && (
          <div className="notice">
            <span>
              {permissions.length} {permissions.length === 1 ? "approval" : "approvals"} waiting
            </span>
            <button type="button" className="text-button" onClick={() => setHiddenPermissionId("")}>
              Review
            </button>
          </div>
        )}
        <section
          className="activity"
          aria-label="Session activity"
          ref={transcript}
          onScroll={(event) => {
            const node = event.currentTarget;
            setFollowStream(node.scrollHeight - node.scrollTop - node.clientHeight < 80);
          }}
        >
          <div className="activity-flow" ref={transcriptContent}>
            {showLegacyPrompt && (
              <ActivityItem
                item={{ id: "past-prompt", kind: "prompt", text: sentPrompt }}
                runtimeName={agent}
                streaming={false}
              />
            )}
            {!activity.length && !showLegacyPrompt && (
              <p className="activity-empty">
                {activeTurn
                  ? "Waiting for agent output…"
                  : "Conversation activity will appear here."}
              </p>
            )}
            {activity.map((item) => (
              <ActivityItem
                key={item.id}
                item={item}
                runtimeName={agent}
                streaming={Boolean(activeTurn && item.id === `message-${activeTurn}`)}
              />
            ))}
          </div>
        </section>
        {!followStream && (
          <button type="button" className="latest-button" onClick={() => setFollowStream(true)}>
            Jump to latest ↓
          </button>
        )}
        <div className="sr-only" role="status">
          {announcement}
        </div>
        {permission && showApproval && (
          <div className="dialog-backdrop permission-backdrop">
            <section
              ref={dialog}
              className="permission-sheet"
              role="dialog"
              aria-modal="true"
              aria-labelledby="permission-title"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy) setHiddenPermissionId(permission.permissionId);
              }}
            >
              <p className="approval-label">{agent} · Approval needed</p>
              <h2 id="permission-title">{permission.title}</h2>
              {error && (
                <p className="error-banner" role="alert">
                  {error}
                </p>
              )}
              <div className="permission-options">
                {permission.options.map((option) => (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    key={option.optionId}
                    onClick={() => void respond(option.optionId)}
                  >
                    {option.name}
                  </button>
                ))}
              </div>
              <div className="permission-footer">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => setHiddenPermissionId(permission.permissionId)}
                >
                  Review later
                </button>
                {canCancel && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => void stop()}
                  >
                    Cancel this turn
                  </button>
                )}
              </div>
            </section>
          </div>
        )}
        {session?.nativeSessionId && !stopped && !showApproval && (
          <SessionTools
            key={session.id}
            sessionId={id}
            disabled={busy || Boolean(activeTurn) || !connected}
            draft={prompt}
            onDisconnect={disconnect}
            onCommand={(command) => {
              setPrompt(command);
              saveText(draftKey, command);
              requestAnimationFrame(() => composer.current?.focus());
            }}
          />
        )}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label className="sr-only" htmlFor="prompt">
            Message the agent
          </label>
          <textarea
            id="prompt"
            ref={composer}
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value);
              saveText(draftKey, event.target.value);
            }}
            placeholder={
              stopped
                ? "Session unavailable"
                : activeTurn
                  ? "Draft your next message…"
                  : `Message ${agent}…`
            }
            rows={2}
            disabled={!session || stopped}
          />
          {runtime?.capabilities?.interaction.cancel !== false && (
            <button
              type="button"
              className="stop-button"
              disabled={!canCancel || busy}
              onClick={() => void stop()}
            >
              Stop
            </button>
          )}
          <button
            className="send-button"
            type="submit"
            aria-label="Send prompt"
            disabled={!prompt.trim() || !canSend || busy}
          >
            ↑
          </button>
        </form>
      </div>
    </main>
  );
}
