import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { HostApiError, makeRequestId } from "@remote-agent-console/client-sdk";
import type { CodexExecutionSettings } from "@remote-agent-console/contracts";
import { type CloudCreate, cloudIsWorking } from "@remote-agent-console/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  readSessionPreferences,
  type SessionOrganizing,
  saveSessionPreferences,
  sessionInArchive,
  sessionPreference,
  WorkspaceNavigation,
} from "./adaptive-navigation";
import { AppearancePanel, presentation, runtimeName, useAppearance } from "./appearance";
import { CloudCreation, cloudStateText } from "./cloud-ui";
import { CodexLaunchSettings } from "./codex-launch-settings";
import { SessionWorkspace } from "./session-workspace";
import { UpdatesPanel } from "./updates-panel";
import {
  authenticationRequiredEvent,
  client,
  errorMessage,
  formatDate,
  projectName,
  RuntimeMark,
  statusText,
  storageText,
  useModalFocus,
} from "./workspace";

type DashboardView = "sessions" | "runtimes" | "appearance";
const activeStates = new Set(["running", "waiting_permission", "waiting_input", "stopping"]);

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
      <div className="brand-mark" aria-hidden="true">
        F
      </div>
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
  const [sessionId, setSessionId] = useState(sessionIdFromPath);
  const [preferences, setPreferences] = useState(readSessionPreferences);
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [view, setView] = useState<DashboardView>("sessions");
  const [filters, setFilters] = useState({ runtime: "", project: "", status: "", execution: "" });
  const [loading, setLoading] = useState(true);
  const [hostOnline, setHostOnline] = useState(false);
  const [error, setError] = useState("");
  const [pairingRequired, setPairingRequired] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createPending, setCreatePending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { settings, setSettings, systemScheme } = useAppearance();
  const theme = presentation(settings, systemScheme);

  useEffect(() => {
    const showPairing = () => {
      setPairingRequired(true);
      setLoading(false);
    };
    const navigate = () => setSessionId(sessionIdFromPath());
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
    async function update() {
      if (pending) return;
      pending = true;
      try {
        const [p, r, s] = await Promise.all([
          client.getProjects(),
          client.getRuntimes(),
          client.getSessions(),
        ]);
        if (!alive) return;
        setProjects(p);
        setRuntimes(r);
        setSessions(s);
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
    const timer = window.setInterval(visibleUpdate, 15_000);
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

  function openSession(id: string) {
    if (id === sessionId) return;
    history.pushState({}, "", id ? `/sessions/${encodeURIComponent(id)}` : "/");
    setSessionId(id);
    if (!id) setRefresh((value) => value + 1);
  }

  async function createSession(
    projectId: string,
    runtimeId: string,
    nativeSessionId?: string,
    execution?: CloudCreate,
    codexExecution?: CodexExecutionSettings,
  ) {
    if (createPending) return;
    setCreatePending(true);
    setError("");
    try {
      const result = await client.createSession({
        requestId: makeRequestId(),
        projectId,
        runtimeId,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(execution ? { execution } : {}),
        ...(codexExecution && { codexExecution }),
      });
      setSessions((items) => [result, ...items.filter((item) => item.id !== result.id)]);
      setCreating(false);
      openSession(result.id);
    } catch (reason) {
      setError(errorMessage(reason, "Could not open session"));
    } finally {
      setCreatePending(false);
    }
  }

  if (pairingRequired) return <PairingPage theme={theme} />;
  if (loading) {
    return (
      <main className="workspace loading" style={theme.style}>
        <p role="status">Connecting to your host…</p>
      </main>
    );
  }
  const createDialog = creating && (
    <CreateSessionDialog
      projects={projects}
      runtimes={runtimes}
      error={error}
      pending={createPending}
      onClose={() => {
        setCreating(false);
        setError("");
      }}
      onCreate={(projectId, runtimeId, nativeSessionId, execution, codexExecution) =>
        void createSession(projectId, runtimeId, nativeSessionId, execution, codexExecution)
      }
    />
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
          preference={sessionPreference(preferences, sessionId)}
          onOrganize={organize}
          onBack={() => {
            setView("sessions");
            openSession("");
          }}
          navigation={(onClose) => (
            <WorkspaceNavigation
              projects={projects}
              runtimes={runtimes}
              sessions={sessions}
              sessionId={sessionId}
              hostOnline={hostOnline}
              preferences={preferences}
              onSelect={(id) => {
                onClose();
                openSession(id);
              }}
              onHome={(view) => {
                onClose();
                setView(view);
                openSession("");
              }}
              onNew={() => {
                onClose();
                setCreating(true);
              }}
            />
          )}
          modalOpen={creating}
          concurrentLocalSessions={hostOnline ? sessions : []}
        />
        <div className="adaptive-dialog-theme" style={theme.style} data-scheme={theme.scheme}>
          {createDialog}
        </div>
      </>
    );
  }

  const runtimeById = new Map(runtimes.map((runtime) => [runtime.id, runtime]));
  const hasCloudSessions = sessions.some(({ cloud }) => cloud);
  const states = new Map(
    sessions.map((item) => [
      item.cloud?.state ?? item.status,
      item.cloud ? cloudStateText(item.cloud.state) : statusText(item.status),
    ]),
  );
  const visibleSessions = sessions
    .filter(
      (item) =>
        sessionInArchive(item, sessionPreference(preferences, item.id), archived, hostOnline) &&
        (!query.trim() ||
          [
            sessionPreference(preferences, item.id)?.name,
            item.title,
            item.cloud?.repository,
            projectName(item.projectId, projects),
            runtimeName(item.runtimeId),
          ].some((value) =>
            value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
          )) &&
        (!filters.runtime || item.runtimeId === filters.runtime) &&
        (!filters.project || item.projectId === filters.project) &&
        (!filters.status || (item.cloud?.state ?? item.status) === filters.status) &&
        (!filters.execution || (item.cloud?.location ?? "local") === filters.execution),
    )
    .sort((a, b) => {
      const priority = (item: SessionSummary) => {
        if (!hostOnline) return 0;
        if (item.cloud) return Number(cloudIsWorking(item.cloud.state));
        return item.status === "waiting_permission" ? 2 : Number(activeStates.has(item.status));
      };
      return (
        priority(b) - priority(a) ||
        Number(Boolean(sessionPreference(preferences, b.id)?.pinned)) -
          Number(Boolean(sessionPreference(preferences, a.id)?.pinned)) ||
        b.updatedAt.localeCompare(a.updatedAt)
      );
    });
  const hostname = sessions[0]?.machineId ?? location.hostname.split(".")[0];

  return (
    <div className="workspace" style={theme.style} data-scheme={theme.scheme}>
      <div className="shell dashboard" inert={creating}>
        <header className="topbar">
          <Brand />
          <div className="host-identity">
            <strong>{hostname}</strong>
            <span className="connection" data-live={hostOnline}>
              <i />
              {hostOnline ? "Host online" : "Host unavailable"}
            </span>
          </div>
        </header>
        <nav className="workspace-nav" aria-label="Workspace">
          {(["sessions", "runtimes", "appearance"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-current={tab === view ? "page" : undefined}
              onClick={() => setView(tab)}
            >
              {tab[0]?.toUpperCase()}
              {tab.slice(1)}
            </button>
          ))}
        </nav>
        <main className="dashboard-content">
          {!hostOnline && (
            <div className="notice" role="status">
              <span>Could not reach your host. Session status may be out of date.</span>
              <button
                type="button"
                className="text-button"
                onClick={() => setRefresh((value) => value + 1)}
              >
                Retry
              </button>
            </div>
          )}
          {view === "runtimes" && <RuntimesPanel runtimes={runtimes} />}
          {view === "appearance" && (
            <>
              <AppearancePanel value={settings} onChange={setSettings} runtimes={runtimes} />
              <UpdatesPanel />
            </>
          )}
          {view === "sessions" && (
            <>
              <div className="section-heading">
                <h2>Your sessions</h2>
                <button
                  type="button"
                  className="primary"
                  disabled={!hostOnline}
                  onClick={() => setCreating(true)}
                >
                  <span aria-hidden="true">＋</span> New session
                </button>
              </div>
              {sessions.length > 0 && (
                <div className="dashboard-search">
                  <label>
                    Find a session
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.currentTarget.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="quiet-action"
                    aria-pressed={archived}
                    onClick={() => setArchived((value) => !value)}
                  >
                    {archived ? "Show recent" : "Show archived"}
                  </button>
                </div>
              )}
              {sessions.length > 0 && (
                <fieldset className={hasCloudSessions ? "filters with-execution" : "filters"}>
                  <legend className="sr-only">Filter sessions</legend>
                  <label>
                    Agent
                    <select
                      value={filters.runtime}
                      onChange={(event) => setFilters({ ...filters, runtime: event.target.value })}
                    >
                      <option value="">All</option>
                      {runtimes.map((runtime) => (
                        <option value={runtime.id} key={runtime.id}>
                          {runtime.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Project
                    <select
                      value={filters.project}
                      onChange={(event) => setFilters({ ...filters, project: event.target.value })}
                    >
                      <option value="">All</option>
                      {projects.map((project) => (
                        <option value={project.id} key={project.id}>
                          {project.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Status
                    <select
                      value={filters.status}
                      onChange={(event) => setFilters({ ...filters, status: event.target.value })}
                    >
                      <option value="">All</option>
                      {[...states]
                        .sort(([a], [b]) => a.localeCompare(b))
                        .map(([status, label]) => (
                          <option value={status} key={status}>
                            {label}
                          </option>
                        ))}
                    </select>
                  </label>
                  {hasCloudSessions && (
                    <label>
                      Execution
                      <select
                        value={filters.execution}
                        onChange={(event) =>
                          setFilters({ ...filters, execution: event.target.value })
                        }
                      >
                        <option value="">All</option>
                        <option value="local">Local</option>
                        <option value="cloud">Cloud</option>
                      </select>
                    </label>
                  )}
                </fieldset>
              )}
              <section className="session-list" aria-label="Sessions">
                {visibleSessions.map((item) => {
                  const runtime = runtimeById.get(item.runtimeId);
                  const itemTheme = presentation(
                    {
                      ...settings,
                      scheme: theme.scheme,
                      mode: settings.mode === "custom" ? "custom" : "unified",
                    },
                    systemScheme,
                    runtime,
                    item.runtimeId,
                  );
                  const project = projectName(item.projectId, projects, item.projectDisplayName);
                  const preference = sessionPreference(preferences, item.id);
                  const title =
                    preference?.name || item.title || storageText(`rac-last-prompt:${item.id}`);
                  const context = item.cloud?.repository ?? project;
                  const executionState = item.cloud?.state ?? item.status;
                  const executionLabel = item.cloud
                    ? item.cloud.deliveryUnconfirmed
                      ? "Delivery unconfirmed"
                      : cloudStateText(item.cloud.state)
                    : statusText(item.status);
                  return (
                    <button
                      type="button"
                      className="session-row"
                      key={item.id}
                      onClick={() => openSession(item.id)}
                      style={itemTheme.style}
                      data-scheme={itemTheme.scheme}
                    >
                      <RuntimeMark id={item.runtimeId} />
                      <span className="session-copy">
                        <span className="session-runtime">
                          <span className="runtime-name">
                            {runtimeName(item.runtimeId, runtime)}
                          </span>
                          <span className="execution-location">
                            {item.cloud ? "Cloud" : "Local"}
                          </span>
                        </span>
                        <strong>
                          {preference?.pinned && (
                            <span role="img" aria-label="Pinned">
                              ✦{" "}
                            </span>
                          )}
                          {title || context}
                        </strong>
                        {title && <span className="session-preview">{context}</span>}
                        <small>
                          {item.cloud && (item.cloud.lastSyncAt ? "Checked " : "Saved ")}
                          <time dateTime={item.cloud?.lastSyncAt ?? item.updatedAt}>
                            {formatDate.format(new Date(item.cloud?.lastSyncAt ?? item.updatedAt))}
                          </time>
                          {!item.cloud && runtime && !runtime.installed && " · Runtime unavailable"}
                        </small>
                      </span>
                      <span
                        className="session-state"
                        data-status={
                          hostOnline && !item.cloud?.deliveryUnconfirmed
                            ? executionState
                            : undefined
                        }
                      >
                        {hostOnline ? executionLabel : "Status unknown"}
                      </span>
                    </button>
                  );
                })}
                {!visibleSessions.length && (
                  <div className="empty-state">
                    <strong>{sessions.length ? "No matching sessions" : "No sessions yet"}</strong>
                    <p>
                      {sessions.length
                        ? "Clear a filter to see more sessions."
                        : "Start a session by choosing a project and an agent."}
                    </p>
                  </div>
                )}
              </section>
            </>
          )}
        </main>
      </div>
      {createDialog}
    </div>
  );
}

function PairingPage({ theme }: { theme: ReturnType<typeof presentation> }) {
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
    <main className="workspace" style={theme.style} data-scheme={theme.scheme}>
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

function RuntimesPanel({ runtimes }: { runtimes: RuntimeSummary[] }) {
  return (
    <section className="settings-panel" aria-labelledby="runtimes-title">
      <h2 id="runtimes-title">Runtimes</h2>
      {!runtimes.length && <p>Runtime availability will appear when the host connects.</p>}
      <ul className="runtime-list">
        {runtimes.map((runtime) => (
          <li key={runtime.id}>
            <RuntimeMark id={runtime.id} />
            <div>
              <strong>{runtime.displayName}</strong>
              <p>
                {runtime.installed
                  ? (runtime.version ?? "Installed")
                  : "Executable unavailable on the host"}
              </p>
              {runtime.installed && (
                <p>
                  {runtime.authentication === "authenticated"
                    ? "Authenticated"
                    : runtime.authentication === "required"
                      ? "Sign in on the host"
                      : "Sign-in status unavailable"}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

type NativeSummary = { id: string; title: string; updatedAt: string };

function CreateSessionDialog({
  projects,
  runtimes,
  error,
  pending,
  onClose,
  onCreate,
}: {
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  error: string;
  pending: boolean;
  onClose(): void;
  onCreate(
    projectId: string,
    runtimeId: string,
    nativeSessionId?: string,
    execution?: CloudCreate,
    codexExecution?: CodexExecutionSettings,
  ): void;
}) {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const available = runtimes.filter(
    (runtime) =>
      runtime.id === "command-code" || (runtime.installed && runtime.capabilities.sessions.create),
  );
  const initialRuntime =
    available.find((runtime) => runtime.installed && runtime.capabilities.sessions.create) ??
    available[0];
  const [runtimeId, setRuntimeId] = useState(initialRuntime?.id ?? "");
  const [codexExecution, setCodexExecution] = useState<CodexExecutionSettings>();
  const [location, setLocation] = useState<"local" | "cloud">(
    initialRuntime?.id === "command-code" && !initialRuntime.installed ? "cloud" : "local",
  );
  const dialog = useRef<HTMLElement>(null);
  useModalFocus(true, dialog);
  const [nativeSessions, setNativeSessions] = useState<NativeSummary[]>([]);
  const [nativeId, setNativeId] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState("");
  const runtime = available.find((item) => item.id === runtimeId);
  const cloud = runtimeId === "command-code" && location === "cloud";
  const canCreateLocal = runtime?.installed && runtime.capabilities.sessions.create;
  const canResume = Boolean(
    !cloud &&
      runtime?.capabilities?.sessions.list &&
      runtime.capabilities.sessions.resume &&
      projectId,
  );

  useEffect(() => {
    if (!browsing || !canResume) return;
    const abort = new AbortController();
    setNativeLoading(true);
    setNativeError("");
    setNativeSessions([]);
    setNativeId("");
    void client
      .getNativeSessions(runtimeId, projectId, abort.signal)
      .then((items) => {
        if (!abort.signal.aborted) setNativeSessions(items);
      })
      .catch((reason) => {
        if (!abort.signal.aborted)
          setNativeError(errorMessage(reason, "Could not list CLI sessions"));
      })
      .finally(() => {
        if (!abort.signal.aborted) setNativeLoading(false);
      });
    return () => abort.abort();
  }, [browsing, canResume, projectId, runtimeId]);

  return (
    <div className="dialog-backdrop">
      <section
        ref={dialog}
        className="create-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !pending) onClose();
        }}
      >
        <button
          type="button"
          className="dialog-close"
          aria-label="Close"
          disabled={pending}
          onClick={onClose}
        >
          ×
        </button>
        <h2 id="create-title">New session</h2>
        <label>
          Project
          <select
            required
            value={projectId}
            disabled={pending}
            onChange={(event) => {
              setProjectId(event.target.value);
              setNativeId("");
            }}
          >
            {projects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.displayName}
              </option>
            ))}
          </select>
        </label>
        <label>
          Runtime
          <select
            required
            value={runtimeId}
            disabled={pending}
            onChange={(event) => {
              setRuntimeId(event.target.value);
              const next = available.find(({ id }) => id === event.target.value);
              setLocation(next?.id === "command-code" && !next.installed ? "cloud" : "local");
              setBrowsing(false);
              setNativeId("");
            }}
          >
            {available.map((item) => (
              <option value={item.id} key={item.id}>
                {item.displayName}
              </option>
            ))}
          </select>
        </label>
        {runtimeId === "command-code" && (
          <label>
            Execution
            <select
              value={location}
              disabled={pending}
              onChange={(event) => {
                setLocation(event.currentTarget.value === "cloud" ? "cloud" : "local");
                setBrowsing(false);
                setNativeId("");
              }}
            >
              <option value="local">Local</option>
              <option value="cloud">Cloud</option>
            </select>
          </label>
        )}
        {cloud && projectId ? (
          <CloudCreation
            key={projectId}
            projectId={projectId}
            pending={pending}
            error={error}
            onCreate={(execution) => onCreate(projectId, runtimeId, undefined, execution)}
          />
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (projectId && runtimeId && canCreateLocal && !pending)
                onCreate(
                  projectId,
                  runtimeId,
                  browsing && nativeId ? nativeId : undefined,
                  undefined,
                  runtimeId === "codex" ? codexExecution : undefined,
                );
            }}
          >
            {runtimeId === "codex" && (
              <CodexLaunchSettings
                value={codexExecution}
                onChange={setCodexExecution}
                disabled={pending}
              />
            )}
            {canResume && (
              <button
                type="button"
                className="secondary browse-sessions"
                disabled={pending}
                aria-expanded={browsing}
                onClick={() => setBrowsing(!browsing)}
              >
                {browsing ? "Hide CLI sessions" : "Browse existing CLI sessions"}
              </button>
            )}
            {browsing && canResume && (
              <div className="native-sessions">
                {nativeLoading && <p role="status">Loading CLI sessions…</p>}
                {nativeError && (
                  <p className="error-banner" role="alert">
                    {nativeError}
                  </p>
                )}
                {!nativeLoading && !nativeError && !nativeSessions.length && (
                  <p>No CLI sessions found for this project.</p>
                )}
                {nativeSessions.length > 0 && (
                  <label>
                    CLI conversation
                    <select
                      value={nativeId}
                      disabled={pending || nativeLoading}
                      onChange={(event) => setNativeId(event.target.value)}
                    >
                      <option value="">Start a new conversation</option>
                      {nativeSessions.map((item) => (
                        <option value={item.id} key={item.id}>
                          {item.title} · {formatDate.format(new Date(item.updatedAt))}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}
            {!projects.length && (
              <p className="field-help">Add an allowlisted project on the host.</p>
            )}
            {!available.length && (
              <p className="field-help">No installed runtimes are available.</p>
            )}
            {!cloud && runtimeId === "command-code" && !canCreateLocal && (
              <p className="field-help">The local Command Code runtime is unavailable.</p>
            )}
            {error && (
              <p className="error-banner" role="alert">
                {error}
              </p>
            )}
            <button
              className="primary create-submit"
              type="submit"
              disabled={!projectId || !runtimeId || !canCreateLocal || pending}
            >
              {pending
                ? "Opening…"
                : browsing && nativeId
                  ? "Resume CLI session"
                  : "Create session"}
            </button>
          </form>
        )}
      </section>
    </div>
  );
}
