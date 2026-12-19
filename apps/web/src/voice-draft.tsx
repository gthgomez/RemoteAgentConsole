import { useEffect, useRef, useState } from "react";

interface Recognition {
  processLocally: boolean;
  lang: string;
  onresult: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onerror: (event: { error: string }) => void;
  onend: () => void;
  start(): void;
  abort(): void;
}
type Speech = new () => Recognition;

export function VoiceDraft({
  disabled,
  insert,
}: {
  disabled: boolean;
  insert: (text: string) => void;
}) {
  const api = window as unknown as { SpeechRecognition?: Speech; webkitSpeechRecognition?: Speech };
  const Recognition = api.SpeechRecognition ?? api.webkitSpeechRecognition;
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [listening, setListening] = useState(false);
  const active = useRef<Recognition | null>(null);
  useEffect(() => {
    if (!disabled) return;
    const current = active.current;
    active.current = null;
    current?.abort();
    setListening(false);
  }, [disabled]);
  useEffect(() => {
    function stop() {
      const current = active.current;
      active.current = null;
      current?.abort();
    }
    function hide() {
      if (document.hidden) {
        stop();
        setListening(false);
      }
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, []);
  if (!Recognition || !("processLocally" in Recognition.prototype)) return null;
  function dictate() {
    if (!Recognition || active.current || disabled) return;
    setError("");
    const unavailable = "On-device dictation unavailable. Type the task instead.";
    try {
      const input = new Recognition();
      input.lang = navigator.language;
      input.processLocally = true;
      if (!input.processLocally) throw new Error();
      active.current = input;
      input.onresult = (event) => {
        if (active.current !== input) return;
        const text = event.results[0]?.[0]?.transcript?.trim();
        if (text) setPreview(text);
      };
      input.onerror = (event) => {
        if (active.current !== input) return;
        active.current = null;
        setListening(false);
        setError(
          event.error === "not-allowed"
            ? "Microphone permission denied. Type the task instead."
            : unavailable,
        );
      };
      input.onend = () => {
        if (active.current !== input) return;
        active.current = null;
        setListening(false);
      };
      setListening(true);
      input.start();
    } catch {
      active.current = null;
      setListening(false);
      setError(unavailable);
    }
  }
  return (
    <div className="mission-panel">
      {!listening && !preview && (
        <button className="quiet-action" type="button" disabled={disabled} onClick={dictate}>
          Dictate on device
        </button>
      )}
      {listening && (
        <button
          type="button"
          onClick={() => {
            const input = active.current;
            active.current = null;
            input?.abort();
            setListening(false);
            setPreview("");
          }}
        >
          Cancel dictation
        </button>
      )}
      {error && <p role="status">{error}</p>}
      {preview && !listening && (
        <>
          <label>
            Dictation preview
            <textarea value={preview} onChange={(e) => setPreview(e.target.value)} />
          </label>
          <button
            type="button"
            disabled={disabled || !preview.trim()}
            onClick={() => {
              insert(preview.trim());
              setPreview("");
            }}
          >
            Insert in task
          </button>
          <button type="button" onClick={() => setPreview("")}>
            Discard dictation
          </button>
        </>
      )}
    </div>
  );
}
