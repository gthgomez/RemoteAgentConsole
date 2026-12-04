import { lazy, memo, Suspense } from "react";

const MessageMarkdown = lazy(() =>
  import("./message-markdown").catch(() => ({
    default: ({ text }: { text: string }) => <p className="plain-output">{text}</p>,
  })),
);

export type Activity = {
  id: string;
  kind: "message" | "prompt" | "tool" | "complete" | "error";
  text: string;
  status?: string;
};

export const ActivityItem = memo(function ActivityItem({
  item,
  runtimeName,
  streaming,
}: {
  item: Activity;
  runtimeName: string;
  streaming: boolean;
}) {
  if (item.kind === "tool") {
    return (
      <details className="tool-card">
        <summary>
          <span className="tool-icon" aria-hidden="true">
            ⌘
          </span>
          <strong>{item.text}</strong>
          <span className="tool-status" data-status={item.status}>
            {item.status}
          </span>
        </summary>
        <p>
          {runtimeName} · Tool activity · {item.status}
        </p>
      </details>
    );
  }
  if (item.kind === "complete" || item.kind === "error") {
    return (
      <article className={item.kind === "complete" ? "completion" : "event-error"}>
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
