import type { ChangeSessionControl, SessionControls } from "@remote-agent-console/client-sdk";
import { codexExecutionPresets, sameCodexExecution } from "@remote-agent-console/contracts";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LiquidEffort } from "./liquid-effort";
import { ChoiceRows } from "./session-selectors";
import { client, errorMessage } from "./workspace";

export type ObservedExecutionMode = { label: string | undefined };
export type ObservedModel = {
  label: string;
  effort: string | undefined;
  state: SessionControls["modelEffortState"];
};
type Panel = "effort" | "catalog" | "behavior" | "mode" | "commands";
type Selector = NonNullable<SessionControls["model"]>;
const modelPageSize = 60;

function selectedLabel(selector?: Selector) {
  return (
    selector?.choices.find(({ value }) => value === selector.current)?.label ?? selector?.current
  );
}

function codexPermissionLabel(id: string, label: string) {
  if (id === "workspace") return "Auto";
  if (id === "review") return "Auto review";
  return label;
}

export function recentModels(key: string): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(values)
      ? values.filter((value): value is string => typeof value === "string").slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

function SelectorSurface({
  anchor,
  keepFocus,
  title,
  onClose,
  onBack,
  children,
}: {
  anchor: HTMLButtonElement;
  keepFocus: boolean;
  title: string;
  onClose(): void;
  onBack?: (() => void) | undefined;
  children: ReactNode;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const lastTitle = useRef(title);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const node = surface.current;
    if (!node) return;
    const viewport = window.visualViewport;
    const composer = anchor.closest("form");
    const position = () => {
      const inset = 8;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? innerHeight);
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportWidth = viewport?.width ?? innerWidth;
      const width = Math.min(viewportWidth - inset * 2, 350);
      const box = anchor.getBoundingClientRect();
      const above = Math.min(composer?.getBoundingClientRect().top ?? box.top, viewportBottom) - 6;
      const left =
        viewportWidth <= 540
          ? viewportLeft + (viewportWidth - width) / 2
          : Math.min(
              Math.max(box.left, viewportLeft + inset),
              viewportLeft + viewportWidth - width - inset,
            );
      node.style.insetBlockEnd = `${innerHeight - above}px`;
      node.style.insetInlineStart = `${left}px`;
      node.style.inlineSize = `${width}px`;
      node.style.maxBlockSize = `${Math.max(0, above - viewportTop - inset)}px`;
    };
    const dismiss = () => {
      if (!node.matches(":popover-open")) close.current();
    };
    position();
    node.showPopover();
    if (!keepFocus)
      node
        .querySelector<HTMLElement>("[data-selector-focus], .selector-rows button:not(:disabled)")
        ?.focus({ preventScroll: true });
    node.addEventListener("toggle", dismiss);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    window.addEventListener("resize", position);
    const observer = new ResizeObserver(position);
    if (composer) observer.observe(composer);
    return () => {
      node.removeEventListener("toggle", dismiss);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      observer.disconnect();
      const restore =
        node.contains(document.activeElement) || document.activeElement === document.body;
      if (node.matches(":popover-open")) node.hidePopover();
      if (restore && !keepFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor, keepFocus]);

  useLayoutEffect(() => {
    if (lastTitle.current === title) return;
    lastTitle.current = title;
    surface.current
      ?.querySelector<HTMLElement>("[data-selector-focus]")
      ?.focus({ preventScroll: true });
  }, [title]);

  return (
    <div className="choice-surface" ref={surface} popover="auto" role="dialog" aria-label={title}>
      <header className="choice-header">
        {onBack && (
          <button
            type="button"
            className="quiet-action"
            aria-label="Back to reasoning effort"
            onClick={onBack}
          >
            ←
          </button>
        )}
        <h2>{title}</h2>
        <button
          type="button"
          className="quiet-action"
          aria-label="Close session controls"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      {children}
    </div>
  );
}

function CatalogNotice({
  sessionId,
  model,
  term,
}: {
  sessionId: string;
  model: Selector | undefined;
  term: string;
}) {
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof client.getModelCatalog>>>();
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    let request: AbortController | undefined;
    function read() {
      request?.abort();
      setCatalog(undefined);
      if (document.hidden) return;
      const controller = new AbortController();
      request = controller;
      void client
        .getModelCatalog(sessionId, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setCatalog(value);
        })
        .catch(() => {
          if (!controller.signal.aborted) setCatalog(null);
        });
    }
    refresh.current = read;
    read();
    window.addEventListener("online", read);
    document.addEventListener("visibilitychange", read);
    const timer = window.setInterval(read, 300_000);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      window.removeEventListener("online", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [sessionId]);
  const available = new Set(model?.choices.map((choice) => choice.value));
  const extra =
    catalog?.choices.filter(
      ({ value, label }) =>
        !available.has(value) &&
        (value.toLowerCase().includes(term) || label.toLowerCase().includes(term)),
    ) ?? [];
  return (
    <>
      <p className="selector-note" aria-live="polite">
        {catalog === undefined
          ? "Checking for other models…"
          : catalog === null
            ? "CLI comparison unavailable. Only session choices can be selected."
            : `${catalog.source} · ${new Date(catalog.observedAt).toLocaleTimeString()}`}
        {extra.length > 0 && (
          <>
            {" "}
            {extra
              .slice(0, 5)
              .map((choice) => choice.label)
              .join(", ")}
            {extra.length > 5 ? ` and ${extra.length - 5} more` : ""} available in the CLI but
            missing from this session. Try a new session to use a different model. Your current
            session stays open.
          </>
        )}
      </p>
      <button
        type="button"
        className="quiet-action"
        disabled={catalog === undefined}
        onClick={() => refresh.current()}
      >
        Check CLI models
      </button>
    </>
  );
}

export function SessionTools({
  sessionId,
  runtimeId,
  disabled,
  draft,
  onCommand,
  onMode,
  onModel,
  onPending,
  onPinBlocked,
  onConfigurationRevision,
  refreshKey,
}: {
  sessionId: string;
  runtimeId: string;
  disabled: boolean;
  draft: string;
  onCommand(command: string): void;
  onMode(mode: ObservedExecutionMode | undefined): void;
  onModel(model: ObservedModel | undefined): void;
  onPending(pending: boolean): void;
  onPinBlocked(blocked: boolean): void;
  onConfigurationRevision(
    revision: string | undefined,
    modeRevision: number | undefined,
    availableModel: string | undefined,
  ): void;
  refreshKey: number;
}) {
  const recentKey = `rac-recent-models:${runtimeId}:${sessionId}`;
  const preferenceKey = `rac-choice:${sessionId}`;
  const favoritesKey = `rac-favorites:${sessionId}`;
  const [favorites, setFavorites] = useState(() => recentModels(favoritesKey));
  const [preference, setPreference] = useState(() => recentModels(preferenceKey));
  const [policy = "follow", preferred] = preference;
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === preferenceKey) setPreference(recentModels(preferenceKey));
      if (!event.key || event.key === favoritesKey) setFavorites(recentModels(favoritesKey));
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [favoritesKey, preferenceKey]);
  function saveChoices(key: string, values: string[]) {
    try {
      localStorage.setItem(key, JSON.stringify(values));
      if (key === favoritesKey) setFavorites(values);
      else setPreference(values);
    } catch {
      setError("Browser storage failed. Your previous preference still applies.");
    }
  }
  const [recent, setRecent] = useState(() => recentModels(recentKey));
  const [controls, setControls] = useState<SessionControls>();
  const [surface, setSurface] = useState<{
    panel: Panel;
    anchor: HTMLButtonElement;
    keepFocus: boolean;
  }>();
  const activeSurface = useRef(surface);
  activeSurface.current = surface;
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(modelPageSize);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState<ChangeSessionControl["kind"]>();
  const [pendingEffort, setPendingEffort] = useState<string>();
  const [fullAccessReview, setFullAccessReview] = useState<{
    mode: number;
    configuration: string | undefined;
  }>();
  const [dismissedPrefix, setDismissedPrefix] = useState<string>();
  const revision = useRef(0);
  const changing = useRef(false);
  const uncertain = useRef(false);
  const panel = surface?.panel;
  const acceptControls = useCallback(
    (value: SessionControls) => {
      setControls(value);
      onConfigurationRevision(
        value.configurationRevision,
        value.mode?.revision,
        value.modelEffortState !== "unconfirmed"
          ? value.model?.choices.find((c) => c.value === value.model?.current)?.value
          : undefined,
      );
    },
    [onConfigurationRevision],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: A rejected prompt explicitly requests a fresh configuration snapshot.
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
          acceptControls(value);
          setLoadError("");
          uncertain.current = false;
          onPending(false);
        }
      } catch (reason) {
        if (!controller.signal.aborted && revision.current === version && request === latestRefresh)
          setLoadError(errorMessage(reason, "Could not load session controls."));
      }
    }
    const resume = () => {
      if (!document.hidden) void refresh();
    };
    void refresh();
    const interval = window.setInterval(resume, 8_000);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [sessionId, onPending, acceptControls, refreshKey]);

  async function update(input: ChangeSessionControl) {
    if (disabled || changing.current || uncertain.current || !controls) return false;
    changing.current = true;
    revision.current += 1;
    onPending(true);
    setSaving(input.kind);
    if (input.kind === "effort") setPendingEffort(input.value);
    setError("");
    try {
      const applied = await client.setSessionControl(
        sessionId,
        input,
        controls.configurationRevision,
      );
      const result =
        input.kind === "model" || input.kind === "effort"
          ? await client.getSessionControls(sessionId)
          : applied;
      acceptControls(result);
      setLoadError("");
      if (input.kind === "mode" && result.mode?.current !== input.value) {
        setError("The runtime retained a different mode.");
        return false;
      }
      if (
        input.kind === "effort" &&
        (result.effort?.current !== input.value ||
          result.model?.current !== controls.model?.current)
      ) {
        setError("The runtime retained a different reasoning effort.");
        return false;
      }
      if (input.kind === "model") {
        if (result.model?.current !== input.value) {
          setError("The runtime returned a different model.");
          return false;
        }
        if (policy === "remember") saveChoices(preferenceKey, ["remember", input.value]);
        const next = [input.value, ...recent.filter((id) => id !== input.value)].slice(0, 5);
        setRecent(next);
        try {
          localStorage.setItem(recentKey, JSON.stringify(next));
        } catch {
          /* Current view still retains the list. */
        }
      }
      return true;
    } catch (reason) {
      setError(errorMessage(reason, "Could not apply this setting."));
      try {
        acceptControls(await client.getSessionControls(sessionId));
        setLoadError("");
      } catch {
        uncertain.current = true;
        setControls(undefined);
        setLoadError("Configuration is unconfirmed. Fieldwork is reconnecting before sending.");
      }
      return false;
    } finally {
      changing.current = false;
      setSaving(undefined);
      setPendingEffort(undefined);
      if (!uncertain.current) onPending(false);
    }
  }

  const mode = controls?.mode;
  const fullReviewCurrent =
    fullAccessReview &&
    fullAccessReview.mode === mode?.revision &&
    fullAccessReview.configuration === controls?.configurationRevision;
  const nativeModeLabel = selectedLabel(mode);
  const codexExecution = controls?.codexExecution;
  const confirmedPreset =
    codexExecution &&
    codexExecutionPresets.find(({ settings }) => sameCodexExecution(settings, codexExecution));
  const effectiveLabel = codexExecution
    ? codexPermissionLabel(
        confirmedPreset?.id ?? "",
        confirmedPreset?.label ?? "Custom permissions",
      )
    : nativeModeLabel;
  const permissionLabel = effectiveLabel === "Automatic review" ? "Auto review" : effectiveLabel;
  const modeTitle =
    runtimeId === "opencode"
      ? "Agent mode"
      : runtimeId === "command-code"
        ? "Runtime mode"
        : "Permissions";
  const model = controls?.model;
  const drift =
    preferred &&
    (preferred !== model?.current || !model?.choices.some((c) => c.value === preferred));
  const blocked =
    policy === "pin" &&
    Boolean(
      drift ||
        loadError ||
        !controls?.configurationRevision ||
        controls.modelEffortState === "unconfirmed",
    );
  useEffect(() => onPinBlocked(blocked), [blocked, onPinBlocked]);
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const c of model?.choices ?? []) {
    if (labels.has(c.label)) duplicates.add(c.label);
    labels.add(c.label);
  }
  const effort = controls?.effort;
  const modelLabel = selectedLabel(model);
  const effortLabel = selectedLabel(effort);
  const collaboration = controls?.collaboration;
  const behavior = collaboration?.requested ?? collaboration?.confirmed;
  const behaviorLabel =
    collaboration?.choices.find(({ value }) => value === behavior)?.label ?? behavior;

  useEffect(() => {
    onMode(effectiveLabel ? { label: effectiveLabel } : undefined);
  }, [effectiveLabel, onMode]);
  useEffect(() => {
    onModel(
      modelLabel
        ? { label: modelLabel, effort: effortLabel, state: controls?.modelEffortState }
        : undefined,
    );
  }, [modelLabel, effortLabel, controls?.modelEffortState, onModel]);

  const commands = [
    { name: "usage", description: "Inspect Fieldwork usage" },
    { name: "context", description: "Inspect current context" },
    { name: "limits", description: "Inspect account limits" },
    ...(controls?.commands ?? []).filter(
      ({ name }) => !["usage", "context", "limits"].includes(name),
    ),
  ];
  const prefix = /^\/([^\s]*)$/.exec(draft)?.[1];
  const inline =
    prefix === undefined ? [] : commands.filter(({ name }) => name.startsWith(prefix)).slice(0, 5);
  const term = query.trim().toLowerCase();
  const matchingModels = (model?.choices ?? []).filter(
    ({ value, label }) => value.toLowerCase().includes(term) || label.toLowerCase().includes(term),
  );
  if (!term && model) {
    const rank = (value: string) =>
      value === model.current
        ? -2
        : favorites.includes(value)
          ? -1
          : recent.includes(value)
            ? recent.indexOf(value)
            : recent.length;
    matchingModels.sort((a, b) => rank(a.value) - rank(b.value));
  }

  function open(next: Panel, event: MouseEvent<HTMLButtonElement>) {
    setFullAccessReview(undefined);
    if (surface?.anchor === event.currentTarget) {
      setSurface(undefined);
      return;
    }
    const active = document.activeElement;
    setSurface({
      panel: next,
      anchor: event.currentTarget,
      keepFocus: active instanceof HTMLTextAreaElement,
    });
    setQuery("");
    setLimit(modelPageSize);
  }

  function navigate(next: Panel) {
    if (activeSurface.current !== surface) return;
    setSurface((current) =>
      current && current === surface ? { ...current, panel: next } : current,
    );
    setQuery("");
    setLimit(modelPageSize);
  }

  function chooseCommand(command: SessionControls["commands"][number]) {
    onCommand(`/${command.name}${command.hint ? " " : ""}`);
    setSurface(undefined);
  }

  const unavailable = disabled || Boolean(saving) || !controls;
  const title =
    panel === "catalog"
      ? "Choose model"
      : panel === "mode"
        ? modeTitle
        : panel === "behavior"
          ? "Agent behavior"
          : panel === "commands"
            ? "Slash commands"
            : "Model and effort";
  const primaryText = modelLabel ?? (effortLabel ? "Reasoning effort" : "Session settings");
  const effortResolution = controls?.effortResolution;
  const notice =
    controls?.effortNotice ??
    (effortResolution === "remembered"
      ? "Restored the effort you selected for this model."
      : effortResolution === "default"
        ? "Using this model’s default effort."
        : effortResolution === "inherited"
          ? "The runtime chooses the inherited effort."
          : undefined);

  return (
    <div className="session-tools">
      {inline.length > 0 && !panel && dismissedPrefix !== prefix && (
        <ul
          className="slash-suggestions"
          aria-label="Matching commands"
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Escape"].includes(event.key)) return;
            event.preventDefault();
            const choices = Array.from(event.currentTarget.querySelectorAll("button"));
            const next =
              choices.indexOf(event.target as HTMLButtonElement) +
              (event.key === "ArrowDown" ? 1 : -1);
            if (event.key === "Escape" || next < 0) {
              if (event.key === "Escape") setDismissedPrefix(prefix);
              document.getElementById("prompt")?.focus();
            } else choices[next]?.focus();
          }}
        >
          {inline.map((command) => (
            <li key={command.name}>
              <button type="button" onClick={() => chooseCommand(command)}>
                <strong>/{command.name}</strong>
                <span>{command.description}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div
        className="session-tools-bar"
        onPointerDown={(event) => {
          if (
            event.pointerType === "touch" &&
            document.activeElement instanceof HTMLTextAreaElement &&
            event.target instanceof Element &&
            event.target.closest("button")
          )
            event.preventDefault();
        }}
      >
        {commands.length > 0 && (
          <button
            type="button"
            className="command-launcher"
            aria-label="Commands"
            aria-haspopup="dialog"
            aria-expanded={panel === "commands"}
            onClick={(event) => open("commands", event)}
          >
            /
          </button>
        )}
        <button
          type="button"
          className="session-model"
          aria-haspopup="dialog"
          aria-label={primaryText + (effortLabel ? ` · ${effortLabel}` : "")}
          aria-expanded={panel === "effort" || panel === "catalog"}
          onClick={(event) => open("effort", event)}
        >
          <span>{primaryText}</span>
          {effortLabel && <small>{effortLabel}</small>}
          <span aria-hidden="true">⌄</span>
        </button>
        {collaboration && (
          <button
            type="button"
            className="compact-choice"
            aria-haspopup="dialog"
            aria-label={
              "Agent behavior: " +
              (behaviorLabel ?? "Inherited") +
              (collaboration.requested ? " for next prompt" : "")
            }
            aria-expanded={panel === "behavior"}
            onClick={(event) => open("behavior", event)}
          >
            <span>
              {behaviorLabel ?? "Inherited"}
              {collaboration.requested && (
                <span className="choice-pending" aria-hidden="true">
                  {" "}
                  ·
                </span>
              )}
            </span>
            <span aria-hidden="true">⌄</span>
          </button>
        )}
        {mode && (
          <button
            type="button"
            className="compact-choice session-mode"
            aria-haspopup="dialog"
            aria-label={`${modeTitle}: ${effectiveLabel ?? "Unconfirmed"}`}
            aria-expanded={panel === "mode"}
            onClick={(event) => open("mode", event)}
          >
            <span>{permissionLabel ?? "Unconfirmed"}</span>
            <span aria-hidden="true">⌄</span>
          </button>
        )}
      </div>
      {!panel && blocked && (
        <p role="alert" className="selector-error">
          Pinned model unavailable or unconfirmed. Review model settings before sending.
        </p>
      )}
      {!panel && (error || loadError) && (
        <p className="selector-error" role="alert">
          {loadError || error}
        </p>
      )}
      {surface && (
        <SelectorSurface
          anchor={surface.anchor}
          keepFocus={surface.keepFocus}
          title={title}
          onClose={() => setSurface(undefined)}
          onBack={panel === "catalog" ? () => navigate("effort") : undefined}
        >
          <div className="selector-status-slot" aria-live="polite">
            {error || loadError ? (
              <p className="selector-error" role="alert">
                {loadError || error}
              </p>
            ) : saving ? (
              <p className="selector-note" role="status">
                {saving === "mode"
                  ? "Waiting for the runtime to confirm."
                  : "Applying session setting…"}
              </p>
            ) : null}
          </div>
          {panel === "effort" && (
            <>
              {model && (
                <button
                  type="button"
                  className="model-entry"
                  data-selector-focus
                  onClick={() => navigate("catalog")}
                >
                  <span>
                    <strong>{modelLabel}</strong>
                  </span>
                  <span aria-hidden="true">›</span>
                </button>
              )}
              {model && (
                <p className="selector-note" style={{ overflowWrap: "anywhere" }}>
                  {controls?.modelEffortState === "runtime"
                    ? "Runtime setting"
                    : controls?.modelEffortState === "next-turn"
                      ? "Next turn"
                      : "Session setting"}{" "}
                  · {model.current} · {effort?.current ?? "effort unknown"}. Served model unknown.
                </p>
              )}
              {effort ? (
                <LiquidEffort
                  key={model?.current}
                  choices={effort.choices}
                  current={effort.current}
                  pendingValue={pendingEffort}
                  disabled={unavailable}
                  onSelect={(value) => void update({ kind: "effort", value })}
                />
              ) : (
                <p className="selector-note">
                  {controls ? "No configurable reasoning effort." : "Loading runtime settings…"}
                </p>
              )}
              {controls?.modelEffortState === "unconfirmed" && (
                <p className="selector-note">The runtime has not confirmed this configuration.</p>
              )}
              {(model || preferred) && (
                <>
                  <label className="selector-note">
                    On this device for this session{" "}
                    <select
                      aria-label="Model preference"
                      disabled={!!saving}
                      value={policy}
                      onChange={(event) =>
                        saveChoices(
                          preferenceKey,
                          model && event.target.value !== "follow"
                            ? [event.target.value, model.current]
                            : [],
                        )
                      }
                    >
                      <option value="follow">Follow harness</option>
                      <option value="remember" disabled={!model}>
                        Remember selection
                      </option>
                      <option value="pin" disabled={!model || !controls?.configurationRevision}>
                        Pin model
                      </option>
                    </select>
                  </label>
                  {preferred && (
                    <p className="selector-note" style={{ overflowWrap: "anywhere" }}>
                      {policy === "pin" ? "Pinned for manual sends" : "Remembered"} · {preferred}
                      {drift ? ". Selection changed or unavailable. Review before applying." : ""}
                    </p>
                  )}
                  {drift && preferred && model?.choices.some((c) => c.value === preferred) && (
                    <button
                      type="button"
                      className="quiet-action"
                      disabled={unavailable}
                      onClick={() => void update({ kind: "model", value: preferred })}
                    >
                      Apply saved model
                    </button>
                  )}
                  {model && (
                    <button
                      type="button"
                      className="quiet-action"
                      aria-pressed={favorites.includes(model.current)}
                      disabled={!!saving}
                      onClick={() =>
                        saveChoices(
                          favoritesKey,
                          favorites.includes(model.current)
                            ? favorites.filter((value) => value !== model.current)
                            : [model.current, ...favorites].slice(0, 5),
                        )
                      }
                    >
                      Favorite current model
                    </button>
                  )}
                </>
              )}
              {controls?.modelEffortState === "next-turn" && !notice && (
                <p className="selector-note">Applies to the next prompt.</p>
              )}
              {notice && (
                <p className="selector-note" role="status">
                  {notice}
                </p>
              )}
            </>
          )}
          {panel === "catalog" && (
            <>
              <label className="selector-search">
                <span className="sr-only">Find a model</span>
                <input
                  type="search"
                  data-selector-focus
                  placeholder="Find a model"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setLimit(modelPageSize);
                  }}
                />
              </label>
              {runtimeId !== "codex" && (
                <CatalogNotice key={sessionId} sessionId={sessionId} model={model} term={term} />
              )}
              {matchingModels.length ? (
                <ul className="selector-rows" aria-label="Available models">
                  {matchingModels.slice(0, limit).map(({ value, label }) => (
                    <li key={value}>
                      <button
                        type="button"
                        title={value}
                        aria-pressed={value === model?.current}
                        disabled={unavailable}
                        onClick={async () => {
                          if (value === model?.current || (await update({ kind: "model", value })))
                            navigate("effort");
                        }}
                      >
                        <span>
                          <strong>{label}</strong>
                          {duplicates.has(label) && <small>{value}</small>}
                          {favorites.includes(value) && <small>Favorite</small>}
                          {!term && value !== model?.current && recent.includes(value) && (
                            <small>Recent</small>
                          )}
                        </span>
                        {value === model?.current && (
                          <span className="selector-check" aria-hidden="true">
                            ✓
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="selector-note">No matching models in this session.</p>
              )}
              {controls?.modelCatalogComplete === false && (
                <p className="selector-note">The runtime returned part of its model catalog.</p>
              )}
              {matchingModels.length > limit && (
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => setLimit((value) => value + modelPageSize)}
                >
                  Show more models ({matchingModels.length - limit})
                </button>
              )}
            </>
          )}
          {panel === "behavior" && collaboration && (
            <>
              <p className="selector-note">
                {collaboration.requested
                  ? "Requested for the next prompt."
                  : collaboration.confirmed
                    ? "Confirmed by the runtime."
                    : "The runtime inherited its behavior."}{" "}
                Permissions apply in every behavior.
              </p>
              <ChoiceRows
                choices={collaboration.choices.map((choice) => ({
                  ...choice,
                  description:
                    choice.value === "plan"
                      ? "Investigate and prepare a plan before implementation."
                      : choice.value === "default"
                        ? "Investigate and implement within the session permissions."
                        : choice.description,
                }))}
                selected={behavior}
                disabled={unavailable}
                onChange={(value) =>
                  void update({
                    kind: "collaboration",
                    value,
                    expectedRevision: collaboration.revision,
                  })
                }
              />
            </>
          )}
          {panel === "mode" && mode && (
            <>
              <p className="selector-note">
                {`Effective ${runtimeId === "codex" ? "permissions" : "mode"}`}{" "}
                <strong>{effectiveLabel ?? "Unconfirmed"}</strong>
              </p>
              <ChoiceRows
                choices={
                  runtimeId === "codex"
                    ? mode.choices.map((choice) => ({
                        ...choice,
                        label: codexPermissionLabel(choice.value, choice.label),
                      }))
                    : mode.choices
                }
                selected={mode.current}
                disabled={unavailable}
                onChange={(value) => {
                  if (runtimeId === "codex" && value === "full" && mode.current !== "full") {
                    setFullAccessReview({
                      mode: mode.revision,
                      configuration: controls?.configurationRevision,
                    });
                    return;
                  }
                  setFullAccessReview(undefined);
                  void update({ kind: "mode", value, expectedRevision: mode.revision });
                }}
              />
              {fullAccessReview && (
                <div className="selector-details">
                  <p>
                    Full access allows commands and file writes with the host account’s permissions.
                  </p>
                  <button
                    type="button"
                    className="secondary"
                    disabled={unavailable || !fullReviewCurrent}
                    onClick={() => {
                      if (!fullReviewCurrent) return;
                      setFullAccessReview(undefined);
                      void update({
                        kind: "mode",
                        value: "full",
                        expectedRevision: fullAccessReview.mode,
                      });
                    }}
                  >
                    Confirm full access
                  </button>
                  <button
                    type="button"
                    className="quiet-action"
                    onClick={() => setFullAccessReview(undefined)}
                  >
                    Cancel
                  </button>
                  {!fullReviewCurrent && (
                    <p role="status">Permissions changed. Choose Full access again to review.</p>
                  )}
                </div>
              )}
              {controls?.codexExecution && (
                <details className="selector-details">
                  <summary>Technical details</summary>
                  <dl>
                    <div>
                      <dt>Sandbox</dt>
                      <dd>{controls.codexExecution.sandbox}</dd>
                    </div>
                    <div>
                      <dt>Approval policy</dt>
                      <dd>{controls.codexExecution.approvalPolicy}</dd>
                    </div>
                    <div>
                      <dt>Approval reviewer</dt>
                      <dd>{controls.codexExecution.approvalReviewer}</dd>
                    </div>
                  </dl>
                </details>
              )}
            </>
          )}
          {panel === "commands" && (
            <>
              <label className="selector-search">
                <span className="sr-only">Find a command</span>
                <input
                  type="search"
                  data-selector-focus
                  placeholder="Find a command"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <ul className="selector-rows">
                {commands
                  .filter(({ name, description }) =>
                    `${name} ${description}`.toLowerCase().includes(term),
                  )
                  .map((command) => (
                    <li key={command.name}>
                      <button type="button" onClick={() => chooseCommand(command)}>
                        <span>
                          <strong>/{command.name}</strong>
                          <small>{command.description}</small>
                          {command.hint && <small>{command.hint}</small>}
                        </span>
                      </button>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </SelectorSurface>
      )}
    </div>
  );
}
