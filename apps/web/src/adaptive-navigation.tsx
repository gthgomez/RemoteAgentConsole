import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { cloudIsWorking } from "@remote-agent-console/contracts";
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type platformPresentation, runtimeAccent, runtimeName } from "./appearance";
import { cloudStateText } from "./cloud-ui";
import { isUnread } from "./session-activity";
import { FieldworkMark, projectName, RuntimeMark, statusText, storageText } from "./workspace";

export type SessionOrganizing = { name?: string; pinned?: boolean; archived?: boolean };
export type SessionPreferences = Record<string, SessionOrganizing>;
const preferenceKey = "rac-organized-sessions-v1";

export function readSessionPreferences(): SessionPreferences {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw).flatMap(([key, value]) => {
        if (!value || typeof value !== "object") return [];
        const { name, pinned, archived } = value;
        return [
          [
            key,
            {
              ...(typeof name === "string" && name.trim() && { name: name.slice(0, 120) }),
              ...(pinned === true && { pinned }),
              ...(archived === true && { archived }),
            },
          ],
        ];
      }),
    );
  } catch {
    return {};
  }
}

export function saveSessionPreferences(value: SessionPreferences) {
  try {
    localStorage.setItem(preferenceKey, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function sessionPreference(value: SessionPreferences, id: string) {
  return Object.hasOwn(value, id) ? value[id] : undefined;
}

export function useWideLayout(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const sync = () => setMatches(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [query]);
  return matches;
}

export function WorkspaceSheet({
  title,
  className,
  appearance,
  onClose,
  onNativeClose,
  header,
  children,
}: {
  title: string;
  className: string;
  appearance?: ReturnType<typeof platformPresentation>;
  onClose(): void;
  onNativeClose?(): void;
  header?: { mark?: ReactNode };
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const trigger = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className={className}
      {...appearance}
      onClose={(event) => {
        if (!event.currentTarget.open) onNativeClose?.();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          event.target instanceof Element &&
          event.target.closest("dialog") === event.currentTarget
        ) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {header ? (
        <>
          <header className="adaptive-panel-header">
            <div className="adaptive-panel-title">
              {header.mark}
              <h2>{title}</h2>
            </div>
            <button
              type="button"
              className="quiet-action"
              aria-label={`Close ${title.toLowerCase()}`}
              onClick={onClose}
            >
              ×
            </button>
          </header>
          <div className="adaptive-panel-body">{children}</div>
        </>
      ) : (
        children
      )}
    </dialog>
  );
}

const activeLocalStates = new Set(["creating", "running", "stopping"]);
const localAttentionStates = new Set(["waiting_permission", "waiting_input"]);
const groupNames = ["Needs attention", "Active", "Pinned", "Recent"] as const;

type SessionGroup = (typeof groupNames)[number];
type SessionFilters = { runtime: string; project: string; status: string; execution: string };
const emptyFilters: SessionFilters = { runtime: "", project: "", status: "", execution: "" };

function sessionExecutionLabel(item: SessionSummary) {
  if (item.cloud) return cloudStateText(item.cloud.state);
  if (item.status === "waiting_input") return "Input needed";
  if (item.status === "idle") return "Ready";
  return statusText(item.status).replace(/^./, (first) => first.toUpperCase());
}

function describeSession(
  item: SessionSummary,
  runtimes: RuntimeSummary[],
  projects: ProjectSummary[],
  preference: SessionOrganizing | undefined,
  hostOnline: boolean,
) {
  const runtime = runtimes.find((candidate) => item.runtimeId === candidate.id);
  const agent = runtimeName(item.runtimeId, runtime);
  const project = projectName(item.projectId, projects, item.projectDisplayName);
  const cloudReview = item.cloud?.state === "unknown" && item.cloud.awaitingFollowUp;
  const attention =
    hostOnline &&
    Boolean(
      item.cloud
        ? item.cloud.deliveryUnconfirmed ||
            (item.cloud.state === "unknown" && item.cloud.issue) ||
            cloudReview
        : localAttentionStates.has(item.status),
    );
  const active =
    hostOnline &&
    (item.cloud ? cloudIsWorking(item.cloud.state) : activeLocalStates.has(item.status));
  const group: SessionGroup = attention
    ? "Needs attention"
    : active
      ? "Active"
      : preference?.pinned
        ? "Pinned"
        : "Recent";
  const title =
    preference?.name ||
    item.title ||
    storageText(`rac-last-prompt:${item.id}`) ||
    `${agent} session`;
  const statusKey = item.cloud?.deliveryUnconfirmed
    ? "delivery_unconfirmed"
    : cloudReview
      ? "review_needed"
      : (item.cloud?.state ?? item.status);
  const statusLabel = item.cloud?.deliveryUnconfirmed
    ? "Delivery unconfirmed"
    : cloudReview
      ? "Review needed"
      : sessionExecutionLabel(item);
  const status =
    hostOnline || item.cloud?.deliveryUnconfirmed
      ? statusLabel
      : item.cloud
        ? "Cloud status unconfirmed"
        : "Status unknown";
  const execution = item.cloud ? "Cloud" : "Local";
  return {
    item,
    runtime,
    agent,
    project,
    title,
    statusKey,
    statusLabel,
    status,
    group,
    attention,
    active,
    execution,
    preference,
    unread: isUnread(item),
  };
}

export type SessionListEntry = ReturnType<typeof describeSession>;

const iconPaths = {
  search: "M15 15l4 4M16 10.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z",
  filters: "M4 7h5m4 0h7M4 17h9m4 0h3M9 4v6m4 4v6",
  settings:
    "M10 3h4l.6 2.7 2.2 1.3 2.6-.9 2 3.5-2 1.8v2.5l2 1.8-2 3.5-2.6-.9-2.2 1.3L14 22h-4l-.6-2.5-2.2-1.3-2.6.9-2-3.5 2-1.8v-2.5l-2-1.8 2-3.5 2.6.9 2.2-1.3L10 3Zm5 9.3a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  plus: "M12 5v14M5 12h14",
  resume: "M4 6v5h5m-5 0a8 8 0 1 1 2.1 6.5M12 8v4l3 2",
  chevron: "m9 6 6 6-6 6",
} as const;

export function WorkspaceIcon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <title>{name}</title>
      <path d={iconPaths[name]} />
    </svg>
  );
}

type BrowserData = {
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  sessions: SessionSummary[];
  preferences: SessionPreferences;
  hostOnline: boolean;
};

const activityViews = ["All", "Needs you", "Working", "Completed", "Failed", "Unread"] as const;
type ActivityView = (typeof activityViews)[number];

function matchesActivity(entry: SessionListEntry, view: ActivityView) {
  switch (view) {
    case "All":
      return true;
    case "Needs you":
      return entry.attention;
    case "Working":
      return entry.active && !entry.attention;
    case "Completed":
      return (
        entry.statusKey === "completed" ||
        (entry.statusKey === "idle" && entry.item.activity?.latest?.kind === "turn.completed")
      );
    case "Failed":
      return (
        entry.statusKey === "failed" ||
        (entry.statusKey === "disconnected" &&
          (entry.item.activity?.latest?.kind === "session.error" ||
            entry.item.activity?.latest?.kind === "turn.failed"))
      );
    case "Unread":
      return entry.unread;
  }
}

export function useSessionBrowserState() {
  const [view, setView] = useState<ActivityView>("All");
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState(emptyFilters);
  return {
    view,
    setView,
    query,
    setQuery,
    archived,
    setArchived,
    searchOpen,
    setSearchOpen,
    filtersOpen,
    setFiltersOpen,
    filters,
    setFilters,
  };
}
export type SessionBrowserState = ReturnType<typeof useSessionBrowserState>;

export function SessionBrowser({
  projects,
  runtimes,
  sessions,
  preferences,
  hostOnline,
  renderEntry,
  browserState,
}: BrowserData & {
  browserState: SessionBrowserState;
  renderEntry(entry: SessionListEntry): ReactNode;
}) {
  const {
    query,
    setQuery,
    archived,
    setArchived,
    searchOpen,
    setSearchOpen,
    filtersOpen,
    setFiltersOpen,
    filters,
    setFilters,
  } = browserState;
  const searchId = useId();
  const filtersId = useId();
  const searchButton = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const term = query.trim().toLocaleLowerCase();
  const { view, setView } = browserState;
  const selectedFilters = Object.values(filters).filter(Boolean).length;
  const filterCount = selectedFilters + Number(archived);
  const entries = sessions.map((item) =>
    describeSession(item, runtimes, projects, sessionPreference(preferences, item.id), hostOnline),
  );
  const stateChoices = [
    ...new Map(
      entries.map(({ statusKey, statusLabel }) => [
        statusKey,
        statusKey === "completed" ? "Completed" : statusKey === "failed" ? "Failed" : statusLabel,
      ]),
    ).entries(),
  ].sort(([, a], [, b]) => a.localeCompare(b));
  if (filters.status && !stateChoices.some(([value]) => value === filters.status)) {
    stateChoices.push([filters.status, statusText(filters.status)]);
  }
  const matching = entries
    .filter((entry) => matchesActivity(entry, view))
    .filter(
      ({
        item,
        preference,
        attention,
        active,
        agent,
        project,
        title,
        execution,
        statusKey,
        status,
      }) =>
        (Boolean(preference?.archived) === archived || (!archived && (attention || active))) &&
        (!term ||
          [title, item.title, project, agent, execution, status, item.cloud?.repository].some(
            (value) => value?.toLocaleLowerCase().includes(term),
          )) &&
        (!filters.runtime || item.runtimeId === filters.runtime) &&
        (!filters.project || item.projectId === filters.project) &&
        (!filters.status || statusKey === filters.status) &&
        (!filters.execution || execution.toLowerCase() === filters.execution),
    )
    .sort((a, b) => b.item.updatedAt.localeCompare(a.item.updatedAt));

  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);

  function resetFilters() {
    setView("All");
    setFilters(emptyFilters);
    setArchived(false);
    filterButton.current?.focus();
  }

  const filterOptions = [
    {
      key: "runtime",
      label: "Agent",
      choices: runtimes.map(({ id, displayName }) => [id, displayName]),
    },
    {
      key: "project",
      label: "Project",
      choices: projects.map(({ id, displayName }) => [id, displayName]),
    },
    { key: "status", label: "Status", choices: stateChoices },
    {
      key: "execution",
      label: "Location",
      choices: [
        ["local", "Local"],
        ["cloud", "Cloud"],
      ],
    },
  ] as const;
  const sections = archived
    ? [{ label: "Archived", rows: matching }]
    : groupNames.map((label) => ({ label, rows: matching.filter(({ group }) => group === label) }));
  const searching = Boolean(selectedFilters || term || view !== "All");

  return (
    <section
      className="session-browser"
      aria-label="Sessions"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (
          filtersOpen &&
          (event.target === filterButton.current ||
            (event.target instanceof Element && event.target.closest("[data-session-filters]")))
        ) {
          event.preventDefault();
          event.stopPropagation();
          setFiltersOpen(false);
          filterButton.current?.focus();
        } else if (
          searchOpen &&
          (event.target === searchInput.current || event.target === searchButton.current)
        ) {
          event.preventDefault();
          event.stopPropagation();
          setSearchOpen(false);
          searchButton.current?.focus();
        }
      }}
    >
      {(sessions.length > 0 || view !== "All") && (
        <fieldset className="activity-views" aria-label="Session activity">
          {activityViews.map((name) => {
            const count = entries.filter(
              (entry) =>
                matchesActivity(entry, name) &&
                (Boolean(entry.preference?.archived) === archived ||
                  (!archived && (entry.attention || entry.active))),
            ).length;
            return (
              <button
                type="button"
                key={name}
                aria-pressed={view === name}
                onClick={() => setView(name)}
              >
                {name} <span>{count}</span>
              </button>
            );
          })}
        </fieldset>
      )}
      <div className="session-browser-tools" hidden={!sessions.length && !filterCount && !term}>
        <button
          type="button"
          ref={searchButton}
          className="session-tool-button"
          aria-label={term ? "Search sessions (active)" : "Search sessions"}
          title="Search sessions"
          aria-expanded={searchOpen}
          aria-controls={searchId}
          data-active={Boolean(term)}
          onClick={() => setSearchOpen((open) => !open)}
        >
          <WorkspaceIcon name="search" />
        </button>
        <button
          type="button"
          ref={filterButton}
          className="session-tool-button"
          aria-label={filterCount ? `Filter sessions (${filterCount} active)` : "Filter sessions"}
          title="Filter sessions"
          aria-expanded={filtersOpen}
          aria-controls={filtersId}
          data-active={filterCount > 0}
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <WorkspaceIcon name="filters" />
          {filterCount > 0 && (
            <span className="session-filter-count" aria-hidden="true">
              {filterCount}
            </span>
          )}
        </button>
        {filterCount > 0 && (
          <button
            type="button"
            className="quiet-action session-clear-filters"
            onClick={resetFilters}
          >
            Clear filters
          </button>
        )}
      </div>
      <div id={searchId} className="session-search" hidden={!searchOpen}>
        <label className="sr-only" htmlFor={`${searchId}-input`}>
          Find a session
        </label>
        <input
          id={`${searchId}-input`}
          ref={searchInput}
          type="search"
          placeholder="Find a session"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </div>
      <div
        id={filtersId}
        className="session-filter-panel"
        data-session-filters
        hidden={!filtersOpen}
      >
        <fieldset>
          <legend className="sr-only">Filter sessions</legend>
          {filterOptions.map(({ key, label, choices }) => (
            <label key={key}>
              {label}
              <select
                value={filters[key]}
                onChange={(event) => setFilters({ ...filters, [key]: event.currentTarget.value })}
              >
                <option value="">All</option>
                {choices.map(([value, displayName]) => (
                  <option key={value} value={value}>
                    {displayName}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </fieldset>
        <button
          type="button"
          className="quiet-action"
          aria-pressed={archived}
          onClick={() => {
            setArchived((value) => !value);
            setFiltersOpen(false);
            filterButton.current?.focus();
          }}
        >
          {archived ? "Back to current sessions" : "Archived sessions"}
        </button>
      </div>
      {archived && (
        <p className="session-archive-note">Showing sessions archived on this device.</p>
      )}
      {matching.length ? (
        sections.map(
          ({ label, rows }) =>
            rows.length > 0 && (
              <section className="session-group" key={label} aria-label={label}>
                <h3>{label}</h3>
                <ul>
                  {rows.map((entry) => (
                    <li key={entry.item.id}>{renderEntry(entry)}</li>
                  ))}
                </ul>
              </section>
            ),
        )
      ) : (
        <div className="session-browser-empty" role="status">
          <strong>
            {searching
              ? "No matching sessions"
              : archived
                ? "No archived sessions"
                : sessions.length
                  ? "No current sessions"
                  : "No sessions yet"}
          </strong>
          {searching ? (
            <p>Try a different search or clear your filters.</p>
          ) : archived ? (
            <p>Session archives are saved on this device.</p>
          ) : sessions.length ? (
            <p>Open Archived sessions from filters to find sessions stored on this device.</p>
          ) : (
            <p>Start a new conversation or return to one from your agent.</p>
          )}
        </div>
      )}
    </section>
  );
}

export function WorkspaceNavigation({
  projects,
  runtimes,
  sessions,
  sessionId,
  preferences,
  hostOnline,
  scheme,
  onSelect,
  onHome,
  onNew,
  onResume,
}: BrowserData & {
  sessionId: string;
  scheme: "light" | "dark";
  onSelect(id: string): void;
  onHome(view: "sessions" | "settings"): void;
  onNew(): void;
  onResume(): void;
}) {
  const browserState = useSessionBrowserState();
  return (
    <nav aria-label="Session navigation" className="adaptive-navigation">
      <button type="button" className="nav-brand" onClick={() => onHome("sessions")}>
        <FieldworkMark />
        Fieldwork
      </button>
      <div className="nav-primary-actions">
        <button type="button" className="nav-new secondary" disabled={!hostOnline} onClick={onNew}>
          <WorkspaceIcon name="plus" /> New session
        </button>
        <button
          type="button"
          className="nav-new quiet-action"
          disabled={!hostOnline}
          onClick={onResume}
        >
          <WorkspaceIcon name="resume" /> Resume session
        </button>
      </div>
      <div className="nav-sessions">
        <SessionBrowser
          browserState={browserState}
          projects={projects}
          runtimes={runtimes}
          sessions={sessions}
          preferences={preferences}
          hostOnline={hostOnline}
          renderEntry={({
            item,
            runtime,
            title,
            project,
            agent,
            status,
            attention,
            execution,
            preference,
          }) => (
            <button
              type="button"
              className="nav-session"
              style={
                {
                  "--session-accent": runtimeAccent(scheme, runtime, item.runtimeId),
                } as CSSProperties
              }
              aria-current={item.id === sessionId ? "page" : undefined}
              onClick={() => onSelect(item.id)}
            >
              <RuntimeMark id={item.runtimeId} />
              <span className="nav-session-text">
                <strong title={title}>
                  {preference?.pinned && (
                    <span role="img" aria-label="Pinned">
                      ✦{" "}
                    </span>
                  )}
                  {title}
                </strong>
                <small>
                  {agent} · {project}
                </small>
                <small data-attention={attention}>
                  {execution} · {status}
                  {preference?.archived ? " · Archived" : ""}
                </small>
              </span>
            </button>
          )}
        />
      </div>
      <footer>
        <button type="button" className="quiet-action" onClick={() => onHome("settings")}>
          Settings
        </button>
      </footer>
    </nav>
  );
}
export function SessionOrganization({
  preference,
  onChange,
}: {
  preference?: SessionOrganizing | undefined;
  onChange(value: SessionOrganizing): boolean;
}) {
  const [name, setName] = useState(preference?.name ?? "");
  const [feedback, setFeedback] = useState("");
  function save(value: SessionOrganizing) {
    setFeedback(onChange(value) ? "Saved in this browser." : "Browser storage is unavailable.");
  }
  return (
    <section className="session-organization" aria-label="Organize session">
      <details className="inspector-disclosure">
        <summary>Rename on this device</summary>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            save({ ...preference, name: name.trim() });
          }}
        >
          <label>
            Session name on this device
            <input
              value={name}
              maxLength={120}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <button type="submit" className="secondary">
            Save name
          </button>
        </form>
      </details>
      <div className="action-row">
        <button
          type="button"
          className="quiet-action"
          onClick={() => save({ ...preference, pinned: !preference?.pinned })}
        >
          {preference?.pinned ? "Unpin session" : "Pin session"}
        </button>
        <button
          type="button"
          className="quiet-action"
          onClick={() => save({ ...preference, archived: !preference?.archived })}
        >
          {preference?.archived ? "Restore to recent" : "Archive on this device"}
        </button>
      </div>
      <p role="status">{feedback}</p>
    </section>
  );
}
