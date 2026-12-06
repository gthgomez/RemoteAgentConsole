import type {
  ProjectSummary,
  RuntimeSummary,
  SessionSummary,
} from "@remote-agent-console/client-sdk";
import { cloudIsWorking } from "@remote-agent-console/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { runtimeName } from "./appearance";
import { cloudStateText } from "./cloud-ui";
import { projectName, RuntimeMark, statusText } from "./workspace";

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

export function sessionInArchive(
  item: SessionSummary,
  preference: SessionOrganizing | undefined,
  archive: boolean,
  hostOnline: boolean,
) {
  const active = item.cloud
    ? cloudIsWorking(item.cloud.state)
    : ["running", "waiting_permission", "waiting_input", "stopping"].includes(item.status);
  return Boolean(preference?.archived) === archive || (!archive && hostOnline && active);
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
  onClose,
  children,
}: {
  title: string;
  className: string;
  onClose(): void;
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
      {children}
    </dialog>
  );
}

export function WorkspaceNavigation({
  projects,
  runtimes,
  sessions,
  sessionId,
  preferences,
  hostOnline,
  onSelect,
  onHome,
  onNew,
}: {
  projects: ProjectSummary[];
  runtimes: RuntimeSummary[];
  sessions: SessionSummary[];
  sessionId: string;
  preferences: SessionPreferences;
  hostOnline: boolean;
  onSelect(id: string): void;
  onHome(view: "sessions" | "appearance" | "runtimes"): void;
  onNew(): void;
}) {
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [archived, setArchived] = useState(false);
  const term = query.trim().toLocaleLowerCase();
  const rows = sessions
    .filter((item) => {
      const preference = sessionPreference(preferences, item.id);
      const name = projectName(item.projectId, projects);
      const title = preference?.name || item.title || name;
      return (
        (!project || item.projectId === project) &&
        sessionInArchive(item, preference, archived, hostOnline) &&
        (!term ||
          [title, name, item.cloud?.repository, runtimeName(item.runtimeId)].some((value) =>
            value?.toLocaleLowerCase().includes(term),
          ))
      );
    })
    .sort((a, b) => {
      const attention = (item: SessionSummary) =>
        hostOnline && ["waiting_permission", "waiting_input"].includes(item.status) ? 1 : 0;
      return (
        attention(b) - attention(a) ||
        Number(Boolean(sessionPreference(preferences, b.id)?.pinned)) -
          Number(Boolean(sessionPreference(preferences, a.id)?.pinned)) ||
        b.updatedAt.localeCompare(a.updatedAt)
      );
    });

  return (
    <nav aria-label="Session navigation" className="adaptive-navigation">
      <button type="button" className="nav-brand" onClick={() => onHome("sessions")}>
        <span aria-hidden="true">⌘</span> Fieldwork
      </button>
      <button type="button" className="nav-new secondary" disabled={!hostOnline} onClick={onNew}>
        New session <span aria-hidden="true">＋</span>
      </button>
      <label className="nav-filter">
        <span className="sr-only">Find a session</span>
        <input
          type="search"
          placeholder="Find a session"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <label className="nav-filter">
        <span className="sr-only">Filter by project</span>
        <select value={project} onChange={(event) => setProject(event.currentTarget.value)}>
          <option value="">All projects</option>
          {projects.map((item) => (
            <option key={item.id} value={item.id}>
              {item.displayName}
            </option>
          ))}
        </select>
      </label>
      <div className="nav-sessions">
        <div className="nav-heading">
          <strong>{archived ? "Archived" : "Recent sessions"}</strong>
          <button
            type="button"
            className="quiet-action"
            aria-pressed={archived}
            onClick={() => setArchived((value) => !value)}
          >
            {archived ? "Show recent" : "Archive"}
          </button>
        </div>
        {rows.length ? (
          rows.map((item) => {
            const preference = sessionPreference(preferences, item.id);
            const projectLabel = projectName(item.projectId, projects);
            const runtime = runtimes.find((candidate) => candidate.id === item.runtimeId);
            const status = hostOnline
              ? item.cloud
                ? cloudStateText(item.cloud.state)
                : statusText(item.status)
              : "Status unknown";
            return (
              <button
                type="button"
                className="nav-session"
                key={item.id}
                aria-current={item.id === sessionId ? "page" : undefined}
                onClick={() => onSelect(item.id)}
              >
                <RuntimeMark id={item.runtimeId} />
                <span className="nav-session-text">
                  <strong>
                    {preference?.pinned && (
                      <span role="img" aria-label="Pinned">
                        ✦{" "}
                      </span>
                    )}
                    {preference?.name || item.title || projectLabel}
                  </strong>
                  <small>
                    {projectLabel} · {runtimeName(item.runtimeId, runtime)}
                  </small>
                  <small
                    data-attention={
                      hostOnline && ["waiting_permission", "waiting_input"].includes(item.status)
                    }
                  >
                    {item.cloud ? "Cloud" : "Local"} · {status}
                    {preference?.archived ? " · Archived" : ""}
                  </small>
                </span>
              </button>
            );
          })
        ) : (
          <p className="field-help">No matching sessions.</p>
        )}
      </div>
      <footer>
        <button type="button" className="quiet-action" onClick={() => onHome("runtimes")}>
          Runtimes
        </button>
        <button type="button" className="quiet-action" onClick={() => onHome("appearance")}>
          Appearance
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
