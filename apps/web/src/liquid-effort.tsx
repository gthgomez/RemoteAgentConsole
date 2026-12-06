import {
  type CSSProperties,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

type Level = { value: string; label: string; description?: string | undefined };
const progression = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const effortRank = new Map(progression.map((value, index) => [value, index]));
effortRank.set("off", 0);

// Protocol values establish the order. Special variants such as "fast" or
// "thinking" are deliberately left as choices instead of inventing a scale.
function orderedLevels(choices: readonly Level[]) {
  const ranked = choices.map((choice) => ({
    choice,
    rank: effortRank.get(choice.value.toLowerCase()),
  }));
  return ranked.some(({ rank }) => rank === undefined) ||
    new Set(ranked.map(({ rank }) => rank)).size !== ranked.length
    ? undefined
    : ranked.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)).map(({ choice }) => choice);
}

export function LiquidEffort({
  choices,
  current,
  disabled,
  onSelect,
}: {
  choices: readonly Level[];
  current: string;
  disabled: boolean;
  onSelect(value: string): void;
}) {
  const defaultOption = choices.find(({ value }) => value === "default");
  const explicitChoices = defaultOption
    ? choices.filter((choice) => choice !== defaultOption)
    : choices;
  const levels = orderedLevels(explicitChoices);
  const selected = choices.find(({ value }) => value === current);
  const selectedIndex = levels?.findIndex(({ value }) => value === current) ?? -1;
  const [preview, setPreview] = useState<number>();
  const drag = useRef<{ id: number; left: number; width: number; current: string } | undefined>(
    undefined,
  );
  const rail = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);

  const cancel = useCallback(() => {
    const pointer = drag.current;
    drag.current = undefined;
    if (pointer && slider.current?.hasPointerCapture(pointer.id))
      slider.current.releasePointerCapture(pointer.id);
    setPreview(undefined);
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    window.addEventListener("resize", cancel);
    viewport?.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("resize", cancel);
      viewport?.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [cancel]);

  useEffect(() => {
    if (disabled || (drag.current && drag.current.current !== current)) cancel();
  }, [disabled, current, cancel]);

  if (choices.length === 0)
    return <p className="selector-note">No reasoning setting is available.</p>;
  if (choices.length === 1)
    return <p className="selector-note">{choices[0]?.label} · only available effort</p>;
  if (!levels || levels.length < 2 || selectedIndex < 0) {
    return (
      <ul className="selector-rows" aria-label="Reasoning options">
        {choices.map(({ value, label, description }) => (
          <li key={value}>
            <button
              type="button"
              aria-pressed={current === value}
              disabled={disabled}
              onClick={() => onSelect(value)}
            >
              <span>
                <strong>{label}</strong>
                {description && <small>{description}</small>}
              </span>
              {current === value && (
                <span className="selector-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    );
  }

  const last = levels.length - 1;
  const fraction = preview ?? selectedIndex / last;
  const shown = levels[Math.round(fraction * last)];
  const percent = (value: number) => `${value * 100}%`;
  const position = (x: number, left: number, width: number) =>
    Math.max(0, Math.min(1, (x - left) / width));

  function start(event: PointerEvent<HTMLInputElement>) {
    if (disabled || event.button !== 0 || !event.isPrimary || drag.current) return;
    const rect = rail.current?.getBoundingClientRect();
    if (!rect?.width) return;
    event.preventDefault();
    if (event.pointerType !== "touch") event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, left: rect.left, width: rect.width, current };
    setPreview(position(event.clientX, rect.left, rect.width));
  }

  function move(event: PointerEvent<HTMLInputElement>) {
    const pointer = drag.current;
    if (!pointer || event.pointerId !== pointer.id) return;
    setPreview(position(event.clientX, pointer.left, pointer.width));
  }

  function finish(event: PointerEvent<HTMLInputElement>) {
    const pointer = drag.current;
    if (!pointer || pointer.id !== event.pointerId) return;
    event.preventDefault();
    const next = levels?.[Math.round(position(event.clientX, pointer.left, pointer.width) * last)];
    cancel();
    if (next && next.value !== current && !disabled && pointer.current === current)
      onSelect(next.value);
  }

  return (
    <div className="liquid-effort" data-dragging={preview !== undefined}>
      <div className="effort-caption">
        <span>Reasoning effort</span>
        <strong key={shown?.value} aria-hidden="true">
          {shown?.label}
        </strong>
      </div>
      <div
        className="liquid-control"
        style={{ "--liquid-value": percent(fraction) } as CSSProperties}
      >
        <div className="liquid-rail" ref={rail} aria-hidden="true">
          <div className="liquid-fill" />
          {levels.map(({ value }, index) => (
            <span
              key={value}
              className="liquid-marker"
              data-filled={index / last <= fraction}
              style={{ insetInlineStart: percent(index / last) }}
            />
          ))}
          <span className="liquid-thumb" />
        </div>
        <input
          ref={slider}
          aria-label="Reasoning effort"
          aria-valuetext={selected?.label}
          type="range"
          min={0}
          max={last}
          step={1}
          value={selectedIndex}
          aria-disabled={disabled}
          onKeyDown={(event) => {
            if (
              disabled &&
              [
                "ArrowLeft",
                "ArrowRight",
                "ArrowUp",
                "ArrowDown",
                "Home",
                "End",
                "PageUp",
                "PageDown",
              ].includes(event.key)
            )
              event.preventDefault();
          }}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={finish}
          onPointerCancel={cancel}
          onLostPointerCapture={cancel}
          onChange={(event) => {
            const next = levels[event.currentTarget.valueAsNumber];
            if (!disabled && !drag.current && next && next.value !== current) onSelect(next.value);
          }}
        />
      </div>
      <div className="effort-endpoints" aria-hidden="true">
        <span>{levels[0]?.label}</span>
        <span>{levels[last]?.label}</span>
      </div>
      {selected?.description && <p className="selector-note">{selected.description}</p>}
      {defaultOption && (
        <button
          type="button"
          className="quiet-action"
          disabled={disabled}
          onClick={() => onSelect(defaultOption.value)}
        >
          Use model default
        </button>
      )}
    </div>
  );
}
