import type { ArtifactSummary } from "@remote-agent-console/client-sdk";
import { useEffect, useState } from "react";
import { client } from "./workspace";

export function ArtifactPreview({
  artifact,
  sessionId,
}: {
  artifact: ArtifactSummary;
  sessionId: string;
}) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<{ image?: string; text?: string; error?: boolean }>();
  const image = ["image/png", "image/jpeg"].includes(artifact.mimeType);
  const allowed =
    artifact.sessionId === sessionId &&
    artifact.sizeBytes <= (image ? 4194304 : 524288) &&
    (image ||
      ["text/plain", "text/markdown", "application/json", "text/csv"].includes(artifact.mimeType));
  useEffect(() => {
    if (!allowed || !open) return;
    let live = true;
    let url: string | undefined;
    const read = async () => {
      const blob = await client.downloadAuthenticatedFile(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifact.id)}/download`,
      );
      if (blob.size !== artifact.sizeBytes) throw new Error();
      const bytes = await blob.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      if (
        Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("") !==
        artifact.sha256
      )
        throw new Error();
      if (!live) return;
      if (image) {
        url = URL.createObjectURL(new Blob([bytes], { type: artifact.mimeType }));
        setContent({ image: url });
      } else setContent({ text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
    };
    void read().catch(() => {
      if (live) setContent({ error: true });
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [
    open,
    allowed,
    image,
    sessionId,
    artifact.id,
    artifact.sizeBytes,
    artifact.sha256,
    artifact.mimeType,
  ]);
  if (!allowed) return null;
  return (
    <div>
      <button
        type="button"
        className="quiet-action"
        aria-expanded={open}
        onClick={() => {
          setContent(undefined);
          setOpen(!open);
        }}
      >
        {open ? "Close preview" : "Preview file"}
      </button>
      {open &&
        (!content ? (
          <p>Checking file…</p>
        ) : content.error ? (
          <p role="alert">File missing, unreadable or changed. Refresh artifacts.</p>
        ) : content.image ? (
          <img
            src={content.image}
            style={{ maxWidth: "100%" }}
            alt={artifact.displayName}
            onError={() => setContent({ error: true })}
          />
        ) : (
          <pre
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: "40vh",
              overflow: "auto",
            }}
          >
            {content.text}
          </pre>
        ))}
    </div>
  );
}
