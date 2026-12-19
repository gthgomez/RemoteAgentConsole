import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import {
  type CloudCreate,
  type NativeSessionSummary,
  nativeSessionBusyCode,
} from "@remote-agent-console/contracts";
import { useEffect, useRef, useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import {
  type AppearanceSettings,
  type platformPresentation,
  presentation,
  runtimeAccent,
  runtimeName,
} from "./appearance";
import { CloudCreation, CloudResume } from "./cloud-ui";
import { QueueForm } from "./missions";
import { VoiceDraft } from "./voice-draft";
import {
  client,
  draftText,
  errorMessage,
  formatDate,
  RuntimeMark,
  saveDraft,
  saveText,
  statusText,
  storageText,
} from "./workspace";
import "./quiet-precision.css";

export type LauncherIntent = "new" | "resume";
export const preferredAgentKey = "rac-preferred-agent";
export const preferredProjectKey = "rac-preferred-project";

export function launchPreferenceKey(hostname: string, location: "local" | "cloud") {
  return `rac-launch-preferences:${location}:${hostname}`;
}

export function launchExecutionKey(hostname: string) {
  return `rac-launch-execution:${hostname}`;
}

export const launchTaskKey = "rac-new-session-task";

export type LaunchRequest = {
  templateDraftKey?: string;
  projectId: string;
  runtimeId: string;
  nativeSessionId?: string;
  resumeFieldworkId?: string;
  execution?: CloudCreate;
  initialPrompt?: string;
  draftPrompt?: string;
};
type LaunchSession = (input: LaunchRequest) => Promise<typeof nativeSessionBusyCode | undefined>;

type LauncherProps = {
  intent: LauncherIntent;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  sessions: SessionSummary[];
  hostname: string;
  online: boolean;
  theme: ReturnType<typeof platformPresentation>;
  systemScheme: "light" | "dark";
  settings: AppearanceSettings;
  error: string;
  pending: boolean;
  onClose(): void;
  onOpen(id: string): void;
  onLaunch: LaunchSession;
};

function localSupport(runtime: RuntimeSummary | undefined, intent: LauncherIntent) {
  return (
    runtime?.installed &&
    (intent === "new"
      ? runtime.capabilities.sessions.create
      : runtime.capabilities.sessions.list && runtime.capabilities.sessions.resume)
  );
}

export function SessionLauncher({
  intent,
  projects,
  runtimes,
  sessions,
  hostname,
  online,
  theme,
  settings,
  systemScheme,
  error,
  pending: opening,
  onClose,
  onOpen,
  onLaunch,
}: LauncherProps) {
  const resume = intent === "resume";
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const pending = opening || queueBusy;
  const title = resume ? "Resume session" : "New session";
  const canChoose = (runtime: RuntimeSummary) =>
    Boolean(
      localSupport(runtime, intent) ||
        runtime.id === "command-code" ||
        (resume && sessions.some((session) => session.runtimeId === runtime.id)),
    );
  const cloudProjectId = draftText(launchPreferenceKey(hostname, "cloud"));
  const rememberCloud =
    !resume &&
    draftText(launchExecutionKey(hostname)) === "cloud" &&
    runtimes.some(({ id }) => id === "command-code") &&
    projects.some((item) => item.id === cloudProjectId && item.cloudGranted && !item.archived);
  const [agent, setAgent] = useState(() => {
    if (rememberCloud) return "command-code";
    const remembered = draftText(preferredAgentKey);
    return (
      runtimes.find((runtime) => runtime.id === remembered && canChoose(runtime))?.id ??
      runtimes.find((runtime) => localSupport(runtime, intent))?.id ??
      runtimes.find(canChoose)?.id ??
      ""
    );
  });
  const [projectId, setProjectId] = useState(() => {
    if (rememberCloud) return cloudProjectId;
    const remembered =
      draftText(launchPreferenceKey(hostname, "local")) || draftText(preferredProjectKey);
    return remembered || projects[0]?.id || "";
  });
  const [location, setLocation] = useState<"local" | "cloud">(() =>
    rememberCloud ? "cloud" : "local",
  );
  const [typed, setTask] = useState(() => (resume ? "" : storageText(launchTaskKey)));
  const [scoped, setScoped] = useState<Record<string, string>>({});
  const templateKey = JSON.stringify(["rac-template-draft", projectId, agent, location]);
  // A cleared template remains scoped, even if another destination has a typed draft.
  const savedTemplate = storageText(templateKey);
  const scopedText = resume
    ? undefined
    : (scoped[templateKey] ?? (savedTemplate.startsWith("!") ? savedTemplate.slice(1) : undefined));
  const task = scopedText ?? typed;
  const [explicitProject, setExplicitProject] = useState(false);
  const [pickProject, setPickProject] = useState(
    () => history.state?.fieldworkProjectPicker === true,
  );
  const [projectSearch, setProjectSearch] = useState("");
  const bookmarkKey = (project: string) => JSON.stringify(["rac-project-star", hostname, project]);
  const [bookmarks, setBookmarks] = useState(
    () => new Set(projects.filter((p) => draftText(bookmarkKey(p.id)) === "1").map((p) => p.id)),
  );
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const projectField = useRef<HTMLInputElement>(null);
  const agentRows = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<{ top: number; height: number }>();
  const runtime = runtimes.find((item) => item.id === agent);
  const project = projects.find((item) => item.id === projectId);
  const local = localSupport(runtime, intent);
  const command = agent === "command-code";
  const cloud = command && location === "cloud";
  const agentName = agent && runtimeName(agent, runtime);
  const configTheme = presentation(settings, systemScheme, runtime);
  const configAppearance = {
    style: configTheme.style,
    "data-theme-scope": "workspace",
    "data-scheme": configTheme.scheme,
    "data-harness": configTheme.identity,
  };
  const unavailableProject = projectId && !project;
  const enabled = Boolean(online && project && local);
  const rememberedCloud = projects.find(
    (item) => !item.archived && item.cloudGranted && item.id === cloudProjectId,
  );
  const suggestedProject =
    cloud && !resume && !explicitProject && (!projectId || projectId === "workspace")
      ? rememberedCloud
      : undefined;

  useEffect(() => {
    if (pickProject) projectField.current?.focus();
    const navigate = () => {
      const open = history.state?.fieldworkProjectPicker === true;
      if (!open && pickProject) requestAnimationFrame(() => projectTrigger.current?.focus());
      setPickProject(open);
    };
    window.addEventListener("popstate", navigate);
    return () => window.removeEventListener("popstate", navigate);
  }, [pickProject]);

  // Layout depends on the selected row and can also change when labels wrap or an agent appears.
  useEffect(() => {
    const list = agentRows.current;
    if (!list || pickProject || !resume) return;
    const update = () => {
      const row = runtimes.some(({ id }) => id === agent)
        ? list.querySelector<HTMLElement>(`.qp-agent:has(input[value="${CSS.escape(agent)}"])`)
        : undefined;
      setHighlight(row ? { top: row.offsetTop, height: row.offsetHeight } : undefined);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(list);
    for (const row of list.querySelectorAll(".qp-agent")) observer.observe(row);
    return () => observer.disconnect();
  }, [agent, pickProject, resume, runtimes]);

  function closeProject() {
    history.back();
  }

  function selectAgent(id: string) {
    setAgent(id);
    if (id !== "command-code") setLocation("local");
  }

  function selectProject(id: string) {
    setProjectId(id);
    setExplicitProject(true);
    closeProject();
  }

  function applyTemplateDraft(text: string) {
    setScoped((drafts) => ({ ...drafts, [templateKey]: text }));
    saveText(templateKey, `!${text}`);
  }
  function updateTask(text: string) {
    if (scopedText !== undefined) return applyTemplateDraft(text);
    setTask(text);
    saveText(launchTaskKey, text);
  }

  return (
    <WorkspaceSheet
      title={title}
      className={resume ? "qp-sheet qp-launcher" : "qp-sheet qp-launcher qp-task-launcher"}
      onClose={() => {
        if (queueBusy) return;
        if (pickProject) closeProject();
        else onClose();
      }}
    >
      <div
        className="qp-sheet-frame"
        {...theme}
        data-motion={settings.motion.mode === "reduced" ? "reduced" : undefined}
      >
        <header className="qp-sheet-header">
          <h2>{pickProject ? "Choose project" : title}</h2>
          <button
            type="button"
            className="qp-icon-button"
            aria-label={pickProject ? "Back to launcher" : "Close"}
            disabled={queueBusy}
            onClick={pickProject ? closeProject : onClose}
          >
            <span aria-hidden="true">{pickProject ? "‹" : "×"}</span>
          </button>
        </header>
        {pickProject && (
          <div className="qp-sheet-scroll qp-nested">
            <label className="qp-search-label">
              <span className="sr-only">Find a project</span>
              <input
                type="search"
                placeholder="Find a project"
                ref={projectField}
                value={projectSearch}
                onChange={(event) => setProjectSearch(event.currentTarget.value)}
              />
            </label>
            {project && (
              <button
                className="quiet-action"
                type="button"
                aria-pressed={bookmarks.has(project.id)}
                onClick={() => {
                  const next = new Set(bookmarks);
                  if (next.has(project.id)) next.delete(project.id);
                  else next.add(project.id);
                  saveDraft(bookmarkKey(project.id), next.has(project.id) ? "1" : "");
                  setBookmarks(next);
                }}
              >
                Bookmark current project
              </button>
            )}
            <div className="qp-choice-list">
              {projects
                .filter((item) =>
                  includes(projectSearch, item.displayName, item.id, item.cloudRepository ?? ""),
                )
                .sort((a, b) => Number(bookmarks.has(b.id)) - Number(bookmarks.has(a.id)))
                .map((item) => (
                  <button
                    type="button"
                    className="qp-choice"
                    key={item.id}
                    onClick={() => selectProject(item.id)}
                    aria-pressed={projectId === item.id}
                  >
                    <span>
                      {item.displayName}
                      {bookmarks.has(item.id) && <small>Bookmarked</small>}
                      {cloud && item.cloudRepository && <small>{item.cloudRepository}</small>}
                    </span>
                    <span aria-hidden="true">{projectId === item.id ? "✓" : "›"}</span>
                  </button>
                ))}
            </div>
            {!projects.some((item) =>
              includes(projectSearch, item.displayName, item.id, item.cloudRepository ?? ""),
            ) && (
              <p className="field-help">
                {projects.length
                  ? "No projects match your search."
                  : "Add an approved project on the host."}
              </p>
            )}
          </div>
        )}
        <div className="qp-sheet-scroll" hidden={pickProject}>
          <fieldset className="qp-agent-list" disabled={pending}>
            <legend>Agent</legend>
            <div className="qp-agent-track" ref={agentRows}>
              {highlight && (
                <span
                  aria-hidden="true"
                  className="qp-agent-highlight"
                  style={
                    {
                      "--qp-agent-accent": runtimeAccent(theme["data-scheme"], runtime),
                      height: highlight.height,
                      transform: `translateY(${highlight.top}px)`,
                    } as React.CSSProperties
                  }
                />
              )}
              {runtimes.map((item) => {
                const available = localSupport(item, intent);
                const supportsCloud = item.id === "command-code";
                return (
                  <label
                    className="qp-agent"
                    key={item.id}
                    style={
                      {
                        "--accent": runtimeAccent(theme["data-scheme"], item),
                      } as React.CSSProperties
                    }
                  >
                    <input
                      type="radio"
                      name="launcher-agent"
                      value={item.id}
                      checked={agent === item.id}
                      disabled={!canChoose(item)}
                      onChange={() => selectAgent(item.id)}
                    />
                    <RuntimeMark id={item.id} />
                    <span className="qp-agent-copy">
                      <strong>{item.displayName}</strong>
                      {resume && (
                        <small>
                          {supportsCloud
                            ? available
                              ? "Local or Cloud"
                              : "Cloud · local unavailable"
                            : available
                              ? "Local"
                              : resume && item.installed
                                ? "Native discovery unavailable"
                                : "Unavailable"}
                        </small>
                      )}
                    </span>
                    {resume && <span className="qp-agent-check" aria-hidden="true" />}
                  </label>
                );
              })}
            </div>
            {runtimes.length === 0 && (
              <p className="field-help">No agents were reported by the host.</p>
            )}
          </fieldset>
          <div className="qp-launch-configuration" {...configAppearance}>
            <div className="qp-launch-targets">
              <button
                ref={projectTrigger}
                type="button"
                className="qp-choice qp-project"
                disabled={pending || projects.length === 0}
                aria-expanded={pickProject}
                onClick={() => {
                  setProjectSearch("");
                  history.pushState(
                    { ...history.state, fieldworkProjectPicker: true },
                    "",
                    window.location.href,
                  );
                  setPickProject(true);
                }}
              >
                <span>
                  <small>Project</small>
                  <strong>
                    {project?.displayName ??
                      (unavailableProject ? "Choose an available project" : "Choose project")}
                  </strong>
                </span>
                <span aria-hidden="true">›</span>
              </button>
              {command ? (
                <fieldset className="qp-location" disabled={pending}>
                  <legend>Run on</legend>
                  <label>
                    <input
                      type="radio"
                      name="launcher-location"
                      checked={!cloud}
                      onChange={() => setLocation("local")}
                    />
                    <span>Local · {hostname}</span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="launcher-location"
                      checked={cloud}
                      onChange={() => setLocation("cloud")}
                    />
                    <span>Cloud</span>
                  </label>
                </fieldset>
              ) : (
                agent && (
                  <p className="qp-local">
                    <span>Run on</span>
                    <strong>{hostname} · Local</strong>
                  </p>
                )
              )}
            </div>
            {unavailableProject && (
              <p role="status" className="field-help">
                Your previous project is no longer available. Choose a project to continue.
              </p>
            )}
            {projects.length === 0 && (
              <p className="field-help">Add an approved project on the host.</p>
            )}
            {!cloud && command && !local && !resume && (
              <p className="field-help">The local Command Code agent is unavailable.</p>
            )}
            {suggestedProject && (
              <button
                type="button"
                className="quiet-action"
                disabled={pending}
                onClick={() => {
                  setProjectId(suggestedProject.id);
                  setExplicitProject(true);
                }}
              >
                Use last Cloud project · {suggestedProject.displayName}
              </button>
            )}
            {!online && (
              <p className="notice" role="status">
                Host unavailable. Launch and discovery resume when it reconnects.
              </p>
            )}
            {project && agent && resume && !cloud && (
              <LocalResume
                key={JSON.stringify([project.id, agent])}
                projectId={project.id}
                agent={agent}
                sessions={sessions}
                discover={Boolean(local && online)}
                online={online}
                pending={pending}
                error={error}
                onOpen={onOpen}
                onLaunch={onLaunch}
              />
            )}
            {project && cloud && resume && (
              <CloudResume
                key={project.id}
                projectId={project.id}
                sessions={sessions}
                online={online}
                pending={pending}
                error={error}
                onOpen={onOpen}
                onCreate={(execution) =>
                  onLaunch({ projectId: project.id, runtimeId: agent, execution })
                }
              />
            )}
            {!resume && cloud && project && (
              <CloudCreation
                key={project.id}
                projectId={project.id}
                hostname={hostname}
                online={online}
                pending={pending || !!storageText("rac-mission-attempt")}
                task={task}
                onTask={updateTask}
                error={error}
                onCreate={(execution, start) =>
                  onLaunch({
                    projectId: project.id,
                    runtimeId: agent,
                    execution,
                    ...(start ? { initialPrompt: task } : { draftPrompt: task }),
                  })
                }
              />
            )}
            {!resume && cloud && !!storageText("rac-mission-attempt") && (
              <p role="alert">
                Check the previous mission receipt in the local queue before launching.
              </p>
            )}
            {!resume && (!cloud || !project) && (
              <label className="qp-task-composer">
                <span>Task</span>
                <textarea
                  rows={3}
                  placeholder="Describe what you want the agent to do"
                  value={task}
                  disabled={pending}
                  onChange={(event) => updateTask(event.currentTarget.value)}
                />
              </label>
            )}
            {!resume && !cloud && project && (
              <VoiceDraft
                key={JSON.stringify(["voice", project.id, agent])}
                disabled={pending || !enabled || pickProject}
                insert={(text) => updateTask([task, text].filter(Boolean).join("\n"))}
              />
            )}
            {!resume && !cloud && project && (
              <QueueForm
                key={JSON.stringify([project.id, agent])}
                projectId={project.id}
                runtimeId={agent}
                objective={task}
                sessions={sessions}
                disabled={pending || !enabled}
                onLock={setQueueBusy}
                onExpand={setQueueOpen}
                onTemplate={applyTemplateDraft}
                onQueued={() => {
                  const key = scopedText !== undefined ? templateKey : launchTaskKey;
                  if (storageText(key) === (scopedText !== undefined ? `!${task}` : task))
                    saveText(key, "");
                  onClose();
                }}
              />
            )}
            {!resume && (!cloud || !project) && error && (
              <p role="alert" className="error-banner">
                {error}
              </p>
            )}
          </div>
        </div>
        {!pickProject && !resume && !cloud && (
          <footer className="qp-sheet-actions qp-launch-footer" {...configAppearance}>
            <button
              type="button"
              className="primary"
              disabled={pending || queueOpen || !enabled || !!storageText("rac-mission-attempt")}
              onClick={() => {
                if (project && enabled)
                  void onLaunch({
                    projectId: project.id,
                    runtimeId: agent,
                    ...(scopedText !== undefined && { templateDraftKey: templateKey }),
                    ...(task.trim() && { initialPrompt: task }),
                  });
              }}
            >
              {pending ? "Opening…" : agentName ? `Start ${agentName}` : "Start session"}
            </button>
          </footer>
        )}
      </div>
    </WorkspaceSheet>
  );
}

function includes(query: string, ...values: string[]) {
  const term = query.trim().toLocaleLowerCase();
  return values.some((value) => value.toLocaleLowerCase().includes(term));
}

type ResumeChoice = {
  id: string;
  title: string;
  updatedAt: string;
  source: string;
  managed: boolean;
  reattach?: string;
  unavailable: boolean;
};

function LocalResume({
  projectId,
  agent,
  sessions,
  discover,
  online,
  pending,
  error,
  onOpen,
  onLaunch,
}: {
  projectId: string;
  agent: string;
  sessions: SessionSummary[];
  discover: boolean;
  online: boolean;
  pending: boolean;
  error: string;
  onOpen(id: string): void;
  onLaunch: LaunchSession;
}) {
  const [result, setResult] = useState<{ items: NativeSessionSummary[] } | { error: string }>();
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState("");
  const [retry, setRetry] = useState(0);
  const [resumeConflicts, setResumeConflicts] = useState<string[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry requests another native inventory.
  useEffect(() => {
    setResult(undefined);
    if (!discover) return;
    const abort = new AbortController();
    void client.getNativeSessions(agent, projectId, abort.signal).then(
      (items) => {
        if (!abort.signal.aborted) {
          setResult({ items });
          setResumeConflicts([]);
        }
      },
      (reason) => {
        if (!abort.signal.aborted)
          setResult({ error: errorMessage(reason, "Could not list native sessions.") });
      },
    );
    return () => abort.abort();
  }, [agent, discover, projectId, retry]);

  const managed = sessions.filter(
    (item) => item.projectId === projectId && item.runtimeId === agent && !item.cloud,
  );
  const managedNativeIds = new Set(managed.map((item) => item.nativeSessionId));
  const native = discover && result && "items" in result ? result.items : [];
  const busy = new Set([
    ...resumeConflicts,
    ...native.filter((item) => item.unavailableReason === "active_writer").map(({ id }) => id),
  ]);
  const choices: ResumeChoice[] = [
    ...managed.map((item) => {
      const reattach =
        discover && ["disconnected", "failed", "closed"].includes(item.status)
          ? item.nativeSessionId
          : undefined;
      return {
        id: item.id,
        title: item.title || storageText(`rac-last-prompt:${item.id}`) || "Untitled session",
        updatedAt: item.updatedAt,
        source: `Fieldwork · Local · ${online ? statusText(item.status) : "Status unknown"}`,
        managed: true,
        ...(reattach && { reattach }),
        unavailable: !!reattach && busy.has(reattach),
      };
    }),
    ...native
      .filter((item) => !managedNativeIds.has(item.id))
      .map((item) => ({
        id: item.id,
        title: item.title,
        updatedAt: item.updatedAt,
        source: "Native CLI · Local",
        managed: false,
        unavailable: busy.has(item.id),
      })),
  ];
  const visible = choices
    .filter((item) => includes(query, item.title, item.source))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const key = (item: ResumeChoice) => `${item.managed ? "fieldwork" : "native"}:${item.id}`;
  const selected = visible.find((item) => key(item) === selection);
  const checkingNative =
    discover && !result && !!selected && (!selected.managed || !!selected.reattach);
  const canSubmit = !!selected && !selected.unavailable && !pending && !checkingNative;

  return (
    <form
      className="qp-resume"
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected || !canSubmit) return;
        if (selected.managed && !selected.reattach) onOpen(selected.id);
        else if (discover) {
          const nativeSessionId = selected.reattach ?? selected.id;
          void onLaunch({
            projectId,
            runtimeId: agent,
            nativeSessionId,
            ...(selected.reattach && { resumeFieldworkId: selected.id }),
          }).then((outcome) => {
            if (outcome === nativeSessionBusyCode)
              setResumeConflicts((previous) => [...previous, nativeSessionId]);
          });
        }
      }}
    >
      <label className="qp-search-label">
        <span className="sr-only">Find a conversation</span>
        <input
          type="search"
          value={query}
          placeholder="Find a conversation"
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      {discover && !result && (
        <p role="status" className="field-help">
          Loading native sessions…
        </p>
      )}
      {discover && result && "error" in result && (
        <p role="alert" className="error-banner">
          {result.error}
        </p>
      )}
      {discover && (
        <button
          type="button"
          className="quiet-action"
          disabled={!result || pending}
          onClick={() => {
            setResumeConflicts([...busy]);
            setResult(undefined);
            setRetry((value) => value + 1);
          }}
        >
          Refresh list
        </button>
      )}
      {!discover && <p className="field-help">Native discovery is unavailable for this agent.</p>}
      <fieldset className="qp-choice-list" disabled={pending}>
        <legend className="sr-only">Conversations</legend>
        {visible.map((item) => (
          <label
            key={key(item)}
            className="qp-choice qp-conversation"
            data-unavailable={item.unavailable || undefined}
          >
            <input
              type="radio"
              name="resume-conversation"
              checked={selection === key(item)}
              disabled={item.unavailable}
              onChange={() => setSelection(key(item))}
            />
            <span>
              <strong>{item.title}</strong>
              <small>
                {item.source} ·{" "}
                <time dateTime={item.updatedAt}>{formatDate.format(new Date(item.updatedAt))}</time>
              </small>
              {item.unavailable && (
                <small>
                  Open in another Codex app. Refresh the list once that app releases the chat.
                </small>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      {!visible.length && (!discover || result) && (
        <p className="field-help">
          {query
            ? "No conversations match your search."
            : "No conversations found for this agent and project."}
        </p>
      )}
      {selected?.reattach && !selected.unavailable && (
        <p className="field-help">
          {agent === "codex" && "Codex reconnects with read-only permissions. "}
          Fieldwork keeps this transcript. Turns added directly in the CLI while disconnected stay
          in the native history.
        </p>
      )}
      {agent === "codex" && selected && !selected.managed && !selected.unavailable && (
        <p className="field-help">
          Fieldwork requests workspace write with on-request approvals when attaching a native Codex
          conversation.
        </p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <span className="sr-only" role="status">
        {selected?.unavailable && "Open in another Codex app."}
      </span>
      <div className="qp-inline-actions">
        <button type="submit" className="primary" disabled={!canSubmit}>
          {pending
            ? "Opening…"
            : selected?.managed && !selected.reattach
              ? "Open session"
              : "Resume session"}
        </button>
      </div>
    </form>
  );
}
