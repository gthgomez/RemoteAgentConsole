export function ChoiceRows({
  choices,
  selected,
  disabled,
  onChange,
}: {
  choices: readonly { value: string; label: string; description?: string | undefined }[];
  selected?: string | undefined;
  disabled: boolean;
  onChange(value: string): void;
}) {
  return (
    <ul className="selector-rows">
      {choices.map(({ value, label, description }) => (
        <li key={value}>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={selected === value}
            onClick={() => onChange(value)}
          >
            <span>
              <strong>{label}</strong>
              {description && <small>{description}</small>}
            </span>
            {selected === value && (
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
