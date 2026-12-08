import type { RuntimeSummary } from "@remote-agent-console/client-sdk";
import type { OpenCodeSpinner } from "@remote-agent-console/contracts";

export type MotionMode = "runtime" | "unified" | "reduced";

export type ActivityMotionSettings = {
  mode: MotionMode;
  elapsed: boolean;
  animatedTools: boolean;
};

export const defaultActivityMotion: ActivityMotionSettings = {
  mode: "runtime",
  elapsed: true,
  animatedTools: true,
};

type Glyph = "cloud" | "sparkle" | "cursor" | "blocks" | "dot";
export type MotionProfile = {
  glyph: Glyph;
  shimmer: boolean;
  spinner?: OpenCodeSpinner;
};

const unified: MotionProfile = { glyph: "dot", shimmer: false };
const profiles: Record<string, MotionProfile> = {
  codex: { glyph: "cloud", shimmer: false },
  "command-code": { glyph: "cursor", shimmer: true },
  opencode: { glyph: "blocks", shimmer: false, spinner: "block-soft-slide" },
  antigravity: { glyph: "sparkle", shimmer: false },
};

export function activityMotion(
  settings: ActivityMotionSettings,
  runtime?: RuntimeSummary,
  runtimeId = runtime?.id,
) {
  const native = settings.mode === "runtime" && runtime?.installed ? runtime.appearance : undefined;
  const id = runtimeId ?? "";
  const profile =
    settings.mode !== "unified" && Object.hasOwn(profiles, id)
      ? (profiles[id] ?? unified)
      : unified;
  const animate = settings.mode !== "reduced" && !native?.reducedMotion;
  return {
    profile:
      native?.workSpinner && profile.glyph === "blocks"
        ? { ...profile, spinner: native.workSpinner }
        : profile,
    animate,
    elapsed: settings.elapsed,
    animatedTools: animate && settings.animatedTools,
  };
}
