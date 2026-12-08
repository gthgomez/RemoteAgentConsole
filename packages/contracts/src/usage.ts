import { z } from "zod";

export const usagePresentationHeader = "x-fieldwork-usage";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const usageTokensSchema = z.object({
  input: count.optional(),
  output: count.optional(),
  reasoning: count.optional(),
  cacheRead: count.optional(),
  cacheWrite: count.optional(),
  total: count.optional(),
});

const context = z.object({
  used: count,
  size: count.positive().optional(),
  quality: z.enum(["observed", "estimated"]),
});
const cost = z.object({
  amount: z.number().finite().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const turn = z.object({
  id: z.string().min(1).max(256),
  tokens: usageTokensSchema,
  scope: z.enum(["turn", "model-call"]),
});

export function usageObject(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

export function nativeTokens(input: unknown) {
  const value = usageObject(input);
  function counter(input: unknown) {
    const result = count.safeParse(input);
    return result.success ? result.data : undefined;
  }
  const tokens = {
    input: counter(value.inputTokens),
    output: counter(value.outputTokens),
    reasoning: counter(value.reasoningOutputTokens ?? value.thoughtTokens),
    cacheRead: counter(value.cachedInputTokens ?? value.cachedReadTokens),
    cacheWrite: counter(value.cacheWriteInputTokens ?? value.cachedWriteTokens),
    total: counter(value.totalTokens),
  };
  return Object.values(tokens).some((item) => item !== undefined) ? tokens : undefined;
}

export const usageUpdateSchema = z.object({
  context: context.nullable().optional(),
  total: usageTokensSchema.optional(),
  recordedTotal: usageTokensSchema.optional(),
  latest: turn.optional(),
  cost: cost.optional(),
  provider: z.string().min(1).max(100).optional(),
  compacted: z.literal(true).optional(),
});
export type UsageUpdate = z.infer<typeof usageUpdateSchema>;

export const sessionUsageSchema = usageUpdateSchema.omit({ compacted: true }).extend({
  observedAt: z.string(),
  contextAt: z.string().optional(),
  compactedAt: z.string().optional(),
  history: z.array(turn).max(12),
});
export type SessionUsage = z.infer<typeof sessionUsageSchema>;

export function applyUsage(
  previous: SessionUsage | undefined,
  update: UsageUpdate,
  timestamp: string,
): SessionUsage {
  const { compacted, ...fields } = update;
  const history = previous?.history ?? [];
  const tokens =
    update.latest?.scope === "turn" && !history.some((item) => item.id === update.latest?.id)
      ? update.latest.tokens
      : undefined;
  const recorded = previous?.recordedTotal;
  const recordedTotal = tokens
    ? Object.fromEntries(
        Object.entries(tokens).flatMap(([key, value]) => {
          if (value === undefined) return [];
          const old = recorded?.[key as keyof typeof tokens];
          const sum = (old ?? 0) + value;
          return (!recorded || old !== undefined) && Number.isSafeInteger(sum) ? [[key, sum]] : [];
        }),
      )
    : recorded;
  return {
    ...previous,
    ...(recordedTotal && { recordedTotal }),
    ...fields,
    ...(update.context !== undefined && { contextAt: timestamp }),
    ...(compacted && { compactedAt: timestamp, context: update.context ?? null }),
    observedAt: timestamp,
    history: update.latest
      ? [...history.filter((item) => item.id !== update.latest?.id), update.latest].slice(-12)
      : history,
  };
}

export function usageCommand(text: string) {
  switch (text.trim()) {
    case "/usage":
      return "usage";
    case "/context":
      return "context";
    case "/limits":
      return "limits";
    case "/usage all":
      return "all";
    case "/usage refresh":
      return "refresh";
    case "/usage session":
      return "session";
    default:
      return undefined;
  }
}

export const allowanceSchema = z.object({
  label: z.string().max(160),
  remainingPercent: z.number().min(0).max(100).optional(),
  windowMinutes: count.positive().optional(),
  resetsAt: z.string().optional(),
});
export const accountUsageSchema = z.object({
  state: z.enum(["observed", "stale", "unavailable", "unsupported"]),
  provider: z.string().optional(),
  observedAt: z.string().optional(),
  limits: z.array(allowanceSchema).max(40),
  credits: z.string().max(32).optional(),
  lifetimeTokens: count.optional(),
});
export const localUsageActivitySchema = z.object({
  state: z.enum(["observed", "stale", "unavailable"]),
  observedAt: z.iso.datetime().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  sessions: count.optional(),
  tokens: usageTokensSchema.optional(),
  cost: cost.optional(),
});
export type LocalUsageActivity = z.infer<typeof localUsageActivitySchema>;

export const usageOverviewSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    account: accountUsageSchema,
    localActivity: localUsageActivitySchema.optional(),
  }),
);
export type AccountUsage = z.infer<typeof accountUsageSchema>;
export type UsageOverview = z.infer<typeof usageOverviewSchema>;
