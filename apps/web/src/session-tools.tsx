import type { ChangeSessionControl, SessionControls } from "@remote-agent-console/client-sdk";
import { type CSSProperties, type MouseEvent, useEffect, useRef, useState } from "react";
import { codexExecutionLabel } from "./codex-launch-settings";
import { client, errorMessage, useModalFocus } from "./workspace";

export type ObservedExecutionMode = { label: string | undefined; revision: number | undefined };
export type ObservedModel = { label: string; effort: string | undefined };

export function SessionTools({
  sessionId,
  disabled,
  draft,
  onCommand,
  onDisconnect,
  onMode,
  onModel,
}: {
  sessionId: string;
  disabled: boolean;
  draft: string;
  onCommand(command: string): void;
  onDisconnect(): Promise<void>;
  onMode(mode: ObservedExecutionMode | undefined): void;
  onModel(model: ObservedModel | undefined): void;
}) {
  const [controls, setControls] = useState<SessionControls>();
  const [panel, setPanel] = useState<"model" | "commands" | "mode">();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [menuPosition, setMenuPosition] = useState<CSSProperties>();
  const [dismissedPrefix, setDismissedPrefix] = useState<string>();
  const revision = useRef(0);
  const changing = useRef(false);
  const dialog = useRef<HTMLElement>(null);
  useModalFocus(Boolean(panel), dialog);
  useEffect(() => {
    if (!panel) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPanel(undefined);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [panel]);

  useEffect(() => {
    const controller = new AbortController();
    let latestRefresh = 0;
    async function refresh() {
      if (changing.current) return;
      const version = revision.current;
      const request = ++latestRefresh;
      try {
        const value = await client.getSessionControls(sessionId, controller.signal);
        if (
          !controller.signal.aborted &&
          revision.current === version &&
          request === latestRefresh
        ) {
          setControls(value);
          setLoadError("");
        }
      } catch (reason) {
        if (
          !controller.signal.aborted &&
          revision.current === version &&
          request === latestRefresh
        ) {
          setLoadError(errorMessage(reason, "Could not load session controls."));
        }
      }
    }
    void refresh();
    const interval = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 8_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [sessionId]);

  async function update(input: ChangeSessionControl) {
    if (disabled || changing.current) return;
    changing.current = true;
    revision.current += 1;
    setSaving(true);
    setError("");
    try {
      const result = await client.setSessionControl(sessionId, input);
      setControls(result);
      if (input.kind === "mode" && result.mode?.current !== input.value)
        setError("The runtime retained a different mode.");
      setLoadError("");
    } catch (reason) {
      setError(errorMessage(reason, "Could not apply this setting."));
      if (input.kind === "mode") {
        try {
          setControls(await client.getSessionControls(sessionId));
        } catch {
          setControls((current) =>
            current ? { ...current, mode: undefined, codexExecution: undefined } : undefined,
          );
        }
      }
    } finally {
      changing.current = false;
      setSaving(false);
    }
  }

  const nativeMode = controls?.mode;
  const modeLabel =
    nativeMode?.choices.find(({ value }) => value === nativeMode.current)?.label ??
    nativeMode?.current;
  const executionLabel = controls?.codexExecution
    ? codexExecutionLabel(controls.codexExecution)
    : modeLabel;
  useEffect(() => {
    onMode(executionLabel ? { label: executionLabel, revision: nativeMode?.revision } : undefined);
  }, [executionLabel, nativeMode?.revision, onMode]);
  const model = controls?.model;
  const effort = controls?.effort;
  const modelLabel =
    model?.choices.find(({ value }) => value === model.current)?.label ?? model?.current;
  const effortLabel =
    effort?.choices.find(({ value }) => value === effort.current)?.label ?? effort?.current;
  useEffect(() => {
    onModel(modelLabel ? { label: modelLabel, effort: effortLabel } : undefined);
  }, [modelLabel, effortLabel, onModel]);
  const commands = controls?.commands ?? [];
  const prefix = /^\/([^\s]*)$/.exec(draft)?.[1];
  const inlineCommands =
    prefix === undefined ? [] : commands.filter(({ name }) => name.startsWith(prefix)).slice(0, 5);
  const term = query.trim().toLowerCase();
  const visibleCommands = commands
    .filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(term))
    .slice(0, 40);
  const visibleModels =
    model?.choices
      .filter(
        ({ value, label }) =>
          value.toLowerCase().includes(term) || label.toLowerCase().includes(term),
      )
      .slice(0, 40) ?? [];

  function open(mode: "model" | "commands" | "mode", event: MouseEvent<HTMLButtonElement>) {
    const anchor = event.currentTarget.getBoundingClientRect();
    setMenuPosition({
      "--menu-bottom": `${innerHeight - anchor.top + 6}px`,
      "--menu-available": `${Math.max(anchor.top, 140)}px`,
      "--menu-left": `${Math.max(12, Math.min(anchor.left, innerWidth - 390))}px`,
    } as CSSProperties);
    setPanel(mode);
    setQuery("");
  }

  function chooseCommand(command: SessionControls["commands"][number]) {
    onCommand(`/${command.name}${command.hint ? " " : ""}`);
    setPanel(undefined);
  }

  return (
    <div className="session-tools">
      {inlineCommands.length > 0 && !panel && dismissedPrefix !== prefix && (
        <ul
          className="slash-suggestions"
          aria-label="Matching commands"
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape")
              return;
            event.preventDefault();
            const choices = Array.from(event.currentTarget.querySelectorAll("button"));
            const current = choices.indexOf(event.target as HTMLButtonElement);
            const next = current + (event.key === "ArrowDown" ? 1 : -1);
            if (event.key === "Escape" || next < 0) {
              if (event.key === "Escape") setDismissedPrefix(prefix);
              document.getElementById("prompt")?.focus();
            } else choices[next]?.focus();
          }}
        >
          {inlineCommands.map((command) => (
            <li key={command.name}>
              <button type="button" onClick={() => chooseCommand(command)}>
                <strong>/{command.name}</strong>
                <span>{command.description}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="session-tools-bar">
        {commands.length > 0 && (
          <button
            type="button"
            className="text-button command-launcher"
            aria-label="Commands"
            title="Slash commands"
            aria-haspopup="dialog"
            onClick={(event) => open("commands", event)}
          >
            /
          </button>
        )}
        <button
          type="button"
          className="text-button session-model"
          aria-haspopup="dialog"
          onClick={(event) => open("model", event)}
        >
          <span>{modelLabel ?? "Session settings"}</span>
          {effortLabel && <small>{effortLabel}</small>}
          <span aria-hidden="true">⌄</span>
        </button>
        {controls?.collaboration && (
          <label className="text-button">
            <span className="sr-only">Collaboration mode</span>
            <select
              aria-label="Collaboration mode"
              value={controls.collaboration.requested ?? controls.collaboration.confirmed ?? ""}
              disabled={disabled || saving}
              onChange={(event) => {
                if (controls.collaboration)
                  void update({
                    kind: "collaboration",
                    value: event.currentTarget.value,
                    expectedRevision: controls.collaboration.revision,
                  });
              }}
            >
              <option value="" disabled>
                Collaboration
              </option>
              {controls.collaboration.choices.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {nativeMode && (
          <button
            type="button"
            className="text-button session-mode"
            aria-label={`Execution mode: ${executionLabel ?? "Select mode"}`}
            aria-haspopup="dialog"
            onClick={(event) => open("mode", event)}
          >
            {executionLabel ?? "Select mode"} <span aria-hidden="true">⌄</span>
          </button>
        )}
      </div>
      {controls?.collaboration?.requested && (
        <p className="controls-current" role="status">
          Collaboration choice requested for the next prompt.
        </p>
      )}
      {!panel && error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {panel && (
        <div
          className="controls-overlay"
          style={menuPosition}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setPanel(undefined);
          }}
        >
          <section
            ref={dialog}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="session-controls-title"
            className="controls-panel"
          >
            <header>
              <h2 id="session-controls-title">
                {panel === "model"
                  ? "Model and effort"
                  : panel === "mode"
                    ? "Execution mode"
                    : "Slash commands"}
              </h2>
              <button
                type="button"
                className="icon-button"
                aria-label="Close session controls"
                onClick={() => setPanel(undefined)}
              >
                ×
              </button>
            </header>
            {(error || loadError) && (
              <p className="error-banner" role="alert">
                {error || loadError}
              </p>
            )}
            {panel === "mode" && nativeMode ? (
              <div className="controls-stack">
                {modeLabel && (
                  <p className="controls-current">
                    Effective mode <strong>{executionLabel}</strong>
                  </p>
                )}
                {saving && <p role="status">Waiting for the runtime to confirm the change.</p>}
                <ul className="control-results" aria-label="Runtime modes">
                  {nativeMode.choices.map(({ value, label, description }) => (
                    <li key={value}>
                      <button
                        type="button"
                        aria-pressed={value === nativeMode.current}
                        disabled={disabled || saving}
                        onClick={() =>
                          void update({
                            kind: "mode",
                            value,
                            expectedRevision: nativeMode.revision,
                          })
                        }
                      >
                        <strong>{label}</strong>
                        {description && <span>{description}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : panel === "model" ? (
              <>
                {model ? (
                  <>
                    <p className="controls-current">
                      Selected for next prompt <strong>{modelLabel}</strong>
                    </p>
                    {effort && (
                      <label className="controls-field">
                        Reasoning effort
                        <select
                          value={effort.current}
                          disabled={disabled || saving}
                          onChange={(event) =>
                            void update({ kind: "effort", value: event.currentTarget.value })
                          }
                        >
                          {effort.choices.map(({ value, label }) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="controls-field">
                      Find a model
                      <input
                        type="search"
                        value={query}
                        onChange={(event) => setQuery(event.currentTarget.value)}
                      />
                    </label>
                    {visibleModels.length ? (
                      <ul className="control-results" aria-label="Available models">
                        {visibleModels.map(({ value, label }) => (
                          <li key={value}>
                            <button
                              type="button"
                              aria-pressed={value === model.current}
                              disabled={disabled || saving}
                              onClick={() => void update({ kind: "model", value })}
                            >
                              <strong>{label}</strong>
                              <span>{value}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p role="status">
                        {term ? "No matching models." : "This session has no model choices."}
                      </p>
                    )}
                  </>
                ) : (
                  <p role="status">
                    {controls
                      ? "This session has no model or effort controls."
                      : loadError
                        ? "Session settings unavailable."
                        : "Loading model and effort…"}
                  </p>
                )}
                {disabled && <p role="status">Settings can be changed when the session is idle.</p>}
                {saving && <p role="status">Applying session setting…</p>}
                <button
                  type="button"
                  className="text-button controls-disconnect"
                  disabled={disabled || saving}
                  onClick={() => {
                    setPanel(undefined);
                    void onDisconnect();
                  }}
                >
                  Disconnect session
                </button>
              </>
            ) : (
              <>
                <label className="controls-field">
                  Find a command
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                  />
                </label>
                {visibleCommands.length ? (
                  <ul className="control-results" aria-label="Available commands">
                    {visibleCommands.map((command) => (
                      <li key={command.name}>
                        <button type="button" onClick={() => chooseCommand(command)}>
                          <strong>/{command.name}</strong>
                          <span>{command.description}</span>
                          {command.hint && <small>{command.hint}</small>}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p role="status">No matching commands.</p>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
