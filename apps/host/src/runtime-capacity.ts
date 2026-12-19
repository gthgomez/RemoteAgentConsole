import { cpus, freemem } from "node:os";

type Sample = { cpu: number; freeMiB: number };
type Reason = "ceiling" | "pressure" | "unknown" | "recovering";

export function capacityPolicy(ceiling: number) {
  let limit = Math.min(ceiling, 2);
  let reason: Reason = "unknown";
  let pressure = 0;
  let healthy = 0;
  return {
    current: () => ({ ceiling, limit, reason }),
    observe(sample?: Sample) {
      const cpu = sample?.cpu ?? NaN;
      const free = sample?.freeMiB ?? NaN;
      const cpuKnown = cpu >= 0 && cpu <= 1;
      const memoryKnown = Number.isFinite(free) && free >= 0;
      const partial = !cpuKnown || !memoryKnown;
      if (partial) {
        healthy = 0;
        limit = Math.min(limit, 2);
        reason = "unknown";
      }
      if ((cpuKnown && cpu >= 0.8) || (memoryKnown && free < 2048)) {
        healthy = 0;
        pressure++;
        if ((memoryKnown && free < 1024) || pressure >= 3) {
          limit = 0;
          reason = "pressure";
        }
      } else {
        pressure = 0;
        if (partial) return;
        if (cpu > 0.65 || free < 2560) {
          healthy = 0;
        } else if (limit < ceiling) {
          reason = "recovering";
          if (++healthy === 6) {
            healthy = 0;
            limit++;
          }
        }
        if (limit === ceiling) reason = "ceiling";
      }
    },
  };
}

export function cpuTimes() {
  const processors = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of processors) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, count: processors.length };
}

export function runtimeCapacity(
  env: NodeJS.ProcessEnv,
  sensors = { memory: freemem, cpu: cpuTimes },
) {
  const value = env.RAC_MAX_OPEN_SESSIONS ?? "4";
  if (!/^(?:[1-9]|1[0-2])$/.test(value))
    throw new Error("RAC_MAX_OPEN_SESSIONS must be an integer from 1 through 12");
  const ceiling = Number(value);
  const mode = env.RAC_ADMISSION_MODE ?? "fixed";
  if (mode === "fixed") {
    return { current: () => ({ ceiling, limit: ceiling, reason: "ceiling" }), close() {} };
  }
  if (mode !== "adaptive") throw new Error("RAC_ADMISSION_MODE must be fixed or adaptive");
  const policy = capacityPolicy(ceiling);
  let previous: ReturnType<typeof cpuTimes> | undefined;
  let last = performance.now();
  function sample() {
    const now = performance.now();
    const elapsed = now - last;
    last = now;
    let cpu = NaN;
    let freeMiB = NaN;
    try {
      freeMiB = sensors.memory() / 1024 ** 2;
    } catch {
      // CPU pressure remains actionable without memory telemetry.
    }
    try {
      const before = previous;
      previous = sensors.cpu();
      if (
        before &&
        elapsed <= 10000 &&
        before.count === previous.count &&
        previous.total > before.total
      ) {
        cpu = 1 - (previous.idle - before.idle) / (previous.total - before.total);
      }
    } catch {
      previous = undefined;
    }
    policy.observe({ cpu, freeMiB });
  }
  sample();
  const timer = setInterval(sample, 5000);
  timer.unref();
  return {
    current(occupied = 0, starting = 0) {
      if (performance.now() - last > 10000) sample();
      const state = policy.current();
      // Reserve startup headroom even for concurrent calls between sampling ticks.
      let free = NaN;
      try {
        free = sensors.memory() / 1024 ** 2;
      } catch {
        // No reliable estimate for another startup.
      }
      if (!Number.isFinite(free) || free < 0)
        return { ...state, limit: Math.min(state.limit, 1), reason: "unknown" };
      const budget = Math.max(0, Math.floor((free - 2560) / 512));
      const limit = occupied + Math.max(0, budget - starting);
      return limit < state.limit ? { ...state, limit, reason: "pressure" } : state;
    },
    close: () => clearInterval(timer),
  };
}
