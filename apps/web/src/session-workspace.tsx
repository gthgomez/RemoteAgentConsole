import type {
  ArtifactSummary,
  AttachmentSummary,
  EventEnvelope,
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { HostApiError, makeRequestId } from "@remote-agent-console/client-sdk";
import {
  type CloudSettings,
  cloudIsWorking,
  cloudPromptLimit,
  cloudStopCanRetry,
  usageCommand,
} from "@remote-agent-console/contracts";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, type ActivityPhase, Elapsed } from "./activity-motion";
import {
  SessionOrganization,
  type SessionOrganizing,
  useWideLayout,
  WorkspaceSheet,
} from "./adaptive-navigation";
import {
  type AppearanceSettings,
  type platformPresentation,
  presentation,
  runtimeName,
} from "./appearance";
import { ArtifactPreview } from "./artifact-preview";
import {
  CloudExecutionStatus,
  CloudRecovery,
  CloudSessionDetails,
  CloudSettingsButton,
} from "./cloud-ui";
import { ActivityItem } from "./conversation";
import type { ReviewConfiguration } from "./conversation-data";
import { ConversationExport, CopyText, ResponseActions } from "./conversation-export";
import { ResultReport } from "./result-report";
import { useObservedActivity } from "./session-activity";
import {
  getCachedSession,
  loadPersistedSession,
  putCachedSession,
  updateCachedDraft,
  updateCachedScroll,
} from "./session-store";
import {
  type ObservedExecutionMode,
  type ObservedModel,
  recentModels,
  SessionTools,
} from "./session-tools";
import {
  applyEventsBatch,
  type Conversation,
  changeStatus,
  conversationFromSnapshot,
  emptyConversation,
  settlePermission,
  unavailableStates,
} from "./transcript";
import { UsageMonitor } from "./usage-monitor.js";
import {
  client,
  draftText,
  errorMessage,
  legacyPrompt,
  projectName,
  RuntimeMark,
  saveDraft,
  saveText,
  statusText,
  storageText,
  useModalFocus,
} from "./workspace";

type PendingPrompt = { requestId: string; text: string; attachmentIds?: string[] };

function readPendingPrompt(key: string): PendingPrompt | null {
  try {
    const value = JSON.parse(storageText(key)) as Partial<PendingPrompt> | null;
    if (typeof value?.requestId === "string" && typeof value.text === "string") {
      return {
        requestId: value.requestId,
        text: value.text,
        ...(Array.isArray(value.attachmentIds)
          ? {
              attachmentIds: value.attachmentIds.filter(
                (id): id is string => typeof id === "string",
              ),
            }
          : {}),
      };
    }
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
  platformTheme,
  onBack,
  navigation,
  modalOpen,
  concurrentLocalSessions,
  preference,
  onOrganize,
}: {
  id: string;
  initial?: SessionSummary | undefined;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  settings: AppearanceSettings;
  systemScheme: "light" | "dark";
  platformTheme: ReturnType<typeof platformPresentation>;
  onBack(): void;
  navigation(onClose: () => void): ReactNode;
  modalOpen: boolean;
  concurrentLocalSessions: SessionSummary[];
  preference?: SessionOrganizing | undefined;
  onOrganize(value: SessionOrganizing): boolean;
}) {
  const draftKey = `rac-draft:${id}`;
  const lastPromptKey = `rac-last-prompt:${id}`;
  const cachedInitial = useMemo(
    () => getCachedSession(id, undefined, initial?.machineId),
    [id, initial?.machineId],
  );
  const readingKey = `rac-reading:${id}`;
  const savedReading = useRef(cachedInitial?.scrollTop || Number(storageText(readingKey)) || 0);
  const restoreReading = useRef(savedReading.current);
  const cloudRequestKey = `rac-cloud-request:${id}`;
  const localRequestKey = `rac-local-request:${id}`;
  const [
    {
      session,
      usage,
      activity,
      permissions,
      auditPermissions,
      announcement,
      work,
      outcome,
      lastEventAt,
      finishedTurns,
    },
    setConversation,
  ] = useState<Conversation>(() => cachedInitial?.conversation ?? emptyConversation(initial));
  const [hiddenPermissionId, setHiddenPermissionId] = useState("");
  const [observedSequence, setObservedSequence] = useState(0);
  const [prompt, setPrompt] = useState(() => cachedInitial?.draft || draftText(draftKey));
  const [draftAttachments, setDraftAttachments] = useState<AttachmentSummary[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [artifactState, setArtifactState] = useState<"idle" | "loading" | "loaded" | "error">(
    "idle",
  );
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const visibleFiles = artifacts.filter((file) =>
    file.displayName.toLowerCase().includes(fileQuery.trim().toLowerCase()),
  );
  const filesHeading = useRef<HTMLHeadingElement>(null);
  const [focusFiles, setFocusFiles] = useState(false);
  useEffect(() => {
    if (!focusFiles || !inspectorOpen) return;
    const frame = requestAnimationFrame(() => {
      filesHeading.current?.focus({ preventScroll: true });
      filesHeading.current?.scrollIntoView({ block: "start" });
      setFocusFiles(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusFiles, inspectorOpen]);
  async function refreshFiles() {
    if (artifactState === "loading") return;
    setArtifactState("loading");
    try {
      const rows = await client.getSessionArtifacts(id);
      setFileQuery("");
      setArtifacts(rows.filter((a) => a.sessionId === id && a.projectId === session?.projectId));
      setArtifactState("loaded");
    } catch {
      setArtifacts([]);
      setArtifactState("error");
    }
  }
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [sentPrompt, setSentPrompt] = useState(
    () => storageText(lastPromptKey) || legacyPrompt(id),
  );
  const [connected, setConnected] = useState(false);
  const [replayReady, setReplayReady] = useState(Boolean(cachedInitial));
  const [reachable, setReachable] = useState(Boolean(initial || cachedInitial));
  const [syncState, setSyncState] = useState<
    "last-known" | "synchronizing" | "live" | "offline" | "gap" | "failed"
  >(() => (typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "synchronizing"));
  const [visibleRowCount, setVisibleRowCount] = useState(120);
  const [error, setError] = useState("");
  const [observedMode, setObservedMode] = useState<ObservedExecutionMode>();
  const modeLabel = observedMode?.label;
  const [selectedModel, setSelectedModel] = useState<ObservedModel>();
  const [pendingPrompt, setPendingPrompt] = useState(
    () => readPendingPrompt(localRequestKey) ?? readPendingPrompt(cloudRequestKey),
  );
  const [receiptNeedsReview, setReceiptNeedsReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const configuration = useRef<{
    revision?: string | undefined;
    modeRevision?: number | undefined;
    availableModel?: string | undefined;
  }>({});
  const settingPending = useRef(false);
  const [configurationPending, setConfigurationPending] = useState(false);
  const [pinBlocked, setPinBlocked] = useState(() => recentModels(`rac-choice:${id}`)[0] === "pin");
  const [configurationRefreshKey, setConfigurationRefreshKey] = useState(0);
  const onConfigurationPending = useCallback((pending: boolean) => {
    settingPending.current = pending;
    setConfigurationPending(pending);
  }, []);
  const onConfigurationRevision = useCallback(
    (
      revision: string | undefined,
      modeRevision: number | undefined,
      availableModel: string | undefined,
    ) => {
      configuration.current = { revision, modeRevision, availableModel };
    },
    [],
  );
  const [refresh, setRefresh] = useState(0);
  const [followStream, setFollowStream] = useState(() => !restoreReading.current);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [navigationCollapsed, setNavigationCollapsed] = useState(false);
  const [inspectedFailure, setInspectedFailure] = useState<string>();
  const failedCallJump = useRef<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) searchField.current?.focus({ preventScroll: true });
  }, [searchOpen]);
  const [search, setSearch] = useState("");
  const [searchIndex, setSearchIndex] = useState(-1);
  const workspace = useRef<HTMLElement>(null);
  const latestResponseIds = useMemo(() => {
    const latest = new Map<string, string>();
    for (const item of activity) {
      if (item.kind !== "message") continue;
      const key = item.turnId ? JSON.stringify([item.turnId, item.messageId]) : item.id;
      latest.set(key, item.id);
    }
    return new Set(latest.values());
  }, [activity]);
  const desktopNavigation = useWideLayout("(min-width: 900px)");
  const desktopInspector = useWideLayout("(min-width: 1180px)");
  useObservedActivity(
    session,
    observedSequence,
    modalOpen || (!desktopNavigation && navigationOpen) || (!desktopInspector && inspectorOpen),
  );
  const searchResults = useMemo(() => {
    const term = search.trim().toLocaleLowerCase();
    return term ? activity.filter((item) => item.text.toLocaleLowerCase().includes(term)) : [];
  }, [activity, search]);
  const activityRows = useMemo(() => {
    return activity.reduce<{ items: typeof activity; group: boolean }[]>((rows, item) => {
      const group =
        settings.detail === "compact" && item.kind === "tool" && item.status === "completed";
      const last = rows.at(-1);
      if (group && last?.group && last.items[0]?.turnId === item.turnId) last.items.push(item);
      else rows.push({ items: [item], group });
      return rows;
    }, []);
  }, [activity, settings.detail]);
  const transcript = useRef<HTMLElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const submittingPrompt = useRef(false);
  const cloudHistoryRef = useRef(cachedInitial?.cloudHistorySequence ?? 0);
  const [cloudHistorySequence, setCloudHistorySequence] = useState(
    cachedInitial?.cloudHistorySequence ?? 0,
  );
  const cloud = session?.cloud;
  const [requested, setRequested] = useState(() =>
    history.state?.reviewPermission
      ? { id: history.state.reviewPermission, turn: history.state.reviewTurn }
      : null,
  );
  const permission = requested
    ? permissions.find((p) => p.permissionId === requested.id && p.turnId === requested.turn)
    : permissions[0];
  const showApproval = Boolean(
    !cloud &&
      replayReady &&
      permission &&
      permission.permissionId !== hiddenPermissionId &&
      session?.status !== "stopping",
  );
  useLayoutEffect(() => {
    if (showApproval) {
      workspace.current?.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach((item) => {
        item.close();
      });
    }
  }, [showApproval]);
  useModalFocus(showApproval, dialog);
  useEffect(() => {
    if (showApproval) {
      setInspectorOpen(false);
      setNavigationOpen(false);
    }
  }, [showApproval]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry replaces the session snapshot and event subscription.
  useEffect(() => {
    let active = true;
    let offline = !navigator.onLine;
    let unsubscribe: (() => void) | undefined;
    let lastSequence = 0;
    let hasReplayBoundary = false;
    let flushFrame: number | undefined;
    let pendingEvents: EventEnvelope[] = [];
    const controller = new AbortController();

    const flushPending = () => {
      flushFrame = undefined;
      if (!active || pendingEvents.length === 0) return;
      const batch = pendingEvents;
      pendingEvents = [];
      const batchHighWater = batch.at(-1)?.sequence ?? lastSequence;
      setObservedSequence(batchHighWater);
      setConversation((current) => {
        const next = applyEventsBatch(current, batch);
        const machineId = next.session?.machineId ?? initial?.machineId ?? "";
        putCachedSession({
          sessionId: id,
          machineId,
          lastSequence: batchHighWater,
          cloudHistorySequence: cloudHistoryRef.current,
          conversation: next,
          draft: draftText(draftKey),
          scrollTop: savedReading.current,
        });
        return next;
      });
    };

    const scheduleFlush = (immediate: boolean) => {
      if (immediate) {
        if (flushFrame !== undefined) {
          cancelAnimationFrame(flushFrame);
          flushFrame = undefined;
        }
        flushPending();
        return;
      }
      if (flushFrame === undefined) {
        flushFrame = requestAnimationFrame(flushPending);
      }
    };

    const startSubscription = (afterSequence: number) => {
      unsubscribe = client.subscribe(id, {
        afterSequence,
        onEvent(event) {
          if (!active || event.sequence <= lastSequence) return;
          lastSequence = event.sequence;
          if (event.eventType === "cloud.updated") {
            cloudHistoryRef.current = event.sequence;
            setCloudHistorySequence(event.sequence);
          }
          pendingEvents.push(event);
          const immediate =
            event.eventType === "permission.requested" ||
            event.eventType === "permission.resolved" ||
            event.eventType === "permission.expired" ||
            event.eventType === "turn.completed" ||
            event.eventType === "turn.failed" ||
            event.eventType === "session.error" ||
            event.eventType === "cloud.updated" ||
            event.eventType === "session.status_changed";
          scheduleFlush(immediate);
        },
        onOpen: (hasBoundary) => {
          if (!active || offline) return;
          flushPending();
          hasReplayBoundary = hasBoundary;
          setConnected(true);
          setReplayReady(true);
          setSyncState("live");
        },
        onReplay: () => {
          hasReplayBoundary = true;
          if (active && !offline) {
            setReplayReady(false);
            setSyncState("synchronizing");
          }
        },
        async onHistoryGap(kind) {
          if (!active) return;
          flushPending();
          setConnected(false);
          setReplayReady(false);
          setSyncState("gap");
          try {
            const snap = await client.getSessionSnapshot(id, controller.signal);
            if (!active) return;
            lastSequence = snap.highWaterSequence;
            cloudHistoryRef.current = snap.snapshot.cloudHistorySequence;
            setCloudHistorySequence(snap.snapshot.cloudHistorySequence);
            const hydrated = conversationFromSnapshot(snap);
            setObservedSequence(lastSequence);
            if (kind === "restored") {
              const nextConv: Conversation = {
                ...hydrated,
                announcement: "Session history was restored.",
              };
              setConversation(nextConv);
              putCachedSession({
                sessionId: id,
                machineId: snap.session.machineId,
                lastSequence,
                cloudHistorySequence: cloudHistoryRef.current,
                conversation: nextConv,
                draft: draftText(draftKey),
                scrollTop: savedReading.current,
              });
              return lastSequence;
            }
            const marker = {
              id: `gap-${lastSequence}`,
              kind: "notice" as const,
              text: "Some activity expired while reconnecting.",
            };
            setConversation((previous) => {
              const mergedActivity =
                previous.activity.length > 0 && hydrated.activity.at(0)?.id !== marker.id
                  ? [marker, ...hydrated.activity]
                  : hydrated.activity;
              const nextConv: Conversation = {
                ...hydrated,
                activity: mergedActivity,
                announcement: "Part of the session history expired while reconnecting.",
              };
              putCachedSession({
                sessionId: id,
                machineId: snap.session.machineId,
                lastSequence,
                cloudHistorySequence: cloudHistoryRef.current,
                conversation: nextConv,
                draft: draftText(draftKey),
                scrollTop: savedReading.current,
              });
              return nextConv;
            });
            return lastSequence;
          } catch {
            // If snapshot fails during gap recovery, fall back to session summary.
            const current = await client.getSession(id);
            if (!active) return;
            if (kind === "restored") {
              lastSequence = 0;
              cloudHistoryRef.current = 0;
              setCloudHistorySequence(0);
              setConversation({
                ...emptyConversation(current),
                announcement: "Session history was restored. Replaying retained activity.",
              });
              return undefined;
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
            return undefined;
          }
        },
        onReconnect: () => {
          if (!active) return;
          flushPending();
          setConnected(false);
          setSyncState(
            typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "synchronizing",
          );
          if (hasReplayBoundary) setReplayReady(false);
        },
      });
    };

    const hydrateAndSubscribe = async () => {
      setConnected(false);
      setHiddenPermissionId("");
      setSyncState(
        typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "synchronizing",
      );

      let warm = getCachedSession(id, undefined, initial?.machineId);
      if (!warm) {
        warm = await loadPersistedSession(id, undefined, initial?.machineId);
        if (!active) return;
        if (warm) {
          setConversation(warm.conversation);
          cloudHistoryRef.current = warm.cloudHistorySequence;
          setCloudHistorySequence(warm.cloudHistorySequence);
          setReachable(true);
          setReplayReady(true);
        }
      }

      if (warm && warm.lastSequence > 0) {
        lastSequence = warm.lastSequence;
        cloudHistoryRef.current = warm.cloudHistorySequence;
        setCloudHistorySequence(warm.cloudHistorySequence);
        setReachable(true);
        setReplayReady(true);
        startSubscription(lastSequence);
        return;
      }

      setReplayReady(false);
      cloudHistoryRef.current = 0;
      setCloudHistorySequence(0);

      try {
        const snap = await client.getSessionSnapshot(id, controller.signal);
        if (!active) return;
        lastSequence = snap.highWaterSequence;
        cloudHistoryRef.current = snap.snapshot.cloudHistorySequence;
        setCloudHistorySequence(snap.snapshot.cloudHistorySequence);
        const hydrated = conversationFromSnapshot(snap);
        setObservedSequence(lastSequence);
        setConversation(hydrated);
        setReachable(true);
        setReplayReady(true);
        putCachedSession({
          sessionId: id,
          machineId: snap.session.machineId,
          lastSequence,
          cloudHistorySequence: cloudHistoryRef.current,
          conversation: hydrated,
          draft: draftText(draftKey),
          scrollTop: savedReading.current,
        });
        startSubscription(lastSequence);
      } catch {
        // Fallback for older hosts without /snapshot endpoint.
        const value = await client.getSession(id);
        if (!active) return;
        setConversation(emptyConversation(value));
        setReachable(true);
        startSubscription(0);
      }
    };

    void hydrateAndSubscribe().catch((reason) => {
      if (!active) return;
      setReachable(false);
      setSyncState(typeof navigator !== "undefined" && !navigator.onLine ? "offline" : "failed");
      setError(errorMessage(reason, "Could not load session"));
    });

    const handleOnline = () => {
      if (!active || !offline) return;
      offline = false;
      setSyncState("synchronizing");
      setRefresh((value) => value + 1);
    };
    const handleOffline = () => {
      if (!active) return;
      offline = true;
      flushPending();
      setConnected(false);
      setReachable(false);
      setReplayReady(false);
      setSyncState("offline");
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      active = false;
      controller.abort();
      if (flushFrame !== undefined) cancelAnimationFrame(flushFrame);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      unsubscribe?.();
    };
  }, [id, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: New transcript content changes the scroll extent.
  useLayoutEffect(() => {
    const node = transcript.current;
    if (!node || showApproval) return;
    if (followStream) node.scrollTop = node.scrollHeight;
    else if (restoreReading.current && replayReady) {
      node.scrollTop = restoreReading.current;
      restoreReading.current = 0;
    }
  }, [activity, sentPrompt, followStream, replayReady, showApproval, connected, error]);

  useEffect(() => {
    const persist = () =>
      saveText(readingKey, savedReading.current ? String(savedReading.current) : "");
    window.addEventListener("pagehide", persist);
    return () => {
      window.removeEventListener("pagehide", persist);
      persist();
    };
  }, [readingKey]);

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
  const activeToolClock = phase === "tools" ? work?.runningTools.values().next().value : undefined;
  const animatedTool = theme.motion.animatedTools ? activeToolClock : undefined;
  const canCancel = Boolean(
    !cloud && reachable && activeTurn && (runtime?.capabilities?.interaction.cancel ?? true),
  );
  const canSend = Boolean(
    session &&
      reachable &&
      !configurationPending &&
      !pinBlocked &&
      !activeTurn &&
      !stopped &&
      (!cloud ||
        (canControlCloud &&
          !cloudWorking &&
          !cloudDeliveryUnconfirmed &&
          cloud.state !== "unknown" &&
          cloud.state !== "expired")),
  );
  const showLegacyPrompt = sentPrompt && !activity.some((item) => item.kind === "prompt");
  const visibleTitle =
    preference?.name || session?.title || sentPrompt.trim().slice(0, 120) || name;
  const reviewConfiguration: ReviewConfiguration = {
    harness: agent,
    environment: cloud ? "Cloud" : "Local",
    identifiers: [id, session?.machineId ?? "", session?.nativeSessionId ?? "", name],
  };
  const sharedDirectory =
    !cloud &&
    Boolean(activeTurn) &&
    Boolean(
      session &&
        concurrentLocalSessions.some(
          (other) =>
            other.id !== id &&
            other.projectId === session.projectId &&
            !other.cloud &&
            other.activeTurnId,
        ),
    );

  function goToActivity(activityId: string, focus = true) {
    if (activityRows.length > visibleRowCount) {
      setVisibleRowCount(activityRows.length);
      requestAnimationFrame(() => {
        const items = transcript.current?.querySelectorAll<HTMLElement>("[data-activity-id]");
        const row = Array.from(items ?? []).find((item) => item.dataset.activityId === activityId);
        if (!row) return;
        if (row.parentElement instanceof HTMLDetailsElement) row.parentElement.open = true;
        setFollowStream(false);
        row.scrollIntoView({ block: "nearest" });
        if (focus) row.focus({ preventScroll: true });
      });
      return;
    }
    const items = transcript.current?.querySelectorAll<HTMLElement>("[data-activity-id]");
    const row = Array.from(items ?? []).find((item) => item.dataset.activityId === activityId);
    if (!row) return;
    if (row.parentElement instanceof HTMLDetailsElement) row.parentElement.open = true;
    setFollowStream(false);
    row.scrollIntoView({ block: "nearest" });
    if (focus) row.focus({ preventScroll: true });
  }

  function moveSearch(step: number) {
    if (!searchResults.length) return;
    const next =
      searchIndex < 0
        ? step > 0
          ? 0
          : searchResults.length - 1
        : (searchIndex + step + searchResults.length) % searchResults.length;
    setSearchIndex(next);
    const item = searchResults[next];
    if (item) goToActivity(item.id, false);
  }

  const latestError = activity
    .filter((item) => item.kind === "error" || item.kind === "interrupted")
    .at(-1);
  const responseStates = useMemo(
    () =>
      new Map(
        activity.flatMap((item) =>
          item.turnId &&
          (item.kind === "complete" || item.kind === "error" || item.kind === "interrupted")
            ? [[item.turnId, item.kind === "complete" ? "complete" : "partial"] as const]
            : [],
        ),
      ),
    [activity],
  );
  const failedCalls = activity.filter((item) => item.kind === "tool" && item.status === "failed");
  useEffect(() => {
    if (showApproval || inspectorOpen || !failedCallJump.current) return;
    const activityId = failedCallJump.current;
    const frame = requestAnimationFrame(() => {
      failedCallJump.current = null;
      goToActivity(activityId);
    });
    return () => cancelAnimationFrame(frame);
  });

  useEffect(() => {
    if (showApproval || !inspectorOpen || !inspectedFailure) return;
    const frame = requestAnimationFrame(() => {
      const entries = workspace.current?.querySelectorAll<HTMLButtonElement>(
        "[data-inspector-failure]",
      );
      const entry = Array.from(entries ?? []).find(
        (button) => button.dataset.inspectorFailure === inspectedFailure,
      );
      entry?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [inspectorOpen, inspectedFailure, showApproval]);

  const inspectorHeader = (
    <header className="adaptive-panel-header">
      <div className="adaptive-panel-title">
        {theme.identity && <RuntimeMark id={theme.identity} />}
        <h2>Session details</h2>
      </div>
      <button
        type="button"
        className="quiet-action"
        aria-label="Close session details"
        onClick={() => setInspectorOpen(false)}
      >
        ×
      </button>
    </header>
  );
  const inspectorMark = theme.identity ? <RuntimeMark id={theme.identity} /> : undefined;
  const inspectorContent = (
    <>
      <section className="inspector-section" aria-label="Session and workspace">
        <p className="inspector-identity">
          {agent} · {cloud ? "Cloud" : "Local"}
          {session && ` · ${name}`}
        </p>
        {!connected && <p className="field-help">Reconnecting</p>}
        {sharedDirectory && (
          <p className="field-help">
            Another active local session uses this project. Both can affect the same files.
          </p>
        )}
      </section>
      <section className="inspector-section" aria-label="Runtime configuration">
        <h3>Runtime configuration</h3>
        <dl>
          {modeLabel && (
            <>
              <dt>{session?.runtimeId === "codex" ? "Effective permissions" : "Native mode"}</dt>
              <dd>{modeLabel}</dd>
            </>
          )}
          {selectedModel && (
            <>
              <dt>
                {selectedModel.state === "unconfirmed"
                  ? "Model · unconfirmed"
                  : selectedModel.state === "runtime"
                    ? "Runtime model"
                    : "Model for next prompt"}
              </dt>
              <dd>
                {selectedModel.label}
                {selectedModel.effort && ` · ${selectedModel.effort}`}
              </dd>
            </>
          )}
        </dl>
        {!modeLabel && !selectedModel && (
          <p className="field-help">Configuration has not been reported.</p>
        )}
      </section>
      {(session || lastEventAt) && (
        <details className="inspector-section inspector-technical inspector-disclosure">
          <summary>Technical details</summary>
          <dl>
            <dt>Connection</dt>
            <dd>{connected ? "Live" : "Reconnecting"}</dd>
            {session && (
              <>
                <dt>Host</dt>
                <dd>{session.machineId}</dd>
              </>
            )}
            {cloud && (
              <>
                <dt>Base branch</dt>
                <dd>{cloud.baseBranch}</dd>
              </>
            )}
            {lastEventAt && (
              <>
                <dt>Last event</dt>
                <dd>
                  <time dateTime={lastEventAt}>{new Date(lastEventAt).toLocaleString()}</time>
                </dd>
              </>
            )}
            {session?.nativeSessionId && (
              <>
                <dt>Native session</dt>
                <dd className="break-anywhere">{session.nativeSessionId}</dd>
              </>
            )}
          </dl>
          {!cloud && (
            <button
              type="button"
              className="quiet-action"
              disabled={!connected || busy || Boolean(activeTurn) || stopped}
              onClick={() => void disconnect()}
            >
              Disconnect session
            </button>
          )}
        </details>
      )}
      <ResultReport
        activity={activity}
        repository={
          cloud?.repository ?? projects.find((p) => p.id === session?.projectId)?.cloudRepository
        }
        review={() => setInspectorOpen(false)}
      />
      <section className="inspector-section" aria-label="Artifacts">
        <div className="inspector-actions">
          <h3 ref={filesHeading} tabIndex={-1}>
            Session files
          </h3>
          <button
            type="button"
            className="quiet-action"
            disabled={artifactState === "loading"}
            onClick={() => void refreshFiles()}
          >
            Refresh
          </button>
        </div>
        <p className="field-help">
          Only files provided by a local agent for this session appear here. Download HTML reports
          to open them offline.
        </p>
        <CopyText
          label="Copy file request"
          text={`Provide your finished outputs to Fieldwork session ${id} using the installed release command: node scripts/provide-files.mjs "<vault beside the host database>" --session "${id}" "<output file>". Substitute the verified vault and only files you created for this task.`}
        />
        {artifacts.length > 1 && (
          <input
            type="search"
            className="file-filter"
            aria-label="Filter session files"
            placeholder={`Filter ${artifacts.length} files`}
            value={fileQuery}
            onChange={(event) => setFileQuery(event.target.value)}
          />
        )}
        {artifacts.length === 0 ? (
          <p className="field-help">
            {artifactState === "error"
              ? "Could not load files. Try refreshing."
              : artifactState === "loading"
                ? "Checking files…"
                : artifactState === "loaded"
                  ? "No files shared with this session. PC paths in messages are only references."
                  : "Refresh to check for registered files."}
          </p>
        ) : visibleFiles.length === 0 ? (
          <p role="status">No matching files.</p>
        ) : (
          <ul className="session-file-list">
            {visibleFiles.map((artifact) => (
              <li key={artifact.id}>
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() =>
                    void downloadProtected(
                      `/api/v1/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifact.id)}/download`,
                      artifact.displayName,
                    )
                  }
                >
                  Download {artifact.displayName} (
                  {Math.max(1, Math.round(artifact.sizeBytes / 1024))} KB)
                </button>
                <ArtifactPreview artifact={artifact} sessionId={id} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="inspector-section" aria-label="Recorded outcomes">
        <h3>Recorded outcomes</h3>
        <p>
          {finishedTurns.size} settled {finishedTurns.size === 1 ? "turn" : "turns"}
        </p>
        {failedCalls.length > 0 && (
          <details className="inspector-disclosure" open={Boolean(inspectedFailure) || undefined}>
            <summary>View failed tool calls ({failedCalls.length})</summary>
            <ul className="inspector-failures">
              {[...failedCalls].reverse().map((item, index) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="quiet-action"
                    data-inspector-failure={item.id}
                    onClick={() => {
                      failedCallJump.current = item.id;
                      setInspectedFailure(item.id);
                      setInspectorOpen(false);
                    }}
                  >
                    {index === 0 ? "Latest" : "Earlier"} · {item.text}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
        {activity.some((item) => item.kind === "tool" && item.details?.changedFileCount) && (
          <p>Reported edits are available in expanded tool rows.</p>
        )}
        <p className="field-help">Independent verification is unavailable in the session record.</p>
      </section>
      {session && <SessionOrganization preference={preference} onChange={onOrganize} />}
      {activity.length > 0 && (
        <details className="inspector-section inspector-disclosure">
          <summary>Export conversation</summary>
          <ConversationExport
            activity={activity}
            approvals={auditPermissions}
            configuration={reviewConfiguration}
          />
        </details>
      )}
    </>
  );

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

  async function handleFilesSelected(files: FileList | File[] | null) {
    if (!files || files.length === 0 || cloud || !session || stopped) return;
    setUploadingAttachment(true);
    setError("");
    try {
      for (const file of Array.from(files)) {
        const uploaded = await client.uploadAttachment(id, file);
        setDraftAttachments((prev) => [...prev, uploaded]);
      }
    } catch (reason) {
      setError(errorMessage(reason, "Could not upload attachment."));
    } finally {
      setUploadingAttachment(false);
    }
  }

  async function removeDraftAttachment(attachmentId: string) {
    setDraftAttachments((prev) => prev.filter((item) => item.id !== attachmentId));
    try {
      await client.deleteDraftAttachment(id, attachmentId);
    } catch {
      // Draft may already be expired or removed.
    }
  }

  async function downloadProtected(url: string, filename: string) {
    try {
      const blob = await client.downloadAuthenticatedFile(url);
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (reason) {
      setError(errorMessage(reason, "Could not download file."));
    }
  }

  const [usageRequest, setUsageRequest] = useState<{
    view: NonNullable<ReturnType<typeof usageCommand>>;
  }>();
  const requestedUsage =
    !pendingPrompt && !draftAttachments.length ? usageCommand(prompt) : undefined;

  async function send() {
    if (requestedUsage) {
      setUsageRequest({ view: requestedUsage });
      setPrompt("");
      saveDraft(draftKey, "");
      updateCachedDraft(id, "");
      return;
    }
    const pending = pendingPrompt;
    const text = pending?.text ?? prompt.trim();
    const attachmentIds = pending
      ? (pending.attachmentIds ?? [])
      : draftAttachments.map((item) => item.id);
    if (
      (!text && attachmentIds.length === 0) ||
      submittingPrompt.current ||
      busy ||
      uploadingAttachment ||
      (pending ? !canCheckPrompt : !canSend || settingPending.current)
    )
      return;
    if (!pending && !cloud) {
      const [policy, model] = recentModels(`rac-choice:${id}`);
      if (
        policy === "pin" &&
        (!configuration.current.revision ||
          !model ||
          configuration.current.availableModel !== model)
      ) {
        setConfigurationRefreshKey((key) => key + 1);
        setError("Review the pinned model before sending.");
        return;
      }
    }
    const requestId = pending?.requestId ?? makeRequestId();
    if (
      !pending &&
      !savePromptRequest({
        requestId,
        text,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      })
    ) {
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
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(pending && { reconcileOnly: true as const }),
        },
        configuration.current.modeRevision,
        configuration.current.revision,
      );
      savePromptRequest(null, requestId);
      setSentPrompt(text);
      saveText(lastPromptKey, text);
      setDraftAttachments([]);
      if (draftText(draftKey).trim() === text) {
        saveDraft(draftKey, "");
        updateCachedDraft(id, "");
      }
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
          ["cloud_rejected", "host_draining", "activation_pending", "runtime_capacity"].includes(
            reason.code ?? "",
          )) &&
        reason.code !== "cloud_pending" &&
        reason.code !== "idempotency_conflict" &&
        !missing;
      if (
        reason instanceof HostApiError &&
        ["stale_configuration", "settings_changed", "settings_unconfirmed"].includes(
          reason.code ?? "",
        )
      ) {
        setConfigurationRefreshKey((key) => key + 1);
      }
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
    if (!permission || !replayReady || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.respondToPermission(permission.permissionId, makeRequestId(), optionId, {
        sessionId: id,
        turnId: permission.turnId,
        requestedAt: permission.requestedAt,
      });
      setRequested(null);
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

  async function stop() {
    if (!activeTurn || !canCancel || busy) return;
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
    if (
      !cloudWorking ||
      cloud.awaitingFollowUp ||
      !canControlCloud ||
      !session?.nativeSessionId ||
      (cloud.state === "stopping" && !cloudStopCanRetry(cloud))
    )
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
    <main
      ref={workspace}
      className="workspace adaptive-workspace"
      style={theme.style}
      data-scheme={theme.scheme}
      data-theme-scope="workspace"
      data-harness={theme.identity}
      data-motion={theme.motion.animate}
      data-nav={desktopNavigation && !navigationCollapsed}
      data-inspector={desktopInspector && inspectorOpen}
      inert={modalOpen}
    >
      {desktopNavigation && !navigationCollapsed && (
        <aside className="adaptive-sidebar" {...platformTheme} inert={showApproval}>
          {navigation(() => {})}
        </aside>
      )}
      {!desktopNavigation && navigationOpen && !showApproval && (
        <WorkspaceSheet
          title="Browse sessions"
          className="adaptive-drawer"
          appearance={platformTheme}
          onClose={() => setNavigationOpen(false)}
        >
          <header className="adaptive-panel-header">
            <h2>Workspace</h2>
            <button
              type="button"
              className="quiet-action"
              aria-label="Close session navigation"
              onClick={() => setNavigationOpen(false)}
            >
              ×
            </button>
          </header>
          {navigation(() => setNavigationOpen(false))}
        </WorkspaceSheet>
      )}
      <div className="session-page">
        <header className="session-topbar" inert={showApproval}>
          <button
            type="button"
            className="quiet-action icon-button"
            aria-label={
              desktopNavigation
                ? navigationCollapsed
                  ? "Expand navigation"
                  : "Collapse navigation"
                : "Browse sessions"
            }
            aria-expanded={desktopNavigation ? !navigationCollapsed : navigationOpen}
            onClick={() =>
              desktopNavigation
                ? setNavigationCollapsed((value) => !value)
                : setNavigationOpen(true)
            }
          >
            <span aria-hidden="true">☰</span>
          </button>
          <button
            type="button"
            className="quiet-action icon-button home-control"
            aria-label="Back to sessions"
            onClick={onBack}
          >
            ←
          </button>
          {session && <RuntimeMark id={session.runtimeId} />}
          <div className="session-context">
            <div className="session-runtime">
              <span className="runtime-name">{agent}</span>
              {name !== visibleTitle && (
                <span className="context-project" title={name}>
                  {name}
                </span>
              )}

              {session && (
                <span className="execution-location">
                  {cloud ? (
                    "Cloud"
                  ) : (
                    <>
                      Local<span className="session-machine"> · {session.machineId}</span>
                    </>
                  )}
                </span>
              )}
            </div>
            <h1 title={visibleTitle}>{visibleTitle}</h1>
          </div>
          <div className="session-execution">
            <span className="connection" data-live={connected} data-sync-state={syncState}>
              <i />
              {connected
                ? cloud
                  ? "Host connected"
                  : "Live"
                : syncState === "offline"
                  ? "Offline"
                  : syncState === "gap"
                    ? "History gap"
                    : syncState === "failed"
                      ? "Failed"
                      : syncState === "last-known"
                        ? "Last known"
                        : "Reconnecting"}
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
          <div className="session-header-actions">
            <button
              type="button"
              className="quiet-action icon-button"
              ref={searchButton}
              aria-label="Search conversation"
              aria-expanded={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            >
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                aria-hidden="true"
              >
                <title>Search</title>
                <circle cx="10.5" cy="10.5" r="5.5" />
                <path d="m15 15 4 4" />
              </svg>
            </button>
            <button
              type="button"
              className="quiet-action icon-button"
              aria-label="Session details"
              data-inspector-toggle
              aria-expanded={inspectorOpen}
              onClick={() => {
                setInspectedFailure(undefined);
                setInspectorOpen((value) => !value);
              }}
            >
              <span aria-hidden="true">◫</span>
            </button>
          </div>
          {!connected && (
            <button
              type="button"
              className="quiet-action connection-retry"
              aria-label="Retry connection"
              title="Retry connection"
              onClick={() => {
                setError("");
                setRefresh((value) => value + 1);
              }}
            >
              <span aria-hidden="true">↻</span>
            </button>
          )}
        </header>
        {!cloud && session?.nativeOrigin === "resumed" && (
          <p className="session-origin">Resumed CLI session</p>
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
                onClick={() => {
                  setRequested(null);
                  setHiddenPermissionId("");
                }}
              >
                Review
              </button>
            </div>
          )}
        {searchOpen && (
          <div className="transcript-toolbar" inert={showApproval}>
            <label>
              <span className="sr-only">Find in conversation</span>
              <input
                type="search"
                ref={searchField}
                placeholder="Search transcript"
                value={search}
                onChange={(event) => {
                  setSearch(event.currentTarget.value);
                  setSearchIndex(-1);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setSearchOpen(false);
                    searchButton.current?.focus({ preventScroll: true });
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    moveSearch(event.shiftKey ? -1 : 1);
                  }
                }}
              />
            </label>
            {search.trim() && (
              <span className="search-results" role="status">
                {searchIndex >= 0 && searchResults.length > 1
                  ? `${searchIndex + 1} of ${searchResults.length}`
                  : `${searchResults.length} ${searchResults.length === 1 ? "match" : "matches"}`}
              </span>
            )}
            {searchResults.length > 0 && (
              <div className="search-actions">
                <button
                  type="button"
                  className="quiet-action"
                  aria-label="Previous match"
                  onClick={() => moveSearch(-1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  aria-label="Next match"
                  onClick={() => moveSearch(1)}
                >
                  ↓
                </button>
              </div>
            )}
            {latestError && (
              <button
                type="button"
                className="quiet-action"
                onClick={() => goToActivity(latestError.id)}
              >
                Latest issue
              </button>
            )}
          </div>
        )}
        {inspectedFailure && (
          <button
            type="button"
            className="quiet-action inspector-return"
            inert={showApproval || (desktopInspector && inspectorOpen)}
            onClick={() => setInspectorOpen(true)}
          >
            Back to session details
          </button>
        )}
        <div className="session-reading">
          <section
            inert={showApproval}
            className="activity"
            aria-label="Session activity"
            ref={transcript}
            onScroll={(event) => {
              const node = event.currentTarget;
              if (restoreReading.current) return;
              const follow = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
              savedReading.current = follow ? 0 : Math.max(1, node.scrollTop);
              updateCachedScroll(id, savedReading.current);
              setFollowStream(follow);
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
              {!activity.length && !showLegacyPrompt && !phase && !replayReady && (
                <div className="activity-empty" role="status">
                  <RuntimeMark id={session?.runtimeId ?? ""} />
                  <p>
                    {reachable ? "Restoring conversation…" : "Connecting to restore conversation…"}
                  </p>
                </div>
              )}
              {!activity.length && !showLegacyPrompt && !phase && replayReady && (
                <div className="activity-empty">
                  <RuntimeMark id={session?.runtimeId ?? ""} />
                  <h2>{cloud ? "Start a cloud task" : "Start a conversation"}</h2>
                  <p>
                    {cloud
                      ? "Describe a task to run on Command Code Cloud."
                      : `Send ${agent} a prompt for ${name}.`}
                  </p>
                  {!cloud && session && !stopped && !prompt && (
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={() => {
                        const draft = "Explain this project and how to run its tests.";
                        setPrompt(draft);
                        saveDraft(draftKey, draft);
                        composer.current?.focus();
                      }}
                    >
                      Draft a project overview request
                    </button>
                  )}
                </div>
              )}
              {activityRows.length > visibleRowCount && (
                <div className="earlier-activity-bar">
                  <button
                    type="button"
                    className="quiet-action"
                    onClick={() => setVisibleRowCount((count) => count + 120)}
                  >
                    Show earlier activity ({activityRows.length - visibleRowCount} more)
                  </button>
                </div>
              )}
              {(activityRows.length > visibleRowCount
                ? activityRows.slice(-visibleRowCount)
                : activityRows
              ).map(({ items, group }) => {
                const render = (item: (typeof activity)[number]) => (
                  <div
                    key={item.id}
                    className="activity-entry"
                    data-activity-id={item.id}
                    data-search-match={searchOpen && searchResults[searchIndex]?.id === item.id}
                    tabIndex={-1}
                  >
                    <ActivityItem
                      item={item}
                      timestamps={settings.timestamps}
                      toolDurations={settings.toolDurations}
                      activeToolClock={item.id === activeToolClock}
                      elapsed={settings.motion.elapsed}
                      detail={settings.detail}
                      actions={
                        item.kind === "error" ? (
                          <CopyText text={item.text} label="Copy error" />
                        ) : item.kind === "message" &&
                          latestResponseIds.has(item.id) &&
                          (item.turnId !== activeTurn ||
                            (item.turnId && finishedTurns.has(item.turnId))) ? (
                          <ResponseActions
                            activity={activity}
                            item={item}
                            configuration={reviewConfiguration}
                            status={
                              item.turnId
                                ? (responseStates.get(item.turnId) ?? "recorded")
                                : "recorded"
                            }
                          />
                        ) : undefined
                      }
                      runtimeName={agent}
                      streaming={Boolean(
                        phase === "streaming" &&
                          item.kind === "message" &&
                          item.turnId === activeTurn &&
                          item === activity.at(-1),
                      )}
                      liveTool={Boolean(
                        phase && item.kind === "tool" && item.turnId === activeTurn,
                      )}
                      toolGlyph={item.kind === "tool" ? theme.motion.profile.glyph : undefined}
                      toolMotion={
                        item.kind === "tool" && item.id === animatedTool
                          ? theme.motion.profile
                          : undefined
                      }
                    />
                  </div>
                );
                return group && items.length > 1 ? (
                  <details className="activity-group" key={items[0]?.id}>
                    <summary>{items.length} completed tool calls</summary>
                    {items.map(render)}
                  </details>
                ) : (
                  items.map(render)
                );
              })}
              {!connected && cloud && (
                <p className="timeline-note" role="status">
                  Cloud execution can continue while Fieldwork reconnects.
                </p>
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
        </div>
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
              <p className="approval-label">
                {agent} · {visibleTitle} · Approval needed
              </p>
              {settings.motion.elapsed && connected && replayReady && (
                <p className="approval-age">
                  Waiting <Elapsed since={permission.requestedAt} />
                </p>
              )}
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
        {cloud && session && (
          <>
            {cloud.deliveryUnconfirmed && !session.nativeSessionId && (
              <CloudRecovery
                projectId={session.projectId}
                disabled={!canControlCloud}
                attach={async (nativeSessionId) => {
                  applyCloudSnapshot(
                    await client.reconcileCloudSession(id, { action: "attach", nativeSessionId }),
                  );
                  savePromptRequest(null, pendingPrompt?.requestId);
                }}
              />
            )}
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
                  disabled={
                    !canControlCloud || (cloud.state === "stopping" && !cloudStopCanRetry(cloud))
                  }
                  onClick={() => void stopCloud()}
                >
                  {cloudStopCanRetry(cloud) ? "Request stop again" : "Stop cloud run"}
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
          inert={showApproval}
          onDragOver={(event) => {
            if (!cloud && event.dataTransfer.types.includes("Files")) event.preventDefault();
          }}
          onDrop={(event) => {
            if (cloud || !event.dataTransfer.files.length) return;
            event.preventDefault();
            void handleFilesSelected(event.dataTransfer.files);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept="image/*,application/pdf,.txt,.md,.csv,.json,.ts,.tsx,.js,.py,.log,.docx,.xlsx,.pptx,.zip,audio/*,video/*"
            onChange={(event) => {
              void handleFilesSelected(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
          {draftAttachments.length > 0 && (
            <ul className="composer-attachments" aria-label="Pending attachments">
              {draftAttachments.map((att) => (
                <li key={att.id} className="attachment-chip">
                  <span>
                    {att.displayName} · {Math.max(1, Math.round(att.sizeBytes / 1024))} KB ·{" "}
                    {att.disposition === "model-image"
                      ? "Image"
                      : att.disposition === "embedded-context"
                        ? "Text"
                        : "Staged"}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${att.displayName}`}
                    onClick={() => void removeDraftAttachment(att.id)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <label className="sr-only" htmlFor="prompt">
            {cloud ? "Cloud task" : "Message the agent"}
          </label>
          <div className="composer-input-row">
            {!cloud && (
              <button
                type="button"
                className="quiet-action icon-button attach-button"
                aria-label="Attach files or media"
                disabled={!session || stopped || uploadingAttachment}
                onClick={() => fileInputRef.current?.click()}
              >
                +
              </button>
            )}
            <textarea
              id="prompt"
              ref={composer}
              value={session ? prompt : ""}
              onChange={(event) => {
                setPrompt(event.target.value);
                saveDraft(draftKey, event.target.value);
                updateCachedDraft(id, event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" && /^\/[^\s]*$/.test(event.currentTarget.value)) {
                  const match = event.currentTarget.form?.querySelector<HTMLElement>(
                    ".slash-suggestions button",
                  );
                  if (match) {
                    event.preventDefault();
                    match.focus();
                  }
                }
                if (
                  event.key !== "Enter" ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  event.shiftKey ||
                  event.altKey ||
                  event.repeat ||
                  (!event.ctrlKey && !event.metaKey && matchMedia("(pointer: coarse)").matches)
                )
                  return;
                if (
                  !requestedUsage &&
                  event.currentTarget.value.startsWith("/") &&
                  !event.ctrlKey &&
                  !event.metaKey
                )
                  return;
                event.preventDefault();
                void send();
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
              rows={1}
              disabled={!session || stopped}
              maxLength={cloud ? cloudPromptLimit : undefined}
              aria-describedby={cloud ? "cloud-composer-note" : undefined}
            />
            {!cloud && activeTurn && runtime?.capabilities?.interaction.cancel !== false && (
              <button
                type="button"
                className="stop-button"
                disabled={!canCancel || busy || session?.status === "stopping"}
                onClick={() => void stop()}
              >
                Stop
              </button>
            )}
            {requestedUsage ? (
              <button type="submit" className="secondary">
                Show usage
              </button>
            ) : cloud ? (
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
              (!activeTurn || pendingPrompt) && (
                <button
                  className="send-button"
                  type="submit"
                  aria-label={pendingPrompt ? "Check submission" : "Send prompt"}
                  disabled={
                    pendingPrompt
                      ? !canCheckPrompt
                      : (!prompt.trim() && draftAttachments.length === 0) ||
                        !canSend ||
                        busy ||
                        uploadingAttachment
                  }
                >
                  ↑
                </button>
              )
            )}
          </div>
          {!cloud && session?.nativeSessionId && !stopped && !showApproval && (
            <div className="adaptive-composer-bar">
              <SessionTools
                key={session.id}
                sessionId={id}
                runtimeId={session.runtimeId}
                disabled={busy || Boolean(activeTurn) || !connected}
                draft={prompt}
                onMode={setObservedMode}
                onModel={setSelectedModel}
                onPending={onConfigurationPending}
                onPinBlocked={setPinBlocked}
                onConfigurationRevision={onConfigurationRevision}
                refreshKey={configurationRefreshKey}
                onCommand={(command) => {
                  setPrompt(command);
                  saveDraft(draftKey, command);
                  requestAnimationFrame(() => composer.current?.focus());
                }}
              />
            </div>
          )}
        </form>
        <div className="session-footer" inert={showApproval}>
          {session && (
            <button
              type="button"
              className="quiet-action session-files"
              onClick={() => {
                setInspectedFailure(undefined);
                setFocusFiles(true);
                setInspectorOpen(true);
                void refreshFiles();
              }}
            >
              Files
            </button>
          )}
          {!followStream && !showApproval && (
            <button
              type="button"
              className="latest-button quiet-action"
              aria-label="Jump to latest"
              onClick={() => {
                restoreReading.current = 0;
                savedReading.current = 0;
                setFollowStream(true);
              }}
            >
              <span aria-hidden="true">↓</span>
            </button>
          )}
          {session && (
            <UsageMonitor
              key={session.id}
              client={client}
              runtimeId={cloud ? "command-code-cloud" : session.runtimeId}
              usage={usage}
              connected={connected && !stopped}
              request={usageRequest}
              settings={settings}
              systemScheme={systemScheme}
              runtimes={runtimes}
              sessionIdentity={theme.identity}
            />
          )}
        </div>
      </div>
      {desktopInspector && inspectorOpen && !showApproval && (
        <aside className="adaptive-inspector" aria-label="Session details">
          {inspectorHeader}
          {inspectorContent}
        </aside>
      )}
      {!desktopInspector && inspectorOpen && !showApproval && (
        <WorkspaceSheet
          title="Session details"
          className="adaptive-inspector-sheet session-inspector-sheet"
          header={{ mark: inspectorMark }}
          onClose={() => setInspectorOpen(false)}
        >
          {inspectorContent}
        </WorkspaceSheet>
      )}
    </main>
  );
}
