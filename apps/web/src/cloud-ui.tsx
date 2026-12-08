import type { SessionSummary } from "@remote-agent-console/client-sdk";
import {
  type CloudCreate,
  type CloudDiscovery,
  type CloudProject,
  type CloudSession,
  type CloudSettings,
  type CloudState,
  cloudBranchSchema,
  cloudEffortSchema,
  cloudIdSchema,
  cloudIsWorking,
  cloudPromptLimit,
  cloudSettingsSchema,
} from "@remote-agent-console/contracts";
import { useEffect, useRef, useState } from "react";
import { ActivityGlyph, useActivityAnimation } from "./activity-motion";
import type { MotionProfile } from "./motion-profile";
import { client, draftText, errorMessage, formatDate, useModalFocus } from "./workspace";

export function cloudPreferencesKey(hostname: string, projectId: string) {
  return `rac-command-code-cloud-settings:${JSON.stringify([hostname, projectId])}`;
}

const stateLabels: Record<CloudState, string> = {
  draft: "Draft",
  submitting: "Submitting",
  submitted: "Submitted",
  provisioning: "Provisioning",
  starting: "Starting",
  running: "Running",
  completed: "Cloud completed",
  failed: "Cloud failed",
  cancelled: "Stopped",
  timed_out: "Time limit reached",
  expired: "Expired",
  stopping: "Stopping",
  unknown: "Status unconfirmed",
};

export function cloudStateText(state: CloudState) {
  return stateLabels[state];
}

export function CloudExecutionStatus({
  cloud,
  connected,
  unconfirmed,
  motion,
  animate,
}: {
  cloud: CloudSession;
  connected: boolean;
  unconfirmed: boolean;
  motion: MotionProfile;
  animate: boolean;
}) {
  const working =
    connected && !unconfirmed && cloudIsWorking(cloud.state) && cloud.state !== "stopping";
  const ref = useActivityAnimation<HTMLSpanElement>(working && animate);
  return (
    <span
      className="cloud-state"
      data-status={connected && !unconfirmed ? cloud.state : undefined}
      ref={ref}
      role="status"
    >
      {working && <ActivityGlyph profile={motion} />}
      {unconfirmed
        ? "Delivery unconfirmed"
        : connected
          ? cloudStateText(cloud.state)
          : cloud.stopRequestedAt
            ? "Cancellation requested · status unconfirmed"
            : "Status unconfirmed"}
    </span>
  );
}

type ModelChoices = Extract<CloudProject, { available: true }>["models"];

function CloudSettingsFields({
  settings,
  models,
  disabled,
  onChange,
}: {
  settings: CloudSettings;
  models: ModelChoices;
  disabled: boolean;
  onChange(settings: CloudSettings): void;
}) {
  return (
    <div className="cloud-setting-fields">
      <label>
        Requested model
        <select
          value={settings.model ?? ""}
          disabled={disabled}
          onChange={(event) => {
            const model = event.currentTarget.value;
            onChange({
              ...(model && { model }),
              ...(settings.effort && { effort: settings.effort }),
            });
          }}
        >
          <option value="">Command Code default</option>
          {settings.model && !models.some(({ id }) => id === settings.model) && (
            <option value={settings.model} disabled>
              {settings.model} (unavailable)
            </option>
          )}
          {models.map(({ id, label }) => (
            <option key={id} value={id}>
              {label === id ? id : `${id} · ${label}`}
            </option>
          ))}
        </select>
      </label>
      <label>
        Requested effort
        <select
          value={settings.effort ?? ""}
          disabled={disabled}
          onChange={(event) => {
            const effort = cloudEffortSchema.safeParse(event.currentTarget.value);
            onChange({
              ...(settings.model && { model: settings.model }),
              ...(effort.success && { effort: effort.data }),
            });
          }}
        >
          <option value="">Default</option>
          {cloudEffortSchema.options.map((effort) => (
            <option key={effort} value={effort}>
              {effort[0]?.toUpperCase()}
              {effort.slice(1)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function useCloudProject(projectId: string, online = true, branch?: string) {
  const [result, setResult] = useState<{
    key: string;
    project?: CloudProject;
    error?: string;
  }>();
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([projectId, branch, retry, online]);
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    void client
      .getCloudProject(projectId, { ...(branch && { branch }), signal: controller.signal })
      .then(
        (project) => {
          if (!controller.signal.aborted) setResult({ key, project });
        },
        (reason) => {
          if (!controller.signal.aborted)
            setResult({ key, error: errorMessage(reason, "Could not check Cloud setup.") });
        },
      );
    return () => controller.abort();
  }, [online, projectId, branch, key]);
  const current = result?.key === key ? result : undefined;
  return { ...current, retry: () => setRetry((value) => value + 1) };
}

function branchMessages(project: Extract<CloudProject, { available: true }>, branch: string) {
  const sync = project.sync;
  if (!sync?.remoteVerified)
    return [sync?.verificationError ?? "The host could not verify the remote branch list."];
  if (sync.localOnlyBranch) return [`Publish ${branch} to GitHub or select a remote branch.`];
  if (sync.remoteBranchMissing)
    return [`${branch} is missing from GitHub. It may have been deleted or renamed.`];
  if (project.localBranch !== branch) return [];
  const messages: string[] = [];
  if (sync.diverged)
    messages.push("Your local branch and GitHub have diverged. Cloud uses the GitHub branch.");
  else if (sync.unpushedCommits)
    messages.push(`${sync.unpushedCommits} local commit(s) are absent from the GitHub branch.`);
  else if (sync.unpushedCommits === null)
    messages.push("The GitHub tip is verified. Local commit differences could not be calculated.");
  if (sync.workingTreeDirty) messages.push("Uncommitted tracked changes stay on this host.");
  if (sync.untrackedFiles) messages.push("Untracked files stay on this host.");
  return messages;
}

export function CloudCreation({
  projectId,
  hostname,
  online,
  pending,
  task,
  onTask,
  error,
  onCreate,
}: {
  projectId: string;
  hostname: string;
  online: boolean;
  pending: boolean;
  task: string;
  onTask(text: string): void;
  error: string;
  onCreate(input: CloudCreate, start: boolean): void;
}) {
  const [branch, setBranch] = useState("");
  const [search, setSearch] = useState("");
  const [settings, setSettings] = useState<CloudSettings>(() => {
    try {
      return cloudSettingsSchema.parse(
        JSON.parse(draftText(cloudPreferencesKey(hostname, projectId))),
      );
    } catch {
      return {};
    }
  });
  const check = useCloudProject(projectId, online, branch || undefined);
  const project = check.project?.available ? check.project : undefined;
  const branches = project?.branches ?? [];
  const defaultBranch =
    project?.defaultBranchSource === "remote" ? (project.defaultBranch ?? "") : "";
  const selectedBranch = branch || defaultBranch;
  const selected = branches.find(({ name }) => name === selectedBranch);
  const ready = Boolean(online && project?.sync?.remoteVerified && selected?.sha);
  const messages = project ? branchMessages(project, selectedBranch) : [];
  const branchMatches = branches.filter(
    ({ name }) =>
      name === selectedBranch || name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const unavailableSettings =
    !!settings.model && !project?.models.some(({ id }) => id === settings.model);
  const canCreate = ready && !pending && !unavailableSettings;
  const checking = online && !check.project && !check.error;
  function create(start: boolean) {
    const value = cloudBranchSchema.safeParse(selectedBranch);
    if (!canCreate || !value.success || !selected?.sha || (start && !task.trim())) return;
    onCreate(
      { location: "cloud", baseBranch: value.data, expectedSha: selected.sha, settings },
      start,
    );
  }

  return (
    <form
      className="cloud-setup qp-cloud-launch"
      onSubmit={(event) => {
        event.preventDefault();
        create(true);
      }}
    >
      <div className="qp-cloud-target">
        <div role="status">
          {project ? (
            <span className="cloud-repository">
              <strong>{project.repository}</strong>
              {selected?.sha && <small>GitHub tip {selected.sha.slice(0, 8)}</small>}
            </span>
          ) : (
            !check.error &&
            (check.project?.available === false
              ? check.project.reason
              : checking
                ? "Checking Cloud setup…"
                : "Reconnect to check Cloud setup.")
          )}
        </div>
        {(project || check.project || check.error) && (
          <button type="button" className="quiet-action" onClick={check.retry} disabled={pending}>
            {project ? "Refresh branches" : "Check again"}
          </button>
        )}
      </div>
      {check.error && (
        <p className="error-banner" role="alert">
          {check.error}
        </p>
      )}
      {!project && check.project && (
        <p className="field-help">
          Choose an approved repository or open Settings → Command Code Cloud.
        </p>
      )}
      {(project || branch) && (
        <div className="qp-cloud-branches">
          <label>
            Base branch
            <select
              value={selectedBranch}
              disabled={pending || !project?.sync?.remoteVerified}
              onChange={(event) => {
                setBranch(event.currentTarget.value);
                setSearch("");
              }}
            >
              <option value="">Choose a remote branch</option>
              {!!selectedBranch && !selected && (
                <option value={selectedBranch} disabled>
                  {selectedBranch} · unavailable
                </option>
              )}
              {branchMatches.map(({ name, isDefault }) => (
                <option key={name} value={name}>
                  {name}
                  {isDefault ? " · default" : ""}
                </option>
              ))}
            </select>
          </label>
          {branches.length > 1 && (
            <label>
              Find branch
              <input
                type="search"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={search}
                disabled={pending}
                onChange={(event) => setSearch(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
              />
            </label>
          )}
          {search &&
            !branchMatches.some(({ name }) => name === search.trim()) &&
            cloudBranchSchema.safeParse(search.trim()).success && (
              <button
                type="button"
                className="quiet-action"
                onClick={() => setBranch(search.trim())}
              >
                Verify branch
              </button>
            )}
          {branch && !selected && !checking && (
            <button type="button" className="quiet-action" onClick={() => setBranch("")}>
              Choose another branch
            </button>
          )}
        </div>
      )}
      {checking && branch && <p className="field-help">Verifying the selected branch…</p>}
      {messages.length > 0 && (
        <p className="notice" role="status">
          {messages.join(" ")}
        </p>
      )}
      {project?.localBranch && ready && project.localBranch !== selectedBranch && project.dirty && (
        <p className="field-help">
          The local checkout is on {project.localBranch}. Cloud uses {selectedBranch} from GitHub.
        </p>
      )}
      <label className="qp-task-composer">
        <span>Task</span>
        <textarea
          rows={3}
          placeholder="Describe what you want Command Code to do"
          value={task}
          maxLength={cloudPromptLimit}
          disabled={pending}
          onChange={(event) => onTask(event.currentTarget.value)}
        />
      </label>
      {project && (
        <CloudSettingsFields
          settings={settings}
          models={project.models}
          disabled={pending}
          onChange={setSettings}
        />
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <p className="field-help">
        Cloud uses the linked account’s GitHub access without individual tool approvals. Running a
        task uses infrastructure and model credits.
      </p>
      <div className="qp-inline-actions qp-cloud-actions">
        <button
          type="button"
          className="quiet-action"
          disabled={!canCreate}
          onClick={() => create(false)}
        >
          Save cloud draft
        </button>
        <button
          type="submit"
          className="primary"
          disabled={!canCreate || !task.trim() || task.length > cloudPromptLimit}
        >
          {pending ? "Opening…" : "Start cloud task"}
        </button>
      </div>
    </form>
  );
}

export function CloudResume({
  projectId,
  sessions,
  online,
  pending,
  error,
  onCreate,
  onOpen,
}: {
  projectId: string;
  sessions: SessionSummary[];
  online: boolean;
  pending: boolean;
  error: string;
  onCreate(input: CloudCreate): void;
  onOpen(id: string): void;
}) {
  const check = useCloudProject(projectId, online);
  const [remote, setRemote] = useState<CloudDiscovery["sessions"]>();
  const [listError, setListError] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [retry, setRetry] = useState(0);
  const available = online && check.project?.available === true;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry requests another cloud inventory.
  useEffect(() => {
    setRemote(undefined);
    setListError("");
    if (!available) return;
    const controller = new AbortController();
    void client.getCloudSessions(projectId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setRemote(result.sessions);
      },
      (reason) => {
        if (!controller.signal.aborted)
          setListError(errorMessage(reason, "Could not list cloud sessions."));
      },
    );
    return () => controller.abort();
  }, [available, projectId, retry]);

  const managed = sessions.filter((session) => session.projectId === projectId && session.cloud);
  const ownedIds = new Set(managed.map((session) => session.nativeSessionId));
  const choices = [
    ...managed
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((session) => ({
        key: `fieldwork:${session.id}`,
        id: session.id,
        title: session.title || session.cloud?.repository || "Cloud session",
        label: session.cloud?.deliveryUnconfirmed
          ? "Delivery unconfirmed"
          : session.cloud
            ? cloudStateText(session.cloud.state)
            : "",
        source: "Fieldwork",
        updatedAt: session.updatedAt,
      })),
    ...(available ? (remote ?? []) : [])
      .filter((session) => !ownedIds.has(session.id))
      .map((session) => ({
        key: `remote:${session.id}`,
        id: session.id,
        title: session.id,
        label: cloudStateText(session.state),
        source: "Command Code Cloud",
        updatedAt: undefined,
      })),
  ].filter((session) =>
    `${session.title} ${session.label} ${session.source}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const choice = choices.find(({ key }) => key === selected);
  return (
    <form
      className="qp-resume"
      onSubmit={(event) => {
        event.preventDefault();
        if (!choice || pending) return;
        if (choice.source === "Fieldwork") onOpen(choice.id);
        else if (online) onCreate({ location: "cloud", sessionId: choice.id });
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
      {check.project?.available === false && (
        <p className="notice" role="status">
          {check.project.reason}
        </p>
      )}
      {check.error && (
        <p className="error-banner" role="alert">
          {check.error}
        </p>
      )}
      {(check.error || check.project?.available === false) && (
        <button type="button" className="quiet-action" onClick={check.retry}>
          Check again
        </button>
      )}
      {available && listError && (
        <div>
          <p className="error-banner" role="alert">
            {listError}
          </p>
          <button
            type="button"
            className="quiet-action"
            onClick={() => setRetry((value) => value + 1)}
          >
            Retry discovery
          </button>
        </div>
      )}
      {online && !check.error && !check.project && (
        <p className="field-help" role="status">
          Checking cloud setup…
        </p>
      )}
      {available && !remote && !listError && (
        <p className="field-help" role="status">
          Loading cloud sessions…
        </p>
      )}
      <fieldset className="qp-choice-list" disabled={pending}>
        <legend className="sr-only">Conversations</legend>
        {choices.map((session) => (
          <label key={session.key} className="qp-choice qp-conversation">
            <input
              type="radio"
              name="resume-cloud"
              checked={selected === session.key}
              onChange={() => setSelected(session.key)}
            />
            <span>
              <strong>{session.title}</strong>
              <small>
                {session.source} · {online ? session.label : `Last known: ${session.label}`}
                {session.updatedAt && (
                  <>
                    {" "}
                    ·{" "}
                    <time dateTime={session.updatedAt}>
                      {formatDate.format(new Date(session.updatedAt))}
                    </time>
                  </>
                )}
              </small>
            </span>
          </label>
        ))}
      </fieldset>
      {choices.length === 0 && remote && (
        <p className="field-help">
          {query
            ? "No conversations match your search."
            : "No cloud sessions found for this repository."}
        </p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <div className="qp-inline-actions">
        <button type="submit" className="primary" disabled={pending || !choice}>
          {pending ? "Opening…" : "Open cloud session"}
        </button>
      </div>
    </form>
  );
}

export function CloudRecovery({
  projectId,
  disabled,
  attach,
}: {
  projectId: string;
  disabled: boolean;
  attach(nativeId: string): Promise<void>;
}) {
  const [sessions, setSessions] = useState<CloudDiscovery["sessions"]>();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function check() {
    setBusy(true);
    setError("");
    setSelected("");
    try {
      setSessions((await client.getCloudSessions(projectId)).sessions);
    } catch (reason) {
      setSessions(undefined);
      setError(errorMessage(reason, "Could not check Command Code sessions."));
    } finally {
      setBusy(false);
    }
  }
  async function recover() {
    setBusy(true);
    setError("");
    try {
      await attach(selected);
    } catch (reason) {
      setError(errorMessage(reason, "Could not link this remote run."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="cloud-details cloud-recovery">
      <summary>Recover an existing Cloud run</summary>
      <p className="field-help">
        Check Command Code for this repository. Link a run only after you recognize it in the native
        Cloud session list.
      </p>
      <button
        type="button"
        className="quiet-action"
        disabled={busy || disabled}
        onClick={() => void check()}
      >
        {busy ? "Checking Cloud…" : "Find Cloud runs"}
      </button>
      {sessions?.length ? (
        <label>
          Cloud run
          <select
            value={selected}
            disabled={busy || disabled}
            onChange={(event) => setSelected(event.currentTarget.value)}
          >
            <option value="">Select a run</option>
            {sessions.map(({ id, state }) => (
              <option key={id} value={id}>
                {cloudStateText(state)} · {id}
              </option>
            ))}
          </select>
        </label>
      ) : (
        sessions && (
          <p className="field-help" role="status">
            No runs were returned for this repository. Delivery remains unconfirmed.
          </p>
        )
      )}
      {selected && (
        <button
          type="button"
          className="secondary"
          disabled={busy || disabled}
          onClick={() => void recover()}
        >
          Link this run
        </button>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}

function cloudPullRequest(session: CloudSession) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/i.exec(
    session.prUrl ?? "",
  );
  return match?.[1]?.toLowerCase() === session.repository.toLowerCase() ? match[2] : undefined;
}

export function CloudSessionDetails({
  cloud,
  nativeId,
}: {
  cloud: CloudSession;
  nativeId?: string | undefined;
}) {
  const pullNumber = cloudPullRequest(cloud);
  const showNative = cloudIdSchema.safeParse(nativeId).success;
  return (
    <div className="cloud-session-details">
      {cloud.issue && (
        <p className="notice" role="status">
          {cloud.issue}
        </p>
      )}
      {pullNumber && (
        <a
          href={`https://github.com/${cloud.repository}/pull/${pullNumber}`}
          target="_blank"
          rel="noreferrer"
        >
          Review reported PR #{pullNumber}
        </a>
      )}
      <details>
        <summary>Cloud session details</summary>
        <dl className="cloud-metadata">
          <dt>Repository</dt>
          <dd>{cloud.repository}</dd>
          <dt>Base branch</dt>
          <dd>{cloud.baseBranch ?? "Unreported"}</dd>
          {cloud.agentBranch && (
            <>
              <dt>Agent branch</dt>
              <dd>{cloud.agentBranch}</dd>
            </>
          )}
          <dt>Requested model</dt>
          <dd>{cloud.settings.model ?? "Command Code default"}</dd>
          <dt>Requested effort</dt>
          <dd>{cloud.settings.effort ?? "Command Code default"}</dd>
          {cloud.lastSyncAt && (
            <>
              <dt>Last checked</dt>
              <dd>
                <time dateTime={cloud.lastSyncAt}>
                  {formatDate.format(new Date(cloud.lastSyncAt))}
                </time>
              </dd>
            </>
          )}
        </dl>
        <p className="field-help">
          Fieldwork shows submitted tasks and cloud status. Use Command Code on the host for the
          live conversation and tool history.
        </p>
        {showNative && (
          <p className="field-help">
            Session ID <code className="cloud-reopen">{nativeId}</code>. Reopen it with the
            qualified Cloud controller.
          </p>
        )}
      </details>
    </div>
  );
}

export function CloudSettingsButton({
  projectId,
  cloud,
  disabled,
  save,
}: {
  projectId: string;
  cloud: CloudSession;
  disabled: boolean;
  save(settings: CloudSettings): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="secondary cloud-button"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        Cloud settings
      </button>
      {open && (
        <CloudSettingsDialog
          projectId={projectId}
          settings={cloud.settings}
          disabled={disabled}
          save={save}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function CloudSettingsDialog({
  projectId,
  settings,
  disabled,
  save,
  close,
}: {
  projectId: string;
  settings: CloudSettings;
  disabled: boolean;
  save(settings: CloudSettings): Promise<void>;
  close(): void;
}) {
  const check = useCloudProject(projectId);
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(true, dialog);
  const project = check.project;
  const models = project?.available ? project.models : [];
  return (
    <div className="controls-overlay">
      <form
        className="controls-panel"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cloud-settings-title"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !saving) close();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || saving || !project?.available) return;
          setError("");
          setSaving(true);
          void save(draft).then(close, (reason) => {
            setError(errorMessage(reason, "Could not save cloud settings."));
            setSaving(false);
          });
        }}
      >
        <header>
          <h2 id="cloud-settings-title">Cloud settings</h2>
          <button
            type="button"
            className="icon-button"
            disabled={saving}
            onClick={close}
            aria-label="Close cloud settings"
          >
            ×
          </button>
        </header>
        <p className="field-help">
          These requests apply on the next submission. Used values remain unconfirmed.
        </p>
        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {project?.available === false || check.error ? (
          <>
            <p className="notice" role="status">
              {project?.available === false ? project.reason : check.error}
            </p>
            <button type="button" className="secondary cloud-button" onClick={check.retry}>
              Check again
            </button>
          </>
        ) : !project ? (
          <p role="status">Loading cloud choices…</p>
        ) : null}
        <CloudSettingsFields
          settings={draft}
          models={models}
          onChange={setDraft}
          disabled={disabled || saving || !project?.available}
        />
        <button
          type="submit"
          className="primary create-submit"
          disabled={disabled || saving || !project?.available}
        >
          {saving ? "Saving…" : "Save for next task"}
        </button>
      </form>
    </div>
  );
}
