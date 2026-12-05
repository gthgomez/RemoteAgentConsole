import type { UpdateStatus } from "@remote-agent-console/contracts";
import { useEffect, useState } from "react";
import { client } from "./workspace";

const phases: Record<UpdateStatus["phase"], string> = {
  idle: "Ready",
  requested: "Update requested",
  validating: "Verifying the candidate",
  draining: "Waiting for active work to finish",
  "backing-up": "Backing up Fieldwork data",
  activating: "Checking the new release",
  committed: "Finishing activation",
  "rolling-back": "Restoring the previous release",
  restored: "Starting the previous release",
  activated: "Update activated",
  "rolled-back": "Previous release restored",
  "recovery-needed": "Local recovery needed",
};

export function UpdatesPanel() {
  const [status, setStatus] = useState<UpdateStatus | null>();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const value = await client.getUpdateStatus(controller.signal);
        if (!controller.signal.aborted) {
          setStatus(value);
          setUnavailable(false);
        }
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const interval = window.setInterval(() => void refresh(), 4_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, []);

  return (
    <section className="settings-panel" aria-labelledby="updates-title">
      <h2 id="updates-title">Updates and recovery</h2>
      <p role="status">
        {unavailable
          ? "Could not refresh update status."
          : status
            ? phases[status.phase]
            : status === null
              ? "This installation runs from a development checkout."
              : "Checking the installation…"}
      </p>
      {status && (
        <dl>
          <dt>Installed revision</dt>
          <dd>
            <code title={status.installedRevision}>{status.installedRevision.slice(0, 12)}</code>
          </dd>
          {status.candidateRevision && (
            <>
              <dt>Candidate revision</dt>
              <dd>
                <code title={status.candidateRevision}>
                  {status.candidateRevision.slice(0, 12)}
                </code>
              </dd>
            </>
          )}
          {status.validation && (
            <>
              <dt>Candidate validation</dt>
              <dd>
                {status.validation === "passed"
                  ? "Passed"
                  : status.validation === "failed"
                    ? "Failed"
                    : "Pending"}
              </dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}
