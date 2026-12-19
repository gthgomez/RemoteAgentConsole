import { statfs } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { cpuTimes } from "./runtime-capacity.js";

function reading(sensor: () => number) {
  try {
    const value = sensor();
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  } catch {
    return null;
  }
}
async function load() {
  try {
    const a = cpuTimes();
    await delay(250);
    const b = cpuTimes();
    const idle = b.idle - a.idle;
    const total = b.total - a.total;
    if (!a.count || a.count !== b.count || total <= 0 || idle < 0 || idle > total) return null;
    return Math.round(100 * (1 - idle / total));
  } catch {
    return null;
  }
}
export function createHostSampler(directory: string) {
  const hostStartedAt = new Date().toISOString();
  const mib = 1024 ** 2;
  async function sample() {
    const [cpuPercent, diskFreeMiB] = await Promise.all([
      load(),
      statfs(directory)
        .then((s) => reading(() => (s.bavail * s.bsize) / mib))
        .catch(() => null),
    ]);
    return {
      hostStartedAt,
      observedAt: new Date().toISOString(),
      cpuPercent,
      diskFreeMiB,
      freeMiB: reading(() => freemem() / mib),
      totalMiB: reading(() => totalmem() / mib) || null,
    };
  }
  let last: ReturnType<typeof sample> | undefined;
  let expires = 0;
  return () => {
    if (!last || performance.now() >= expires) {
      last = sample();
      expires = performance.now() + 5000;
    }
    return last;
  };
}
