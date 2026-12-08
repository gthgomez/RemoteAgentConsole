import type {
  DiscoverProjectsResponse,
  ProjectRegistryResponse,
  RuntimeSummary,
} from "@remote-agent-console/client-sdk";
import { useCallback, useEffect, useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import { AppearancePanel, type AppearanceSettings, type presentation } from "./appearance";
import {
  clearCachedSessions,
  isPersistentCacheEnabled,
  setPersistentCacheEnabled,
} from "./session-store";
import { UpdatesPanel } from "./updates-panel";
import { client, errorMessage } from "./workspace";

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

export function WorkspaceSettings({
  theme,
  settings,
  onChange,
  onClose,
}: {
  theme: ReturnType<typeof presentation>;
  settings: AppearanceSettings;
  onChange(value: AppearanceSettings): void;
  onClose(): void;
}) {
  return (
    <WorkspaceSheet title="Settings" className="qp-sheet" onClose={onClose}>
      <div
        className="qp-sheet-frame"
        style={theme.style}
        data-scheme={theme.scheme}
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
          <details>
            <summary>Agents &amp; connections</summary>
            <AgentsSettingsPanel />
          </details>
          <details>
            <summary>Updates</summary>
            <UpdatesPanel />
          </details>
        </div>
      </div>
    </WorkspaceSheet>
  );
}
