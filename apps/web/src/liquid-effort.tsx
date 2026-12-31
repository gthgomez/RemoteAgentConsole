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
function splitEfforts(choices: readonly Level[]) {
  const ranked = new Map<number, Level>();
  const variants: Level[] = [];
  for (const choice of choices) {
    const rank = effortRank.get(choice.value.toLowerCase());
    if (rank === undefined) variants.push(choice);
    else if (ranked.has(rank)) return { levels: [], variants: choices };
    else ranked.set(rank, choice);
  }
  return { levels: [...ranked].sort(([a], [b]) => a - b).map(([, choice]) => choice), variants };
}

export function LiquidEffort({
  choices,
  current,
  pendingValue,
  disabled,
  onSelect,
}: {
  choices: readonly Level[];
  current: string;
  pendingValue?: string | undefined;
  disabled: boolean;
  onSelect(value: string): void;
}) {
  const defaultOption = choices.find(({ value }) => value === "default" || value === "auto");
  const explicitChoices = defaultOption
    ? choices.filter((choice) => choice !== defaultOption)
    : choices;
  const { levels, variants } = splitEfforts(explicitChoices);
  const [localPending, setLocalPending] = useState<string>();
  const activeTarget = pendingValue ?? localPending;
  const effectiveCurrent = activeTarget ?? current;
  const confirmed = choices.find(({ value }) => value === current);
  const selected = choices.find(({ value }) => value === effectiveCurrent);
  const selectedIndex = levels.findIndex(({ value }) => value === effectiveCurrent);
  const isNeutral = selectedIndex < 0;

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
    if (current !== undefined) setLocalPending(undefined);
  }, [current]);

  useEffect(() => {
    if (!disabled && pendingValue === undefined) {
      setLocalPending(undefined);
    }
  }, [disabled, pendingValue]);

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
  function options(items: readonly Level[]) {
    return (
      <ul className="selector-rows" aria-label="Reasoning options">
        {items.map(({ value, label, description }) => (
          <li key={value}>
            <button
              type="button"
              aria-pressed={effectiveCurrent === value}
              disabled={disabled}
              onClick={() => {
                setLocalPending(value);
                onSelect(value);
              }}
            >
              <span>
                <strong>{label}</strong>
                {description && <small>{description}</small>}
              </span>
              {effectiveCurrent === value && (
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

  if (levels.length < 2) return options(choices);
  const last = levels.length - 1;
  const fraction = preview ?? (isNeutral ? 0 : Math.max(0, Math.min(1, selectedIndex / last)));
  const shown =
    preview !== undefined
      ? levels[Math.round(preview * last)]
      : (selected ?? { value: effectiveCurrent, label: effectiveCurrent });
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
    const next = levels[Math.round(position(event.clientX, pointer.left, pointer.width) * last)];
    if (next && next.value !== current && !disabled && pointer.current === current) {
      setLocalPending(next.value);
      cancel();
      onSelect(next.value);
    } else {
      cancel();
    }
  }

  const showNeutralRail = isNeutral && preview === undefined;

  return (
    <div
      className="liquid-effort"
      data-dragging={preview !== undefined}
      data-pending={Boolean(activeTarget && activeTarget !== current)}
    >
      <div className="effort-caption">
        <span>Reasoning effort</span>
        <span className="effort-header-actions">
          {defaultOption && (
            <button
              type="button"
              className="effort-default-pill"
              aria-pressed={effectiveCurrent === defaultOption.value && preview === undefined}
              disabled={disabled}
              onClick={() => {
                if (defaultOption.value !== current) {
                  setLocalPending(defaultOption.value);
                  onSelect(defaultOption.value);
                }
              }}
            >
              {defaultOption.label}
            </button>
          )}
          <strong key={shown?.value} aria-hidden="true">
            {shown?.label}
          </strong>
        </span>
      </div>
      <div
        className="liquid-control"
        data-neutral={showNeutralRail}
        style={{ "--liquid-value": percent(fraction) } as CSSProperties}
      >
        <div className="liquid-rail" ref={rail} aria-hidden="true">
          <div className="liquid-fill" />
          {levels.map(({ value }, index) => (
            <span
              key={value}
              className="liquid-marker"
              data-filled={!showNeutralRail && index / last <= fraction}
              style={{ insetInlineStart: percent(index / last) }}
            />
          ))}
          {!showNeutralRail && <span className="liquid-thumb" />}
        </div>
        <input
          ref={slider}
          aria-label="Reasoning effort"
          aria-valuetext={confirmed?.label ?? current}
          type="range"
          min={0}
          max={last}
          step={1}
          value={selectedIndex >= 0 ? selectedIndex : 0}
          aria-disabled={disabled}
          onKeyDown={(event) => {
            if (!disabled && isNeutral && ["Home", "ArrowLeft", "ArrowDown"].includes(event.key)) {
              event.preventDefault();
              const first = levels[0];
              if (first) {
                setLocalPending(first.value);
                onSelect(first.value);
              }
              return;
            }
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
            if (!disabled && !drag.current && next && next.value !== current) {
              setLocalPending(next.value);
              onSelect(next.value);
            }
          }}
        />
      </div>
      <div className="effort-endpoints" aria-hidden="true">
        <span>{levels[0]?.label}</span>
        <span>{levels[last]?.label}</span>
      </div>
      {variants.length > 0 && options(variants)}
      {selected?.description && !variants.includes(selected) && (
        <p className="selector-note">{selected.description}</p>
      )}
    </div>
  );
}
