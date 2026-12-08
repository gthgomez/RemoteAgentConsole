import {
  type CloudCreate,
  type CloudReconcile,
  type CloudSession,
  type CloudSettings,
  cloudIsWorking,
  cloudPromptLimit,
  cloudStopCanRetry,
  type SessionStatus,
} from "@remote-agent-console/contracts";
import { CloudError, type CommandCloud } from "./command-cloud.js";
import type { RuntimeEvent } from "./ports.js";
import type { HostProject, HostStore, StoredSession, StoreReceipt } from "./store.js";

const followUpStatusWindowMs = 45_000;

function sessionStatus(cloud: CloudSession): SessionStatus {
  if (cloud.state === "stopping") return "stopping";
  if (cloudIsWorking(cloud.state)) return "running";
  switch (cloud.state) {
    case "completed":
      return "completed";
    case "failed":
    case "timed_out":
      return "failed";
    case "expired":
      return "closed";
    case "unknown":
      return "disconnected";
    default:
      return "idle";
  }
}

export function canReadCloud(stored: StoredSession, project: HostProject | undefined) {
  return (
    !!stored.summary.cloud &&
    project?.cloudRepository?.toLowerCase() === stored.summary.cloud.repository
  );
}

export function createCloudSessions(
  control: CommandCloud,
  store: HostStore,
  append: (sessionId: string, event: RuntimeEvent, receipt?: StoreReceipt) => unknown,
) {
  const busy = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  const nextPoll = new Map<string, number>();
  const watches = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function current(stored: StoredSession) {
    const cloud = stored.summary.cloud;
    const project = store.projects.get(stored.summary.projectId);
    if (!cloud || !project || !canReadCloud(stored, project))
      throw new CloudError("This cloud session is unavailable for the approved project.", 404);
    return { cloud, project, id: stored.summary.id, nativeId: stored.summary.nativeSessionId };
  }

  function requireCurrentProject(project: HostProject) {
    const active = store.projects.get(project.id);
    if (
      !active ||
      active.path !== project.path ||
      active.cloudRepository !== project.cloudRepository
    )
      throw new CloudError(
        "Cloud access for the approved project changed. Check Settings → Projects.",
      );
  }

  function requireVerifiedBranch(
    target: Awaited<ReturnType<CommandCloud["target"]>>,
    expectedSha?: string,
  ) {
    if (!target.sync?.remoteVerified)
      throw new CloudError(
        target.sync?.verificationError ?? "Could not verify branches on GitHub.",
      );
    if (!target.branch) throw new CloudError("Choose an existing GitHub branch for this project.");
    if (target.sync.localOnlyBranch)
      throw new CloudError(
        `Branch '${target.branch}' exists only locally. Publish it or select a remote branch.`,
      );
    if (!target.resolvedSha)
      throw new CloudError(`Branch '${target.branch}' is no longer available on GitHub.`);
    if (expectedSha && target.resolvedSha !== expectedSha.toLowerCase())
      throw new CloudError(
        "The GitHub branch changed. Refresh branches and review the current tip before starting.",
      );
    return { branch: target.branch, sha: target.resolvedSha };
  }

  function publish(
    stored: StoredSession,
    cloud: CloudSession,
    turnId = stored.summary.activeTurnId,
    nativeSessionId = stored.summary.nativeSessionId,
    receipt?: StoreReceipt,
    outcomeUnconfirmed = false,
    settledStatusOverride?: "completed" | "failed" | "interrupted" | "unconfirmed",
  ) {
    // Fastify drains submissions before closing SQLite. Preserve acceptance
    // received while the owned CLI process is shutting down.
    if (closed && !receipt) return;
    const previousTurn = stored.summary.activeTurnId;
    const settled =
      previousTurn && !turnId
        ? {
            id: previousTurn,
            status:
              settledStatusOverride ??
              (outcomeUnconfirmed || cloud.deliveryUnconfirmed
                ? ("unconfirmed" as const)
                : cloud.state === "completed"
                  ? ("completed" as const)
                  : cloud.state === "failed" || cloud.state === "timed_out"
                    ? ("failed" as const)
                    : ("interrupted" as const)),
          }
        : undefined;
    append(
      stored.summary.id,
      {
        eventType: "cloud.updated",
        payload: {
          cloud,
          status: sessionStatus(cloud),
          activeTurnId: turnId,
          ...(nativeSessionId && { nativeSessionId }),
          ...(settled && { settledTurn: settled }),
        },
      },
      receipt,
    );
  }

  async function checkSettings(settings: CloudSettings) {
    if (settings.model && !(await control.models()).some((model) => model.id === settings.model))
      throw new CloudError("Select a model listed by the Cloud controller.", 400);
  }

  function failUnavailable(error: unknown) {
    return error instanceof CloudError
      ? error
      : new CloudError("Could not reach the Command Code Cloud controller.", 502, true);
  }

  function checkPromptText(text: string) {
    if (text.length > cloudPromptLimit || /\p{Cc}/u.test(text.replace(/[\r\n\t]/g, "")))
      throw new CloudError(
        `Enter up to ${cloudPromptLimit} characters without terminal controls.`,
        400,
      );
    if (/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{16,}/i.test(text))
      throw new CloudError("Remove the credential from the cloud prompt.", 400);
  }

  async function refresh(stored: StoredSession, force = false) {
    if (closed || !stored.summary.cloud || !stored.summary.nativeSessionId) return;
    const id = stored.summary.id;
    if (busy.has(id)) return;
    const existing = pending.get(id);
    if (existing) return existing;
    if (!force && (nextPoll.get(id) ?? 0) > Date.now()) return;

    const update = Promise.resolve()
      .then(async () => {
        const before = stored.summary.cloud;
        try {
          const { cloud, project, nativeId } = current(stored);
          if (!nativeId) return;
          await control.target(project, undefined, false);
          const status = await control.status(cloud.repository, nativeId);
          requireCurrentProject(project);
          if (closed || busy.has(id) || stored.summary.cloud !== before) return;
          const now = new Date();
          const {
            issue: _issue,
            awaitingFollowUp,
            stopRequestedAt: existingStopRequestedAt,
            ...prior
          } = cloud;
          const waitingForNewStatus =
            awaitingFollowUp &&
            (status.state === awaitingFollowUp.previousState || status.state === "unknown");
          const lateStatus =
            waitingForNewStatus &&
            now.valueOf() - Date.parse(awaitingFollowUp.acceptedAt) >= followUpStatusWindowMs;
          const providerState = waitingForNewStatus
            ? lateStatus
              ? "unknown"
              : "submitted"
            : status.state;
          const cancellationPending =
            existingStopRequestedAt &&
            (cloudIsWorking(providerState) || providerState === "unknown");
          const nextState =
            cancellationPending && cloudIsWorking(providerState) ? "stopping" : providerState;
          const next: CloudSession = {
            ...prior,
            state: nextState,
            lastSyncAt: now.toISOString(),
            ...(cancellationPending && { stopRequestedAt: existingStopRequestedAt }),
            ...(status.prUrl && { prUrl: status.prUrl }),
            ...(cloud.deliveryUnconfirmed && {
              issue: cloud.issue ?? "Task delivery is unconfirmed. Check the native session.",
            }),
            ...(status.issue && { issue: status.issue }),
            ...(waitingForNewStatus && { awaitingFollowUp }),
            ...(lateStatus && {
              issue:
                "Cloud accepted the follow-up. The new run status is unconfirmed. Check the native conversation.",
            }),
          };
          const activeTurnId =
            cloudIsWorking(next.state) || next.state === "unknown"
              ? stored.summary.activeTurnId
              : null;
          if (
            force ||
            next.state !== cloud.state ||
            next.prUrl !== cloud.prUrl ||
            next.issue !== cloud.issue ||
            next.stopRequestedAt !== cloud.stopRequestedAt ||
            activeTurnId !== stored.summary.activeTurnId ||
            !cloud.lastSyncAt ||
            now.valueOf() - Date.parse(cloud.lastSyncAt) >= 60_000
          )
            publish(stored, next, activeTurnId);
          nextPoll.set(id, now.valueOf() + 10_000);
        } catch (error) {
          const cloud = stored.summary.cloud;
          if (!cloud || closed || busy.has(id) || cloud !== before) return;
          const problem = failUnavailable(error);
          if (cloud.state !== "unknown" || cloud.issue !== problem.message)
            publish(stored, { ...cloud, state: "unknown", issue: problem.message });
          nextPoll.set(id, Date.now() + 25_000);
        }
      })
      .finally(() => pending.delete(id));
    pending.set(id, update);
    return update;
  }

  function poll() {
    for (const id of watches.keys()) {
      const stored = store.sessions.get(id);
      if (stored) void refresh(stored);
    }
  }

  return {
    async prepare(project: HostProject, input: CloudCreate) {
      const settings = input.settings ?? {};
      await checkSettings(settings);
      if (input.sessionId) {
        const { repository } = await control.target(project, undefined, false);
        const nativeId = input.sessionId.toLowerCase();
        const status = await control.status(repository, nativeId);
        return {
          cloud: {
            location: "cloud",
            repository,
            ...status,
            settings,
            lastSyncAt: new Date().toISOString(),
          } satisfies CloudSession,
          nativeId,
        };
      }
      const verified = await control.target(project, input.baseBranch, true);
      const { branch: baseBranch, sha } = requireVerifiedBranch(verified, input.expectedSha);
      return {
        cloud: {
          location: "cloud",
          repository: verified.repository,
          baseBranch,
          targetSha: sha,
          localChangesExcluded: verified.dirty,
          state: "draft",
          settings,
        } satisfies CloudSession,
      };
    },
    restore(stored: StoredSession) {
      const cloud = stored.summary.cloud;
      if (!cloud) return;
      const lostSubmission = cloud.state === "submitting";
      if (lostSubmission || stored.summary.nativeSessionId) {
        publish(
          stored,
          {
            ...cloud,
            state: "unknown",
            ...(lostSubmission
              ? {
                  deliveryUnconfirmed: true,
                  issue:
                    "The host restarted while submitting. Check the cloud session list before sending again.",
                }
              : { issue: "Cloud status will be checked when this session is opened." }),
          },
          lostSubmission ? null : stored.summary.activeTurnId,
        );
      } else if (stored.summary.activeTurnId) {
        publish(stored, { ...cloud, issue: "The host restarted before sending the task." }, null);
      }
    },
    status: sessionStatus,
    async settings(stored: StoredSession, settings: CloudSettings, authorized: () => boolean) {
      const { cloud, id } = current(stored);
      if (busy.has(id) || cloudIsWorking(cloud.state) || stored.summary.activeTurnId)
        throw new CloudError("Wait for the cloud run before changing settings.");
      busy.add(id);
      try {
        await checkSettings(settings);
        if (!authorized()) throw new CloudError("Device access was revoked.", 401);
        publish(stored, { ...cloud, settings });
      } finally {
        busy.delete(id);
      }
    },
    checkPromptText,
    checkPrompt(stored: StoredSession, text: string) {
      const { cloud, id } = current(stored);
      if (
        busy.has(id) ||
        cloudIsWorking(cloud.state) ||
        cloud.state === "unknown" ||
        cloud.state === "expired"
      )
        throw new CloudError("Wait until Cloud confirms the session is ready.");
      if (cloud.deliveryUnconfirmed)
        throw new CloudError(
          "The previous submission is unconfirmed. Review the native conversation before continuing.",
        );
      checkPromptText(text);
    },
    async submit(
      stored: StoredSession,
      text: string,
      authorized: () => boolean,
      receipt: StoreReceipt,
      initial?: { expectedSha?: string | undefined; recoveryReceipt: StoreReceipt },
    ) {
      const { cloud, project, id, nativeId } = current(stored);
      busy.add(id);
      const { issue: _issue, stopRequestedAt: _stopRequested, ...prior } = cloud;
      try {
        publish(
          stored,
          { ...prior, state: "submitting" },
          undefined,
          undefined,
          initial?.recoveryReceipt,
        );
        const target = await control.target(
          project,
          nativeId ? undefined : cloud.baseBranch,
          !nativeId,
        );
        if (target.repository !== cloud.repository)
          throw new CloudError("Cloud cannot verify the approved repository and base branch.");
        const verified = nativeId ? undefined : requireVerifiedBranch(target, initial?.expectedSha);
        requireCurrentProject(project);
        const started = await control.submit(
          cloud.repository,
          verified?.branch,
          nativeId,
          text,
          cloud.settings,
          () => {
            requireCurrentProject(project);
            return authorized();
          },
        );
        if (
          [...store.sessions.values()].some(
            ({ summary }) =>
              summary.id !== id &&
              summary.cloud?.repository === cloud.repository &&
              summary.nativeSessionId === started.id,
          )
        )
          throw new CloudError(
            "The remote run is already linked to another Fieldwork session.",
            409,
            true,
          );
        publish(
          stored,
          {
            ...prior,
            ...(verified && { targetSha: verified.sha, localChangesExcluded: target.dirty }),
            state: "submitted",
            ...(started.previousState && {
              awaitingFollowUp: {
                previousState: started.previousState,
                acceptedAt: new Date().toISOString(),
              },
            }),
          },
          stored.summary.activeTurnId,
          started.id,
          receipt,
        );
        if (store.getIdempotency(receipt.key)?.statusCode !== receipt.result.statusCode)
          throw new CloudError(
            "Cloud acceptance could not be saved. Check the native session.",
            502,
            true,
          );
        nextPoll.delete(id);
      } catch (error) {
        const problem = failUnavailable(error);
        publish(
          stored,
          {
            ...prior,
            state: problem.uncertain ? "unknown" : prior.state,
            issue: problem.message,
            ...(problem.uncertain && { deliveryUnconfirmed: true }),
          },
          null,
          undefined,
          undefined,
          problem.uncertain,
          problem.uncertain ? "unconfirmed" : "failed",
        );
        throw problem;
      } finally {
        busy.delete(id);
      }
      void refresh(stored, true);
    },
    async acknowledgeFollowUp(
      stored: StoredSession,
      expectedSequence: number,
      authorized: () => boolean,
    ) {
      const { cloud, project, id, nativeId } = current(stored);
      const overdue =
        cloud.state === "unknown" &&
        cloud.awaitingFollowUp &&
        Date.now() - Date.parse(cloud.awaitingFollowUp.acceptedAt) >= followUpStatusWindowMs;
      if (expectedSequence !== store.nextSequence(id) - 1)
        throw new CloudError("Cloud history changed. Review the current native conversation.");
      if (!nativeId || busy.has(id) || (!cloud.deliveryUnconfirmed && !overdue))
        throw new CloudError("This follow-up is still being checked. Refresh status.");
      busy.add(id);
      try {
        await control.target(project);
        const { state, prUrl } = await control.status(cloud.repository, nativeId);
        if (closed) throw new CloudError("Fieldwork is stopping. Reopen the session.", 503);
        if (!authorized()) throw new CloudError("Device access was revoked.", 401);
        if (state === "unknown" || cloudIsWorking(state))
          throw new CloudError("Cloud has not confirmed a terminal session state. Refresh status.");
        const {
          awaitingFollowUp: _awaiting,
          deliveryUnconfirmed: _delivery,
          issue: _issue,
          ...prior
        } = cloud;
        publish(
          stored,
          {
            ...prior,
            state,
            lastSyncAt: new Date().toISOString(),
            ...(prUrl && { prUrl }),
            issue:
              "The follow-up was reviewed in Command Code. Its outcome remains unconfirmed in Fieldwork.",
          },
          null,
          nativeId,
          undefined,
          true,
        );
      } finally {
        busy.delete(id);
      }
    },
    async reconcile(stored: StoredSession, input: CloudReconcile, authorized: () => boolean) {
      const { cloud, project, id, nativeId } = current(stored);
      if (busy.has(id)) throw new CloudError("Cloud is busy updating this session.");
      if (
        input.expectedSequence !== undefined &&
        input.expectedSequence !== store.nextSequence(id) - 1
      )
        throw new CloudError("Cloud history changed. Review the current native conversation.");
      const {
        awaitingFollowUp: _awaiting,
        deliveryUnconfirmed: _delivery,
        issue: _issue,
        stopRequestedAt: _stopRequested,
        ...prior
      } = cloud;
      if (input.action === "clear") {
        if (nativeId)
          throw new CloudError(
            "This session already links to a remote cloud run. Refresh status or review the native conversation instead.",
          );
        if (!cloud.deliveryUnconfirmed && cloud.state !== "unknown")
          throw new CloudError("There is no unconfirmed initial cloud submission to clear.");
        if (!authorized()) throw new CloudError("Device access was revoked.", 401);
        publish(stored, { ...prior, state: "draft" }, null);
        return;
      }
      const attachedId = input.nativeSessionId?.toLowerCase();
      if (!attachedId) throw new CloudError("Select a remote session ID to attach.", 400);
      if (!cloud.deliveryUnconfirmed)
        throw new CloudError("Only an unconfirmed submission can be reconciled here.");
      if (nativeId && nativeId !== attachedId)
        throw new CloudError("This session is already linked to a different remote cloud run.");
      if (nativeId && !cloud.deliveryUnconfirmed && cloud.state !== "unknown")
        throw new CloudError("This cloud session is already attached.");
      busy.add(id);
      try {
        await control.target(project, undefined, false);
        const status = await control.status(cloud.repository, attachedId);
        requireCurrentProject(project);
        if (closed) throw new CloudError("Fieldwork is stopping. Reopen the session.", 503);
        if (!authorized()) throw new CloudError("Device access was revoked.", 401);
        if (status.state === "unknown")
          throw new CloudError("Could not find that cloud session in Command Code.");
        if (
          [...store.sessions.values()].some(
            ({ summary }) =>
              summary.id !== id &&
              summary.cloud?.repository === cloud.repository &&
              summary.nativeSessionId === attachedId,
          )
        )
          throw new CloudError("This remote run is already linked to another Fieldwork session.");
        publish(
          stored,
          {
            ...prior,
            ...status,
            lastSyncAt: new Date().toISOString(),
          },
          cloudIsWorking(status.state) ? stored.summary.activeTurnId : null,
          attachedId,
          undefined,
          Boolean(cloud.deliveryUnconfirmed),
        );
      } finally {
        busy.delete(id);
      }
    },
    async stop(stored: StoredSession, authorized: () => boolean) {
      const { cloud, project, id, nativeId } = current(stored);
      if (
        busy.has(id) ||
        !nativeId ||
        cloud.awaitingFollowUp ||
        !cloudIsWorking(cloud.state) ||
        ((cloud.stopRequestedAt || cloud.state === "stopping") && !cloudStopCanRetry(cloud))
      )
        throw new CloudError("There is no confirmed running cloud session to stop.");
      busy.add(id);
      const stopRequestedAt = new Date().toISOString();
      publish(stored, { ...cloud, state: "stopping", stopRequestedAt });
      try {
        await control.target(project, undefined, false);
        await control.stop(cloud.repository, nativeId, () => {
          requireCurrentProject(project);
          return authorized();
        });
      } catch (error) {
        const problem = failUnavailable(error);
        publish(stored, {
          ...cloud,
          ...(problem.uncertain && { state: "unknown", stopRequestedAt }),
          issue: problem.message,
        });
        throw problem;
      } finally {
        busy.delete(id);
      }
      await refresh(stored, true);
    },
    refresh,
    refreshDashboard(sessions: readonly StoredSession[]) {
      const now = Date.now();
      const due = (stored: StoredSession) => nextPoll.get(stored.summary.id) ?? 0;
      const candidates = sessions
        .filter(({ summary }) => !!summary.cloud && !!summary.nativeSessionId)
        .filter(
          (stored) =>
            due(stored) <= now && !busy.has(stored.summary.id) && !pending.has(stored.summary.id),
        )
        .sort((a, b) => due(a) - due(b));
      for (const stored of candidates.slice(0, 2)) void refresh(stored);
    },
    watch(stored: StoredSession) {
      const id = stored.summary.id;
      watches.set(id, (watches.get(id) ?? 0) + 1);
      if (!timer) {
        timer = setInterval(poll, 5_000);
        timer.unref();
      }
      void refresh(stored);
      return () => {
        const remaining = (watches.get(id) ?? 1) - 1;
        if (remaining > 0) watches.set(id, remaining);
        else watches.delete(id);
        if (!watches.size) {
          clearInterval(timer);
          timer = undefined;
        }
      };
    },
    close() {
      closed = true;
      clearInterval(timer);
      control.close();
    },
  };
}
