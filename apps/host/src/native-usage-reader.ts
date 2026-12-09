import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Launch } from "./runtime-launch.js";

const exec = promisify(execFile);
const refreshInterval = 5 * 60_000;
const manualRefreshFloor = 60_000;

type Snapshot = { state: string; observedAt?: string | undefined };

export function createNativeUsageReader<T extends Snapshot>(
  launch: Launch,
  env: NodeJS.ProcessEnv,
  args: string[],
  normalize: (output: unknown, timestamp: string) => T,
  initial: T,
) {
  let pending: Promise<T> | undefined;
  let nextRead = 0;
  let manualRead = 0;
  let failures = 0;
  let snapshot = initial;
  const controller = new AbortController();
  return {
    async close() {
      controller.abort();
      await pending;
    },
    read(refresh = false): Promise<T> {
      if (pending) return pending;
      if (controller.signal.aborted || Date.now() < (refresh ? manualRead : nextRead))
        return Promise.resolve(snapshot);
      pending = (async () => {
        let exited: Promise<void> | undefined;
        try {
          const job = exec(launch.command, [...launch.args, ...args], {
            env,
            shell: false,
            windowsHide: true,
            timeout: 8000,
            maxBuffer: 512 * 1024,
            signal: controller.signal,
            killSignal: "SIGKILL",
          });
          exited = new Promise<void>((resolve) => job.child.once("close", () => resolve()));
          const { stdout } = await job;
          snapshot = normalize(JSON.parse(stdout), new Date().toISOString());
          failures = 0;
        } catch {
          failures += 1;
          snapshot = { ...snapshot, state: snapshot.observedAt ? "stale" : "unavailable" };
        } finally {
          await exited;
          const now = Date.now();
          nextRead = now + refreshInterval * 2 ** Math.min(failures, 3);
          manualRead = failures ? nextRead : now + manualRefreshFloor;
          pending = undefined;
        }
        return snapshot;
      })();
      return pending;
    },
  };
}
