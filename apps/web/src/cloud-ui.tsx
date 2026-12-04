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
} from "@remote-agent-console/contracts";
import { useEffect, useRef, useState } from "react";
import { ActivityGlyph, useActivityAnimation } from "./activity-motion";
import type { MotionProfile } from "./motion-profile";
import { client, errorMessage, formatDate, useModalFocus } from "./workspace";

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
  const working = connected && !unconfirmed && cloudIsWorking(cloud.state);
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

function useCloudProject(projectId: string) {
  const [project, setProject] = useState<CloudProject>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly repeats the setup check.
  useEffect(() => {
    const controller = new AbortController();
    setProject(undefined);
    setError("");
    void client.getCloudProject(projectId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setProject(result);
      },
      (reason) => {
        if (!controller.signal.aborted)
          setError(errorMessage(reason, "Could not check cloud setup."));
      },
    );
    return () => controller.abort();
  }, [projectId, retry]);
  return { project, error, retry: () => setRetry((value) => value + 1) };
}

export function CloudCreation({
  projectId,
  pending,
  error,
  onCreate,
}: {
  projectId: string;
  pending: boolean;
  error: string;
  onCreate(input: CloudCreate): void;
}) {
  const check = useCloudProject(projectId);
  const [branch, setBranch] = useState<string>();
  const [settings, setSettings] = useState<CloudSettings>({});
  const [browse, setBrowse] = useState(false);
  const [sessions, setSessions] = useState<CloudDiscovery["sessions"]>();
  const [selected, setSelected] = useState("");
  const [listError, setListError] = useState("");
  const [branchError, setBranchError] = useState("");
  const available = check.project?.available === true;

  useEffect(() => {
    if (!available || !browse) return;
    const controller = new AbortController();
    setSessions(undefined);
    setListError("");
    void client.getCloudSessions(projectId, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setSessions(result.sessions);
      },
      (reason) => {
        if (!controller.signal.aborted)
          setListError(errorMessage(reason, "Could not list cloud sessions."));
      },
    );
    return () => controller.abort();
  }, [available, browse, projectId]);

  const project = check.project;
  if (!project?.available) {
    return (
      <div className="cloud-setup">
        {project ? (
          <p className="notice" role="status">
            {project.reason}
          </p>
        ) : check.error ? (
          <p className="error-banner" role="alert">
            {check.error}
          </p>
        ) : (
          <p role="status">Checking cloud setup…</p>
        )}
        {(project || check.error) && (
          <button type="button" className="secondary cloud-button" onClick={check.retry}>
            Check again
          </button>
        )}
      </div>
    );
  }

  const selectedBranch = branch ?? project.branch ?? "";
  return (
    <form
      className="cloud-setup"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        if (browse && selected) {
          onCreate({ location: "cloud", sessionId: selected });
          return;
        }
        const value = cloudBranchSchema.safeParse(selectedBranch.trim());
        if (!value.success) {
          setBranchError("Enter an existing GitHub branch.");
          return;
        }
        onCreate({ location: "cloud", baseBranch: value.data, settings });
      }}
    >
      <p className="cloud-repository">
        <strong>{project.repository}</strong>
      </p>
      <p className="field-help">
        An eligible account, linked GitHub login and repository app access are required.
      </p>
      <p className="field-help">
        Cloud uses the pushed GitHub branch and the linked account’s repository access. Tasks run
        without individual tool approvals and use infrastructure and model credits.
        <a
          className="cloud-doc-link"
          href="https://commandcode.ai/docs/cloud"
          target="_blank"
          rel="noreferrer"
        >
          Cloud requirements and pricing
        </a>
      </p>
      <button
        type="button"
        className="secondary browse-sessions"
        disabled={pending}
        aria-expanded={browse}
        onClick={() => {
          setBrowse(!browse);
          setSelected("");
        }}
      >
        {browse ? "Hide cloud sessions" : "Browse existing cloud sessions"}
      </button>
      {browse && (
        <div className="native-sessions">
          {listError ? (
            <p className="error-banner" role="alert">
              {listError}
            </p>
          ) : !sessions ? (
            <p role="status">Loading cloud sessions…</p>
          ) : sessions.length === 0 ? (
            <p>No cloud sessions found for this repository.</p>
          ) : (
            <label>
              Cloud session
              <select
                value={selected}
                onChange={(event) => setSelected(event.currentTarget.value)}
                disabled={pending}
              >
                <option value="">Start a cloud draft</option>
                {sessions.map(({ id, state }) => (
                  <option key={id} value={id}>
                    {cloudStateText(state)} · {id}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {!selected && (
        <>
          <label>
            Base branch
            <input
              type="text"
              className="cloud-branch"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={160}
              value={selectedBranch}
              disabled={pending}
              aria-invalid={Boolean(branchError)}
              aria-describedby={branchError ? "cloud-branch-error" : "cloud-branch-help"}
              onChange={(event) => {
                setBranch(event.currentTarget.value);
                setBranchError("");
              }}
            />
          </label>
          <p className="field-help" id="cloud-branch-help">
            {project.branch
              ? "Choose a branch that already exists on GitHub."
              : "Choose an existing GitHub branch explicitly."}
          </p>
          {branchError && (
            <p className="error-banner" id="cloud-branch-error" role="alert">
              {branchError}
            </p>
          )}
          {project.dirty && (
            <p className="notice">
              Some local changes or commits may be absent from the selected branch.
            </p>
          )}
          <CloudSettingsFields
            settings={settings}
            models={project.models}
            disabled={pending}
            onChange={setSettings}
          />
          <p className="field-help">
            Requested settings apply to the next task. The cloud summary leaves the values used
            unconfirmed.
          </p>
        </>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="primary create-submit" disabled={pending}>
        {pending ? "Opening…" : selected ? "Open cloud session" : "Create cloud draft"}
      </button>
    </form>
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
