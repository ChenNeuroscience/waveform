import { useEffect, useRef } from "react";

/** Covers the app while an auto-cut runs, so nothing else changes meanwhile: its
 * progress, the current step, a line per finished stage, and Cancel (also Escape). */
export function AutocutDialog({
  progress,
  message,
  log,
  onCancel,
}: {
  progress: number;
  message: string;
  log: string[];
  onCancel: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onCancel]);
  return (
    <div className="autocut-backdrop">
      <div
        className="autocut-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="autocut-title"
      >
        <h2 id="autocut-title">Auto-cut</h2>
        <progress value={progress} max={1} aria-label="Auto-cut progress" />
        <p className="autocut-message">{message}</p>
        {log.length > 0 && (
          <ol className="autocut-log" aria-label="Finished stages">
            {log.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        )}
        <button ref={cancel} type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
