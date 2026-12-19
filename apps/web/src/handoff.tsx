import type { SessionSummary } from "@remote-agent-console/client-sdk";
import { useState } from "react";

const fields = [
  "Constraints",
  "Decisions",
  "Receipts",
  "Authorized project files",
  "Remaining checks",
] as const;
type Field = (typeof fields)[number];
export interface Transfer {
  source: string;
  notes: Partial<Record<Field, string>>;
  reviewed: string;
}
export function packet(source: SessionSummary, objective: string, transfer: Transfer) {
  const lines = [
    "Continue work in the current approved project. Recheck all claims and obtain any required approvals here.",
    `Source harness · ${source.runtimeId}`,
    `Objective · ${objective.trim()}`,
  ];
  for (const field of fields) {
    const value = transfer.notes[field]?.trim();
    if (value) lines.push(`${field} · ${value}`);
  }
  return lines.join("\n\n");
}
export function invalidFiles(value: Transfer) {
  return value.notes["Authorized project files"]?.split(/\r?\n/).some((raw) => {
    const name = raw.trim().replaceAll("\\", "/");
    return (
      name.startsWith("/") ||
      name.includes(":") ||
      /(^|\/)\.\.(\/|$)|(^|\/)(\.env(?:\..*)?|auth\.json|\.git|\.ssh|\.npmrc)(\/|$)/i.test(name)
    );
  });
}
export function unsafeText(text: string) {
  return /(?:-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:authorization|password|access[_-]?token|api[_-]?key|secret|cookie)\s*[:=]|\bbearer\s+\S+|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|:\/\/[^\s/]+@|[?&](?:token|key|signature)=)/i.test(
    text,
  );
}

export function Handoff({
  sources,
  value,
  change,
  text,
  destination,
  reviewKey,
}: {
  sources: SessionSummary[];
  value: Transfer;
  change: (next: Transfer) => void;
  text: string;
  destination: string;
  reviewKey: string;
}) {
  const [open, setOpen] = useState(false);
  if (!sources.length && !value.source) return null;
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {value.source ? "Review handoff before queueing" : "Continue from another harness"}
      </summary>
      <label>
        Source in this project
        <select
          value={value.source}
          onChange={(e) => change({ source: e.target.value, notes: {}, reviewed: "" })}
        >
          <option value="">No handoff</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.runtimeId} · {s.title || s.id}
            </option>
          ))}
          {value.source && !sources.some((s) => s.id === value.source) && (
            <option value={value.source} disabled>
              Source unavailable
            </option>
          )}
        </select>
      </label>
      {value.source && (
        <>
          <p>
            Only this preview goes to {destination}. Enter safe summaries and project-relative file
            names. No history, file contents or approvals are copied. Leave out secrets and personal
            data.
          </p>
          {fields.map((field) => (
            <label key={field}>
              {field}
              <textarea
                rows={2}
                maxLength={2000}
                value={value.notes[field] ?? ""}
                onChange={(e) =>
                  change({
                    ...value,
                    notes: { ...value.notes, [field]: e.target.value },
                    reviewed: "",
                  })
                }
              />
            </label>
          ))}
          <p style={{ whiteSpace: "pre-wrap" }}>{text}</p>
          {invalidFiles(value) ? (
            <p role="alert">
              Use project-relative file names, one per line. Exclude private settings.
            </p>
          ) : unsafeText(text) ? (
            <p role="alert">Remove possible credentials before continuing.</p>
          ) : (
            <label>
              <input
                type="checkbox"
                checked={value.reviewed === reviewKey}
                onChange={(e) => change({ ...value, reviewed: e.target.checked ? reviewKey : "" })}
              />{" "}
              I reviewed the destination, permissions, project files and text for sensitive data.
            </label>
          )}
        </>
      )}
    </details>
  );
}
