import type { ProjectSummary } from "@remote-agent-console/client-sdk";
import { HostApiError, HostClient, makeRequestId } from "@remote-agent-console/client-sdk";
import type { CreateSessionRequest } from "@remote-agent-console/contracts";
import { useEffect, useState } from "react";
import { runtimeMark } from "./appearance";
import { IndexedDbCredentialStore } from "./lib/credential-store";

export const authenticationRequiredEvent = "rac-authentication-required";
export const client = new HostClient({
  baseUrl: import.meta.env.VITE_API_BASE_URL ?? "",
  credentialStore: new IndexedDbCredentialStore(),
  onAuthenticationRequired: () => window.dispatchEvent(new Event(authenticationRequiredEvent)),
});

export const formatDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function storageText(key: string) {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function saveText(key: string, value: string) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // In-page state remains available if this browser disables storage.
  }
}

type WorktreeRequest = { requestId: string; interrupted?: true };

function readWorktreeRequest(key: string): WorktreeRequest | undefined {
  const saved = localStorage.getItem(key);
  if (saved === null) return undefined;
  const value = JSON.parse(saved) as WorktreeRequest | null;
  if (!value || typeof value.requestId !== "string" || !value.requestId)
    throw new Error("The saved worktree request could not be read.");
  return value;
}

export class InterruptedWorktreeRequest extends Error {
  constructor(readonly allowReplacement: () => void) {
    super(
      "Fieldwork could not confirm this launch. Review Sessions before starting a new request.",
    );
  }
}

export async function createSessionWithReceipt(
  input: Omit<CreateSessionRequest, "requestId" | "reconcileOnly">,
) {
  if (!input.workspace) return client.createSession({ requestId: makeRequestId(), ...input });
  const key = `rac-worktree-request:${JSON.stringify(input)}`;
  const saved = readWorktreeRequest(key);
  const requestId = saved?.requestId ?? makeRequestId();
  const clear = () => {
    if (readWorktreeRequest(key)?.requestId === requestId) localStorage.removeItem(key);
  };
  if (saved?.interrupted) throw new InterruptedWorktreeRequest(clear);
  if (!saved) {
    try {
      localStorage.setItem(key, JSON.stringify({ requestId }));
    } catch {
      throw new Error("Fieldwork could not save this worktree request in the browser.");
    }
  }
  try {
    const created = await client.createSession({
      requestId,
      ...input,
      ...(saved && { reconcileOnly: true }),
    });
    clear();
    return created;
  } catch (error) {
    if (error instanceof HostApiError && error.code === "workspace_creation_interrupted") {
      if (readWorktreeRequest(key)?.requestId === requestId)
        localStorage.setItem(key, JSON.stringify({ requestId, interrupted: true }));
      throw new InterruptedWorktreeRequest(clear);
    }
    if (error instanceof HostApiError && error.code && error.code !== "auth_required") clear();
    throw error;
  }
}

export function WorktreeRecovery({
  interrupted,
  onReview,
  onCleared,
}: {
  interrupted: InterruptedWorktreeRequest;
  onReview(): void;
  onCleared(): void;
}) {
  const [error, setError] = useState("");
  return (
    <>
      <div className="worktree-recovery">
        <button type="button" className="text-button" onClick={onReview}>
          Review Sessions
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            try {
              interrupted.allowReplacement();
              onCleared();
            } catch {
              setError("The previous request could not be cleared from browser storage.");
            }
          }}
        >
          I reviewed Sessions. Allow a new request
        </button>
      </div>
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function legacyPrompt(id: string) {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("rac-session-history") ?? "{}")?.[id];
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

export function projectName(id: string, projects: ProjectSummary[], summary?: string) {
  return summary ?? projects.find((project) => project.id === id)?.displayName ?? "Project";
}

export function statusText(status: string) {
  return status === "waiting_permission" ? "Approval needed" : status.replaceAll("_", " ");
}

export function errorMessage(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback;
}

export function RuntimeMark({ id }: { id: string }) {
  return (
    <span className="runtime-mark" aria-hidden="true">
      {runtimeMark(id)}
    </span>
  );
}

export function useModalFocus(active: boolean, dialogRef: { current: HTMLElement | null }) {
  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
        ),
      );
    (focusable()[0] ?? dialog).focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) {
        event.preventDefault();
        dialog.focus();
      } else if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      document.removeEventListener("keydown", trap);
      if (previous?.isConnected) previous.focus();
    };
  }, [active, dialogRef]);
}
