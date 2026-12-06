import {
  type CodexExecutionSettings,
  codexExecutionSettingsSchema,
  defaultCodexExecution,
  codexExecutionPresets as profiles,
  sameCodexExecution,
} from "@remote-agent-console/contracts";
import { useRef, useState } from "react";
import { ChoiceRows } from "./session-selectors";

const hostDefault = {
  value: "inherited",
  label: "Use host default",
  description:
    "Fieldwork requests workspace write and on-request approvals. Codex supplies the reviewer from host configuration.",
};
const customChoice = {
  value: "custom",
  label: "Custom permissions",
  description: "Choose the sandbox, approval policy and reviewer.",
};

export function codexExecutionLabel(value: CodexExecutionSettings) {
  const preset = profiles.find(({ settings }) => sameCodexExecution(settings, value));
  return preset
    ? permissionChoice(preset.id, preset.label, preset.description).label
    : "Custom permissions";
}

export function permissionChoice(value: string, label: string, description?: string) {
  return {
    value,
    label: value === "workspace" ? "Ask for approval" : value === "review" ? "Auto review" : label,
    ...(description && { description }),
  };
}

const launchChoices = [
  hostDefault,
  ...profiles.map(({ id, label, description }) => permissionChoice(id, label, description)),
  customChoice,
];

export function CodexLaunchSettings({
  value,
  disabled,
  onChange,
}: {
  value: CodexExecutionSettings | undefined;
  disabled: boolean;
  onChange(value: CodexExecutionSettings | undefined): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState(defaultCodexExecution);
  const equivalentPreset = profiles.find(({ settings }) => sameCodexExecution(settings, value));
  const selection = custom ? "custom" : (equivalentPreset?.id ?? (value ? "custom" : "inherited"));
  const activeChoice = launchChoices.find(({ value }) => value === selection);
  function change(kind: keyof CodexExecutionSettings, update: string) {
    const next = codexExecutionSettingsSchema.safeParse({ ...draft, [kind]: update });
    if (!next.success) return;
    setDraft(next.data);
    onChange(next.data);
  }
  return (
    <section className="qp-permissions" aria-label="Launch permissions">
      <button
        ref={toggle}
        type="button"
        className="qp-choice"
        disabled={disabled}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span>
          <small>Permissions</small>
          <strong>{activeChoice?.label}</strong>
        </span>
        <span aria-hidden="true">{expanded ? "⌃" : "›"}</span>
      </button>
      {selection === "inherited" && (
        <p className="field-help">
          The host supplies the reviewer. Effective permissions are unconfirmed until Codex starts.
        </p>
      )}
      {expanded && (
        <ChoiceRows
          choices={launchChoices}
          selected={selection}
          disabled={disabled}
          onChange={(id) => {
            setCustom(id === "custom");
            onChange(id === "custom" ? draft : profiles.find((item) => item.id === id)?.settings);
            setExpanded(false);
            toggle.current?.focus();
          }}
        />
      )}
      {custom && (
        <fieldset className="qp-custom" disabled={disabled}>
          <legend>Custom permissions</legend>
          <label>
            Sandbox
            <select
              value={draft.sandbox}
              onChange={(event) => change("sandbox", event.currentTarget.value)}
            >
              <option value="read-only">Read-only</option>
              <option value="workspace-write">Workspace write</option>
              <option value="danger-full-access">Full access</option>
            </select>
          </label>
          <label>
            Approval policy
            <select
              value={draft.approvalPolicy}
              onChange={(event) => change("approvalPolicy", event.currentTarget.value)}
            >
              <option value="untrusted">Ask for untrusted commands</option>
              <option value="on-request">On request</option>
              <option value="never">Never ask</option>
            </select>
          </label>
          <label>
            Approval reviewer
            <select
              value={draft.approvalReviewer}
              onChange={(event) => change("approvalReviewer", event.currentTarget.value)}
            >
              <option value="user">You</option>
              <option value="auto_review">Codex automatic review</option>
            </select>
          </label>
          {draft.approvalPolicy === "never" && (
            <p className="field-help">
              The agent cannot ask the reviewer to approve an operation under this policy.
            </p>
          )}
        </fieldset>
      )}
      {value?.sandbox === "danger-full-access" && (
        <p className="notice">
          Full access allows commands and file writes with the host account’s permissions.
        </p>
      )}
    </section>
  );
}
