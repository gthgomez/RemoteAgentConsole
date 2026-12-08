import { WorkspaceSheet } from "./adaptive-navigation";
import { AppearancePanel, type AppearanceSettings, type presentation } from "./appearance";
import { UpdatesPanel } from "./updates-panel";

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
            <summary>Updates</summary>
            <UpdatesPanel />
          </details>
        </div>
      </div>
    </WorkspaceSheet>
  );
}
