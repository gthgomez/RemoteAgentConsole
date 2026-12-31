import type {
  DiscoverProjectsResponse,
  PairedDeviceSummary,
  ProjectRegistryResponse,
  RuntimeSummary,
} from "@remote-agent-console/client-sdk";
import type { CloudReadiness } from "@remote-agent-console/contracts";
import { useCallback, useEffect, useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import { AppearancePanel, type AppearanceSettings, type platformPresentation } from "./appearance";
import {
  clearCachedSessions,
  isPersistentCacheEnabled,
  setPersistentCacheEnabled,
} from "./session-store";
import { UpdatesPanel } from "./updates-panel";
import { client, errorMessage, formatDate } from "./workspace";

const readinessLabels: Record<string, string> = {
  ready: "Ready",
  setup_required: "Setup required",
  confirmed: "Confirmed",
  required: "Sign-in or setup required",
  expired: "Expired",
  unavailable: "Unavailable",
  unconfirmed: "Unconfirmed",
  unknown: "Unknown",
  env_blocked: "Blocked by host configuration",
  version_mismatch: "Controller version mismatch",
  unknown_until_task: "Unconfirmed before submission",
  unavailable_via_cli: "Provider usage unavailable through the CLI",
  limit_reported: "Provider reported a limit",
};

function CloudAdministration() {
  const [readiness, setReadiness] = useState<CloudReadiness>();
  const [check, setCheck] = useState(0);
  const [settledCheck, setSettledCheck] = useState(-1);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void client.getCloudReadiness(check > 0, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setReadiness(result);
        setError("");
        setSettledCheck(check);
      },
      (reason) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason, "Could not check Command Code Cloud."));
        setSettledCheck(check);
      },
    );
    return () => controller.abort();
  }, [check]);
  const checking = check !== settledCheck;
  const rows = readiness && [
    ["Cloud availability", readiness.availability],
    [
      "Controller",
      readiness.controller.status,
      readiness.controller.version,
      readiness.controller.message,
    ],
    [
      "Command Code sign-in",
      readiness.authentication.state,
      readiness.authentication.user,
      readiness.authentication.message,
    ],
    ["Linked GitHub account", readiness.githubAccount.state, readiness.githubAccount.detail],
    ["Plan eligibility", readiness.eligibility.state, readiness.eligibility.detail],
    [
      "GitHub App access",
      readiness.repositoryAccess.appAccessState,
      readiness.repositoryAccess.detail,
    ],
    ["Provider capacity", readiness.capacity.providerUsageState, readiness.capacity.detail],
  ];
  return (
    <div className="qp-settings-section">
      <p role="status" className="field-help">
        {checking
          ? "Checking Command Code Cloud…"
          : readiness && `Last completed check ${formatDate.format(new Date(readiness.checkedAt))}`}
      </p>
      {!checking && error && (
        <p role="alert" className="error-banner">
          {error}
        </p>
      )}
      {readiness && rows && (
        <>
          <dl className="qp-cloud-readiness">
            {rows.map(([label, state, ...details]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  {state && (readinessLabels[state] ?? state)}
                  {details.filter(Boolean).map((detail) => (
                    <small key={detail}>{detail}</small>
                  ))}
                </dd>
              </div>
            ))}
            <div>
              <dt>Host capacity</dt>
              <dd>
                {readiness.capacity.hostActiveProcesses} / {readiness.capacity.hostMaxProcesses}{" "}
                controller processes
              </dd>
            </div>
          </dl>
          <ul className="qp-registry-list">
            {readiness.recoveryActions.map((action) => (
              <li key={action.id} className="qp-registry-item">
                <div>
                  {action.href?.startsWith("https://") ? (
                    <a href={action.href} target="_blank" rel="noreferrer">
                      {action.label}
                    </a>
                  ) : (
                    <strong>{action.label}</strong>
                  )}
                  {action.detail && <p className="field-help">{action.detail}</p>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <button
        type="button"
        className="quiet-action"
        disabled={checking}
        onClick={() => setCheck(check + 1)}
      >
        Refresh Cloud readiness
      </button>
    </div>
  );
}

function ProjectsSettingsPanel() {
  const [registry, setRegistry] = useState<ProjectRegistryResponse>();
  const [discovery, setDiscovery] = useState<DiscoverProjectsResponse>();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualPath, setManualPath] = useState("");

  const load = useCallback(async () => {
    try {
      const next = await client.getProjectRegistry(includeArchived);
      setRegistry(next);
      setError("");
    } catch (reason) {
      setError(errorMessage(reason, "Could not load project registry."));
    }
  }, [includeArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runDiscovery() {
    setBusy(true);
    setError("");
    try {
      setDiscovery(await client.discoverProjects());
    } catch (reason) {
      setError(errorMessage(reason, "Owner terminal or local access required to discover repos."));
    } finally {
      setBusy(false);
    }
  }

  async function register(input: { displayName: string; path: string; cloudRepository?: string }) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await client.registerProject({
        ...input,
        ...(registry?.revision ? { expectedRevision: registry.revision } : {}),
      });
      setStatus(`Registered ${input.displayName}.`);
      await load();
      if (discovery) setDiscovery(await client.discoverProjects());
    } catch (reason) {
      setError(errorMessage(reason, "Could not register project."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchive(id: string, archived: boolean) {
    setBusy(true);
    setError("");
    try {
      await client.updateProject(id, {
        archived,
        ...(registry?.revision ? { expectedRevision: registry.revision } : {}),
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason, "Could not update project."));
    } finally {
      setBusy(false);
    }
  }

  async function renameProject(id: string, currentName: string) {
    const next = window.prompt("Project display name", currentName)?.trim();
    if (!next || next === currentName) return;
    setBusy(true);
    setError("");
    try {
      await client.updateProject(id, {
        displayName: next,
        ...(registry?.revision ? { expectedRevision: registry.revision } : {}),
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason, "Could not rename project."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleCloudGrant(id: string, enabled: boolean, repository?: string) {
    setBusy(true);
    setError("");
    try {
      await client.setProjectCloudGrant(id, {
        enabled,
        ...(repository ? { repository } : {}),
        ...(registry?.revision ? { expectedRevision: registry.revision } : {}),
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason, "Could not update Cloud authorization."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="qp-settings-section">
      <div className="qp-inline-actions">
        <button
          type="button"
          className="quiet-action"
          disabled={busy}
          onClick={() => void runDiscovery()}
        >
          Discover Git repos
        </button>
        <label className="qp-checkbox-row">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.currentTarget.checked)}
          />
          Show archived
        </label>
      </div>
      {error && (
        <p className="selector-error" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="selector-note" role="status">
          {status}
        </p>
      )}
      {registry && (
        <ul className="qp-registry-list">
          {registry.projects.map((project) => (
            <li key={project.id} className="qp-registry-item">
              <div>
                <strong>{project.displayName}</strong>
                <span className="qp-muted">
                  {" "}
                  · {project.readiness ?? "ready"}
                  {project.archived ? " · archived" : ""}
                  {project.cloudRepository
                    ? ` · ${project.cloudRepository}${project.cloudGranted ? " (Cloud enabled)" : " (Cloud revoked)"}`
                    : ""}
                </span>
              </div>
              <div className="qp-inline-actions">
                <button
                  type="button"
                  className="quiet-action"
                  disabled={busy}
                  onClick={() => void renameProject(project.id, project.displayName)}
                >
                  Rename
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  disabled={busy}
                  onClick={() => void toggleArchive(project.id, !project.archived)}
                >
                  {project.archived ? "Restore" : "Archive"}
                </button>
                {project.cloudRepository && (
                  <button
                    type="button"
                    className="quiet-action"
                    disabled={busy}
                    onClick={() =>
                      void toggleCloudGrant(
                        project.id,
                        !project.cloudGranted,
                        project.cloudRepository,
                      )
                    }
                  >
                    {project.cloudGranted ? "Revoke Cloud" : "Grant Cloud"}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {discovery && (
        <div className="qp-discovery-results">
          <p className="selector-note">
            Discovered {discovery.candidates.length} Git repositories in approved roots:
          </p>
          <ul className="qp-registry-list">
            {discovery.candidates.map((candidate) => (
              <li key={candidate.path} className="qp-registry-item">
                <div>
                  <strong>{candidate.displayName}</strong>
                  <span className="qp-muted">
                    {" "}
                    · {candidate.relativePath}
                    {candidate.gitOrigin ? ` · ${candidate.gitOrigin}` : ""}
                  </span>
                </div>
                {candidate.alreadyRegistered ? (
                  <span className="qp-muted">Registered</span>
                ) : (
                  <button
                    type="button"
                    className="quiet-action"
                    disabled={busy}
                    onClick={() =>
                      void register({
                        displayName: candidate.displayName,
                        path: candidate.path,
                        ...(candidate.gitOrigin ? { cloudRepository: candidate.gitOrigin } : {}),
                      })
                    }
                  >
                    Register
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <form
        className="qp-manual-project"
        onSubmit={(e) => {
          e.preventDefault();
          if (!manualName.trim() || !manualPath.trim()) return;
          void register({ displayName: manualName.trim(), path: manualPath.trim() });
        }}
      >
        <input
          type="text"
          placeholder="Display name"
          value={manualName}
          onChange={(e) => setManualName(e.currentTarget.value)}
        />
        <input
          type="text"
          placeholder="Absolute path inside approved root"
          value={manualPath}
          onChange={(e) => setManualPath(e.currentTarget.value)}
        />
        <button type="submit" className="quiet-action" disabled={busy}>
          Add local folder
        </button>
      </form>
    </div>
  );
}

function AgentsSettingsPanel() {
  const [runtimes, setRuntimes] = useState<RuntimeSummary[]>([]);
  const [error, setError] = useState("");
  const [persistCache, setPersistCache] = useState(() => isPersistentCacheEnabled());

  useEffect(() => {
    void client
      .getRuntimes()
      .then(setRuntimes)
      .catch((reason) => setError(errorMessage(reason, "Could not inspect agents.")));
  }, []);

  return (
    <div className="qp-settings-section">
      {error && (
        <p className="selector-error" role="alert">
          {error}
        </p>
      )}
      <ul className="qp-registry-list">
        {runtimes.map((runtime) => (
          <li key={runtime.id} className="qp-registry-item">
            <div>
              <strong>{runtime.displayName}</strong>
              <span className="qp-muted">
                {" "}
                ·{" "}
                {runtime.installed
                  ? `Installed (${runtime.version ?? "unknown"})`
                  : "Not installed"}
                {runtime.installed && "authentication" in runtime
                  ? ` · Auth: ${runtime.authentication ?? "unknown"}`
                  : ""}
              </span>
            </div>
          </li>
        ))}
      </ul>
      <div className="qp-inline-actions">
        <label className="qp-checkbox-row">
          <input
            type="checkbox"
            checked={persistCache}
            onChange={(e) => {
              const checked = e.currentTarget.checked;
              setPersistCache(checked);
              setPersistentCacheEnabled(checked);
            }}
          />
          Persist offline transcript cache (IndexedDB)
        </label>
        <button type="button" className="quiet-action" onClick={() => clearCachedSessions()}>
          Clear transcript cache
        </button>
      </div>
    </div>
  );
}

function DevicesSettingsPanel() {
  const [devices, setDevices] = useState<PairedDeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDevices(await client.getDevices());
      setError("");
    } catch (reason) {
      setDevices([]);
      setError(errorMessage(reason, "Could not load paired devices."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(device: PairedDeviceSummary) {
    if (!window.confirm(`Revoke access for ${device.displayName}?\nDevice ID: ${device.id}`))
      return;
    setBusyId(device.id);
    setStatus("");
    setError("");
    try {
      await client.revokeDevice(device.id);
      await load();
      setStatus(`Access revoked for ${device.displayName} (${device.id}).`);
    } catch (reason) {
      setError(errorMessage(reason, "Could not revoke device access."));
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="qp-settings-section">
      <p className="field-help">
        Paired devices can access this host until revoked. Revocation disconnects that device.
      </p>
      <button
        type="button"
        className="quiet-action"
        disabled={loading || busyId !== ""}
        onClick={() => void load()}
      >
        Refresh devices
      </button>
      {loading && <p role="status">Loading devices…</p>}
      {error && (
        <p role="alert" className="selector-error">
          {error}
        </p>
      )}
      {status && (
        <p role="status" className="selector-note">
          {status}
        </p>
      )}
      {!loading && !error && devices.length === 0 && <p>No paired devices.</p>}
      {!loading && !error && devices.length > 0 && (
        <ul className="qp-registry-list">
          {devices.map((device) => (
            <li key={device.id} className="qp-registry-item">
              <div>
                <strong>{device.displayName}</strong>
                <span className="qp-muted">
                  {" · "}
                  {device.revokedAt === null ? "Active" : "Revoked"}
                  {" · Last seen: "}
                  {device.lastSeenAt === null
                    ? "Never"
                    : formatDate.format(new Date(device.lastSeenAt))}
                  {" · Paired: "}
                  {formatDate.format(new Date(device.createdAt))}
                  {" · ID: "}
                  <code>{device.id}</code>
                </span>
              </div>
              {device.revokedAt === null && (
                <button
                  type="button"
                  className="quiet-action"
                  disabled={busyId !== ""}
                  onClick={() => void revoke(device)}
                  aria-label={`Revoke access for ${device.displayName}, device ID ${device.id}`}
                >
                  {busyId === device.id ? "Revoking…" : "Revoke access"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function WorkspaceSettings({
  theme,
  settings,
  onChange,
  onClose,
}: {
  theme: ReturnType<typeof platformPresentation>;
  settings: AppearanceSettings;
  onChange(value: AppearanceSettings): void;
  onClose(): void;
}) {
  const [cloudOpen, setCloudOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  return (
    <WorkspaceSheet title="Settings" className="qp-sheet" onClose={onClose}>
      <div
        className="qp-sheet-frame"
        {...theme}
        data-motion={settings.motion.mode === "reduced" ? "reduced" : undefined}
      >
        <header className="qp-sheet-header">
          <h2>Settings</h2>
          <button type="button" aria-label="Close" onClick={onClose} className="qp-icon-button">
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <div className="qp-sheet-scroll qp-settings-page">
          <AppearancePanel value={settings} onChange={onChange} />
          <details>
            <summary>Projects</summary>
            <ProjectsSettingsPanel />
          </details>
          <details onToggle={(event) => setCloudOpen(event.currentTarget.open)}>
            <summary>Command Code Cloud</summary>
            {cloudOpen && <CloudAdministration />}
          </details>
          <details>
            <summary>Agents &amp; connections</summary>
            <AgentsSettingsPanel />
          </details>
          <details>
            <summary>Updates</summary>
            <UpdatesPanel />
          </details>
          <details onToggle={(event) => setDevicesOpen(event.currentTarget.open)}>
            <summary>Paired devices</summary>
            {devicesOpen && <DevicesSettingsPanel />}
          </details>
        </div>
      </div>
    </WorkspaceSheet>
  );
}
