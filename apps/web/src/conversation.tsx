import { lazy, memo, Suspense } from "react";
import { ActivityGlyph, useActivityAnimation } from "./activity-motion";
import type { MotionProfile } from "./motion-profile";
import type { Activity, ToolActivity } from "./transcript";

const MessageMarkdown = lazy(() =>
  import("./message-markdown").catch(() => ({
    default: ({ text }: { text: string }) => <p className="plain-output">{text}</p>,
  })),
);

const toolLabels = {
  read: "Read",
  edit: "Edit",
  delete: "Delete",
  move: "Move",
  search: "Search",
  execute: "Execute",
  fetch: "Fetch",
  other: "Other",
};
const toolMarks: Record<MotionProfile["glyph"], string> = {
  ring: "◦",
  cursor: ">_",
  blocks: "▪",
  dot: "·",
};

function ToolMark({
  glyph,
  motion,
}: {
  glyph: MotionProfile["glyph"];
  motion: MotionProfile | undefined;
}) {
  const ref = useActivityAnimation<HTMLSpanElement>(Boolean(motion));
  return (
    <span ref={ref} className="tool-mark" aria-hidden="true">
      {motion ? <ActivityGlyph profile={motion} /> : toolMarks[glyph]}
    </span>
  );
}

function ToolRow({
  item,
  live,
  motion,
  glyph,
}: {
  item: ToolActivity;
  live: boolean;
  motion: MotionProfile | undefined;
  glyph: MotionProfile["glyph"];
}) {
  const status =
    item.status === "pending" || item.status === "running"
      ? live
        ? item.status === "pending"
          ? "queued"
          : "running"
        : "unconfirmed"
      : item.status;
  const details = item.details;
  const heading = (
    <>
      <ToolMark glyph={glyph} motion={motion} />
      <strong className="tool-name">{item.text}</strong>
      <span className="tool-status" data-status={status}>
        {status}
      </span>
    </>
  );
  if (!details || (details.kind === "other" && Object.keys(details).length === 1))
    return <div className="tool-row tool-heading">{heading}</div>;
  return (
    <details className="tool-row">
      <summary className="tool-heading">{heading}</summary>
      <dl className="tool-result">
        {details.kind && details.kind !== "other" && (
          <div>
            <dt>Operation</dt>
            <dd>{toolLabels[details.kind]}</dd>
          </div>
        )}
        {details.fileCount !== undefined && (
          <div>
            <dt>File locations</dt>
            <dd>{details.fileCount}</dd>
          </div>
        )}
        {details.changedFileCount !== undefined && (
          <div>
            <dt>File changes reported</dt>
            <dd>{details.changedFileCount}</dd>
          </div>
        )}
        {details.exitCode !== undefined && (
          <div>
            <dt>Exit code</dt>
            <dd>{details.exitCode}</dd>
          </div>
        )}
        {details.durationMs !== undefined && (
          <div>
            <dt>Duration</dt>
            <dd>
              {new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
                details.durationMs / 1_000,
              )}{" "}
              s
            </dd>
          </div>
        )}
      </dl>
    </details>
  );
}

export const ActivityItem = memo(function ActivityItem({
  item,
  runtimeName,
  streaming,
  liveTool = false,
  toolGlyph = "dot",
  toolMotion,
}: {
  item: Activity;
  runtimeName: string;
  streaming: boolean;
  liveTool?: boolean;
  toolGlyph?: MotionProfile["glyph"] | undefined;
  toolMotion?: MotionProfile | undefined;
}) {
  if (item.kind === "tool") {
    return <ToolRow item={item} live={liveTool} motion={toolMotion} glyph={toolGlyph} />;
  }
  if (item.kind === "notice") return <p className="timeline-note">{item.text}</p>;
  if (item.kind === "complete" || item.kind === "error" || item.kind === "interrupted") {
    return (
      <article
        className={item.kind === "error" ? "event-error" : "completion"}
        data-outcome={item.kind}
      >
        <p>{item.text}</p>
      </article>
    );
  }
  if (item.kind === "prompt") {
    return (
      <article className="prompt-bubble">
        <span className="activity-label">You</span>
        <p>{item.text}</p>
      </article>
    );
  }
  return (
    <article className="agent-message">
      <span className="activity-label">{runtimeName}</span>
      <div className="markdown">
        {item.text.length > 120_000 ? (
          <p className="plain-output">{item.text}</p>
        ) : (
          <Suspense fallback={<p className="plain-output">{item.text}</p>}>
            <MessageMarkdown text={item.text} streaming={streaming} />
          </Suspense>
        )}
      </div>
    </article>
  );
});
