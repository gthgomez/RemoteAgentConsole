import type { ChangeSessionControl, SessionControls } from "@remote-agent-console/client-sdk";
import { useEffect, useRef, useState } from "react";
import { client, errorMessage, useModalFocus } from "./workspace";

export function SessionTools({
  sessionId,
  disabled,
  draft,
  onCommand,
  onDisconnect,
}: {
  sessionId: string;
  disabled: boolean;
  draft: string;
  onCommand(command: string): void;
  onDisconnect(): Promise<void>;
}) {
  const [controls, setControls] = useState<SessionControls>();
  const [panel, setPanel] = useState<"model" | "commands">();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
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
    async function refresh() {
      if (changing.current) return;
      const version = revision.current;
      try {
        const value = await client.getSessionControls(sessionId, controller.signal);
        if (!controller.signal.aborted && revision.current === version) {
          setControls(value);
          setLoadError("");
        }
      } catch (reason) {
        if (!controller.signal.aborted && revision.current === version) {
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
      setControls(await client.setSessionControl(sessionId, input));
      setLoadError("");
    } catch (reason) {
      setError(errorMessage(reason, "Could not apply this setting."));
    } finally {
      changing.current = false;
      setSaving(false);
    }
  }

  const model = controls?.model;
  const effort = controls?.effort;
  const modelLabel =
    model?.choices.find(({ value }) => value === model.current)?.label ?? model?.current;
  const effortLabel =
    effort?.choices.find(({ value }) => value === effort.current)?.label ?? effort?.current;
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

  function open(mode: "model" | "commands") {
    setPanel(mode);
    setQuery("");
  }

  function chooseCommand(command: SessionControls["commands"][number]) {
    onCommand(`/${command.name}${command.hint ? " " : ""}`);
    setPanel(undefined);
  }

  return (
    <div className="session-tools">
      {inlineCommands.length > 0 && !panel && (
        <ul className="slash-suggestions" aria-label="Matching commands">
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
        <button type="button" className="text-button session-model" onClick={() => open("model")}>
          <span>{modelLabel ?? "Session settings"}</span>
          {effortLabel && <small>{effortLabel}</small>}
          <span aria-hidden="true">⌄</span>
        </button>
        {commands.length > 0 && (
          <button type="button" className="text-button" onClick={() => open("commands")}>
            Commands
          </button>
        )}
      </div>
      {panel && (
        <div className="controls-overlay">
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
                {panel === "model" ? "Model and effort" : "Slash commands"}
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
            {panel === "model" ? (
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
