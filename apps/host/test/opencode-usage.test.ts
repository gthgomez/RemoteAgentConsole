import { expect, it } from "vitest";
import { normalizeOpenCodeActivity, supportsOpenCodeStats } from "../src/opencode-usage.js";

it("projects only dated local OpenCode statistics and keeps missing breakdowns absent", () => {
  const timestamp = "2026-12-08T12:00:00.000Z";
  expect(
    normalizeOpenCodeActivity(
      {
        range: { from: Date.parse("2026-12-02T00:00:00.000Z"), to: Date.parse(timestamp) },
        sessions: 0,
        tokens: { input: 0, output: 0, cache: { read: 0 } },
        cost: 0,
        tools: { unrelated: "native metadata" },
      },
      timestamp,
    ),
  ).toEqual({
    observedAt: timestamp,
    from: "2026-12-02T00:00:00.000Z",
    to: timestamp,
    state: "observed",
    sessions: 0,
    tokens: { input: 0, output: 0, cacheRead: 0 },
    cost: { amount: 0, currency: "USD" },
  });
  expect(() => normalizeOpenCodeActivity({}, timestamp)).toThrow();
  expect(supportsOpenCodeStats("2.4.6")).toBe(true);
  expect(supportsOpenCodeStats("2.4.5")).toBe(false);
  expect(supportsOpenCodeStats("2.4.6-beta")).toBe(false);
});
