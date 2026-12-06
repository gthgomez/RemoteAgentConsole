import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { HostApiError, makeRequestId } from "@remote-agent-console/client-sdk";
import {
  type CloudSettings,
  cloudIsWorking,
  cloudPromptLimit,
} from "@remote-agent-console/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, type ActivityPhase } from "./activity-motion";
import { type AppearanceSettings, presentation, runtimeName } from "./appearance";
import { CloudExecutionStatus, CloudSessionDetails, CloudSettingsButton } from "./cloud-ui";
import { ActivityItem } from "./conversation";
import { type ObservedExecutionMode, SessionTools } from "./session-tools";
import {
  applyEvent,
  changeStatus,
  emptyConversation,
  settlePermission,
  unavailableStates,
} from "./transcript";
import {
  client,
  createSessionWithReceipt,
  errorMessage,
  InterruptedWorktreeRequest,
  legacyPrompt,
  projectName,
  RuntimeMark,
  saveText,
  statusText,
  storageText,
  useModalFocus,
  WorktreeRecovery,
} from "./workspace";

type PendingPrompt = { requestId: string; text: string };

function readPendingPrompt(key: string): PendingPrompt | null {
  try {
    const value = JSON.parse(storageText(key)) as Partial<PendingPrompt> | null;
    if (typeof value?.requestId === "string" && typeof value.text === "string")
      return { requestId: value.requestId, text: value.text };
  } catch {}
  return null;
}

export function SessionWorkspace({
  id,
  initial,
  projects,
  runtimes,
  settings,
  systemScheme,
  onBack,
  onResume,
}: {
  id: string;
  initial?: SessionSummary | undefined;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  settings: AppearanceSettings;
  systemScheme: "light" | "dark";
  onBack(): void;
  onResume(session: SessionSummary): void;
}) {
  const draftKey = `rac-draft:${id}`;
  const lastPromptKey = `rac-last-prompt:${id}`;
  const cloudRequestKey = `rac-cloud-request:${id}`;
  const localRequestKey = `rac-local-request:${id}`;
  const [{ session, activity, permissions, announcement, work, outcome }, setConversation] =
    useState(() => emptyConversation(initial));
  const [hiddenPermissionId, setHiddenPermissionId] = useState("");
  const [prompt, setPrompt] = useState(() => storageText(draftKey));
  const [sentPrompt, setSentPrompt] = useState(
    () => storageText(lastPromptKey) || legacyPrompt(id),
  );
  const [connected, setConnected] = useState(false);
  const [replayReady, setReplayReady] = useState(false);
  const [reachable, setReachable] = useState(Boolean(initial));
  const [error, setError] = useState("");
  const [interruptedWorktree, setInterruptedWorktree] = useState<InterruptedWorktreeRequest>();
  const [observedMode, setObservedMode] = useState<ObservedExecutionMode>();
  const modeLabel = observedMode?.label;
  const [pendingPrompt, setPendingPrompt] = useState(
    () => readPendingPrompt(localRequestKey) ?? readPendingPrompt(cloudRequestKey),
  );
  const [receiptNeedsReview, setReceiptNeedsReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [followStream, setFollowStream] = useState(true);
  const transcript = useRef<HTMLElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const submittingPrompt = useRef(false);
  const [cloudHistorySequence, setCloudHistorySequence] = useState(0);
  const cloud = session?.cloud;
  const permission = permissions[0];
  const showApproval = Boolean(
    !cloud &&
      replayReady &&
      permission &&
      permission.permissionId !== hiddenPermissionId &&
      session?.status !== "stopping",
  );
  useModalFocus(showApproval, dialog);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry replaces the session snapshot and event subscription.
  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let lastSequence = 0;
    setCloudHistorySequence(0);
    let hasReplayBoundary = false;
    setConnected(false);
    setReplayReady(false);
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
            if (event.eventType === "cloud.updated") setCloudHistorySequence(event.sequence);
            setConversation((current) => applyEvent(current, event));
          },
          onOpen: (hasBoundary) => {
            if (!active) return;
            hasReplayBoundary = hasBoundary;
            setConnected(true);
            setReplayReady(true);
          },
          onReplay: () => {
            hasReplayBoundary = true;
            if (active) setReplayReady(false);
          },
          async onHistoryGap(kind) {
            if (!active) return;
            setConnected(false);
            setReplayReady(false);
            const current = await client.getSession(id);
            if (!active) return;
            if (kind === "restored") {
              lastSequence = 0;
              setCloudHistorySequence(0);
              setConversation({
                ...emptyConversation(current),
                announcement: "Session history was restored. Replaying retained activity.",
              });
              return;
            }
            const marker = {
              id: `gap-${lastSequence}`,
              kind: "notice" as const,
              text: "Some activity expired while reconnecting.",
            };
            setConversation((previous) => ({
              ...emptyConversation(current),
              activity:
                previous.activity.at(-1)?.id === marker.id
                  ? previous.activity
                  : [...previous.activity, marker],
              finishedTurns: previous.finishedTurns,
              announcement: "Part of the session history expired while reconnecting.",
            }));
          },
          onReconnect: () => {
            if (!active) return;
            setConnected(false);
            if (hasReplayBoundary) setReplayReady(false);
          },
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
  const name =
    cloud?.repository ??
    (session
      ? projectName(session.projectId, projects, initial?.projectDisplayName)
      : "Loading session");
  const stopped = Boolean(session && !cloud && unavailableStates.has(session.status));
  const waitingForWorktreeMode = Boolean(
    session?.workspace &&
      session.nativeOrigin === "resumed" &&
      session.runtimeId !== "codex" &&
      (!observedMode || observedMode.workspaceModeReview),
  );
  const canResumeWorktree = Boolean(
    session?.status === "disconnected" &&
      session.workspace &&
      session.nativeSessionId &&
      runtime?.capabilities?.sessions.resume &&
      projects.some((item) => item.id === session.projectId && item.worktrees),
  );
  const activeTurn = session?.activeTurnId;
  const interrupted = session?.status === "failed" && outcome === "interrupted";
  const cloudWorking = cloud && cloudIsWorking(cloud.state);
  const canControlCloud = Boolean(cloud && connected && replayReady && !busy);
  const canCheckPrompt = cloud ? canControlCloud : connected && reachable && replayReady && !busy;
  const canClearLocalCheck =
    !cloud && pendingPrompt && receiptNeedsReview && canCheckPrompt && !activeTurn;
  const cloudDeliveryUnconfirmed = Boolean(cloud?.deliveryUnconfirmed || pendingPrompt);
  const canClearCloudCheck =
    receiptNeedsReview &&
    pendingPrompt &&
    canControlCloud &&
    !cloudWorking &&
    !cloud?.deliveryUnconfirmed &&
    cloud?.state !== "unknown" &&
    !activeTurn;
  const runningTools = work?.runningTools.size ?? 0;
  let phase: ActivityPhase | undefined;
  if (!cloud && connected && !stopped && activeTurn) {
    if (session.status === "stopping") phase = "stopping";
    else if (session.status === "waiting_permission") phase = "approval";
    else if (session.status === "waiting_input") phase = "input";
    else if (runningTools) phase = "tools";
    else phase = work?.streaming ? "streaming" : "waiting";
  }
  const animatedTool =
    phase === "tools" && theme.motion.animatedTools
      ? work?.runningTools.values().next().value
      : undefined;
  const canCancel = Boolean(
    !cloud && activeTurn && (runtime?.capabilities?.interaction.cancel ?? true),
  );
  const canSend = Boolean(
    session &&
      reachable &&
      !activeTurn &&
      !stopped &&
      !waitingForWorktreeMode &&
      (!cloud ||
        (canControlCloud &&
          !cloudWorking &&
          !cloudDeliveryUnconfirmed &&
          cloud.state !== "unknown" &&
          cloud.state !== "expired")),
  );
  const showLegacyPrompt = sentPrompt && !activity.some((item) => item.kind === "prompt");

  function savePromptRequest(value: PendingPrompt | null, expectedRequestId?: string) {
    const key = cloud ? cloudRequestKey : localRequestKey;
    const saved = readPendingPrompt(key);
    if (expectedRequestId && saved && saved.requestId !== expectedRequestId) {
      setPendingPrompt(saved);
      setReceiptNeedsReview(false);
      return false;
    }
    saveText(key, value ? JSON.stringify(value) : "");
    if (value && readPendingPrompt(key)?.requestId !== value.requestId) return false;
    setPendingPrompt(value);
    setReceiptNeedsReview(false);
    return true;
  }

  function applyCloudSnapshot(snapshot: SessionSummary) {
    setConversation((current) =>
      snapshot.id === id &&
      snapshot.cloud &&
      (!current.session || snapshot.updatedAt >= current.session.updatedAt)
        ? { ...current, session: snapshot }
        : current,
    );
  }

  async function send() {
    const pending = pendingPrompt;
    const text = pending?.text ?? prompt.trim();
    if (!text || submittingPrompt.current || busy || (pending ? !canCheckPrompt : !canSend)) return;
    const requestId = pending?.requestId ?? makeRequestId();
    if (!pending && !savePromptRequest({ requestId, text })) {
      setError("Fieldwork could not save this submission in the browser. Check browser storage.");
      return;
    }
    submittingPrompt.current = true;
    setBusy(true);
    setError("");
    try {
      await client.sendPrompt(
        id,
        {
          requestId,
          text,
          ...(pending && { reconcileOnly: true as const }),
        },
        observedMode?.revision,
      );
      savePromptRequest(null, requestId);
      setSentPrompt(text);
      saveText(lastPromptKey, text);
      if (storageText(draftKey).trim() === text) saveText(draftKey, "");
      setPrompt((value) => (value.trim() === text ? "" : value));
    } catch (reason) {
      const missing =
        reason instanceof HostApiError &&
        (reason.code === "cloud_receipt_missing" || reason.code === "prompt_receipt_missing");
      const uncertainCloudReceipt =
        cloud && reason instanceof HostApiError && reason.code === "cloud_outcome_unknown";
      if (pending && (missing || uncertainCloudReceipt)) setReceiptNeedsReview(true);
      const declined =
        reason instanceof HostApiError &&
        reason.status > 0 &&
        (reason.status < 500 ||
          ["cloud_rejected", "host_draining", "activation_pending"].includes(reason.code ?? "")) &&
        reason.code !== "cloud_pending" &&
        reason.code !== "idempotency_conflict" &&
        !missing;
      if (declined && (!pending || reason.code === "cloud_rejected"))
        savePromptRequest(null, requestId);
      setError(
        declined || missing
          ? reason.message
          : cloud
            ? "Cloud submission is unconfirmed. Check the receipt before sending again."
            : "Prompt delivery is unconfirmed. Check the receipt before sending again.",
      );
    } finally {
      submittingPrompt.current = false;
      setBusy(false);
    }
  }

  async function respond(optionId: string) {
    if (!permission || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.respondToPermission(permission.permissionId, makeRequestId(), optionId);
      setConversation((current) => settlePermission(current, permission.permissionId));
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

  async function resumeWorktree() {
    if (!session || !canResumeWorktree || !connected || busy) return;
    setBusy(true);
    setError("");
    setInterruptedWorktree(undefined);
    try {
      onResume(
        await createSessionWithReceipt({
          projectId: session.projectId,
          runtimeId: session.runtimeId,
          workspace: { mode: "resume", sessionId: session.id },
        }),
      );
    } catch (reason) {
      setError(errorMessage(reason, "Could not resume this Git worktree session"));
      if (reason instanceof InterruptedWorktreeRequest) setInterruptedWorktree(reason);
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

  async function refreshCloud() {
    if (!cloud || busy) return;
    setBusy(true);
    setError("");
    try {
      applyCloudSnapshot(await client.refreshCloudSession(id));
    } catch (reason) {
      setError(errorMessage(reason, "Could not refresh cloud status."));
    } finally {
      setBusy(false);
    }
  }

  async function acknowledgeFollowUp() {
    if (!canControlCloud || !cloudHistorySequence) return;
    setBusy(true);
    setError("");
    try {
      applyCloudSnapshot(await client.acknowledgeCloudFollowUp(id, cloudHistorySequence));
    } catch (reason) {
      setError(errorMessage(reason, "Could not confirm a terminal Cloud status."));
    } finally {
      setBusy(false);
    }
  }

  async function stopCloud() {
    if (!cloudWorking || cloud.awaitingFollowUp || !canControlCloud || !session?.nativeSessionId)
      return;
    setBusy(true);
    setError("");
    try {
      applyCloudSnapshot(await client.stopCloudSession(id, makeRequestId()));
    } catch (reason) {
      setError(errorMessage(reason, "Could not confirm that cloud work stopped. Refresh status."));
    } finally {
      setBusy(false);
    }
  }

  async function saveCloudSettings(value: CloudSettings) {
    applyCloudSnapshot(await client.setCloudSettings(id, value));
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
            <div className="session-runtime">
              <span className="runtime-name">{agent}</span>
              {!cloud && modeLabel && <span className="execution-location">{modeLabel}</span>}
              {session && (
                <span className="execution-location">
                  {cloud
                    ? "Cloud"
                    : session.workspace
                      ? "Git worktree"
                      : `Local · ${session.machineId}`}
                </span>
              )}
            </div>
            <h1>{name}</h1>
          </div>
          <div className="session-execution">
            <span className="connection" data-live={connected}>
              <i />
              {connected ? (cloud ? "Host connected" : "Live") : "Reconnecting"}
            </span>
            {cloud ? (
              <CloudExecutionStatus
                cloud={cloud}
                connected={connected && replayReady}
                unconfirmed={cloudDeliveryUnconfirmed}
                motion={theme.motion.profile}
                animate={theme.motion.animate}
              />
            ) : (
              session && (
                <span
                  data-status={
                    connected ? (interrupted ? "interrupted" : session.status) : undefined
                  }
                >
                  {connected || !activeTurn
                    ? interrupted
                      ? "Interrupted"
                      : statusText(session.status)
                    : "Status unknown"}
                </span>
              )
            )}
          </div>
        </header>
        {!cloud && (session?.title || session?.nativeOrigin === "resumed") && (
          <p className="session-origin">
            {session.nativeOrigin === "resumed" ? "Resumed CLI session" : "Task"}
            {session.title && " · "}
            {session.title}
          </p>
        )}
        {session?.workspace && (
          <p className="session-origin worktree-branch">
            Started on <code>{session.workspace.branch}</code>
          </p>
        )}
        {!stopped && observedMode?.workspaceModeReview && (
          <p className="notice" role="status">
            {observedMode.workspaceModeReview === "required"
              ? "Choose or confirm the runtime's execution mode before sending a message."
              : "The runtime has not reported a confirmable execution mode. Sending is paused."}
          </p>
        )}
        {!connected && (
          <div className="notice reconnect-banner" role="status">
            <span>
              {cloud
                ? "Reconnecting to Fieldwork. Cloud execution can continue."
                : "Reconnecting to session…"}
            </span>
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
            {canResumeWorktree && (
              <button
                type="button"
                className="text-button"
                disabled={!connected || busy}
                onClick={() => void resumeWorktree()}
              >
                {busy ? "Resuming…" : "Resume in worktree"}
              </button>
            )}
          </div>
        )}
        {error && !showApproval && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {interruptedWorktree && (
          <WorktreeRecovery
            interrupted={interruptedWorktree}
            onReview={onBack}
            onCleared={() => {
              setInterruptedWorktree(undefined);
              setError("");
            }}
          />
        )}
        {!cloud &&
          replayReady &&
          permissions.length > 0 &&
          !showApproval &&
          session?.status !== "stopping" && (
            <div className="notice">
              <span>
                {permissions.length} {permissions.length === 1 ? "approval" : "approvals"} waiting
              </span>
              <button
                type="button"
                className="text-button"
                onClick={() => setHiddenPermissionId("")}
              >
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
            {cloud && <CloudSessionDetails cloud={cloud} nativeId={session?.nativeSessionId} />}
            {showLegacyPrompt && (
              <ActivityItem
                item={{ id: "past-prompt", kind: "prompt", text: sentPrompt }}
                runtimeName={agent}
                streaming={false}
              />
            )}
            {!activity.length && !showLegacyPrompt && !phase && (
              <p className="activity-empty">
                {cloud
                  ? "Tasks submitted from Fieldwork will appear here."
                  : "Conversation activity will appear here."}
              </p>
            )}
            {activity.map((item) => (
              <ActivityItem
                key={item.id}
                item={item}
                runtimeName={agent}
                streaming={Boolean(
                  phase === "streaming" &&
                    item.kind === "message" &&
                    item.turnId === activeTurn &&
                    item === activity.at(-1),
                )}
                liveTool={Boolean(phase && item.kind === "tool" && item.turnId === activeTurn)}
                toolGlyph={item.kind === "tool" ? theme.motion.profile.glyph : undefined}
                toolMotion={
                  item.kind === "tool" && item.id === animatedTool
                    ? theme.motion.profile
                    : undefined
                }
              />
            ))}
            {phase && (
              <ActivityIndicator
                phase={phase}
                profile={theme.motion.profile}
                animate={theme.motion.animate && !animatedTool}
                toolCount={runningTools}
                startedAt={theme.motion.elapsed ? work?.startedAt : undefined}
              />
            )}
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
        {!cloud && session?.nativeSessionId && !stopped && !showApproval && (
          <SessionTools
            key={session.id}
            sessionId={id}
            disabled={busy || Boolean(activeTurn) || !connected}
            draft={prompt}
            onDisconnect={disconnect}
            onMode={setObservedMode}
            onCommand={(command) => {
              setPrompt(command);
              saveText(draftKey, command);
              requestAnimationFrame(() => composer.current?.focus());
            }}
          />
        )}
        {cloud && session && (
          <>
            <div className="cloud-actions">
              <button
                type="button"
                className="secondary cloud-button"
                disabled={busy}
                onClick={() => void refreshCloud()}
              >
                Refresh status
              </button>
              <CloudSettingsButton
                projectId={session.projectId}
                cloud={cloud}
                disabled={!canControlCloud || Boolean(activeTurn || cloudWorking || pendingPrompt)}
                save={saveCloudSettings}
              />
              {session.nativeSessionId && cloudWorking && !cloud.awaitingFollowUp && (
                <button
                  type="button"
                  className="secondary cloud-button"
                  disabled={!canControlCloud || cloud.state === "stopping"}
                  onClick={() => void stopCloud()}
                >
                  Stop cloud run
                </button>
              )}
              {session.nativeSessionId &&
                ((cloud.deliveryUnconfirmed && !cloudWorking) ||
                  (cloud.state === "unknown" && cloud.awaitingFollowUp)) && (
                  <button
                    type="button"
                    className="secondary cloud-button"
                    disabled={!canControlCloud || !cloudHistorySequence}
                    onClick={() => void acknowledgeFollowUp()}
                  >
                    I reviewed the native conversation
                  </button>
                )}
              {canClearCloudCheck && (
                <button
                  type="button"
                  className="secondary cloud-button"
                  onClick={() => {
                    savePromptRequest(null, pendingPrompt?.requestId);
                    setError("");
                  }}
                >
                  I checked Cloud sessions
                </button>
              )}
            </div>
            {cloud.localChangesExcluded && !session.nativeSessionId && (
              <p className="cloud-composer-note">
                This checkout differs from GitHub. The task starts from {cloud.baseBranch} on
                GitHub.
              </p>
            )}
            <p className="cloud-composer-note" id="cloud-composer-note">
              {canClearCloudCheck
                ? "Check the native session list before clearing this check. Your draft will stay here."
                : cloudDeliveryUnconfirmed
                  ? "Check the cloud session before sending again."
                  : cloudWorking
                    ? "Cloud work can continue while you leave Fieldwork."
                    : "Each submission uses Command Code Cloud credits."}
            </p>
          </>
        )}
        {canClearLocalCheck && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              savePromptRequest(null, pendingPrompt?.requestId);
              setError("");
            }}
          >
            I checked the session history
          </button>
        )}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label className="sr-only" htmlFor="prompt">
            {cloud ? "Cloud task" : "Message the agent"}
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
              cloud
                ? session?.nativeSessionId
                  ? "Draft a cloud follow-up…"
                  : "Describe a cloud task…"
                : stopped
                  ? "Session unavailable"
                  : activeTurn
                    ? "Draft your next message…"
                    : `Message ${agent}…`
            }
            rows={2}
            disabled={!session || stopped}
            maxLength={cloud ? cloudPromptLimit : undefined}
            aria-describedby={cloud ? "cloud-composer-note" : undefined}
          />
          {!cloud && runtime?.capabilities?.interaction.cancel !== false && (
            <button
              type="button"
              className="stop-button"
              disabled={!canCancel || busy}
              onClick={() => void stop()}
            >
              Stop
            </button>
          )}
          {cloud ? (
            <button
              className="primary cloud-send"
              type="submit"
              disabled={pendingPrompt ? !canControlCloud : !prompt.trim() || !canSend || busy}
            >
              {pendingPrompt
                ? "Check submission"
                : session?.nativeSessionId
                  ? "Send follow-up"
                  : "Start cloud task"}
            </button>
          ) : (
            <button
              className="send-button"
              type="submit"
              aria-label={pendingPrompt ? "Check submission" : "Send prompt"}
              disabled={pendingPrompt ? !canCheckPrompt : !prompt.trim() || !canSend || busy}
            >
              ↑
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
