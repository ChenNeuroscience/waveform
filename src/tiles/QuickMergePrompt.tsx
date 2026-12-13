import { useEffect, useRef, type KeyboardEvent } from "react";

/** The group `value` names, if it is one of `groups` groups. */
export function mergeTargetOf(value: string, groups: number) {
  const n = Number(value);
  return value.trim() && Number.isInteger(n) && n >= 0 && n < groups ? n : undefined;
}

/** The prompt of quick merge: the target group's box (0 unless changed), while every
 * clicked tile's group is merged into it straight away, each as its own edit. */
export function QuickMergePrompt({
  value,
  groups,
  onChange,
  onEnd,
}: {
  value: string;
  groups: number;
  onChange: (value: string) => void;
  onEnd: () => void;
}) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const invalid = mergeTargetOf(value, groups) === undefined;
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      onEnd();
    }
  };
  return (
    <form
      className="tile-prompt"
      role="region"
      aria-label="Quick merge"
      onKeyDown={keyDown}
      onSubmit={(event) => {
        event.preventDefault();
        onEnd();
      }}
    >
      <div className="tile-prompt-instructions" role="status">
        Quick merge: click groups to merge them into group{" "}
        <input
          ref={box}
          type="text"
          inputMode="numeric"
          aria-label="Group to merge into"
          value={value}
          aria-invalid={invalid}
          aria-describedby={invalid ? "quick-merge-error" : undefined}
          onChange={(event) => onChange(event.target.value.trim())}
        />
        . Esc ends.
      </div>
      <button type="submit">Done [Esc]</button>
      {invalid && (
        <div id="quick-merge-error" role="alert">
          Enter a group number from 0 to {groups - 1}.
        </div>
      )}
    </form>
  );
}
