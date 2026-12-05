import {
  type CodexExecutionSettings,
  codexExecutionSettingsSchema,
} from "@remote-agent-console/contracts";

const workspace: CodexExecutionSettings = {
  sandbox: "workspace-write",
  approvalPolicy: "on-request",
  approvalReviewer: "user",
};
const profiles = [
  {
    id: "read-only",
    label: "Read-only",
    settings: { ...workspace, sandbox: "read-only", approvalPolicy: "never" },
  },
  { id: "workspace", label: "Workspace with approvals", settings: workspace },
  {
    id: "review",
    label: "Automatic review",
    settings: { ...workspace, approvalReviewer: "auto_review" },
  },
  {
    id: "unattended",
    label: "Restricted unattended",
    settings: { ...workspace, approvalPolicy: "never" },
  },
  {
    id: "full",
    label: "Full access",
    settings: { ...workspace, sandbox: "danger-full-access", approvalPolicy: "never" },
  },
] satisfies { id: string; label: string; settings: CodexExecutionSettings }[];

export function codexExecutionLabel(value: CodexExecutionSettings) {
  const preset = profiles.find(
    ({ settings }) =>
      settings.sandbox === value.sandbox &&
      settings.approvalPolicy === value.approvalPolicy &&
      settings.approvalReviewer === value.approvalReviewer,
  );
  return preset?.label ?? `${value.sandbox} · ${value.approvalPolicy}`;
}

export function CodexLaunchSettings({
  value,
  disabled,
  onChange,
}: {
  value: CodexExecutionSettings | undefined;
  disabled: boolean;
  onChange(value: CodexExecutionSettings | undefined): void;
}) {
  const selected = value ?? workspace;
  function change(kind: keyof CodexExecutionSettings, update: string) {
    const result = codexExecutionSettingsSchema.safeParse({ ...selected, [kind]: update });
    if (result.success) onChange(result.data);
  }
  const preset = value
    ? (profiles.find(({ label }) => label === codexExecutionLabel(value))?.id ?? "custom")
    : "";
  return (
    <>
      <label className="controls-field">
        Execution permissions
        <select
          value={preset}
          disabled={disabled}
          onChange={(event) =>
            onChange(profiles.find(({ id }) => id === event.currentTarget.value)?.settings)
          }
        >
          <option value="">Use host default</option>
          {profiles.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
          <option value="custom" disabled>
            Custom
          </option>
        </select>
      </label>
      <details>
        <summary>Advanced permissions</summary>
        <label className="controls-field">
          Sandbox
          <select
            value={selected.sandbox}
            disabled={disabled}
            onChange={(event) => change("sandbox", event.currentTarget.value)}
          >
            <option value="read-only">Read-only</option>
            <option value="workspace-write">Workspace write</option>
            <option value="danger-full-access">Full access</option>
          </select>
        </label>
        <label className="controls-field">
          Approval policy
          <select
            value={selected.approvalPolicy}
            disabled={disabled}
            onChange={(event) => change("approvalPolicy", event.currentTarget.value)}
          >
            <option value="untrusted">Ask for untrusted commands</option>
            <option value="on-request">On request</option>
            <option value="never">Never ask</option>
          </select>
        </label>
        <label className="controls-field">
          Approval reviewer
          <select
            value={selected.approvalReviewer}
            disabled={disabled}
            onChange={(event) => change("approvalReviewer", event.currentTarget.value)}
          >
            <option value="user">You</option>
            <option value="auto_review">Codex automatic review</option>
          </select>
        </label>
      </details>
      {selected.sandbox === "danger-full-access" && (
        <p>
          Full access allows Codex to run commands and write files with your Windows account’s
          permissions.
        </p>
      )}
    </>
  );
}
