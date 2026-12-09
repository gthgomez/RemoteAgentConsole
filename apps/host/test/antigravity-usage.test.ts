import { expect, it } from "vitest";
import {
  createAntigravityUsageReader,
  normalizeAntigravityUsage,
  supportsAntigravityUsage,
} from "../src/antigravity-usage.js";

const weekly = {
  id: "gemini-weekly",
  name: "Weekly Limit Remaining",
  window: "weekly",
  remaining_fraction: 0.75,
  reset_time: "2030-01-01T00:00:00Z",
};
const fiveHour = {
  id: "gemini-5h",
  name: "Five Hour Limit Remaining",
  window: "5h",
  remaining_fraction: 0,
  reset_time: "2030-01-01T00:00:00Z",
};
const report = {
  status: "SUCCESS",
  num_turns: 0,
  response: "Presentation text can change independently of JSON data.",
  command: {
    name: "usage",
    data: {
      groups: [
        { name: "Gemini Models", buckets: [weekly, fiveHour] },
        {
          name: "Duplicate",
          buckets: [weekly, { ...fiveHour, id: "invalid", remaining_fraction: 1.1 }],
        },
      ],
    },
  },
};

it("gates the native subcommand to stable Antigravity releases with usage support", () => {
  expect(supportsAntigravityUsage("1.5.19")).toBe(false);
  expect(supportsAntigravityUsage("1.5.22")).toBe(true);
  expect(supportsAntigravityUsage("1.5.26")).toBe(true);
  expect(supportsAntigravityUsage("1.5.26-beta")).toBe(false);
  expect(supportsAntigravityUsage(undefined)).toBe(false);
});

it("normalizes distinct shared buckets and keeps an observed zero", () => {
  const snapshot = normalizeAntigravityUsage(report, "2026-12-08T12:00:00.000Z");
  expect(snapshot).toEqual({
    state: "observed",
    provider: "Google Antigravity",
    observedAt: "2026-12-08T12:00:00.000Z",
    limits: [
      {
        label: "Gemini Models · Weekly Limit Remaining",
        remainingPercent: 75,
        windowMinutes: 10080,
        resetsAt: "2030-01-01T00:00:00.000Z",
      },
      {
        label: "Gemini Models · Five Hour Limit Remaining",
        remainingPercent: 0,
        windowMinutes: 300,
        resetsAt: "2030-01-01T00:00:00.000Z",
      },
    ],
  });
  expect(() =>
    normalizeAntigravityUsage({ ...report, num_turns: 1 }, snapshot.observedAt ?? ""),
  ).toThrow();
  expect(() => normalizeAntigravityUsage({ response: "100% remaining" }, "")).toThrow();
});

it("uses the fixed quota subcommand and returns the same cached snapshot on immediate refresh", async () => {
  const fixture = [
    'if (process.argv.slice(1).join(" ") !== "usage --json") process.exit(4);',
    `console.log(${JSON.stringify(JSON.stringify(report))});`,
  ].join(" ");
  const reader = createAntigravityUsageReader(
    { command: process.execPath, args: ["-e", fixture, "--"] },
    process.env,
  );
  try {
    const [first, concurrent] = await Promise.all([reader.read(false), reader.read(true)]);
    expect(first.state).toBe("observed");
    expect(concurrent).toBe(first);
    expect(await reader.read(true)).toBe(first);
  } finally {
    await reader.close();
  }
});
