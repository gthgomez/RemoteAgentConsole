import { describe, expect, it, vi } from "vitest";
import { capacityPolicy, runtimeCapacity } from "../src/runtime-capacity.js";

describe("session admission", () => {
  it("honors low memory when CPU samples are absent or fail", () => {
    vi.useFakeTimers();
    const mode = { RAC_ADMISSION_MODE: "adaptive" };
    const monitor = runtimeCapacity(mode, {
      memory: () => 1500 * 1024 ** 2,
      cpu: () => ({ count: 0, idle: 0, total: 0 }),
    });
    try {
      expect(monitor.current().limit).toBe(0);
      vi.advanceTimersByTime(10000);
      expect(monitor.current(2).limit).toBe(0);
      expect(monitor.current().limit).toBe(0);
      const critical = runtimeCapacity(mode, {
        memory: () => 800 * 1024 ** 2,
        cpu: () => {
          throw new Error("offline");
        },
      });
      critical.close();
      expect(critical.current(2).limit).toBe(0);
    } finally {
      monitor.close();
      vi.useRealTimers();
    }
  });
  it("reserves memory for starts between samples without reclaiming connections", () => {
    let free = 3300;
    const monitor = runtimeCapacity(
      { RAC_ADMISSION_MODE: "adaptive" },
      {
        memory: () => free * 1024 ** 2,
        cpu: () => ({ count: 1, idle: 10, total: 100 }),
      },
    );
    try {
      expect(monitor.current().limit).toBe(1);
      expect(monitor.current(1, 1).limit).toBe(1);
      free = 2800;
      expect(monitor.current(1).limit).toBe(1);
      free = 4200;
      expect(monitor.current(1).limit).toBe(2);
    } finally {
      monitor.close();
    }
  });
  it("keeps four by default and validates configuration", () => {
    expect(runtimeCapacity({}).current().limit).toBe(4);
    expect(runtimeCapacity({ RAC_MAX_OPEN_SESSIONS: "12" }).current().limit).toBe(12);
    for (const invalid of ["0", "-1", "", "13", "4.5", "6x", " 2"]) {
      expect(() => runtimeCapacity({ RAC_MAX_OPEN_SESSIONS: invalid })).toThrow();
    }
    expect(() => runtimeCapacity({ RAC_ADMISSION_MODE: "auto" })).toThrow();
  });
  it("pauses admission under sustained load and requires uninterrupted recovery", () => {
    const policy = capacityPolicy(4);
    const good = () => policy.observe({ cpu: 0.35, freeMiB: 3000 });
    const busy = () => policy.observe({ cpu: 0.9, freeMiB: 3000 });
    for (let i = 0; i < 12; i++) good();
    expect(policy.current().limit).toBe(4);
    busy();
    busy();
    good();
    busy();
    busy();
    expect(policy.current().limit).toBe(4);
    busy();
    expect(policy.current().limit).toBe(0);
    policy.observe();
    for (let i = 0; i < 5; i++) good();
    expect(policy.current().limit).toBe(0);
    good();
    expect(policy.current().limit).toBe(1);
    for (let i = 0; i < 30; i++) good();
    expect(policy.current().limit).toBe(4);
    policy.observe({ cpu: NaN, freeMiB: 3000 });
    expect(policy.current().limit).toBe(2);
    policy.observe({ cpu: 0.1, freeMiB: 900 });
    expect(policy.current().limit).toBe(0);
  });
  it("treats sustained memory pressure separately from CPU", () => {
    const policy = capacityPolicy(1);
    for (let i = 0; i < 3; i++) policy.observe({ cpu: 0.1, freeMiB: 1900 });
    expect(policy.current().limit).toBe(0);
    for (let i = 0; i < 12; i++) policy.observe({ cpu: 0.1, freeMiB: 2200 });
    expect(policy.current().limit).toBe(0);
  });
});
