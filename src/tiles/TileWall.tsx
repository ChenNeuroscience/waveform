import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { WaveGPU } from "./wave-gpu";
import { LabelMark } from "../shell/TimelineIcon";
import type { TimeLabelRequest } from "../worker/protocol";
import { AnalysisPlot } from "../plots/AnalysisPlot";
import { CellStats } from "./CellStats";
import { request } from "../worker/client";
import { Superseded } from "../worker/protocol";
import { waveX, waveY, type WaveLayout } from "../plots/plot-geometry";
import { useTileGestures, type DragComparison } from "./tile-gestures";
import { swapGroups } from "./SwapPrompt";
import {
  badgeStyle,
  egfSource,
  positionSource,
  type HeaderEdits,
  type Trial,
  type ViewData,
  type AnalysisData,
  membershipKey,
  reuseParts,
  type AnalysisPart,
  type Settings,
  type PlotMode,
  type SplitPoint,
  type SwapState,
  type TileFeedback,
} from "../types";
import {
  TILE_PLOTS,
  captureAnalysisPlots,
  phaseText,
  cellStatEntries,
  type CellCapture,
  type AnalysisFrame,
} from "../app/copy-plots";
export type VisiblePlots = Record<PlotMode, boolean>;
const ROW = 124;
const STRIDE = ROW + 2;

export interface TileWallHandle {
  /** Capture cells' plots, including cells scrolled out of view. */
  capture: (cells: number[]) => Promise<CellCapture[]>;
}

/** The content size (CSS pixels) of a plot region on any rendered tile. */
function regionSize(wall: HTMLElement, selector: string) {
  const el = wall.querySelector<HTMLElement>(`.cell-tile ${selector}`);
  if (!el) {
    return null;
  }
  const style = getComputedStyle(el);
  const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Cells with tiles: populated cells, plus both halves of an open split. */
function tileCells(counts: Uint32Array, splitPoint: SplitPoint | null) {
  const split = splitPoint ? [splitPoint.source, splitPoint.source + 1] : [];
  const cells: number[] = [];
  counts.forEach((n, cell) => {
    if (n > 0 || split.includes(cell)) {
      cells.push(cell);
    }
  });
  return cells;
}

/** Tile widths from the shown plots (with `maps` rate maps: one per timeline row shown), and
 * the waveform frame within a tile. */
function tileSizes(shown: VisiblePlots, maps: number) {
  const wavePixels = shown.waveforms ? ROW * 4 : 0;
  // Direction, speed and phase side by side, over the autocorrelogram.
  const top = (shown.direction ? 96 : 0) + (shown.speed ? 24 : 0) + (shown.phase ? 24 : 0);
  const tuningWidth = shown.ac ? Math.max(128, top) : top;
  const numericWidth = (shown.spatial ? 128 * maps : 0) + tuningWidth + (shown.sc ? 128 : 0);
  const tileWidth = wavePixels + numericWidth + 3;
  // Without numeric plots the badge sits over the waveforms' right edge.
  const waveFrameWidth = numericWidth ? wavePixels : Math.max(0, wavePixels - 24);
  const waveFrameHeight = shown.waveforms ? ROW : 0;
  return {
    tuningWidth,
    numericWidth,
    tileWidth,
    tileStride: tileWidth + 2,
    waveFrameWidth,
    waveFrameHeight,
    waveFrameTop: (ROW - waveFrameHeight) / 2,
  };
}

/** Join the class names whose flags are set. */
function classNames(base: string, flags: Record<string, boolean>) {
  return [base, ...Object.keys(flags).filter((name) => flags[name])].join(" ");
}
/** What tile gestures do: select, hover, drag-compare and merge, start or adjust
 * a waveform split, pop a tile out, or pick a group for a pending swap or auto-cut. */
export interface TileActions {
  onSelect: (n: number) => void;
  onHover: (n: number | null) => void;
  onCompare: (pair: DragComparison | null) => void;
  onMerge: (a: number, b: number) => void;
  onWaveSplit: (n: number, ch: number, t: number, v: number) => void;
  onPopOut: (n: number, x: number, y: number) => void;
  /** A tile clicked while a swap or auto-cut waits on a group. */
  onPickGroup: (group: number) => void;
  /** Add or remove a cell from the copy-mode selection. */
  onCopyToggle: (cell: number) => void;
}

export function TileWall({
  data,
  settings,
  trial,
  selected,
  shown,
  splitPoint,
  swap,
  picking = false,
  cutting = null,
  mergeTarget = null,
  headerEdits,
  egfNum,
  timeLabels,
  copying,
  copyingPath = false,
  feedback,
  grabMode,
  busy,
  actions: {
    onSelect,
    onHover,
    onCompare,
    onMerge,
    onWaveSplit,
    onPopOut,
    onPickGroup,
    onCopyToggle,
  },
  ref,
}: {
  data: ViewData;
  settings: Settings;
  /** The trial, for its position file (tile rate maps and tuning). */
  trial: Trial | undefined;
  selected: number;
  shown: VisiblePlots;
  splitPoint: SplitPoint | null;
  swap: SwapState | null;
  /** An auto-cut waits on a group: a click picks the tile. */
  picking?: boolean;
  /** Quick merge's target, marked while it waits for clicks (see `picking`). */
  mergeTarget?: number | null;
  /** A live auto-cut's groups (the group it cuts and those its clusters take so far),
   * marked while other tiles fade, as for a split. */
  cutting?: number[] | null;
  headerEdits: HeaderEdits;
  /** The selected `.egf` file, for tile phase plots. */
  egfNum: number;
  /** While the timeline is on: the time-label inputs (see `timeLabelSource`) and the rows
   * shown (`timeSelections`: null for the whole trial, else a label), a rate map each. */
  timeLabels?: TimeLabelRequest & { selections: (number | null)[] };
  /** The copy-mode selection, or null outside copy mode. */
  copying: number[] | null;
  copyingPath?: boolean;
  feedback: TileFeedback | null;
  grabMode: boolean;
  busy: boolean;
  actions: TileActions;
  ref?: Ref<TileWallHandle>;
}) {
  const position = positionSource(trial, headerEdits);
  const { pos } = position;
  const lfp = egfSource(trial, egfNum);
  // Rate maps: the whole trial's, and each label's shown.
  const selections = timeLabels?.selections ?? [null];
  const total = selections.includes(null);
  const labels = selections.filter((l): l is number => l !== null);
  const timeSource = timeLabels && {
    log: timeLabels.log,
    logFile: timeLabels.logFile,
    timeRules: timeLabels.timeRules,
    timeLabelValues: labels,
  };
  // Analyses read the position, the .egf file and the time labels.
  const sources = { ...position, ...lfp, ...timeSource };
  const timeKey = JSON.stringify([timeSource?.logFile, timeSource?.timeRules, labels]);
  const scroller = useRef<HTMLDivElement>(null);
  const waveCanvas = useRef<HTMLCanvasElement>(null);

  // The scroller's size and scroll position, which decide the visible rows.
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(800);
  const [width, setWidth] = useState(800);

  // The visible tiles' analyses, by the spikes analysed (see membershipKey), as the
  // compute graph keys them: a tile shows the analysis of its current spikes, whatever
  // group number they had when analysed, so a renumbering (sort, swap or auto-cut)
  // never blanks a plot. References to what is on screen, kept only while shown. The
  // version re-renders when they change.
  const held = useRef(new Map<string, AnalysisData>());
  const [analysisVersion, setAnalysisVersion] = useState(0);

  // Hover glow and post-edit jiggle overlays, drawn in the page layer.
  const [hovered, setHovered] = useState<number | null>(null);
  const [glows, setGlows] = useState<{ cell: number; rect: DOMRect }[]>([]);
  const [jiggles, setJiggles] = useState<{ cell: number; image: string; rect: DOMRect }[]>([]);
  const playedFeedback = useRef("");

  // The waveform renderer, recreated when waveforms are toggled, and the
  // render key it last completed (for "ready" and the jiggle capture).
  const gpu = useRef<WaveGPU | null>(null);
  const [gpuGeneration, setGpuGeneration] = useState(0);
  const [wavesDone, setWavesDone] = useState("");

  const all = tileCells(data.counts, splitPoint);
  // The groups picked for a pending swap, marked until it is done.
  const groupCount = data.counts.length;
  const swapping = useMemo(() => (swap ? swapGroups(swap, groupCount) : []), [swap, groupCount]);
  const {
    tuningWidth,
    numericWidth,
    tileWidth,
    tileStride,
    waveFrameWidth,
    waveFrameHeight,
    waveFrameTop,
  } = tileSizes(shown, selections.length);
  const columns = Math.max(1, Math.floor((width - 4) / tileStride));
  const totalRows = Math.ceil(all.length / columns);
  // Render one row above and a few below the viewport.
  const startRow = Math.max(0, Math.min(totalRows - 1, Math.floor(scroll / STRIDE) - 1));
  const start = startRow * columns;
  const visible = all.slice(start, start + (Math.ceil(height / STRIDE) + 3) * columns);
  const visibleRows = Math.ceil(visible.length / columns);
  const layout: WaveLayout = {
    columns,
    tileStride,
    rowStride: STRIDE,
    waveWidth: waveFrameWidth,
    waveHeight: waveFrameHeight,
    top: waveFrameTop,
    inset: 2,
  };
  const signature = visible.join(",");
  const waveScope = `${data.session}|${data.revision}`;
  const waveKey = `${waveScope}|${signature}|${settings.renderMode}|${waveFrameWidth}`;
  const wavesReady = wavesDone === waveKey;
  // Cancels in-flight tile gestures whenever the cut or anything analyses read changes.
  const scope = `${data.session}|${data.revision}|${JSON.stringify([position.posFile, position.ppm, position.sync, lfp.egfFile, settings, shown.sc])}|${timeKey}`;
  // Only the parts of the plots that are on (the stats line shows only their peaks).
  const parts: AnalysisPart[] = [
    ...(shown.spatial && total ? (["spatial"] as const) : []),
    ...(shown.spatial && total && settings.renderMode === "drift"
      ? (["spatialDrift"] as const)
      : []),
    ...(shown.spatial && labels.length ? (["labelSpatial"] as const) : []),
    ...(shown.direction ? (["direction"] as const) : []),
    ...(shown.sc ? (["sc"] as const) : []),
    ...(shown.speed ? (["speed"] as const) : []),
    ...(shown.ac ? (["ac"] as const) : []),
    ...(shown.phase ? (["phase"] as const) : []),
  ];
  /** The held analysis of a cell's current spikes, if any. */
  const analysisFor = (cell: number) => held.current.get(membershipKey(data, cell));
  const gestures = useTileGestures({
    splitSource: splitPoint?.source,
    grab: grabMode,
    busy: busy || !!swap || picking || !!copying,
    scope: `${scope}|${tileStride}|${columns}`,
    onSelect,
    onCompare,
    onMerge,
    onSplit: onWaveSplit,
    onPopOut,
    snapshot: (n) =>
      captureTile(n, `Cell ${n}`, {
        header: false,
        details: false,
        transparentBadge: true,
      })?.toDataURL(),
  });
  // Asks for every cell's analysis afresh (unbatched, so the visible tiles' requests
  // aren't superseded; unchanged values aren't recomputed), so a copy made just after a
  // setting changes can't use a tile's older one. Draws each plot off-screen at its tile size.
  const capture = async (cells: number[]): Promise<CellCapture[]> => {
    const renderer = shown.waveforms ? gpu.current : null;
    const results = await Promise.all(
      cells.map((cell) =>
        request("analysis", {
          session: data.session,
          cell,
          ...sources,
          settings,
          parts,
        }),
      ),
    );
    const fetched = new Map(results.map((result) => [result.cell, result]));
    await renderer?.whenLoaded();
    if (renderer && (renderer !== gpu.current || renderer.scene?.data !== data)) {
      throw new Superseded("Recording changed before the clipboard capture completed.");
    }
    const wall = scroller.current!;
    const frames: AnalysisFrame[] = TILE_PLOTS.flatMap(({ mode, selector, name }) => {
      const size = shown[mode] && regionSize(wall, selector);
      const own: AnalysisFrame[] = size ? [{ mode, name, ...size }] : [];
      if (mode !== "spatial" || !shown.spatial) {
        return own;
      }
      // Each time label's map, after the whole trial's.
      const labelSize = regionSize(wall, ".tile-label-spatial");
      return labelSize
        ? [
            ...own,
            ...labels.map((label) => ({
              mode,
              name: `Spatial rate map, timeline label ${label}`,
              ...labelSize,
              label,
            })),
          ]
        : own;
    });
    return cells.map((cell) => {
      const a = fetched.get(cell);
      const spikes = data.counts[cell];
      const plots = captureAnalysisPlots(a, spikes, !!pos, settings, frames);
      const waves = renderer?.capture(cell);
      if (waves) {
        plots.unshift({ mode: "waveforms", name: "Waveforms", canvas: waves });
      }
      return { cell, spikes, stats: cellStatEntries(a, !!pos, spikes, shown), plots };
    });
  };
  useImperativeHandle(ref, () => ({ capture }));
  // The scroller clips ordinary shadows. Paint only the halo in the page layer,
  // above the toolbar, while leaving the shared waveform canvas unobstructed.
  useLayoutEffect(() => {
    const highlighted = new Set([
      ...swapping,
      gestures.target ?? (gestures.dragging === null ? hovered : null),
    ]);
    setGlows(
      [...highlighted].flatMap((cell) => {
        if (cell == null) {
          return [];
        }
        const row = scroller.current?.querySelector<HTMLElement>(`.cell-tile[data-cell="${cell}"]`);
        return row ? [{ cell, rect: row.getBoundingClientRect() }] : [];
      }),
    );
  }, [
    hovered,
    gestures.dragging,
    gestures.target,
    scroll,
    width,
    height,
    signature,
    tileStride,
    swapping,
  ]);
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      setHeight(scroller.current!.clientHeight);
      setWidth(scroller.current!.clientWidth);
    });
    ro.observe(scroller.current!);
    return () => ro.disconnect();
  }, []);
  // The selection when the wall last scrolled to it: a renumbering (an auto-cut, sort
  // or swap) carries the selection to another number with the same spikes, which
  // isn't a new selection to scroll to.
  const selectedKey = membershipKey(data, selected);
  const lastSelected = useRef({ cell: selected, key: selectedKey, session: data.session });
  useEffect(() => {
    const last = lastSelected.current;
    lastSelected.current = { cell: selected, key: selectedKey, session: data.session };
    const renumbered =
      last.cell !== selected && last.key === selectedKey && last.session === data.session;
    const index = all.indexOf(selected);
    const row = Math.floor(index / columns);
    const el = scroller.current!;
    if (
      !renumbered &&
      index >= 0 &&
      (row * STRIDE < el.scrollTop || (row + 1) * STRIDE > el.scrollTop + el.clientHeight)
    ) {
      el.scrollTop = row * STRIDE;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll only when the selection, cut or column count changes, not as cells are added
  }, [selected, data.session, columns]);
  // Whenever anything an analysis reads might have changed, asks again for every visible
  // cell; unchanged values aren't recomputed, and keep their objects.
  useEffect(() => {
    let current = true;
    const batch = crypto.randomUUID();
    Promise.all(
      visible.map((cell) =>
        request("analysis", {
          session: data.session,
          cell,
          ...sources,
          settings,
          parts,
          batch,
        }),
      ),
    )
      .then((results) => {
        if (!current) {
          return;
        }
        // Each is held by the spikes the worker actually analysed, which can differ from
        // this render's data if an edit was processed first (see analysisFor), and keeps
        // the parts already held for those spikes.
        const next = new Map<string, AnalysisData>();
        for (const result of results) {
          if (result.membership) {
            const previous = held.current.get(result.membership) ?? null;
            next.set(result.membership, reuseParts(previous, result));
          }
        }
        held.current = next;
        setAnalysisVersion((v) => v + 1);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- visible follows signature; position follows trial and headerEdits; parts follow the shown plots
  }, [
    signature,
    data,
    trial,
    headerEdits,
    settings,
    shown.spatial,
    shown.direction,
    shown.sc,
    shown.speed,
    shown.ac,
    shown.phase,
    egfNum,
    timeKey,
  ]);
  useEffect(() => {
    if (!shown.waveforms || !waveCanvas.current) {
      return;
    }
    const g = new WaveGPU(
      waveCanvas.current,
      (asset, first, count) =>
        request("wave_batch", {
          asset,
          first,
          count,
        }).then((r) => r.waves),
      setWavesDone,
    );
    gpu.current = g;
    setGpuGeneration((n) => n + 1);
    return () => {
      g.dispose();
      gpu.current = null;
    };
  }, [shown.waveforms]);
  useEffect(() => {
    gpu.current?.update({
      data,
      cells: visible,
      layout,
      mode: settings.renderMode,
      readyKey: waveKey,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- waveKey covers the visible cells, colour mode and frame width
  }, [data, waveKey, columns, tileStride, gpuGeneration]);
  const waveWidth = shown.waveforms ? `${ROW * 4}px` : "0px";
  useEffect(() => {
    setJiggles([]);
  }, [scroll, width, height, scope]);
  useEffect(() => {
    if (
      !feedback ||
      feedback.id === playedFeedback.current ||
      feedback.session !== data.session ||
      feedback.revision !== data.revision ||
      (shown.waveforms && !wavesReady)
    ) {
      return;
    }
    // Capture only the updated, visible result tiles after their cached plots
    // are ready. Animate these small composites; the population stays on the GPU.
    const focused = scroller.current?.querySelector<HTMLElement>(
      `.cell-tile[data-cell="${selected}"]`,
    );
    if (!focused || feedback.cells.some((cell) => visible.includes(cell) && !analysisFor(cell))) {
      return;
    }
    const tiles = feedback.cells.flatMap((cell) => {
      const row = scroller.current?.querySelector<HTMLElement>(`.cell-tile[data-cell="${cell}"]`);
      const image =
        row &&
        captureTile(cell, "", {
          header: false,
          details: false,
          transparentBadge: true,
        });
      return row && image
        ? [
            {
              cell,
              image: image.toDataURL(),
              rect: row.getBoundingClientRect(),
            },
          ]
        : [];
    });
    if (tiles.length) {
      playedFeedback.current = feedback.id;
      setJiggles(tiles);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- analysisFor and visible change with the listed analysisVersion, data and scope
  }, [
    feedback,
    data,
    analysisVersion,
    wavesReady,
    scope,
    signature,
    selected,
    settings.renderMode,
    shown.waveforms,
  ]);
  const isSplitTile = (cell: number) =>
    !!splitPoint && [splitPoint.source, splitPoint.source + 1].includes(cell);
  // The split gate to mark on a tile: the open split (or its live drag) on both
  // halves, or a right-drag starting a split on this tile.
  const splitMarker = (cell: number) => {
    const point = isSplitTile(cell)
      ? gestures.split || splitPoint!
      : gestures.split?.cell === cell
        ? gestures.split
        : null;
    if (!point) {
      return null;
    }
    return {
      ...point,
      x: waveX(point.channel, point.sample) * waveFrameWidth,
      y: waveFrameTop + waveY(point.threshold) * waveFrameHeight,
    };
  };
  // While a swap or auto-cut is pending or in copy mode, a click picks the tile
  // instead of acting.
  const pressTile = (e: React.PointerEvent<HTMLElement>, cell: number) => {
    if (swap || picking || copying) {
      e.preventDefault();
      return;
    }
    gestures.begin(e, cell);
  };
  const clickTileCapture = (e: React.MouseEvent, cell: number) => {
    if (!swap && !picking && !copying) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (copying) {
      onCopyToggle(cell);
    } else {
      onPickGroup(cell);
    }
  };
  const enterTile = (cell: number) => {
    setHovered(cell);
    if (gestures.dragging === null && !grabMode && (!splitPoint || isSplitTile(cell))) {
      onHover(cell);
    }
  };
  const leaveTile = () => {
    setHovered(null);
    if (gestures.dragging === null) {
      onHover(null);
    }
  };
  // Where the pointer last was. An edit can put another tile (or none) under a still
  // pointer, which the browser reports only once it moves; so after each new view, the
  // tile under it is hovered again. (Tracked on the window: an overlay such as the
  // auto-cut dialog makes the wall see the pointer leave.)
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const move = (e: PointerEvent) => (pointer.current = { x: e.clientX, y: e.clientY });
    addEventListener("pointermove", move);
    return () => removeEventListener("pointermove", move);
  }, []);
  useEffect(() => {
    const p = pointer.current;
    const wall = scroller.current?.getBoundingClientRect();
    if (!p || !wall || p.x < wall.left || p.x > wall.right || p.y < wall.top || p.y > wall.bottom) {
      return;
    }
    // Look under any overlay still closing, such as the auto-cut dialog.
    const tile = document
      .elementsFromPoint(p.x, p.y)
      .map((el) => el.closest<HTMLElement>(".cell-tile"))
      .find((el) => el);
    const cell = tile?.dataset.cell;
    if (cell !== undefined) {
      enterTile(Number(cell));
    } else if (hovered !== null) {
      leaveTile();
    }
    // Only a new view moves tiles under the pointer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  return (
    <div
      className="tile-wall"
      data-splitting={splitPoint ? splitPoint.source : undefined}
      data-dragging={gestures.dragging ?? undefined}
      data-swapping={swap ? swapping.join(" ") : undefined}
      data-copying={copying ? "" : undefined}
      ref={scroller}
      onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
      aria-label="Cell tile wall"
    >
      <div className="tile-spacer" style={{ height: totalRows * STRIDE, minWidth: tileWidth + 4 }}>
        <div
          className="tile-window"
          style={{
            top: startRow * STRIDE,
            height: visibleRows * STRIDE,
            width: columns * tileStride,
          }}
        >
          {shown.waveforms && (
            <canvas
              data-colour-mode={settings.renderMode}
              data-density={settings.renderMode === "density" && wavesReady ? "ready" : "pending"}
              data-waves={wavesReady ? "ready" : "pending"}
              ref={waveCanvas}
              className="tile-wave-canvas"
              style={{ width: columns * tileStride }}
              aria-label="Cell waveform tile wall"
            />
          )}
          {visible.map((cell, i) => {
            const a = analysisFor(cell);
            // The split pair, auto-cut groups or copy selection is marked; other tiles fade.
            const marked =
              isSplitTile(cell) ||
              !!cutting?.includes(cell) ||
              cell === mergeTarget ||
              !!copying?.includes(cell);
            const marker = splitMarker(cell);
            const dragOrigin = gestures.dragging === cell || gestures.settling?.source === cell;
            return (
              <section
                key={cell}
                className={classNames("cell-tile", {
                  selected: selected === cell,
                  "swap-source": swapping.includes(cell),
                  "merge-target": gestures.target === cell,
                  "tile-muted": (!!splitPoint || !!cutting || !!copying) && !marked,
                  "tile-marked": marked && !(copying && copyingPath),
                  "drag-origin": dragOrigin,
                })}
                data-cell={cell}
                style={{
                  top: Math.floor(i / columns) * STRIDE,
                  left: (i % columns) * tileStride,
                  width: tileWidth,
                  height: ROW,
                }}
                onPointerDown={(e) => pressTile(e, cell)}
                onClickCapture={(e) => clickTileCapture(e, cell)}
                onContextMenu={(e) => {
                  // Right-drag on waveforms starts a split, not the context menu.
                  if ((e.target as HTMLElement).closest(".tile-waves")) {
                    e.preventDefault();
                  }
                }}
                onPointerEnter={() => enterTile(cell)}
                onPointerLeave={leaveTile}
              >
                <div
                  className="tile-waves"
                  data-plot-width={waveFrameWidth}
                  data-plot-height={waveFrameHeight}
                  data-plot-top={waveFrameTop}
                  style={{ width: waveWidth }}
                >
                  {shown.waveforms && marker && (
                    <svg className="wave-split-marker">
                      <line x1={marker.x} x2={marker.x} y1="0" y2="100%" />
                      <line x1="0" x2="100%" y1={marker.y} y2={marker.y} />
                      <text x="4" y="14">
                        {`Ch ${marker.channel + 1} · sample ${marker.sample} · ${marker.threshold}`}
                      </text>
                    </svg>
                  )}
                </div>
                <div className="tile-numeric-plots" style={{ width: numericWidth }}>
                  {shown.spatial && total && (
                    <div
                      // With label maps beside it, shrunk to match them (under an empty strip).
                      className={classNames("tile-spatial", { "with-marks": labels.length > 0 })}
                      style={{ paddingRight: labels.length || tuningWidth || shown.sc ? 2 : 24 }}
                      title={`Spatial peak: ${a?.peak.toFixed(2) || "—"} Hz`}
                    >
                      {a && pos ? (
                        <AnalysisPlot
                          data={a}
                          mode="spatial"
                          maxRate={settings.maxRate}
                          rateMapSteps={settings.rateMapSteps}
                          drift={settings.renderMode === "drift"}
                          compact
                        />
                      ) : (
                        <span className="plot-unavailable">{pos ? "…" : "No .pos"}</span>
                      )}
                    </div>
                  )}
                  {shown.spatial &&
                    labels.map((label, k) => {
                      // Matched by label, so a map's slot doesn't show another's while asked.
                      const map = a?.labelSpatial?.find((m) => m.label === label);
                      const last = k === labels.length - 1 && !tuningWidth && !shown.sc;
                      return (
                        <div
                          key={label}
                          className="tile-spatial tile-label-spatial with-marks"
                          style={{ paddingRight: last ? 24 : 2 }}
                          title={`Timeline label ${label} only · spatial peak: ${map?.peak.toFixed(2) || "—"} Hz`}
                        >
                          {a && map && pos ? (
                            <AnalysisPlot
                              data={{ ...a, ...map }}
                              mode="spatial"
                              maxRate={settings.maxRate}
                              rateMapSteps={settings.rateMapSteps}
                              compact
                            />
                          ) : (
                            <span className="plot-unavailable">
                              {!pos ? "No .pos" : a?.labelSpatial && !map ? "Not labelled" : "…"}
                            </span>
                          )}
                          {/* Centred over the map, which the padding sets in from the edges. */}
                          <div className="label-mark-row" style={{ right: last ? 24 : 2 }}>
                            <LabelMark label={label} />
                          </div>
                        </div>
                      );
                    })}
                  {shown.sc && (
                    <div
                      className="tile-sc"
                      style={{ paddingRight: tuningWidth ? 2 : 24 }}
                      title="Spatial autocorrelation: jet palette, −1 to +1; blank where overlap is insufficient"
                    >
                      {a && pos ? (
                        <AnalysisPlot data={a} mode="sc" maxRate={0} compact />
                      ) : (
                        <span className="plot-unavailable">{pos ? "…" : "No .pos"}</span>
                      )}
                    </div>
                  )}
                  {(shown.direction || shown.speed || shown.ac || shown.phase) && (
                    <div className="tile-tuning" style={{ width: tuningWidth }}>
                      <div className="tile-tuning-top">
                        {shown.direction && (
                          <div
                            className="tile-direction"
                            style={{ paddingRight: shown.speed || shown.phase ? 0 : 24 }}
                          >
                            {a && pos && (
                              <AnalysisPlot data={a} mode="direction" maxRate={0} compact />
                            )}
                          </div>
                        )}
                        {shown.speed && (
                          <div className="tile-speed">
                            {a && pos && <AnalysisPlot data={a} mode="speed" maxRate={0} compact />}
                          </div>
                        )}
                        {shown.phase && (
                          <div
                            className="tile-phase"
                            title={
                              a?.phase?.length
                                ? `Spike phase of the band-passed LFP: 0 (peaks, top) to 2π; circular mean ${phaseText(a.phaseMean ?? 0)}`
                                : "No LFP in this trial"
                            }
                          >
                            {a?.phase?.length ? (
                              <AnalysisPlot data={a} mode="phase" maxRate={0} compact />
                            ) : (
                              !lfp.egf && <span className="plot-unavailable">No LFP</span>
                            )}
                          </div>
                        )}
                      </div>
                      {shown.ac && (
                        <div className="tile-ac">
                          {a && <AnalysisPlot data={a} mode="ac" maxRate={0} compact />}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="tile-badge">
                  <button
                    aria-label={`Select cell ${cell}`}
                    title={`Cell ${cell}${cell === 0 ? " (noise)" : ""}`}
                    style={badgeStyle(cell)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(cell);
                    }}
                  >
                    {cell}
                  </button>
                </div>
                {dragOrigin && (
                  <div
                    className="tile-drag-placeholder"
                    aria-label={`Original location of cell ${cell}`}
                  >
                    {gestures.dragging === cell ? `[group ${cell}]` : ""}
                  </div>
                )}
                {jiggles.some((tile) => tile.cell === cell) && <div className="tile-edit-cover" />}
                <CellStats entries={cellStatEntries(a, !!pos, data.counts[cell], shown)} />
              </section>
            );
          })}
        </div>
      </div>
      {glows.map(({ cell, rect: glow }) =>
        createPortal(
          <div
            className={`tile-hover-glow ${jiggles.some((tile) => tile.cell === cell) ? "tile-result-jiggle" : ""}`}
            data-cell={cell}
            aria-hidden="true"
            style={{
              zIndex: gestures.target === null ? 90 : 1001,
              left: glow.x,
              top: glow.y,
              width: glow.width,
              height: glow.height,
            }}
          />,
          document.body,
          `glow-${cell}`,
        ),
      )}
      {jiggles.map((tile) =>
        createPortal(
          <div
            key={tile.cell}
            className="tile-edit-jiggle tile-result-jiggle"
            data-cell={tile.cell}
            aria-hidden="true"
            onAnimationEnd={() =>
              setJiggles((current) => current.filter((t) => t.cell !== tile.cell))
            }
            style={{
              left: tile.rect.x,
              top: tile.rect.y,
              width: tile.rect.width,
              height: tile.rect.height,
            }}
          >
            <img src={tile.image} alt="" />
            <span className="tile-drag-badge" style={badgeStyle(tile.cell)}>
              {tile.cell}
            </span>
          </div>,
          document.body,
          `jiggle-${tile.cell}`,
        ),
      )}
      {!all.length && <div className="no-cells">No matching cells.</div>}
      {[gestures.ghost, gestures.settling].map(
        (tile, i) =>
          tile && (
            <div
              key={i}
              className={`tile-drag-ghost ${tile.snapped ? "snapped" : ""} ${i === 1 ? "returning" : ""}`}
              aria-label={
                i === 1 ? `Returning cell ${tile.source}` : `Dragging cell ${tile.source}`
              }
              data-source={tile.source}
              data-target={tile.snapped ? gestures.target : undefined}
              style={{
                left: tile.x,
                top: tile.y,
                width: tile.width,
                height: tile.height,
              }}
            >
              <img className="tile-drag-image" alt="" src={tile.image} draggable={false} />
              <span className="tile-drag-badge" style={badgeStyle(tile.source)}>
                {tile.source}
              </span>
            </div>
          ),
      )}
    </div>
  );
}
export function captureTile(
  cell: number,
  title: string,
  options: {
    header?: boolean;
    details?: boolean;
    transparentBadge?: boolean;
  } = {},
): HTMLCanvasElement | undefined {
  const row = document.querySelector<HTMLElement>(`.cell-tile[data-cell="${cell}"]`);
  const waves = document.querySelector<HTMLCanvasElement>(".tile-wave-canvas");
  if (!row) {
    return;
  }
  const rect = row.getBoundingClientRect();
  const dpr = Math.min(2, devicePixelRatio || 1);
  const heading = options.header === false ? 0 : 28;
  const canvas = document.createElement("canvas");
  canvas.width = rect.width * dpr;
  canvas.height = (rect.height + heading) * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, rect.width - (options.transparentBadge ? 24 : 0), rect.height + heading);
  ctx.fillStyle = "black";
  ctx.font = "11px Arial";
  if (heading) {
    ctx.fillText(title, 6, 17);
  }
  const waveRegion = row.querySelector<HTMLElement>(".tile-waves")!;
  if (waves && waveRegion.clientWidth) {
    const w = waves.getBoundingClientRect();
    const region = waveRegion.getBoundingClientRect();
    const sx = waves.width / w.width;
    const sy = waves.height / w.height;
    ctx.drawImage(
      waves,
      (region.left - w.left) * sx,
      (rect.top - w.top) * sy,
      region.width * sx,
      rect.height * sy,
      region.left - rect.left,
      heading,
      region.width,
      rect.height,
    );
  }
  for (const c of row.querySelectorAll<HTMLCanvasElement>("canvas")) {
    const b = c.getBoundingClientRect();
    ctx.drawImage(c, b.left - rect.left, b.top - rect.top + heading, b.width, b.height);
  }
  const caption = row.querySelector<HTMLElement>(".tile-caption");
  if (options.details !== false && caption && getComputedStyle(caption).visibility !== "hidden") {
    const info = caption.getBoundingClientRect();
    ctx.fillStyle = "#ffffffe8";
    ctx.fillRect(info.left - rect.left, info.top - rect.top + heading, info.width, info.height);
    ctx.font = "14px Arial";
    ctx.fillStyle = "#222";
    for (const [i, line] of [...caption.querySelectorAll("span")].entries()) {
      ctx.fillText(
        line.textContent || "",
        info.left - rect.left + 6,
        info.top - rect.top + heading + 17 + i * 18,
      );
    }
  }
  if (options.transparentBadge) {
    ctx.clearRect(rect.width - 24, heading, 24, 24);
  }
  return canvas;
}
