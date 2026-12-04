import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { SwapState } from "../types";

/** A typed group number, if it names one of `groups` groups. */
function groupNumber(value: string, groups: number) {
  const n = Number(value);
  return value.trim() && Number.isInteger(n) && n >= 0 && n < groups ? n : undefined;
}

/** The valid groups typed or picked so far, for marking their tiles. */
export function swapGroups(state: SwapState, groups: number) {
  return state.groups.flatMap((value) => groupNumber(value, groups) ?? []);
}

/** Why the swap's groups are invalid, or "" if they are fine. */
function swapError(state: SwapState, groups: number) {
  const [a, b] = state.groups.map((value) => groupNumber(value, groups));
  if (a === undefined || b === undefined) {
    return `Enter two group numbers from 0 to ${groups - 1}.`;
  }
  return a === b ? "Choose two different groups." : "";
}

/** The swap with `cell` picked in the active box: the swap's two groups once both are
 * valid and different, or the next state, waiting on the other box. */
export function pickSwapGroup(state: SwapState, cell: number, groups: number) {
  const next = [...state.groups] as SwapState["groups"];
  next[state.active] = String(cell);
  const [a, b] = next.map((value) => groupNumber(value, groups));
  if (a !== undefined && b !== undefined && a !== b) {
    return { swap: [a, b] as const };
  }
  // Picking the other box's group again replaces it on the next click.
  const other = state.active === 0 ? 1 : 0;
  return { state: { groups: next, active: a !== undefined && a === b ? state.active : other } };
}

/** The prompt of a pending swap: two group boxes (Space or Tab moves between them),
 * which typing or clicking a tile fills. */
export function SwapPrompt({
  state,
  counts,
  onChange,
  onSwap,
  onCancel,
}: {
  state: SwapState;
  counts: Uint32Array;
  onChange: (state: SwapState) => void;
  onSwap: (a: number, b: number) => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");
  const first = useRef<HTMLInputElement>(null);
  const second = useRef<HTMLInputElement>(null);
  // Every change (a pick, a box switch or a fresh start) puts the focus back on the active box.
  useEffect(() => (state.active ? second : first).current?.focus(), [state]);
  const source = groupNumber(state.groups[0], counts.length);
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
    if (event.key === "Tab" || event.key === " ") {
      event.preventDefault();
      onChange({ ...state, active: state.active === 0 ? 1 : 0 });
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = swapError(state, counts.length);
    if (problem) {
      setError(problem);
    } else {
      onSwap(Number(state.groups[0]), Number(state.groups[1]));
    }
  };
  return (
    <form
      className="tile-prompt"
      role="region"
      aria-label="Swap groups"
      onKeyDown={keyDown}
      onSubmit={submit}
    >
      <div className="tile-prompt-instructions" role="status">
        Swap two groups: click or type each (Space or Tab switches box). Esc to cancel.
      </div>
      {([0, 1] as const).map((box) => (
        <span key={box}>
          {box === 1 && " ⇄ "}
          <input
            ref={box ? second : first}
            type="text"
            inputMode="numeric"
            aria-label={box === 0 ? "First group" : "Second group"}
            placeholder="Group"
            value={state.groups[box]}
            aria-invalid={!!error}
            aria-describedby={error ? "swap-error" : undefined}
            onFocus={() => state.active !== box && onChange({ ...state, active: box })}
            onChange={(event) => {
              const groups = [...state.groups] as SwapState["groups"];
              groups[box] = event.target.value.trim();
              onChange({ ...state, groups });
              setError("");
            }}
          />
        </span>
      ))}{" "}
      <button type="submit">Swap</button>
      {source !== undefined &&
        [-1, 1].map((delta) => {
          const target = source + delta;
          return target >= 0 && target < counts.length && !counts[target] ? (
            <button
              type="button"
              key={delta}
              onClick={() => onSwap(source, target)}
              title={`Move group ${source} to unused group ${target}`}
            >
              Swap {delta < 0 ? "−1" : "+1"} (empty {target})
            </button>
          ) : null;
        })}
      <button type="button" onClick={onCancel}>
        Cancel [Esc]
      </button>
      {error && (
        <div id="swap-error" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
