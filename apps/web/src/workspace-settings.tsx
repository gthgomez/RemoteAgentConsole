import type { ProjectSummary, RuntimeSummary } from "@remote-agent-console/client-sdk";
import { useState } from "react";
import { WorkspaceSheet } from "./adaptive-navigation";
import { AppearancePanel, type AppearanceSettings, type presentation } from "./appearance";
import { preferredAgentKey, preferredProjectKey } from "./session-launcher";
import { UpdatesPanel } from "./updates-panel";
import { draftText, RuntimeMark, saveDraft } from "./workspace";

export function WorkspaceSettings({
  theme,
  settings,
  onChange,
  projects,
  runtimes,
  hostname,
  hostOnline,
  onClose,
}: {
  theme: ReturnType<typeof presentation>;
  settings: AppearanceSettings;
  onChange(value: AppearanceSettings): void;
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  hostname: string;
  hostOnline: boolean;
  onClose(): void;
}) {
  const [preferredAgent, setPreferredAgent] = useState(() => draftText(preferredAgentKey));
  const [preferredProject, setPreferredProject] = useState(() => draftText(preferredProjectKey));
  const localAgents = runtimes.filter(
    (runtime) => runtime.installed && runtime.capabilities.sessions.create,
  );
  return (
    <WorkspaceSheet title="Settings" className="qp-sheet qp-settings" onClose={onClose}>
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
          <AppearancePanel value={settings} onChange={onChange} runtimes={runtimes} />
          <details>
            <summary>Agents &amp; runtimes</summary>
            <div className="qp-settings-body">
              {!runtimes.length && <p>Agent availability will appear when the host connects.</p>}
              <ul className="runtime-list">
                {runtimes.map((runtime) => (
                  <li key={runtime.id}>
                    <RuntimeMark id={runtime.id} />
                    <div>
                      <strong>{runtime.displayName}</strong>
                      {runtime.installed ? (
                        <p>
                          {runtime.version ?? "Installed"} ·{" "}
                          {runtime.authentication === "authenticated"
                            ? "Authenticated"
                            : runtime.authentication === "required"
                              ? "Sign in on the host"
                              : "Sign-in status unknown"}
                          {runtime.capabilities.sessions.resume && " · Can resume"}
                        </p>
                      ) : (
                        <p>Executable unavailable on the host</p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </details>
          <details>
            <summary>Session defaults</summary>
            <div className="qp-settings-body">
              <label>
                Preferred agent
                <select
                  value={preferredAgent}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setPreferredAgent(value);
                    saveDraft(preferredAgentKey, value);
                  }}
                >
                  <option value="">Choose an available agent</option>
                  {preferredAgent && !localAgents.some(({ id }) => id === preferredAgent) && (
                    <option value={preferredAgent}>Previous agent unavailable</option>
                  )}
                  {localAgents.map(({ id, displayName }) => (
                    <option key={id} value={id}>
                      {displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Preferred project
                <select
                  value={preferredProject}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setPreferredProject(value);
                    saveDraft(preferredProjectKey, value);
                  }}
                >
                  <option value="">Choose the host’s first approved project</option>
                  {preferredProject && !projects.some(({ id }) => id === preferredProject) && (
                    <option value={preferredProject}>Previous project unavailable</option>
                  )}
                  {projects.map(({ id, displayName }) => (
                    <option key={id} value={id}>
                      {displayName}
                    </option>
                  ))}
                </select>
              </label>
              <p className="field-help">
                Local launches update these preferences on this browser. Reasoning choices follow
                each open agent session.
              </p>
            </div>
          </details>
          <details>
            <summary>Projects</summary>
            <div className="qp-settings-body">
              {projects.length ? (
                <ul>
                  {projects.map(({ id, displayName }) => (
                    <li key={id}>{displayName}</li>
                  ))}
                </ul>
              ) : (
                <p>No approved projects were reported.</p>
              )}
              <p className="field-help">
                Approve projects on the host. Cloud repository and branch eligibility is checked
                when you configure or find a Cloud session.
              </p>
            </div>
          </details>
          <details>
            <summary>Connection &amp; devices</summary>
            <div className="qp-settings-body">
              <p>
                <strong>{hostname}</strong> · {hostOnline ? "Connected" : "Host unavailable"}
              </p>
              <p className="field-help">Manage device pairing and revocation on the host.</p>
            </div>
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
