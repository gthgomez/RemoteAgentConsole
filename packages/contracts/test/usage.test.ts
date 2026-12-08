import { describe, expect, it } from "vitest";
import { applyUsage, nativeTokens, usageUpdateSchema } from "../src/usage.js";

describe("usage observations", () => {
  const now = "2026-12-08T12:00:00.000Z";

  it("replaces runtime totals and retains token consumption across compaction", () => {
    const update = {
      total: { total: 600 },
      context: { used: 400, size: 1000, quality: "observed" as const },
    };
    const duplicate = applyUsage(applyUsage(undefined, update, now), update, now);
    const compacted = applyUsage(duplicate, { compacted: true }, now);
    expect(compacted).toMatchObject({ total: { total: 600 }, context: null, compactedAt: now });
    const next = applyUsage(
      compacted,
      { total: { total: 625 }, context: { used: 25, size: 100, quality: "observed" } },
      now,
    );
    expect(next.total?.total).toBe(625);
    expect(next.context).toMatchObject({ used: 25, size: 100 });
  });

  it("counts each ACP turn once and keeps missing breakdowns unknown", () => {
    const first = {
      latest: { id: "first", scope: "turn" as const, tokens: { total: 64, cacheRead: 12 } },
    };
    const duplicate = applyUsage(applyUsage(undefined, first, now), first, now);
    const second = applyUsage(
      duplicate,
      { latest: { id: "second", scope: "turn", tokens: { total: 14 } } },
      now,
    );
    expect(second.recordedTotal).toEqual({ total: 78 });
    expect(second.history).toHaveLength(2);
    expect(second.total).toBeUndefined();
  });

  it("keeps explicit zero and rejects invalid counters", () => {
    expect(nativeTokens({ inputTokens: 0, outputTokens: 3, cachedReadTokens: 0 })).toMatchObject({
      input: 0,
      output: 3,
      cacheRead: 0,
    });
    expect(nativeTokens({ totalTokens: -1 })).toBeUndefined();
    expect(
      nativeTokens({
        inputTokens: 8,
        totalTokens: 10,
        cachedWriteTokens: null,
        thoughtTokens: null,
      }),
    ).toMatchObject({ input: 8, total: 10 });
    expect(
      usageUpdateSchema.safeParse({ context: { used: 0, size: 0, quality: "observed" } }).success,
    ).toBe(false);
  });
});
