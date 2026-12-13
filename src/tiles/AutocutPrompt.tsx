import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

/** Why `value` can't be auto-cut, or "" if it names a group with spikes. */
export function autocutGroupError(value: string, counts: Uint32Array) {
  const n = Number(value);
  if (!value.trim() || !Number.isInteger(n) || n < 0 || n >= counts.length) {
    return `Enter a group number from 0 to ${counts.length - 1}.`;
  }
  return counts[n] ? "" : `Group ${n} has no spikes.`;
}

/** The prompt of a pending auto-cut with more than one group: a group box, which
 * typing or clicking a tile fills. */
export function AutocutPrompt({
  value,
  counts,
  onChange,
  onCut,
  onCancel,
}: {
  value: string;
  counts: Uint32Array;
  onChange: (value: string) => void;
  onCut: (group: number) => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = autocutGroupError(value, counts);
    if (problem) {
      setError(problem);
    } else {
      onCut(Number(value));
    }
  };
  return (
    <form
      className="tile-prompt"
      role="region"
      aria-label="Auto-cut group"
      onKeyDown={keyDown}
      onSubmit={submit}
    >
      <div className="tile-prompt-instructions" role="status">
        Auto-cut one group: click its tile or type its number. Esc to cancel.
      </div>
      <input
        ref={box}
        type="text"
        inputMode="numeric"
        aria-label="Group to auto-cut"
        placeholder="Group"
        value={value}
        aria-invalid={!!error}
        aria-describedby={error ? "autocut-error" : undefined}
        onChange={(event) => {
          onChange(event.target.value.trim());
          setError("");
        }}
      />{" "}
      <button type="submit">Auto-cut</button>
      <button type="button" onClick={onCancel}>
        Cancel [Esc]
      </button>
      {error && (
        <div id="autocut-error" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
