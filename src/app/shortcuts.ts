/** Global keyboard shortcuts. The listener is registered once and reads the
 * latest state and actions through a ref, so it never acts on a stale render. */
import { useEffect, useRef, type RefObject } from "react";
import type { PlotMode, Settings, SwapState, SplitPoint, Trial } from "../types";
import { RENDERING_MODES } from "../types";

export interface ShortcutContext {
  ready: boolean;
  /** A tile drag comparison is in progress: swallow keys. */
  dragging: boolean;
  swap: SwapState | null;
  splitPoint: SplitPoint | null;
  /** Copy mode is open: Escape ends it, Cmd/Ctrl A selects every cell. */
  copying: boolean;
  pane: string | null;
  /** The feature-space tool; 3D adds navigation to the L cycle. */
  tool: string;
  defaultTool?: string;
  hoverCell: number | null;
  hoveredTile: RefObject<number | null>;
  settings: Settings;
  tetNum: number;
  cutId: string;
  trial: Trial | undefined;
  trials: Trial[];
  setGrabMode: (on: boolean) => void;
  openFiles: () => void;
  operation: (type: "undo" | "redo") => void;
  copyPlot: () => void;
  /** Holding Cmd/Ctrl C for half a second opens copy mode. */
  startCopyMode: (hovered: number | null) => void;
  selectAllCopies: () => void;
  endCopyMode: () => void;
  toggleToolbar: () => void;
  exportCut: () => void;
  cancelSwap: () => void;
  /** Quick merge is on: tiles clicked merge into its target; Escape ends it. */
  quickMerging: boolean;
  endQuickMerge: () => void;
  /** Turn quick merge on (holding M, or M over no tile). */
  startQuickMerge: () => void;
  /** Merge a group into quick merge's target (M over its tile). */
  quickMergeGroup: (group: number) => void;
  startSwap: (cell: number) => void;
  /** Move a pending swap's focus to its other group box. */
  switchSwapBox: () => void;
  /** An auto-cut waits on a group: Escape cancels it and other keys are swallowed. */
  autocutPending: boolean;
  cancelAutocut: () => void;
  /** Auto-cut one group (X over its tile). */
  autocutGroup: (group: number) => void;
  /** Auto-cut as the toolbar button does (X over no tile): the lone group, or pick one. */
  startAutocut: () => void;
  /** An auto-cut is live: growing, or a draft. Other keys wait. */
  autocutLive: boolean;
  /** The live cut has stopped growing and waits as a draft. */
  autocutDraft: boolean;
  stopAutocut: () => void;
  continueAutocut: () => void;
  acceptAutocut: () => void;
  discardAutocut: () => void;
  /** Renumber groups by spike count, most first. */
  sortGroups: () => void;
  closePane: () => void;
  togglePane: (pane: "help" | "headers" | "history") => void;
  setTool: (tool: string) => void;
  update: <K extends keyof Settings>(k: K, v: Settings[K]) => void;
  selectDest: (group: number) => void;
  selectSource: (group: number, toggle: boolean) => void;
  newDestination: () => void;
  chooseTet: (n: number) => void;
  chooseTrial: (t: Trial) => void;
  /** Choose a cut of the current tetrode ("" for no cut). */
  chooseCut: (cutId: string) => void;
  showPlot: (mode: PlotMode, multiple: boolean) => void;
  toggleFeatures: () => void;
}
/** The item `delta` steps from `current` in `items`, or undefined past either end. */
function step<T>(items: T[], current: T, delta: number) {
  const i = items.indexOf(current);
  return i < 0 ? undefined : items[i + delta];
}

/** Arrow keys: up/down step through trials; left/right through the trial's
 * tetrodes (each restores its last cut); Shift-left/right through the current
 * tetrode's options, no cut first and then each cut file. */
function navigateByArrow(c: ShortcutContext, key: string, shift: boolean) {
  const delta = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
  if (!c.trial) {
    return;
  }
  if (key === "ArrowUp" || key === "ArrowDown") {
    const next = step(c.trials, c.trial, delta);
    if (next) {
      c.chooseTrial(next);
    }
    return;
  }
  if (shift) {
    const tet = c.trial.tetrodes.find((t) => t.number === c.tetNum);
    const options = ["", ...(tet?.cuts.map((cut) => cut.id) ?? [])];
    const next = step(options, c.cutId, delta);
    if (next !== undefined) {
      c.chooseCut(next);
    }
    return;
  }
  const numbers = c.trial.tetrodes
    .filter((t) => t.file)
    .map((t) => t.number)
    .sort((a, b) => a - b);
  const next = step(numbers, c.tetNum, delta);
  if (next !== undefined) {
    c.chooseTet(next);
  }
}

const ARROWS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];

const plotKeys: Record<string, PlotMode> = {
  w: "waveforms",
  r: "spatial",
  a: "sc",
  c: "direction",
  v: "speed",
  t: "ac",
  b: "phase",
};
/** How long Cmd/Ctrl C is held (through key repeats) to open copy mode, or M to open
 * quick merge. */
const COPY_HOLD_MS = 500;

export function useShortcuts(context: ShortcutContext) {
  const latest = useRef(context);
  latest.current = context;
  useEffect(() => {
    // When the current Cmd/Ctrl C press started.
    let copyPressed = 0;
    // The current M press: the tile under the pointer when it began, the timer that
    // opens quick merge if it is held, and whether it has; null when none.
    let mPress: { tile: number | null; timer: number; held: boolean } | null = null;
    const endPress = () => {
      if (mPress) {
        clearTimeout(mPress.timer);
      }
      mPress = null;
    };
    const key = (e: KeyboardEvent) => {
      const c = latest.current;
      // M acts on release (see `release`); held, it opens quick merge, whose box takes
      // the focus, so its repeats must not type there.
      if (mPress && e.key.toLowerCase() === "m") {
        e.preventDefault();
        return;
      }
      // Typing goes to the field; a tick box or radio button keeps the shortcuts.
      if (
        (e.target as HTMLElement).matches(
          'input:not([type="checkbox"],[type="radio"]),select,textarea,[contenteditable="true"]',
        )
      ) {
        return;
      }
      if (c.dragging) {
        e.preventDefault();
        return;
      }
      const cmd = e.ctrlKey || e.metaKey;
      const selection = window.getSelection();
      const selectedElement =
        selection?.anchorNode instanceof Element
          ? selection.anchorNode
          : selection?.anchorNode?.parentElement;
      if (
        cmd &&
        e.key.toLowerCase() === "c" &&
        selection &&
        !selection.isCollapsed &&
        selectedElement?.closest("[data-text-selectable]")
      ) {
        return;
      }
      if (c.copying) {
        if (e.key === "Escape") {
          e.preventDefault();
          c.endCopyMode();
        }
        if (cmd && e.key === "a") {
          e.preventDefault();
          c.selectAllCopies();
        }
        if (cmd && e.key === "c") {
          e.preventDefault();
        }
        return;
      }
      if (e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (c.swap) {
          c.switchSwapBox();
        } else {
          c.setGrabMode(true);
        }
        return;
      }
      if (c.splitPoint) {
        e.preventDefault();
        return;
      }
      if (cmd && e.key === "o") {
        e.preventDefault();
        c.openFiles();
        return;
      }
      if (cmd && e.key.toLowerCase() === "z") {
        e.preventDefault();
        c.operation(e.shiftKey ? "redo" : "undo");
        return;
      }
      if (cmd && e.key === "y") {
        e.preventDefault();
        c.operation("redo");
        return;
      }
      if (cmd && e.key === "c" && c.ready) {
        e.preventDefault();
        if (!e.repeat) {
          copyPressed = performance.now();
          c.copyPlot();
        } else if (performance.now() - copyPressed >= COPY_HOLD_MS) {
          // Repeats can arrive before copy mode renders; start it once per press.
          copyPressed = Infinity;
          c.startCopyMode(c.hoveredTile.current);
        }
        return;
      }
      if (cmd && e.key === "s") {
        e.preventDefault();
        c.exportCut();
        return;
      }
      // Browser commands (reload, close tab, back, etc.) must never fall
      // through to the unmodified plot/navigation shortcuts.
      if (cmd || e.altKey) {
        return;
      }
      if (c.swap) {
        e.preventDefault();
        if (e.key === "Escape" || (e.key.toLowerCase() === "s" && !e.repeat)) {
          c.cancelSwap();
        }
        if (e.key === "Tab") {
          c.switchSwapBox();
        }
        return;
      }
      if (c.autocutLive) {
        e.preventDefault();
        // Growing: X or Enter stops it as a draft. A draft: X grows it again, Enter
        // accepts it. Esc discards either.
        if (e.key === "Escape") {
          c.discardAutocut();
        } else if (e.repeat) {
          // Ignored.
        } else if (!c.autocutDraft && (e.key === "Enter" || e.key.toLowerCase() === "x")) {
          c.stopAutocut();
        } else if (c.autocutDraft && e.key === "Enter") {
          c.acceptAutocut();
        } else if (c.autocutDraft && e.key.toLowerCase() === "x") {
          c.continueAutocut();
        }
        return;
      }
      if (c.autocutPending) {
        e.preventDefault();
        if (e.key === "Escape") {
          c.cancelAutocut();
        }
        return;
      }
      const hovered = c.hoveredTile.current;
      if (e.key.toLowerCase() === "m" && c.ready && !e.repeat) {
        e.preventDefault();
        const press = {
          tile: hovered,
          held: false,
          timer: window.setTimeout(() => {
            press.held = true;
            latest.current.startQuickMerge();
          }, COPY_HOLD_MS),
        };
        mPress = press;
        return;
      }
      // Escape closes an open panel first.
      if (e.key === "Escape" && c.quickMerging && !c.pane) {
        c.endQuickMerge();
        return;
      }
      if (e.key === "s" && c.ready && !e.repeat && hovered !== null) {
        e.preventDefault();
        c.startSwap(hovered);
        return;
      }
      if (e.key.toLowerCase() === "x" && c.ready && !e.repeat) {
        e.preventDefault();
        if (hovered !== null) {
          c.autocutGroup(hovered);
        } else {
          c.startAutocut();
        }
        return;
      }
      // Escape closes the focused panel or leaves the 2D lasso. In 3D, L changes
      // tools; an active stroke handles Escape itself without leaving its tool.
      if (e.key === "Escape") {
        if (c.pane || (c.defaultTool !== "orbit" && c.tool !== "brush")) {
          c.closePane();
        } else {
          c.toggleToolbar();
        }
        return;
      }
      if (e.key === "k" || e.key === "?") {
        c.togglePane("help");
      }
      if (e.key === "h") {
        c.togglePane("headers");
      }
      if (e.key === "z") {
        c.togglePane("history");
      }
      if (e.key.toLowerCase() === "p" && !e.repeat) {
        e.preventDefault();
        c.update(
          "renderMode",
          RENDERING_MODES[
            (RENDERING_MODES.indexOf(c.settings.renderMode) +
              (e.shiftKey ? -1 : 1) +
              RENDERING_MODES.length) %
              RENDERING_MODES.length
          ],
        );
      }
      if (e.key.toLowerCase() === "q" && c.ready && !e.repeat) {
        e.preventDefault();
        c.toggleFeatures();
      }
      const group = c.ready && !e.repeat ? c.hoverCell : null;
      if (e.key.toLowerCase() === "e" && group !== null) {
        c.selectDest(group);
      }
      if (e.key.toLowerCase() === "f" && group !== null) {
        c.selectSource(group, e.shiftKey);
      }
      if (e.key.toLowerCase() === "l" && c.ready && !e.repeat) {
        e.preventDefault();
        const tools = c.defaultTool === "orbit" ? ["orbit", "brush", "lasso"] : ["brush", "lasso"];
        c.setTool(tools[(tools.indexOf(c.tool) + 1) % tools.length]);
      }
      if (e.key.toLowerCase() === "n" && c.ready && !e.repeat) {
        e.preventDefault();
        c.sortGroups();
      }
      if (e.key === "Enter" && c.ready) {
        e.preventDefault();
        c.newDestination();
      }
      if (/^[0-9]$/.test(e.key)) {
        c.chooseTet(Math.floor(c.tetNum / 10) * 10 + +e.key);
      }
      if (e.key === "o") {
        c.chooseTet(c.tetNum >= 10 ? c.tetNum - 10 : c.tetNum + 10);
      }
      const mode = plotKeys[e.key.toLowerCase()];
      if (mode) {
        c.showPlot(mode, e.shiftKey);
      }
      if (ARROWS.includes(e.key)) {
        // Arrows navigate recordings rather than scrolling the page.
        e.preventDefault();
        navigateByArrow(c, e.key, e.shiftKey);
      }
    };
    // A quick M press merges the group under the pointer into quick merge's target;
    // away from the tiles, it turns quick merge on.
    const release = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "m" || !mPress) {
        return;
      }
      const { held, tile } = mPress;
      endPress();
      if (held) {
        return;
      }
      if (tile !== null) {
        latest.current.quickMergeGroup(tile);
      } else {
        latest.current.startQuickMerge();
      }
    };
    // A release the page never sees (the window lost focus) ends the press unused.
    const blur = endPress;
    addEventListener("keydown", key);
    addEventListener("keyup", release);
    addEventListener("blur", blur);
    return () => {
      removeEventListener("keydown", key);
      removeEventListener("keyup", release);
      removeEventListener("blur", blur);
    };
  }, []);
}
