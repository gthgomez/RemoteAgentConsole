import { expect, it, vi } from "vitest";
import { createCodexAccountUsage } from "../src/codex-usage.js";

it("shares one quota read across sessions and merges sparse account updates", async () => {
  const rateLimits = {
    limitId: "codex",
    primary: { usedPercent: 20, windowDurationMins: 300 },
    secondary: { usedPercent: 35, windowDurationMins: 10080 },
  };
  const calls = vi.fn((method: string) =>
    method === "account/rateLimits/read" ? { rateLimits } : { summary: { lifetimeTokens: 456 } },
  );
  const first = {
    async request<T>(method: string): Promise<T> {
      return calls(method) as T;
    },
  };
  const second = {
    async request<T>(): Promise<T> {
      throw new Error("Read should be coalesced");
    },
  };
  const usage = createCodexAccountUsage();
  const [one, two] = await Promise.all([usage.read(first, true), usage.read(second, true)]);
  expect(calls.mock.calls).toEqual([["account/rateLimits/read"], ["account/usage/read"]]);
  expect(one).toEqual(two);
  expect(one).toMatchObject({
    state: "observed",
    lifetimeTokens: 456,
    limits: [{ remainingPercent: 80 }, { remainingPercent: 65, windowMinutes: 10080 }],
  });
  usage.update(first, {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 30, windowDurationMins: 300 },
      secondary: null,
    },
  });
  expect(await usage.read(second, true)).toMatchObject({
    limits: [{ remainingPercent: 70 }, { remainingPercent: 65 }],
  });
  usage.invalidate();
  expect(await usage.read(second, false)).toMatchObject({ state: "unavailable", limits: [] });
});

it("keeps newer rolling limits while reading independent account activity", async () => {
  let finishActivity: (value: unknown) => void = () => {};
  let beginActivity: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    beginActivity = resolve;
  });
  const activity = new Promise((resolve) => {
    finishActivity = resolve;
  });
  const rpc = {
    async request<T>(method: string): Promise<T> {
      if (method === "account/usage/read") {
        beginActivity();
        return (await activity) as T;
      }
      return {
        accountId: "fixture-account",
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 20, windowDurationMins: 300 },
        },
      } as T;
    },
  };
  const usage = createCodexAccountUsage();
  const refresh = usage.read(rpc, true);
  await waiting;
  usage.update(rpc, { rateLimits: { limitId: "codex", primary: { usedPercent: 60 } } });
  finishActivity({ summary: { lifetimeTokens: 456 } });
  expect(await refresh).toMatchObject({
    state: "observed",
    lifetimeTokens: 456,
    limits: [{ remainingPercent: 40, windowMinutes: 300 }],
  });
});
