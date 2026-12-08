import { lazy, memo, type ReactNode, Suspense, useState } from "react";
import { ActivityGlyph, Elapsed, useActivityAnimation } from "./activity-motion";
import type { ActivityDetail } from "./appearance";
import { CopyText } from "./conversation-export";
import type { MotionProfile } from "./motion-profile";
import { type Activity, durationBetween, type ToolActivity } from "./transcript";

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
  cloud: "◦",
  sparkle: "✦",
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

const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const secondsFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function clockTime(timestamp: string | undefined) {
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
  return <time dateTime={timestamp}>{timeFormatter.format(Date.parse(timestamp))}</time>;
}

function durationText(duration: number) {
  return `${secondsFormatter.format(duration / 1000)}s`;
}

function ToolRow({
  item,
  live,
  motion,
  glyph,
  durations,
  activeClock,
  detail,
}: {
  item: ToolActivity;
  durations: boolean;
  activeClock: boolean;
  detail: ActivityDetail;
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
  const pathTitle = /^(Read|Edit|Delete|Move): [^\r\n]*[\\/]([^\\/\r\n]+)$/i.exec(item.text);
  const title = pathTitle ? `${pathTitle[1]} ${pathTitle[2]}` : item.text;
  const [expanded, setExpanded] = useState<boolean>();
  const duration = durations
    ? (details?.durationMs ?? durationBetween(item.startedAt, item.finishedAt))
    : undefined;
  const heading = (
    <>
      <ToolMark glyph={glyph} motion={motion} />
      <strong className="tool-name" title={title}>
        {title}
      </strong>
      {duration !== undefined && (
        <time className="tool-duration" dateTime={`PT${duration / 1000}S`}>
          {durationText(duration)}
        </time>
      )}
      {durations && activeClock && item.startedAt && status === "running" && (
        <Elapsed since={item.startedAt} />
      )}
      <span className="tool-status" data-status={status}>
        {status}
      </span>
    </>
  );
  if (
    (!details || (details.kind === "other" && Object.keys(details).length === 1)) &&
    !item.startedAt &&
    !item.finishedAt
  )
    return <div className="tool-row tool-heading">{heading}</div>;
  return (
    <details
      className="tool-row"
      open={expanded ?? detail === "detailed"}
      onToggle={(event) => {
        const open = event.currentTarget.open;
        if (open !== (expanded ?? detail === "detailed")) setExpanded(open);
      }}
    >
      <summary className="tool-heading">{heading}</summary>
      <div className="tool-operation">
        {(pathTitle || details?.kind === "execute" || item.text.length > 34) && (
          <>
            <span className="sr-only">Recorded operation</span>
            <code>{item.text}</code>
          </>
        )}
        {status === "failed" && (
          <p>
            {details?.exitCode !== undefined ? (
              <>
                <span>Exit code</span> <strong>{details.exitCode}</strong>
              </>
            ) : (
              "The runtime reported that this operation failed."
            )}
          </p>
        )}
      </div>
      <dl className="tool-result">
        {details?.kind && details.kind !== "other" && (
          <div>
            <dt>Operation</dt>
            <dd>{toolLabels[details.kind]}</dd>
          </div>
        )}
        {details?.fileCount !== undefined && (
          <div>
            <dt>File locations</dt>
            <dd>{details.fileCount}</dd>
          </div>
        )}
        {details?.changedFileCount !== undefined && (
          <div>
            <dt>File changes reported</dt>
            <dd>{details.changedFileCount}</dd>
          </div>
        )}
        {status !== "failed" && details?.exitCode !== undefined && (
          <div>
            <dt>Exit code</dt>
            <dd>{details.exitCode}</dd>
          </div>
        )}
        {item.startedAt && (
          <div>
            <dt>Started</dt>
            <dd>{clockTime(item.startedAt)}</dd>
          </div>
        )}
        {item.finishedAt && (
          <div>
            <dt>Finished</dt>
            <dd>{clockTime(item.finishedAt)}</dd>
          </div>
        )}
      </dl>
      <div className="tool-copy">
        <CopyText
          label="Copy tool event"
          text={[
            item.text,
            `Status: ${status}`,
            ...(details?.exitCode !== undefined ? [`Exit code: ${details.exitCode}`] : []),
            ...(item.startedAt ? [`Started: ${item.startedAt}`] : []),
            ...(item.finishedAt ? [`Finished: ${item.finishedAt}`] : []),
          ].join("\n")}
        />
      </div>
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
  timestamps = true,
  toolDurations = true,
  activeToolClock = false,
  elapsed = true,
  detail = "balanced",
  actions,
}: {
  item: Activity;
  timestamps?: boolean;
  toolDurations?: boolean;
  activeToolClock?: boolean;
  elapsed?: boolean;
  detail?: ActivityDetail;
  actions?: ReactNode;
  runtimeName: string;
  streaming: boolean;
  liveTool?: boolean;
  toolGlyph?: MotionProfile["glyph"] | undefined;
  toolMotion?: MotionProfile | undefined;
}) {
  if (item.kind === "tool") {
    return (
      <ToolRow
        item={item}
        live={liveTool}
        motion={toolMotion}
        glyph={toolGlyph}
        durations={toolDurations}
        activeClock={activeToolClock}
        detail={detail}
      />
    );
  }
  if (item.kind === "notice") return <p className="timeline-note">{item.text}</p>;
  if (item.kind === "complete" || item.kind === "error" || item.kind === "interrupted") {
    return (
      <article
        className={item.kind === "error" ? "event-error" : "completion"}
        data-outcome={item.kind}
      >
        <p>{item.text}</p>
        {elapsed && item.durationMs !== undefined && (
          <time dateTime={`PT${item.durationMs / 1000}S`}>{durationText(item.durationMs)}</time>
        )}
        {actions}
      </article>
    );
  }
  if (item.kind === "prompt") {
    return (
      <article className="prompt-bubble">
        <header className="message-meta">
          <span className="activity-label">You</span>
          {timestamps && clockTime(item.timestamp)}
        </header>
        <p>{item.text}</p>
      </article>
    );
  }
  return (
    <article className="agent-message">
      <header className="message-meta">
        <span className="message-agent-mark" aria-hidden="true">
          ◦
        </span>
        <span className="activity-label">{runtimeName}</span>
        {timestamps && clockTime(item.timestamp)}
      </header>
      <div className="markdown">
        {item.text.length > 120_000 ? (
          <p className="plain-output">{item.text}</p>
        ) : (
          <Suspense fallback={<p className="plain-output">{item.text}</p>}>
            <MessageMarkdown text={item.text} streaming={streaming} />
          </Suspense>
        )}
      </div>
      {actions}
    </article>
  );
});
