/** Tool-window panels: settings, help/shortcuts, file headers and timeline labels. */
import { useId, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ClipboardPaste,
  Copy,
  History,
  Pencil,
  Redo2,
  RotateCcw,
  Search,
  Undo2,
} from "lucide-react";
import { usePreference } from "../preferences";
import { decodeSettings, encodeSettings } from "../app/settings-clipboard";
import type { HeaderEdits, HistoryEntry, Settings } from "../types";
import {
  clearHeader,
  editHeader,
  headerRows,
  headerRule,
  resetHeaders,
  stepHeader,
  validHeader,
} from "./header-edits";
import { TimeLabelsPanel, type TimeLabelsContext } from "./TimeLabelsPanel";

export type PanelName = "settings" | "history" | "headers" | "help" | "labels";
/** Everything the tool panels read or act on, assembled once by App. */
export interface PanelContext {
  settings: Settings;
  update: <K extends keyof Settings>(k: K, v: Settings[K]) => void;
  resetSettings: () => void;
  restoreSettings: (settings: Settings) => void;
  notify: (message: string, isError?: boolean) => void;
  ready: boolean;
  operation: (type: "undo" | "redo") => void;
  history: { undo: HistoryEntry[]; redo: HistoryEntry[] } | null;
  headers: Record<string, Record<string, string>>;
  /** Each section of `headers`' file (see `fileId`), if it has one. */
  headerFiles: Record<string, string | undefined>;
  headerEdits: HeaderEdits;
  /** Values worked out because a file doesn't give them, by section. */
  estimatedHeaders: Record<string, Record<string, string>>;
  setHeaderEdits: (update: (edits: HeaderEdits) => HeaderEdits) => void;
  timeLabels: TimeLabelsContext;
}
/** Each tool panel's window title, default placement and content. */
export const TOOL_PANELS: Record<
  PanelName,
  {
    title: string;
    x: number;
    y: number;
    height: number;
    render: (c: PanelContext) => ReactNode;
  }
> = {
  settings: {
    title: "Settings",
    x: 35,
    y: 65,
    height: 560,
    render: (c) => (
      <SettingsPanel
        settings={c.settings}
        update={c.update}
        onReset={c.resetSettings}
        onRestore={c.restoreSettings}
        onNotice={c.notify}
      />
    ),
  },
  history: {
    title: "Edit history",
    x: 35,
    y: 105,
    height: 460,
    render: (c) => <HistoryPanel c={c} />,
  },
  headers: {
    title: "File headers",
    x: 410,
    y: 65,
    height: 460,
    render: (c) => <HeadersPanel c={c} />,
  },
  labels: {
    title: "Timeline labels",
    x: 410,
    y: 105,
    height: 600,
    render: (c) => <TimeLabelsPanel c={c.timeLabels} />,
  },
  help: {
    title: "Keyboard shortcuts",
    x: 35,
    y: 65,
    height: 460,
    render: () => <HelpPanel />,
  },
};
const fmt = (n: number) => n.toLocaleString("en-GB");
function HistoryPanel({ c }: { c: PanelContext }) {
  return (
    <>
      <div className="settings-actions history-actions" role="group" aria-label="History actions">
        <button
          disabled={!c.ready || !c.history?.undo.length}
          aria-label="Undo"
          title="Undo"
          onClick={() => c.operation("undo")}
        >
          <Undo2 size={15} />
        </button>
        <button
          disabled={!c.ready || !c.history?.redo.length}
          aria-label="Redo"
          title="Redo"
          onClick={() => c.operation("redo")}
        >
          <Redo2 size={15} />
        </button>
      </div>
      <div className="history-list">
        {c.history?.undo.length ? (
          c.history.undo.map((h, i) => (
            <div key={h.id}>
              <span className="history-index">{i + 1}</span>
              <div>
                <b>{h.description}</b>
                <small>{fmt(h.changed)} spikes changed</small>
              </div>
            </div>
          ))
        ) : (
          <div className="empty-history">
            <History size={27} />
            <p>No edits yet.</p>
            <small>Merge, swap, or lasso spikes to start a cut.</small>
          </div>
        )}
        {c.history?.redo
          .slice()
          .reverse()
          .map((h) => (
            <div className="undone" key={h.id}>
              <Redo2 size={13} />
              <div>
                <b>{h.description}</b>
                <small>Undone · available to redo</small>
              </div>
            </div>
          ))}
      </div>
    </>
  );
}

export function SettingsPanel({
  settings,
  update,
  onReset,
  onRestore,
  onNotice,
}: {
  settings: Settings;
  update: <K extends keyof Settings>(k: K, v: Settings[K]) => void;
  onReset: () => void;
  onRestore: (settings: Settings) => void;
  onNotice: (message: string, isError?: boolean) => void;
}) {
  const [section, setSection] = usePreference<string | null>(
    "settings-section",
    "Position processing",
  );
  const copy = async () => {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([encodeSettings(settings)], { type: "text/plain" }),
        }),
      ]);
      onNotice("Settings copied.");
    } catch {
      onNotice("Settings could not be copied.", true);
    }
  };
  const read = async () => {
    let value: string;
    try {
      value = await navigator.clipboard.readText();
    } catch {
      onNotice("Could not read the clipboard to restore settings.", true);
      return;
    }
    try {
      onRestore(decodeSettings(value));
      onNotice("Settings restored.");
    } catch (error) {
      onNotice(`Could not restore settings: ${(error as Error).message}`, true);
    }
  };
  const sections = [
    {
      title: "Position processing",
      content: (
        <>
          <label className="settings-checkbox">
            <input
              type="checkbox"
              checked={settings.leds === 2}
              onChange={(e) => update("leds", e.target.checked ? 2 : 1)}
            />
            <span>Use both LEDs when available</span>
          </label>
          <Slider
            label="Jump filter"
            value={settings.maxSpeed}
            min={0}
            max={10}
            step={0.25}
            unit="m/s"
            zeroLabel="Off"
            hint={(v) => v === 0 && "Position jumps are not filtered."}
            onChange={(v) => update("maxSpeed", v)}
          />
          <Slider
            label="Position smoothing"
            value={settings.posSmooth}
            min={0}
            max={2}
            step={0.1}
            unit="s"
            zeroLabel="Off"
            hint={(v) => v === 0 && "Position coordinates are not smoothed."}
            onChange={(v) => update("posSmooth", v)}
          />
        </>
      ),
    },
    {
      title: "Cluster plots",
      content: (
        <>
          <Slider
            label="PCA fit sample size"
            value={settings.pcaSamples}
            min={500}
            max={20000}
            step={500}
            unit="spikes"
            onChange={(v) => update("pcaSamples", v)}
          />
        </>
      ),
    },
    {
      title: "Auto-cut",
      content: (
        <>
          <Slider
            label="Fit sample size"
            value={settings.autocutSamples}
            min={2000}
            max={50000}
            step={1000}
            unit="spikes"
            onChange={(v) => update("autocutSamples", v)}
          />
          <Slider
            label="Starting pieces"
            value={settings.autocutStart}
            min={10}
            max={150}
            step={5}
            onChange={(v) => update("autocutStart", v)}
          />
          <Slider
            label="Merge if valley ÷ peak is at least"
            value={settings.autocutMerge}
            min={0.2}
            max={1.2}
            step={0.05}
            hint={() => "Higher keeps more, smaller clusters"}
            onChange={(v) => update("autocutMerge", v)}
          />
          <Slider
            label="Split if valley ÷ peak is below"
            value={settings.autocutSplit}
            min={0.05}
            max={0.8}
            step={0.05}
            hint={() => "Higher splits more readily"}
            onChange={(v) => update("autocutSplit", v)}
          />
        </>
      ),
    },
    {
      title: "Spatial rate map",
      content: (
        <>
          <Slider
            label="Spatial bin width"
            value={settings.binCm}
            min={0.5}
            max={10}
            step={0.5}
            unit="cm"
            onChange={(v) => update("binCm", v)}
          />
          <Slider
            label="Boxcar radius"
            value={settings.smooth}
            min={0}
            max={5}
            step={1}
            unit="bins"
            zeroLabel="Off"
            hint={(v) => v === 0 && "Spatial smoothing is off."}
            onChange={(v) => update("smooth", v)}
          />
          <Slider
            label="Rate-map colour maximum"
            value={settings.maxRate}
            min={0}
            max={50}
            step={1}
            unit="Hz"
            zeroLabel="Auto"
            hint={(v) => v === 0 && "Uses each cell's peak rate."}
            onChange={(v) => update("maxRate", v)}
          />
          <Slider
            label="Rate-map colour steps"
            value={settings.rateMapSteps}
            min={2}
            max={32}
            step={1}
            unit="steps"
            onChange={(v) => update("rateMapSteps", v)}
          />
        </>
      ),
    },
    {
      title: "Spatial autocorrelogram",
      content: (
        <>
          <p className="muted">Uses the spatial rate map's binning and smoothing.</p>
          <Slider
            label="Spatial AC minimum overlap"
            value={settings.scMinOverlap}
            min={2}
            max={200}
            step={1}
            unit="bins"
            onChange={(v) => update("scMinOverlap", v)}
          />
        </>
      ),
    },
    {
      title: "Directional rate map",
      content: (
        <>
          <Slider
            label="Direction bin width"
            value={settings.dirBin}
            min={2}
            max={30}
            step={2}
            unit="°"
            onChange={(v) => update("dirBin", v)}
          />
          <Slider
            label="Directional boxcar radius"
            value={settings.dirSmooth}
            min={0}
            max={10}
            step={1}
            unit="bins"
            zeroLabel="Off"
            hint={(v) => v === 0 && "Directional smoothing is off."}
            onChange={(v) => update("dirSmooth", v)}
          />
        </>
      ),
    },
    {
      title: "Speed tuning",
      content: (
        <>
          <Slider
            label="Speed bin width"
            value={settings.speedBin}
            min={1}
            max={10}
            step={1}
            unit="cm/s"
            onChange={(v) => update("speedBin", v)}
          />
          <Slider
            label="Maximum speed shown"
            value={settings.speedMax}
            min={10}
            max={200}
            step={5}
            unit="cm/s"
            onChange={(v) => update("speedMax", v)}
          />
        </>
      ),
    },
    {
      title: "LFP plots",
      content: (
        <>
          <p className="muted">Butterworth (zero phase, order 4, forward/backward)</p>
          <Slider
            label="Band-pass low edge"
            value={settings.lfpLow}
            min={1}
            max={30}
            step={0.5}
            unit="Hz"
            onChange={(v) => {
              update("lfpLow", v);
              if (settings.lfpHigh < v + 0.5) {
                update("lfpHigh", v + 0.5);
              }
            }}
          />
          <Slider
            label="Band-pass high edge"
            value={settings.lfpHigh}
            min={2}
            max={60}
            step={0.5}
            unit="Hz"
            onChange={(v) => {
              update("lfpHigh", v);
              if (settings.lfpLow > v - 0.5) {
                update("lfpLow", Math.max(1, v - 0.5));
              }
            }}
          />
          <Slider
            label="Freq plot, bin width"
            value={settings.lfpFreqBin}
            min={0.05}
            max={2}
            step={0.05}
            unit="Hz"
            onChange={(v) => update("lfpFreqBin", v)}
          />
          <Slider
            label="Cell phase plot, phase bin width"
            value={settings.lfpPhaseBin}
            min={5}
            max={90}
            step={5}
            unit="°"
            onChange={(v) => update("lfpPhaseBin", v)}
          />
        </>
      ),
    },
    {
      title: "Temporal autocorrelogram",
      content: (
        <>
          <Slider
            label="Autocorrelation window"
            value={settings.acWindow}
            min={20}
            max={1000}
            step={20}
            unit="ms"
            onChange={(v) => update("acWindow", v)}
          />
          <Slider
            label="Temporal bin width"
            value={settings.acBinMs}
            min={0.5}
            max={50}
            step={0.5}
            unit="ms"
            onChange={(v) => update("acBinMs", v)}
          />
        </>
      ),
    },
  ];
  return (
    <div className="settings-panel">
      <div className="settings-actions" role="group" aria-label="Settings actions">
        <button aria-label="Reset settings" title="Restore default settings" onClick={onReset}>
          <RotateCcw size={15} />
        </button>
        <button aria-label="Copy settings" title="Copy settings to the clipboard" onClick={copy}>
          <Copy size={15} />
        </button>
        <button
          aria-label="Restore settings"
          title="Restore settings from the clipboard"
          onClick={read}
        >
          <ClipboardPaste size={15} />
        </button>
      </div>
      {sections.map(({ title, content }) => (
        <SettingsSection
          key={title}
          title={title}
          open={section === title}
          onToggle={() => setSection(section === title ? null : title)}
        >
          {content}
        </SettingsSection>
      ))}
    </div>
  );
}

function SettingsSection({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="settings-section">
      <h3>
        <button aria-expanded={open} aria-controls={id} onClick={onToggle}>
          {title}
          <ChevronDown size={14} />
        </button>
      </h3>
      <div id={id} hidden={!open} className="settings-section-content">
        {children}
      </div>
    </section>
  );
}

export function HelpPanel() {
  return (
    <>
      <h3>Navigation</h3>
      <Shortcut keys="⌘ / Ctrl O" text="Add files…" />
      <Shortcut keys="0–9" text="Jump to tetrode (ones digit)" />
      <Shortcut keys="O" text="Toggle tetrode tens digit" />
      <Shortcut keys="↑ / ↓" text="Previous / next trial" />
      <Shortcut keys="← / →" text="Previous / next tetrode (restores its last cut)" />
      <Shortcut keys="⇧ ← / →" text="Previous / next cut of the tetrode (first: no cut)" />
      <Shortcut keys="H" text="Inspect file headers" />
      <Shortcut keys="Z" text="Edit history" />
      <Shortcut keys="K / ?" text="Keyboard shortcuts" />
      <h3>Cut editing</h3>
      <Shortcut keys="L" text="Cycle navigate / paint / lasso in 3D; switch paint / lasso in 2D" />
      <Shortcut keys="E / F" text="Group under pointer as destination / source" />
      <Shortcut keys="Shift F" text="Toggle the group under the pointer in the source set" />
      <Shortcut keys="Enter / +" text="First unused destination group" />
      <Shortcut
        keys="Right-drag"
        text="Brush / lasso the inverse: cut the spikes outside the stroke"
      />
      <Shortcut keys="S" text="Swap cell under pointer (Esc cancels)" />
      <Shortcut keys="Space / Tab" text="Switch between the swap's two group boxes" />
      <Shortcut keys="N" text="Sort groups by spike count, most first" />
      <Shortcut
        keys="X"
        text="Auto-cut the group under the pointer (elsewhere: as the toolbar button)"
      />
      <Shortcut keys="⌘ / Ctrl Z" text="Undo" />
      <Shortcut keys="⌘ / Ctrl ⇧ Z / Ctrl Y" text="Redo" />
      <Shortcut keys="⌘ / Ctrl S" text="Export .cut" />
      <h3>Clipboard</h3>
      <Shortcut keys="⌘ / Ctrl C" text="Copy plots and statistics (position pane when hovered)" />
      <Shortcut keys="Hold ⌘ / Ctrl C" text="Enter extended copy mode (500 ms)" />
      <Shortcut keys="⌘ / Ctrl A" text="Select all cells in copy mode" />
      <Shortcut keys="Space + click" text="Copy a plot / close a floating window" />
      <h3>Views</h3>
      <Shortcut keys="Q" text="Switch amplitudes / principal components" />
      <Shortcut keys="G" text="Cycle the three displayed features in 3D" />
      <p className="muted">
        In 3D, drag to rotate, Shift-drag to pan and scroll to zoom. Choose brush or lasso to cut
        through all depths (Alt-drag then rotates). L cycles tools; Esc cancels a stroke.
      </p>
      <Shortcut
        keys="W / R / A / C / V / T / B"
        text="Show only waves / spatial / spatial autocorrelation / direction / speed / temporal autocorrelation / LFP phase; Shift adds or removes"
      />
      <Shortcut keys="P / ⇧ P" text="Cycle fixed colours / density / drift (forward / back)" />
      <Shortcut
        keys="Esc"
        text="Close panel or cancel stroke; leave lasso in 2D; otherwise hide / show the toolbar"
      />
    </>
  );
}
function Slider({
  label,
  value,
  min,
  max,
  step,
  unit = "",
  zeroLabel,
  hint,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  zeroLabel?: "Off" | "Auto";
  /** A note under the slider for the current value; falsy shows none. */
  hint?: (n: number) => string | false | undefined;
  onChange: (n: number) => void;
}) {
  const id = useId();
  const format = (n: number) => {
    const suffix = n === 1 && ["bins", "spikes", "steps"].includes(unit) ? unit.slice(0, -1) : unit;
    return `${fmt(Number(n.toFixed(2)))}${suffix ? `${suffix === "°" ? "" : " "}${suffix}` : ""}`;
  };
  const state = value === 0 ? zeroLabel : undefined;
  const current = state || format(value);
  const note = hint?.(value);
  return (
    <label className="slider-field" htmlFor={id} data-state={state?.toLowerCase()}>
      <span className="slider-heading">
        <span>{label}</span>
        <output className="slider-value" htmlFor={id} title={format(value)} aria-hidden="true">
          {current}
        </output>
      </span>
      <input
        id={id}
        aria-label={label}
        aria-valuetext={current}
        aria-describedby={note ? `${id}-hint` : undefined}
        type="range"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(+e.target.value)}
      />
      <span className="slider-limits" aria-hidden="true">
        <span>{min === 0 && zeroLabel ? zeroLabel : format(min)}</span>
        <span>{format(max)}</span>
      </span>
      {note && (
        <small className="slider-hint" id={`${id}-hint`}>
          {note}
        </small>
      )}
    </label>
  );
}
function Shortcut({ keys, text }: { keys: string; text: string }) {
  return (
    <div className="shortcut">
      <span>{text}</span>
      <kbd>{keys}</kbd>
    </div>
  );
}
/** A header that can be changed: its value, where that came from, and the box to change it.
 * Valid values apply as they're typed or stepped, like the Settings sliders; Escape puts back
 * what it was before editing began. */
function EditableHeader({
  section,
  name,
  value,
  note,
  onChange,
}: {
  section: string;
  name: string;
  value: string;
  note: string;
  /** A new value, or undefined to remove the edit. */
  onChange: (value: string | undefined) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  // What to put back on Escape: the edit there was, or none.
  const [before, setBefore] = useState<string | undefined>();
  const valid = (t: string) => validHeader(section, name, t);
  const type = (next: string) => {
    setText(next);
    if (valid(next)) {
      onChange(next.trim());
    }
  };
  if (text === null) {
    return (
      <dd className="header-editable">
        <span>{value}</span>
        {note && <em>{note}</em>}
        <button
          title={`Change ${name}, in this browser only`}
          aria-label={`Change ${name}`}
          onClick={() => {
            setBefore(note.startsWith("edited") ? value : undefined);
            setText(valid(value) ? value : "");
          }}
        >
          <Pencil size={11} />
        </button>
      </dd>
    );
  }
  return (
    <dd className="header-editable">
      <input
        autoFocus
        aria-label={`New ${name}`}
        aria-invalid={!valid(text)}
        inputMode="decimal"
        value={text}
        onChange={(e) => type(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            // Kept open over an invalid value, so its rule stays in view.
            if (valid(text)) {
              setText(null);
            }
          } else if (e.key === "Escape") {
            onChange(before);
            setText(null);
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            type(stepHeader(section, name, text, e.key === "ArrowUp" ? 1 : -1));
          }
        }}
        onBlur={() => setText(null)}
      />
      {!valid(text) && <em>{headerRule(section, name)}</em>}
    </dd>
  );
}
export function HeadersPanel({ c }: { c: PanelContext }) {
  const [filter, setFilter] = useState("");
  return (
    <>
      <div className="cell-search">
        <Search size={14} />
        <input
          aria-label="Filter headers"
          placeholder="Filter headers…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      {Object.entries(c.headers).map(([section, header]) => {
        const id = c.headerFiles[section];
        const edits = id ? c.headerEdits[id] : undefined;
        const rows = headerRows(section, header, edits, c.estimatedHeaders[section]);
        return (
          <div key={section} data-text-selectable>
            <h3 className="headers-section">
              {section}
              {edits && (
                <button
                  aria-label={`Reset ${section} headers`}
                  onClick={() => c.setHeaderEdits((all) => resetHeaders(all, id!))}
                >
                  Reset edits
                </button>
              )}
            </h3>
            <dl className="headers-list">
              {rows
                .filter((r) => `${r.key} ${r.value}`.toLowerCase().includes(filter.toLowerCase()))
                .map((r) => (
                  <div key={r.key}>
                    <dt>{r.key}</dt>
                    {r.editable && id ? (
                      <EditableHeader
                        section={section}
                        name={r.key}
                        value={r.value}
                        note={r.note}
                        onChange={(value) =>
                          c.setHeaderEdits((all) =>
                            value === undefined
                              ? clearHeader(all, id, r.key)
                              : editHeader(all, id, r.key, value),
                          )
                        }
                      />
                    ) : (
                      <dd>{r.value}</dd>
                    )}
                  </div>
                ))}
            </dl>
          </div>
        );
      })}
    </>
  );
}
