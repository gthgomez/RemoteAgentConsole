import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  conversationDocument,
  engineeringAuditDocument,
  originalResponse,
  originalTurn,
  type ResponseItem,
  type ReviewConfiguration,
  type ReviewSection,
  redactSecrets,
  reviewReport,
  reviewSections,
} from "./conversation-data";
import type { Activity, AuditPermission } from "./transcript";
import "./conversation-export.css";

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Browsers may reject Clipboard API access even after a click.
  }
  const active = document.activeElement;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index).cloneRange(),
      )
    : [];
  const buffer = document.createElement("textarea");
  buffer.className = "clipboard-buffer";
  buffer.readOnly = true;
  buffer.value = text;
  const container = active?.closest("dialog[open]") ?? document.body;
  let receivedCopy = false;
  const setExactText = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    receivedCopy = true;
  };
  try {
    container.append(buffer);
    buffer.focus({ preventScroll: true });
    buffer.select();
    document.addEventListener("copy", setExactText, { capture: true, once: true });
    return document.execCommand("copy") && receivedCopy;
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", setExactText, true);
    buffer.remove();
    if (active instanceof HTMLElement && active.isConnected) active.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

function ShareDialog({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close(): void;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = panel.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog className="share-dialog" ref={panel} aria-labelledby={titleId} onClose={close}>
      <header>
        <h2 id={titleId}>{title}</h2>
        <button className="text-button" type="button" onClick={() => panel.current?.close()}>
          Close
        </button>
      </header>
      {children}
    </dialog>
  );
}

type CopySource = string | (() => string | Promise<string>);
type CopyPanel =
  | { kind: "warning"; exact: string; masked: string }
  | { kind: "manual"; text: string };

export function CopyText({
  text,
  label,
  checkSensitive = true,
  compact = false,
}: {
  text: CopySource;
  label: string;
  checkSensitive?: boolean;
  compact?: boolean;
}) {
  const [panel, setPanel] = useState<CopyPanel>();
  const [feedback, setFeedback] = useState("");
  const running = useRef(false);
  const manualText = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (feedback !== "Copied") return;
    const timeout = window.setTimeout(() => setFeedback(""), 1800);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  async function copy(value: string, dialog?: HTMLDialogElement | null) {
    if (await writeClipboard(value)) {
      dialog?.close();
      setPanel(undefined);
      setFeedback("Copied");
    } else {
      setPanel({ kind: "manual", text: value });
      setFeedback("Clipboard unavailable");
    }
  }

  async function run(copyText: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setFeedback("");
    try {
      await copyText();
    } catch {
      setFeedback("Could not prepare text");
    } finally {
      running.current = false;
    }
  }

  function startCopy() {
    void run(async () => {
      const result = typeof text === "function" ? text() : text;
      const exact = typeof result === "string" ? result : await result;
      const masked = checkSensitive ? redactSecrets(exact) : exact;
      if (masked !== exact) {
        setPanel({ kind: "warning", exact, masked });
      } else {
        await copy(exact);
      }
    });
  }

  return (
    <div className="copy-action">
      <button
        className="text-button copy-button"
        type="button"
        onClick={startCopy}
        aria-label={label}
      >
        {compact ? (
          <>
            <span className="response-icon" aria-hidden="true">
              ⧉
            </span>
            <span className="copy-label" aria-hidden="true">
              <span data-copy-visible={feedback !== "Copied"}>{label}</span>
              <span data-copy-visible={feedback === "Copied"}>Copied</span>
            </span>
          </>
        ) : (
          label
        )}
      </button>
      <span className={compact ? "sr-only" : "copy-feedback"} role="status">
        {feedback}
      </span>
      {panel && (
        <ShareDialog
          title={panel.kind === "warning" ? "Sensitive content detected" : "Copy manually"}
          close={() => setPanel(undefined)}
        >
          {panel.kind === "warning" ? (
            <>
              <p>
                Fieldwork detected a possible credential or terminal control sequence. Review any
                text before sharing it.
              </p>
              <div className="share-actions">
                <button
                  className="secondary"
                  type="button"
                  onClick={(event) => {
                    const dialog = event.currentTarget.closest("dialog");
                    void run(() => copy(panel.masked, dialog));
                  }}
                >
                  Copy redacted
                </button>
                <button
                  className="text-button"
                  type="button"
                  onClick={(event) => {
                    const dialog = event.currentTarget.closest("dialog");
                    void run(() => copy(panel.exact, dialog));
                  }}
                >
                  Copy original
                </button>
              </div>
            </>
          ) : (
            <>
              <p>
                Your browser blocked clipboard access. Select the text and use your device’s Copy
                action.
              </p>
              <textarea
                ref={manualText}
                className="share-preview"
                aria-label="Text to copy"
                value={panel.text}
                readOnly
              />
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  manualText.current?.focus();
                  manualText.current?.select();
                }}
              >
                Select text
              </button>
              <button
                className="text-button"
                type="button"
                onClick={() => downloadText(panel.text, "fieldwork-copy", "txt")}
              >
                Download text
              </button>
            </>
          )}
        </ShareDialog>
      )}
    </div>
  );
}

function ReviewDialog({
  activity,
  item,
  configuration,
  close,
}: {
  activity: readonly Activity[];
  item: ResponseItem;
  configuration: ReviewConfiguration;
  close(): void;
}) {
  const [included, setIncluded] = useState<ReadonlySet<ReviewSection>>(
    () => new Set(reviewSections.map(({ key }) => key)),
  );
  const [includeLocal, setIncludeLocal] = useState(false);
  // The read-only preview uses the browser's textarea newline convention.
  const report = reviewReport(activity, item, configuration, included, includeLocal).replace(
    /\r\n?/g,
    "\n",
  );
  return (
    <ShareDialog title="Prepare an AI review" close={close}>
      <p className="field-help">
        The report leaves out raw tool logs and masks recognizable credentials. Redaction can miss
        sensitive details. Review the preview before sharing.
      </p>
      <fieldset className="review-options">
        <legend>Include in report</legend>
        {reviewSections.map(({ key, label }) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={included.has(key)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setIncluded((value) => {
                  const next = new Set(value);
                  if (checked) next.add(key);
                  else next.delete(key);
                  return next;
                });
              }}
            />
            {label}
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={includeLocal}
            onChange={(event) => setIncludeLocal(event.currentTarget.checked)}
          />
          Local paths and identifiers
        </label>
      </fieldset>
      <label className="review-preview-label">
        Report preview
        <textarea className="share-preview" value={report} readOnly />
      </label>
      <div className="share-actions">
        <CopyText label="Copy review report" text={report} checkSensitive={false} />
        <button
          className="text-button"
          type="button"
          onClick={() => downloadText(report, "fieldwork-ai-review", "md")}
        >
          Download Markdown
        </button>
      </div>
    </ShareDialog>
  );
}

export function ResponseActions({
  activity,
  item,
  configuration,
  status = "complete",
}: {
  activity: readonly Activity[];
  item: ResponseItem;
  configuration: ReviewConfiguration;
  status?: "complete" | "partial" | "recorded";
}) {
  const [review, setReview] = useState<{
    activity: readonly Activity[];
    configuration: ReviewConfiguration;
  }>();
  const response = () => originalResponse(activity, item);
  return (
    <div className="response-actions">
      <CopyText
        label={status === "complete" ? "Copy response" : `Copy ${status} response`}
        text={response}
        compact
      />
      <button
        className="text-button"
        type="button"
        onClick={() => setReview({ activity, configuration })}
      >
        <span className="response-icon" aria-hidden="true">
          ◇
        </span>
        AI review
      </button>
      <details
        className="response-more"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !event.currentTarget.open || event.defaultPrevented) return;
          if (event.target instanceof Element && event.target.closest("dialog")) return;
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }}
      >
        <summary aria-label="More copy options" title="More copy options">
          <span aria-hidden="true">⋯</span>
        </summary>
        <div>
          <CopyText
            label="Copy plain text"
            text={async () => (await import("./plain-text")).markdownToPlainText(response())}
          />
          <CopyText label="Copy prompt and response" text={() => originalTurn(activity, item)} />
        </div>
      </details>
      {review && (
        <ReviewDialog
          activity={review.activity}
          item={item}
          configuration={review.configuration}
          close={() => setReview(undefined)}
        />
      )}
    </div>
  );
}

type ExportFormat = "md" | "txt" | "json";
const contentTypes: Record<ExportFormat, string> = {
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
};

function downloadText(text: string, name: string, format: ExportFormat) {
  const url = URL.createObjectURL(
    new Blob([text], { type: `${contentTypes[format]};charset=utf-8` }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name}.${format}`;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

export function ConversationExport({
  activity,
  approvals,
  configuration,
}: {
  activity: readonly Activity[];
  approvals: readonly AuditPermission[];
  configuration: ReviewConfiguration;
}) {
  const [audit, setAudit] = useState(false);
  const [includeAuditIdentifiers, setIncludeAuditIdentifiers] = useState(false);
  const auditDocument = audit
    ? engineeringAuditDocument(activity, approvals, configuration, includeAuditIdentifiers)
    : undefined;
  const [format, setFormat] = useState<ExportFormat>("md");
  const [feedback, setFeedback] = useState("");
  const [warning, setWarning] = useState<{ exact: string; masked: string; format: ExportFormat }>();
  const running = useRef(false);

  async function exportConversation(event: FormEvent) {
    event.preventDefault();
    if (!activity.length || running.current) return;
    running.current = true;
    setFeedback("");
    try {
      const snapshot = {
        schemaVersion: 1,
        harness: configuration.harness,
        environment: configuration.environment,
        activity,
      };
      const exact =
        format === "json"
          ? JSON.stringify(snapshot, null, 2)
          : await conversationDocument(
              activity,
              configuration,
              format === "txt" ? (await import("./plain-text")).markdownToPlainText : undefined,
            );
      const masked =
        format === "json"
          ? JSON.stringify(
              snapshot,
              (_, value) => (typeof value === "string" ? redactSecrets(value) : value),
              2,
            )
          : redactSecrets(exact);
      if (masked !== exact) {
        setWarning({ exact, masked, format });
      } else {
        downloadText(exact, "fieldwork-conversation", format);
        setFeedback("Download requested");
      }
    } catch {
      setFeedback("Could not prepare export");
    } finally {
      running.current = false;
    }
  }

  return (
    <div className="conversation-export">
      {activity.length ? (
        <>
          <CopyText
            label="Copy conversation"
            text={() => conversationDocument(activity, configuration)}
          />
          <form onSubmit={(event) => void exportConversation(event)}>
            <label>
              Export format
              <select
                value={format}
                onChange={(event) => setFormat(event.currentTarget.value as ExportFormat)}
              >
                <option value="md">Markdown</option>
                <option value="txt">Plain text</option>
                <option value="json">Structured JSON</option>
              </select>
            </label>
            <button type="submit" className="secondary">
              Download
            </button>
          </form>
          <p className="field-help">
            Includes the conversation and activity loaded in this browser.
          </p>
          <button type="button" className="secondary" onClick={() => setAudit(true)}>
            Preview engineering audit
          </button>
          <span role="status">{feedback}</span>
        </>
      ) : (
        <p className="field-help">Conversation exports will appear after activity is available.</p>
      )}
      {auditDocument && (
        <ShareDialog title="Engineering audit" close={() => setAudit(false)}>
          <p>
            Review this redacted preview before sharing. It contains retained tool outcomes and
            permission events.
          </p>
          <label>
            <input
              type="checkbox"
              checked={includeAuditIdentifiers}
              onChange={(event) => setIncludeAuditIdentifiers(event.currentTarget.checked)}
            />
            Include local identifiers
          </label>
          <label className="review-preview-label">
            Audit preview
            <textarea className="share-preview" value={auditDocument} readOnly />
          </label>
          <div className="share-actions">
            <CopyText label="Copy audit" text={auditDocument} checkSensitive={false} />
            <button
              type="button"
              className="secondary"
              onClick={() => downloadText(auditDocument, "fieldwork-engineering-audit", "json")}
            >
              Download audit
            </button>
          </div>
        </ShareDialog>
      )}
      {warning && (
        <ShareDialog title="Sensitive content detected" close={() => setWarning(undefined)}>
          <p>
            Fieldwork detected a possible credential or terminal control sequence. Review files
            before sharing.
          </p>
          <div className="share-actions">
            {(["masked", "exact"] as const).map((mode) => (
              <button
                className={mode === "masked" ? "secondary" : "text-button"}
                key={mode}
                type="button"
                onClick={(event) => {
                  downloadText(warning[mode], "fieldwork-conversation", warning.format);
                  event.currentTarget.closest("dialog")?.close();
                  setFeedback("Download requested");
                }}
              >
                {mode === "masked" ? "Download redacted" : "Download original"}
              </button>
            ))}
          </div>
        </ShareDialog>
      )}
    </div>
  );
}
