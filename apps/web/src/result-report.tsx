import { useEffect, useRef, useState } from "react";
import type { Activity } from "./transcript";

type Evidence = {
  pr: string;
  checks: string;
  deployment: string;
  files: string[] | null;
  at: string;
  revision: string;
  number: string;
  repository: string;
};
type Check = { head_sha: string; status: string; conclusion: string | null };

function summarizeChecks(response: { total_count: number; check_runs: Check[] }, sha: string) {
  const rows = response.check_runs;
  if (!rows.length || rows.some((c) => c.head_sha !== sha) || rows.length !== response.total_count)
    return "Unknown · missing, partial or stale check results";
  const failed = rows.filter(
    (c) =>
      c.status === "completed" &&
      ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"].includes(
        c.conclusion ?? "",
      ),
  ).length;
  if (failed) return `${failed} failed or blocked of ${rows.length} check runs`;
  if (rows.some((c) => c.status !== "completed")) return "Check runs still pending";
  const passed = rows.filter((c) => c.conclusion === "success").length;
  return `${passed} of ${rows.length} check runs passed`;
}

async function readEvidence(
  repository: string,
  number: string,
  revision: string,
  signal: AbortSignal,
): Promise<Evidence> {
  const root = `https://api.github.com/repos/${repository}`;
  async function get<T>(suffix: string): Promise<T> {
    const response = await fetch(root + suffix, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error("Unavailable");
    return response.json();
  }
  type Pull = {
    number: number;
    merged: boolean;
    merge_commit_sha: string | null;
    state: string;
    head: { sha: string; repo: { full_name: string } | null };
    base: { repo: { full_name: string } };
  };
  const pull = await get<Pull>(`/pulls/${number}`);
  const same = (name?: string) => name?.toLowerCase() === repository.toLowerCase();
  const head = same(pull.head.repo?.full_name) && pull.head.sha === revision;
  const merged = pull.merged === true && pull.merge_commit_sha === revision;
  if (!same(pull.base.repo.full_name) || pull.number !== Number(number) || (!head && !merged))
    throw new Error("Revision mismatch");
  const checks = await get<{ total_count: number; check_runs: Check[] }>(
    `/commits/${revision}/check-runs?per_page=100&filter=latest`,
  )
    .then((result) => summarizeChecks(result, revision))
    .catch(() => "Unknown · checks unavailable");
  const files = await get<{ sha: string; files?: { filename: string }[] }>(`/commits/${revision}`)
    .then((c) =>
      c.sha === revision && Array.isArray(c.files)
        ? c.files.slice(0, 25).map((f) => f.filename)
        : null,
    )
    .catch(() => null);
  let deployment = "Unknown";
  try {
    const [record] = await get<{ sha: string; id: number; environment: string }[]>(
      `/deployments?sha=${revision}&per_page=1`,
    );
    if (record?.sha === revision && Number.isSafeInteger(record.id)) {
      const [status] = await get<{ state: string; deployment_url: string }[]>(
        `/deployments/${record.id}/statuses?per_page=1`,
      );
      if (
        status?.deployment_url.toLowerCase() === `${root}/deployments/${record.id}`.toLowerCase() &&
        typeof status.state === "string"
      ) {
        deployment = `${record.environment} · ${status.state} (GitHub deployment ${record.id})`;
      }
    }
  } catch {
    /* A missing deployment receipt must not hide check failures. */
  }
  return {
    files,
    pr: merged
      ? "Merged revision"
      : pull.merged
        ? "PR head · merged as a separate revision"
        : `PR head · ${pull.state}`,
    checks,
    deployment,
    at: new Date().toLocaleString(),
    repository,
    number,
    revision,
  };
}

function GitHubReceipt({ repository }: { repository: string }) {
  const [number, setNumber] = useState("");
  const [sha, setSha] = useState("");
  const [receipt, setReceipt] = useState<Evidence>();
  const [status, setStatus] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  function invalidate() {
    pending.current?.abort();
    pending.current = null;
    setReceipt(undefined);
    setStatus("");
  }
  const valid =
    /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repository) &&
    !repository.includes("..") &&
    !repository.endsWith("/.") &&
    /^[1-9]\d{0,8}$/.test(number) &&
    /^[a-f\d]{40}$/.test(sha);
  async function check() {
    if (!valid) return;
    invalidate();
    const request = new AbortController();
    pending.current = request;
    setStatus("Checking GitHub…");
    const deadline = setTimeout(() => request.abort(), 15000);
    try {
      const result = await readEvidence(repository, number, sha, request.signal);
      if (!request.signal.aborted) {
        setReceipt(result);
        setStatus("");
      }
    } catch {
      if (!request.signal.aborted)
        setStatus("Unknown · PR, repository or revision unavailable or mismatched.");
    } finally {
      clearTimeout(deadline);
      if (pending.current === request && request.signal.aborted)
        setStatus("Unknown · check interrupted.");
    }
  }
  return (
    <details className="mission-panel">
      <summary>Compare with public GitHub records</summary>
      <p>
        GitHub receives {repository}, PR number, commit ID and this site's origin including its
        private hostname. Continue only if you intend to share those details. This lookup uses
        public data without sign-in.
      </p>
      <label>
        Pull request number
        <input
          inputMode="numeric"
          maxLength={9}
          value={number}
          onChange={(e) => {
            invalidate();
            setNumber(e.target.value);
          }}
        />
      </label>
      <label>
        Full commit SHA
        <input
          value={sha}
          maxLength={40}
          onChange={(e) => {
            invalidate();
            setSha(e.target.value.trim().toLowerCase());
          }}
        />
      </label>
      <button type="button" disabled={!valid || status.startsWith("Checking")} onClick={check}>
        Check public revision
      </button>
      {status && <p role="status">{status}</p>}
      {receipt && (
        <div style={{ overflowWrap: "anywhere" }}>
          <p>GitHub snapshot · {receipt.at}</p>
          <a
            href={`https://github.com/${receipt.repository}/pull/${receipt.number}`}
            target="_blank"
            rel="noreferrer"
          >
            PR #{receipt.number} · {receipt.pr}
          </a>
          <p>
            <a
              href={`https://github.com/${receipt.repository}/commit/${receipt.revision}/checks`}
              target="_blank"
              rel="noreferrer"
            >
              {receipt.revision}
            </a>
          </p>
          {receipt.files && (
            <details>
              <summary>Commit files · first {receipt.files.length}</summary>
              <ul>
                {receipt.files.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
            </details>
          )}
          <p>
            {receipt.checks}. Deployment · {receipt.deployment}
          </p>
          <p>
            Check runs may arrive later. Refresh before relying on this revision. Running
            installation unknown.
          </p>
        </div>
      )}
    </details>
  );
}

export function ResultReport({
  activity,
  repository,
  review,
}: {
  activity: Activity[];
  repository: string | undefined;
  review: () => void;
}) {
  const last = [...activity]
    .reverse()
    .find((a) => a.turnId && ["complete", "error", "interrupted"].includes(a.kind));
  if (!last?.turnId) return null;
  const events = activity.filter((a) => a.turnId === last.turnId);
  const message = [...events].reverse().find((a) => a.kind === "message")?.text;
  const tests = message?.match(/\b\d{1,7}\s+tests?\s+(?:passed|failed|skipped)\b/gi)?.slice(-4);
  const failures = events.filter((a) => a.kind === "tool" && a.status === "failed").length;
  const edits = events.filter(
    (a) =>
      a.kind === "tool" &&
      a.status === "completed" &&
      ["edit", "delete", "move"].includes(a.details?.kind ?? ""),
  );
  return (
    <details
      className="inspector-section inspector-disclosure"
      style={{ overflowWrap: "anywhere" }}
    >
      <summary>Last finished turn</summary>
      {"timestamp" in last && last.timestamp && <p>{new Date(last.timestamp).toLocaleString()}</p>}
      <p>
        Recorded locally ·{" "}
        {last.kind === "complete"
          ? "Turn finished"
          : last.kind === "error"
            ? "Error"
            : "Interrupted"}{" "}
        · {failures} failed tools · {edits.length} file operations reported
      </p>
      <p>
        Objective verification and independent review unknown. Review outstanding work before
        continuing.
      </p>
      {message && (
        <details>
          <summary>Agent-reported results and remaining work</summary>
          <p style={{ whiteSpace: "pre-wrap" }}>{message.slice(-4000)}</p>
        </details>
      )}
      <p>
        Test counts · {tests?.length ? `Agent-reported · ${tests.join(", ")}` : "unknown"}. Changed
        files require revision evidence. Files registered for this session appear under Artifacts.
      </p>
      {repository ? (
        <GitHubReceipt key={JSON.stringify([repository, last.turnId])} repository={repository} />
      ) : (
        <p>PR, checks and deployment unknown. No repository mapping.</p>
      )}
      <button type="button" className="quiet-action" onClick={review}>
        Return to conversation
      </button>
    </details>
  );
}
