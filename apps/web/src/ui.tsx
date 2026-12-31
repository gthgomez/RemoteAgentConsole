import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { HostApiError, makeRequestId } from "@remote-agent-console/client-sdk";
import {
  type Capacity,
  type CloudCreate,
  cloudCreateSchema,
  nativeSessionBusyCode,
} from "@remote-agent-console/contracts";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  readSessionPreferences,
  type SessionOrganizing,
  saveSessionPreferences,
  sessionPreference,
  useSessionBrowserState,
  WorkspaceNavigation,
} from "./adaptive-navigation";
import { platformPresentation, presentation, useAppearance } from "./appearance";
import { cloudPreferencesKey } from "./cloud-ui";
import { Dashboard } from "./dashboard";
import { useDelivery } from "./inbox";
import { useSessionActivity } from "./session-activity";
import {
  type LauncherIntent,
  type LaunchRequest,
  launchExecutionKey,
  launchPreferenceKey,
  launchTaskKey,
  preferredAgentKey,
  preferredProjectKey,
  SessionLauncher,
} from "./session-launcher";
import { SessionWorkspace } from "./session-workspace";
import {
  authenticationRequiredEvent,
  client,
  errorMessage,
  FieldworkMark,
  saveDraft,
  saveText,
  storageText,
} from "./workspace";
import { WorkspaceSettings } from "./workspace-settings";

type Overlay = LauncherIntent | "settings";
type LaunchAttempt = { requestId: string; execution?: CloudCreate };

function readLaunchAttempt(key: string): LaunchAttempt | undefined {
  if (!key) return;
  const raw = storageText(key);
  if (!raw) return;
  try {
    const stored: unknown = JSON.parse(raw);
    if (
      !stored ||
      typeof stored !== "object" ||
      !("requestId" in stored) ||
      typeof stored.requestId !== "string" ||
      !stored.requestId
    )
      return;
    const execution = cloudCreateSchema.safeParse(
      "execution" in stored ? stored.execution : undefined,
    );
    return { requestId: stored.requestId, ...(execution.success && { execution: execution.data }) };
  } catch {
    // Local launches from the previous app version stored only the request ID.
    return { requestId: raw };
  }
}

function overlayFromHistory(): Overlay | null {
  const value: unknown = history.state?.fieldworkOverlay;
  return value === "new" || value === "resume" || value === "settings" ? value : null;
}

function sessionIdFromPath() {
  try {
    return decodeURIComponent(location.pathname.match(/^\/sessions\/([^/]+)\/?$/)?.[1] ?? "");
  } catch {
    return "";
  }
}

function Brand() {
  return (
    <div className="brand">
      <FieldworkMark className="brand-mark" />
      <div>
        <h1>Fieldwork</h1>
        <p>Remote Agent Console</p>
      </div>
    </div>
  );
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [capacity, setCapacity] = useState<Capacity | null>(null);
  const [sessionId, setSessionId] = useState(sessionIdFromPath);
  const [preferences, setPreferences] = useState(readSessionPreferences);
  const [loading, setLoading] = useState(true);
  const [hostOnline, setHostOnline] = useState(false);
  const [launchWithPrompt, setLaunchWithPrompt] = useState(false);
  const [error, setError] = useState("");
  const [launchFeedback, setLaunchFeedback] = useState("");
  const dashboardBrowser = useSessionBrowserState();
  const [pairingRequired, setPairingRequired] = useState(false);
  const [overlay, setOverlay] = useState(overlayFromHistory);
  const [createPending, setCreatePending] = useState(false);
  const submitting = useRef(false);
  const launchOverlay = useRef<unknown>(null);
  const launchReceipts = useRef(new Map<string, LaunchAttempt>());
  const [refresh, setRefresh] = useState(0);
  const { settings, setSettings, systemScheme } = useAppearance();
  const theme = platformPresentation(settings, systemScheme);
  const chromeColor = theme.style["--background"];
  useSessionActivity(sessions, hostOnline && !pairingRequired);
  useDelivery(hostOnline && !pairingRequired && !loading);

  useEffect(() => {
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      meta.content = chromeColor;
    }
  }, [chromeColor]);

  useEffect(() => {
    const showPairing = () => {
      setPairingRequired(true);
      setLoading(false);
    };
    const navigate = () => {
      const next = overlayFromHistory();
      if (history.state?.fieldworkOverlayId !== launchOverlay.current) launchOverlay.current = null;
      setSessionId(sessionIdFromPath());
      setRefresh((value) => value + 1);
      setOverlay(next);
      setError("");
    };
    window.addEventListener(authenticationRequiredEvent, showPairing);
    window.addEventListener("popstate", navigate);
    return () => {
      window.removeEventListener(authenticationRequiredEvent, showPairing);
      window.removeEventListener("popstate", navigate);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The refresh counter requests a new host snapshot.
  useEffect(() => {
    if (pairingRequired) return;
    let alive = true;
    let pending = false;
    let watchingSlots = false;
    function applyDirectory(s: Awaited<ReturnType<typeof client.getSessionDirectory>>) {
      setSessions(s.sessions);
      setCapacity(s.capacity);
      watchingSlots = Boolean(s.capacity?.running || s.capacity?.reserved || s.capacity?.queued);
    }
    async function update(slotsOnly = false) {
      if (pending) return;
      pending = true;
      try {
        if (slotsOnly) {
          const s = await client.getSessionDirectory();
          if (!alive) return;
          applyDirectory(s);
          setHostOnline(true);
          return;
        }
        const [p, r, s] = await Promise.all([
          client.getProjectDirectory(),
          client.getRuntimes(),
          client.getSessionDirectory(),
        ]);
        if (!alive) return;
        setProjects(p.projects);
        setLaunchWithPrompt(p.launchWithPrompt === true);
        setRuntimes(r);
        applyDirectory(s);
        setHostOnline(true);
      } catch (reason) {
        if (!alive) return;
        setHostOnline(false);
        if (reason instanceof HostApiError && reason.status === 401) setPairingRequired(true);
      } finally {
        if (alive) setLoading(false);
        pending = false;
      }
    }
    const visibleUpdate = () => {
      if (!document.hidden) void update();
    };
    const offline = () => setHostOnline(false);
    void update();
    let tick = 0;
    const timer = window.setInterval(() => {
      if (++tick % 5 === 0) visibleUpdate();
      else if (watchingSlots && !document.hidden && !sessionIdFromPath()) void update(true);
    }, 3000);
    window.addEventListener("online", visibleUpdate);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visibleUpdate);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("online", visibleUpdate);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visibleUpdate);
    };
  }, [pairingRequired, refresh]);

  const showOverlay = useCallback((value: Overlay) => {
    if (overlayFromHistory() === value) return;
    setError("");
    history.pushState(
      { fieldworkOverlay: value, fieldworkOverlayId: makeRequestId() },
      "",
      location.href,
    );
    setOverlay(value);
  }, []);

  useEffect(() => {
    const shortcut = () => {
      if (
        !hostOnline ||
        pairingRequired ||
        loading ||
        sessionId ||
        overlay ||
        location.pathname !== "/"
      )
        return;
      const intent = location.hash.slice(1);
      if (intent !== "new" && intent !== "resume") return;
      history.replaceState(history.state, "", "/");
      showOverlay(intent);
    };
    shortcut();
    window.addEventListener("hashchange", shortcut);
    return () => window.removeEventListener("hashchange", shortcut);
  }, [hostOnline, pairingRequired, loading, sessionId, overlay, showOverlay]);

  function closeOverlay() {
    if (overlayFromHistory()) history.back();
    else setOverlay(null);
  }

  function openSession(id: string) {
    if (id === sessionId) {
      if (overlay) closeOverlay();
      return;
    }
    const url = id ? `/sessions/${encodeURIComponent(id)}` : "/";
    if (overlayFromHistory()) history.replaceState({}, "", url);
    else history.pushState({}, "", url);
    setOverlay(null);
    setSessionId(id);
    setRefresh((value) => value + 1);
  }

  async function launch(input: LaunchRequest) {
    if (submitting.current || !hostOnline) return undefined;
    submitting.current = true;
    setCreatePending(true);
    setError("");
    setLaunchFeedback("");
    const dialogId: unknown = history.state?.fieldworkOverlayId;
    launchOverlay.current = dialogId;
    const stillOpen = () =>
      Boolean(dialogId) &&
      launchOverlay.current === dialogId &&
      history.state?.fieldworkOverlayId === dialogId;
    const { draftPrompt: explicitDraft, templateDraftKey, ...selection } = input;
    const legacyDraft = !input.execution && !launchWithPrompt ? input.initialPrompt : undefined;
    const draftPrompt = explicitDraft ?? legacyDraft;
    const request = { ...selection, ...(legacyDraft && { initialPrompt: undefined }) };
    const directCloud = input.initialPrompt !== undefined && input.execution;
    const fingerprint = JSON.stringify(
      directCloud
        ? { ...request, execution: { location: "cloud", baseBranch: directCloud.baseBranch } }
        : request,
    );
    let receiptKey = "";
    let checkingCloudReceipt = false;
    try {
      if (globalThis.crypto?.subtle) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fingerprint));
        receiptKey = `rac-launch:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      }
      const previous = launchReceipts.current.get(fingerprint) ?? readLaunchAttempt(receiptKey);
      const attempt = previous ?? {
        requestId: makeRequestId(),
        ...(input.execution && { execution: input.execution }),
      };
      launchReceipts.current.set(fingerprint, attempt);
      if (receiptKey) saveText(receiptKey, JSON.stringify(attempt));
      const execution = attempt.execution ?? input.execution;
      checkingCloudReceipt = Boolean(directCloud && previous);
      const result = await client.createSession(
        {
          requestId: attempt.requestId,
          ...request,
          ...(execution && { execution }),
          ...(checkingCloudReceipt && { reconcileOnly: true }),
        },
        AbortSignal.timeout(45_000),
      );
      launchReceipts.current.delete(fingerprint);
      if (receiptKey) saveText(receiptKey, "");
      if (overlay === "new") {
        if (draftPrompt) saveDraft(`rac-draft:${result.id}`, draftPrompt);
        if (input.execution) {
          if (input.initialPrompt && result.nativeSessionId && !result.cloud?.deliveryUnconfirmed) {
            saveDraft(launchPreferenceKey(result.machineId, "cloud"), input.projectId);
            saveDraft(launchExecutionKey(result.machineId), "cloud");
            saveDraft(
              cloudPreferencesKey(result.machineId, input.projectId),
              JSON.stringify(execution?.settings ?? {}),
            );
          }
        } else {
          saveDraft(preferredAgentKey, input.runtimeId);
          saveDraft(preferredProjectKey, input.projectId);
          saveDraft(launchPreferenceKey(result.machineId, "local"), input.projectId);
          saveDraft(launchExecutionKey(result.machineId), "local");
        }
        const draftKey = templateDraftKey ?? launchTaskKey;
        const submitted = draftPrompt ?? input.initialPrompt ?? "";
        if (storageText(draftKey) === (templateDraftKey ? `!${submitted}` : submitted))
          saveText(draftKey, "");
      }
      setSessions((items) => [result, ...items.filter((item) => item.id !== result.id)]);
      if (stillOpen()) openSession(result.id);
      else setLaunchFeedback("Session opened. It is available in Your sessions.");
    } catch (reason) {
      let message =
        "The host could not confirm the launch. Retry the same selection to check the original request.";
      if (
        reason instanceof HostApiError &&
        reason.code &&
        ![
          "invalid_response",
          "cloud_pending",
          "cloud_outcome_unknown",
          "cloud_request_in_progress",
          "cloud_receipt_missing",
        ].includes(reason.code)
      ) {
        if (
          !directCloud ||
          (reason.code === "cloud_rejected" && reason.status < 500) ||
          (reason.code === "validation_error" && !checkingCloudReceipt)
        ) {
          launchReceipts.current.delete(fingerprint);
          if (receiptKey) saveText(receiptKey, "");
        }
        message = errorMessage(reason, "Could not open session");
      }
      if (reason instanceof HostApiError && reason.code === "cloud_receipt_missing")
        message = reason.message;
      if (stillOpen()) {
        if (
          input.nativeSessionId &&
          reason instanceof HostApiError &&
          reason.code === nativeSessionBusyCode
        )
          return nativeSessionBusyCode;
        setError(message);
      } else setLaunchFeedback(message);
    } finally {
      submitting.current = false;
      launchOverlay.current = null;
      setCreatePending(false);
    }
    return undefined;
  }

  if (pairingRequired) return <PairingPage theme={theme} />;
  if (loading) {
    const neutral = presentation(settings, systemScheme);
    return (
      <main
        className="workspace loading"
        {...(sessionId ? { style: neutral.style, "data-scheme": neutral.scheme } : theme)}
      >
        <div className="startup-status" role="status">
          {!sessionId && <Brand />}
          <p>{sessionId ? "Connecting to your session." : "Connecting to your host."}</p>
        </div>
      </main>
    );
  }

  const hostname =
    sessions[0]?.machineId ??
    (["127.0.0.1", "localhost"].includes(location.hostname) ? "Local host" : location.hostname);
  const dialogs =
    overlay === "settings" ? (
      <WorkspaceSettings
        theme={theme}
        settings={settings}
        onChange={setSettings}
        onClose={closeOverlay}
      />
    ) : (
      overlay && (
        <SessionLauncher
          key={overlay}
          intent={overlay}
          theme={theme}
          settings={settings}
          systemScheme={systemScheme}
          projects={projects}
          runtimes={runtimes}
          sessions={sessions}
          hostname={hostname}
          online={hostOnline}
          error={error}
          pending={createPending}
          onClose={closeOverlay}
          onOpen={openSession}
          onLaunch={launch}
        />
      )
    );

  if (sessionId) {
    function organize(value: SessionOrganizing) {
      const next = { ...preferences, [sessionId]: value };
      const saved = saveSessionPreferences(next);
      if (saved) setPreferences(next);
      return saved;
    }
    return (
      <>
        <SessionWorkspace
          key={sessionId}
          id={sessionId}
          initial={sessions.find((item) => item.id === sessionId)}
          projects={projects}
          runtimes={runtimes}
          settings={settings}
          systemScheme={systemScheme}
          platformTheme={theme}
          preference={sessionPreference(preferences, sessionId)}
          onOrganize={organize}
          onBack={() => openSession("")}
          navigation={(onClose) => (
            <WorkspaceNavigation
              projects={projects}
              runtimes={runtimes}
              sessions={sessions}
              sessionId={sessionId}
              hostOnline={hostOnline}
              preferences={preferences}
              scheme={theme["data-scheme"]}
              onSelect={(id) => {
                onClose();
                openSession(id);
              }}
              onHome={(destination) => {
                onClose();
                if (destination === "settings") showOverlay("settings");
                else openSession("");
              }}
              onNew={() => {
                onClose();
                showOverlay("new");
              }}
              onResume={() => {
                onClose();
                showOverlay("resume");
              }}
            />
          )}
          modalOpen={overlay !== null}
          concurrentLocalSessions={hostOnline ? sessions : []}
        />
        {dialogs}
      </>
    );
  }

  return (
    <div className="workspace" {...theme}>
      <Dashboard
        capacity={capacity}
        projects={projects}
        runtimes={runtimes}
        sessions={sessions}
        preferences={preferences}
        hostOnline={hostOnline}
        hostname={hostname}
        settings={settings}
        systemScheme={systemScheme}
        onSelect={openSession}
        onNew={() => showOverlay("new")}
        onResume={() => showOverlay("resume")}
        onSettings={() => showOverlay("settings")}
        onRetry={() => setRefresh((value) => value + 1)}
        browserState={dashboardBrowser}
        launchNote={createPending ? "Opening session…" : launchFeedback}
      />
      {dialogs}
    </div>
  );
}

function PairingPage({ theme }: { theme: ReturnType<typeof platformPresentation> }) {
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState("Android phone");
  const [error, setError] = useState("");
  const [pairing, setPairing] = useState(false);

  async function pairDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setPairing(true);
    try {
      await client.pairDevice(code.trim(), deviceName.trim());
      window.location.reload();
    } catch (reason) {
      setError(errorMessage(reason, "Device pairing failed"));
    } finally {
      setPairing(false);
    }
  }

  return (
    <main className="workspace" {...theme}>
      <div className="shell pairing-page">
        <header className="topbar">
          <Brand />
        </header>
        <section className="pairing-card" aria-labelledby="pairing-title">
          <h2 id="pairing-title">Connect this device</h2>
          <p>Enter the one-time pairing code shown on your Windows host.</p>
          <form className="pairing-form" onSubmit={(event) => void pairDevice(event)}>
            <label htmlFor="pairing-code">Pairing code</label>
            <input
              autoComplete="one-time-code"
              autoCapitalize="characters"
              id="pairing-code"
              maxLength={9}
              onChange={(event) => setCode(event.target.value)}
              required
              value={code}
            />
            <label htmlFor="device-name">Device name</label>
            <input
              autoComplete="off"
              id="device-name"
              maxLength={80}
              onChange={(event) => setDeviceName(event.target.value)}
              required
              value={deviceName}
            />
            {error && (
              <p className="error-banner" role="alert">
                {error}
              </p>
            )}
            <button className="primary" disabled={pairing} type="submit">
              {pairing ? "Pairing…" : "Pair device"}
            </button>
          </form>
        </section>
      </div>
    </main>
  );
}
