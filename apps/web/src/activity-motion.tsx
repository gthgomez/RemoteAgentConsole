import { useEffect, useRef, useState } from "react";
import { LiquidCloud, NeuralAurora } from "./harness-mark";
import type { MotionProfile } from "./motion-profile";

export type ActivityPhase = "waiting" | "streaming" | "tools" | "approval" | "input" | "stopping";

const labels: Record<Exclude<ActivityPhase, "tools">, string> = {
  waiting: "Waiting for output",
  streaming: "Streaming response",
  approval: "Waiting for approval",
  input: "Waiting for input",
  stopping: "Stopping turn",
};

export function useActivityAnimation<T extends HTMLElement>(animate: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element || !animate) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let inView = typeof IntersectionObserver === "undefined";
    const sync = () => {
      element.dataset.animate = String(inView && !document.hidden && !reduced.matches);
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(([entry]) => {
            inView = entry?.isIntersecting ?? false;
            sync();
          });
    observer?.observe(element);
    sync();
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", sync);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", sync);
      delete element.dataset.animate;
    };
  }, [animate]);
  return ref;
}

export function ActivityGlyph({ profile }: { profile: MotionProfile }) {
  return (
    <span
      className="activity-glyph"
      data-glyph={profile.glyph}
      data-spinner={profile.spinner}
      aria-hidden="true"
    >
      {profile.glyph === "cursor" && (
        <>
          &gt;<span className="glyph-caret">_</span>
        </>
      )}
      {profile.glyph === "blocks" && (
        <>
          <span className="glyph-block" />
          <span className="glyph-block" />
          <span className="glyph-block" />
          <span className="glyph-block" />
        </>
      )}
      {profile.glyph === "cloud" && <LiquidCloud />}
      {profile.glyph === "sparkle" && <NeuralAurora />}
    </span>
  );
}

export function Elapsed({ since }: { since: string }) {
  const started = Date.parse(since);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => clearInterval(timer);
    const sync = () => {
      stop();
      if (document.hidden) return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), 1_000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  if (!Number.isFinite(started)) return null;
  const seconds = Math.max(0, Math.floor((now - started) / 1_000));
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <time className="work-elapsed" dateTime={`PT${seconds}S`}>
      {time}
      <span className="sr-only"> elapsed</span>
    </time>
  );
}

export function ActivityIndicator({
  phase,
  profile,
  animate,
  toolCount,
  startedAt,
}: {
  phase: ActivityPhase;
  profile: MotionProfile;
  animate: boolean;
  toolCount: number;
  startedAt?: string | undefined;
}) {
  const blocked = phase === "approval" || phase === "input" || phase === "stopping";
  const shimmer = profile.shimmer && phase === "waiting";
  const ref = useActivityAnimation<HTMLDivElement>(animate && !blocked);
  const label =
    phase === "tools"
      ? toolCount === 1
        ? "Running a tool"
        : `Running ${toolCount} tools`
      : labels[phase];
  return (
    <div ref={ref} className="work-indicator" data-phase={phase} data-shimmer={shimmer}>
      {blocked ? (
        <span className="work-symbol" aria-hidden="true">
          {phase === "stopping" ? "□" : "Ⅱ"}
        </span>
      ) : (
        <ActivityGlyph profile={profile} />
      )}
      <span className="work-label">
        {label}
        {shimmer && (
          <span className="work-shine-window" aria-hidden="true">
            <span className="work-shine" data-label={label} />
          </span>
        )}
      </span>
      {startedAt && <Elapsed key={startedAt} since={startedAt} />}
    </div>
  );
}
