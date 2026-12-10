import type { ProjectSummary } from "@remote-agent-console/client-sdk";
import { HostClient } from "@remote-agent-console/client-sdk";
import { useEffect } from "react";
import { runtimeMark } from "./appearance";
import { LiquidCloud, NeuralAurora } from "./harness-mark";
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

export function draftText(key: string) {
  const fallback = storageText(key);
  try {
    return fallback || localStorage.getItem(key) || "";
  } catch {
    return fallback;
  }
}

export function saveDraft(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
    saveText(key, "");
  } catch {
    saveText(key, value);
  }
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

export function FieldworkMark({ className = "quiet-brand-mark" }: { className?: string }) {
  return (
    <img className={className} src="/icons/fieldwork-aurora.svg" width={40} height={40} alt="" />
  );
}

export function RuntimeMark({ id }: { id: string }) {
  return (
    <span className="runtime-mark" aria-hidden="true">
      {id === "codex" ? <LiquidCloud /> : id === "antigravity" ? <NeuralAurora /> : runtimeMark(id)}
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
