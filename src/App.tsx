import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toolbar } from "./shell/Toolbar";
import { RenderingToggles } from "./shell/RenderingToggles";
import { FilesPane } from "./shell/FilesPane";
import { PositionPane } from "./shell/PositionPane";
import { FeaturePane, type Painting } from "./shell/FeaturePane";
import { StartScreen } from "./shell/StartScreen";
import { Notice } from "./shell/Notice";
import { FileInputs } from "./shell/FileInputs";
import { Divider, usePaneLayout } from "./shell/panes";
import { pickSwapGroup, SwapPrompt } from "./tiles/SwapPrompt";
import { AutocutPrompt } from "./tiles/AutocutPrompt";
import { mergeTargetOf, QuickMergePrompt } from "./tiles/QuickMergePrompt";
import { TilePrompt } from "./tiles/TilePrompt";
import type { DragComparison } from "./tiles/tile-gestures";
import { FloatingWindow } from "./shell/FloatingWindow";
import {
  TileWall,
  type TileActions,
  type TileWallHandle,
  type VisiblePlots,
} from "./tiles/TileWall";
import { PanelTopOpen } from "lucide-react";
import { CutDownloads, cutDownloadKey, writeCutDrag } from "./app/cut-downloads";
import { clearPreferences, usePreference, restoreSettings } from "./preferences";
import { useRecordingHistory, type RecordingSelection } from "./app/navigation";
import { cancelAutocut, request } from "./worker/client";
import {
  AUTOCUT_MIN_SPIKES,
  fileId,
  type Header,
  type HeaderEdits,
  defaultSettings,
  type Settings,
  type Trial,
  type Tetrode,
  type CutFile,
  type ViewData,
  type ViewMessage,
  type PlotMode,
  type SplitPoint,
  type SwapState,
  type TileFeedback,
  type FeatureMode,
  type FeatureProjection,
} from "./types";
import { Superseded, type AutocutRequest, type EditRequest } from "./worker/protocol";
import { TOOL_PANELS, type PanelContext, type PanelName } from "./shell/panels";
import { headersChanged } from "./shell/header-edits";
import { useShortcuts } from "./app/shortcuts";
import { useAnalyses } from "./app/analyses";
import { useLfp } from "./app/lfp";
import { useCopies } from "./app/copies";
import { useFeatureSpace } from "./app/features";
import { useSplit } from "./app/split";
import { CopyWindow } from "./shell/CopyWindow";
import { TimelinePane } from "./shell/TimelinePane";
import { useLabelPath, useTimeLabels } from "./app/time-labels";
import {
  defaultTimeLabels,
  logFiles,
  timeLabelSource,
  timeSelections,
  validTimeLabels,
  type TimeLabelConfig,
} from "./app/time-label-config";
import { GrabOutline } from "./shell/GrabOutline";
import { downloadBlob, organiseFiles, parseHeader } from "./files";
function readSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem("waveform-desktop-settings") || "{}");
    return restoreSettings(saved);
  } catch {
    return defaultSettings;
  }
}
type Pane = PanelName | null;

/** The worker session key for a tetrode and cut. */
function sessionKey(tet: Tetrode, cutId: string) {
  return `${tet.id}|${fileId(tet.file!)}|${cutId || "unsorted"}`;
}

/** Plot visibility showing only `mode` (a plain click or key, without Shift). */
function onlyPlot(mode: PlotMode): VisiblePlots {
  return {
    waveforms: false,
    spatial: false,
    direction: false,
    speed: false,
    ac: false,
    sc: false,
    phase: false,
    [mode]: true,
  };
}

/** The painting sources after clicking `group`: replace, or toggle with Shift. */
function nextSources(current: number[], group: number, toggle: boolean) {
  if (!toggle) {
    return [group];
  }
  return current.includes(group) ? current.filter((n) => n !== group) : [...current, group];
}

/** A cut file name for a new local cut that doesn't clash with existing cuts. */
function editedCutName(trial: Trial, tet: Tetrode) {
  for (let n = 1; ; n++) {
    const name = `${trial.name}_${tet.number} edited${n > 1 ? ` ${n}` : ""}.cut`;
    if (!tet.cuts.some((c) => c.name === name)) {
      return name;
    }
  }
}

/** The trials with a local cut added (or replaced) on one tetrode. */
function withLocalCut(
  trials: Trial[],
  trialId: string | undefined,
  tetId: string | undefined,
  cut: { id: string; name: string },
  revision: number,
): Trial[] {
  const local: CutFile = { ...cut, file: new File([], cut.name), local: true, revision };
  return trials.map((t) =>
    t.id !== trialId
      ? t
      : {
          ...t,
          tetrodes: t.tetrodes.map((e) =>
            e.id !== tetId ? e : { ...e, cuts: [...e.cuts.filter((c) => c.id !== cut.id), local] },
          ),
        },
  );
}

/** Every file in a drop, walking dropped folders and keeping relative paths. */
async function droppedFiles(transfer: DataTransfer) {
  const entries = Array.from(transfer.items)
    .map((i) => i.webkitGetAsEntry?.())
    .filter(Boolean);
  if (!entries.length) {
    return Array.from(transfer.files);
  }
  const files: File[] = [];
  const walk = async (entry: any, prefix = ""): Promise<void> => {
    if (entry.isFile) {
      const file: File = await new Promise((resolve, reject) => entry.file(resolve, reject));
      Object.defineProperty(file, "webkitRelativePath", { value: prefix + file.name });
      files.push(file);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch: any[] = await new Promise((resolve, reject) =>
          reader.readEntries(resolve, reject),
        );
        if (!batch.length) {
          break;
        }
        for (const child of batch) {
          await walk(child, `${prefix}${entry.name}/`);
        }
      }
    }
  };
  for (const entry of entries) {
    await walk(entry);
  }
  return files;
}

export default function App() {
  // Imported files, and the selected trial → tetrode → cut.
  const [trials, setTrials] = useState<Trial[]>([]);
  const [trialId, setTrialId] = useState("");
  const [tetNum, setTetNum] = useState(1);
  const [cutId, setCutId] = useState("");
  // The selected .egf file, by number: kept when switching trials, even where a trial doesn't
  // have it (it shows as missing), until another is chosen.
  const [egfNum, setEgfNum] = useState(1);

  // The loaded recording (from the worker) and what the position pane shows.
  const [data, setData] = useState<ViewData | null>(null);

  // Settings, the selected cell, and the feature-space painting tool
  // (destination ← sources), plus which plots each tile shows.
  const [settings, setSettings] = useState<Settings>(readSettings);
  const [cell, setCell] = useState(1);
  const [sources, setSources] = useState<number[]>([1]);
  const [dest, setDest] = useState(2);
  const [feature3D, setFeature3D] = usePreference("cluster-3d", false);
  const [tool, setTool] = useState(() => (feature3D ? "orbit" : "brush"));
  const [featurePreference, setFeatureMode] = usePreference<FeatureMode>(
    "feature-mode",
    "amplitudes",
  );
  const featureMode = featurePreference === "pca" ? "pca" : "amplitudes";
  const featureSpace = useFeatureSpace(data, featureMode, settings.pcaSamples);
  const [shown, setShown] = usePreference<VisiblePlots>("plots", {
    waveforms: true,
    spatial: true,
    direction: true,
    speed: true,
    ac: true,
    sc: false,
    phase: false,
  });

  // The toolbar (Esc hides and shows it), tool windows (the focused one is `pane`)
  // and floating plot copies.
  const [toolbar, setToolbar] = usePreference("toolbar", true);
  const [pane, setPane] = useState<Pane>(null);
  const [panels, setPanels] = useState<PanelName[]>([]);
  const [headerEdits, setHeaderEdits] = useState<HeaderEdits>({});
  // Space held: clicking a plot copies it.
  const [grabMode, setGrabMode] = useState(false);
  // Whether this window has keyboard focus (shortcuts only reach a focused window).
  const [focused, setFocused] = useState(() => document.hasFocus());

  // Tile interactions: hover, drag-to-compare (with the target's analysis),
  // an open waveform split, a pending swap, and the jiggle after an edit.
  const [hoverCell, setHoverCell] = useState<number | null>(null);
  const [dragComparison, setDragComparison] = useState<DragComparison | null>(null);
  const [splitPoint, setSplitPoint] = useState<SplitPoint | null>(null);
  const [swap, setSwap] = useState<SwapState | null>(null);
  const [tileFeedback, setTileFeedback] = useState<TileFeedback | null>(null);

  // Status: busy/progress for worker operations, error and notice banners, and
  // whether files are being dragged over the page.
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [notice, setNoticeText] = useState("");
  const [noticeIsError, setNoticeIsError] = useState(false);
  const setNotice = useCallback((message: string) => {
    setNoticeText(message);
    setNoticeIsError(false);
  }, []);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTimedNotice = (message: string, isError = false) => {
    clearTimeout(noticeTimer.current);
    setNoticeText(message);
    setNoticeIsError(isError);
    noticeTimer.current = setTimeout(() => {
      setNoticeText((current) => (current === message ? "" : current));
    }, 5000);
  };
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  const [drag, setDrag] = useState(false);
  // Bumped when a cut file finishes preparing, to re-render its export-ready marker.
  const [, setDownloadVersion] = useState(0);

  // The timeline pane (the toolbar's timeline toggle), between the position and feature panes.
  const [timeline, setTimeline] = usePreference("timeline-pane", false);
  const panes = usePaneLayout(timeline);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // Bumped per recording load; async edits, loads and progress updates compare
  // their captured value so replies for a previous recording are ignored.
  const loadGen = useRef(0);
  // The last cut chosen on each tetrode, restored when returning to it.
  const lastCuts = useRef(new Map<string, string>());
  // Sessions with unexported edits, for the leave-page warning.
  const dirtySessions = useRef(new Set<string>());
  const cutDownloads = useRef(new CutDownloads());
  // The tile under the pointer (for S to swap), without re-rendering on hover.
  const hoveredTile = useRef<number | null>(null);
  const positionHovered = useRef(false);
  const tileWall = useRef<TileWallHandle>(null);

  // Show only the chosen plot; with Shift, toggle it among the others.
  const showPlot = (mode: PlotMode, multiple: boolean) => {
    setShown((s) => (multiple ? { ...s, [mode]: !s[mode] } : onlyPlot(mode)));
  };
  const trial = trials.find((t) => t.id === trialId);
  const tet = trial?.tetrodes.find((t) => t.number === tetNum);
  const cut = tet?.cuts.find((c) => c.id === cutId);
  // The loaded data matches the selection and no operation is running.
  const ready = !!data && !busy && !!tet?.file && data.session === sessionKey(tet, cutId);

  useEffect(() => () => cutDownloads.current.dispose(), []);
  useEffect(() => {
    document.title = trial ? `${trial.name} [Waveform]` : "Waveform";
  }, [trial]);
  useEffect(() => {
    localStorage.setItem("waveform-desktop-settings", JSON.stringify(settings));
  }, [settings]);
  useEffect(() => {
    if (data?.dirty) {
      dirtySessions.current.add(data.session);
    }
    const f = (e: BeforeUnloadEvent) => {
      if (dirtySessions.current.size) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    addEventListener("beforeunload", f);
    return () => removeEventListener("beforeunload", f);
  }, [data?.dirty, data?.session]);
  const importFiles = async (files: File[]) => {
    if (splitPoint) {
      setNotice("Finish the split with a left click, or press Escape before importing files.");
      return;
    }
    try {
      setError("");
      const result = await organiseFiles(files, trials);
      setTrials(result.trials);
      if (!trialId) {
        const first = result.trials.find((t) => t.tetrodes.some((e) => e.file));
        if (first) {
          const e = first.tetrodes.find((e) => e.file)!;
          setTrialId(first.id);
          setTetNum(e.number);
          setCutId(e.cuts[0]?.id || "");
        }
      } else {
        const e = result.trials
          .find((t) => t.id === trialId)
          ?.tetrodes.find((t) => t.number === tetNum);
        if (e && !cutId && e.cuts.length) {
          setCutId(e.cuts[0].id);
        }
      }
    } catch (e) {
      setError(String(e));
    }
  };
  const applySelection = (next: RecordingSelection) => {
    setSwap(null);
    setQuickMerge(null);
    copyMode.end();
    setTileFeedback(null);
    hoveredTile.current = null;
    const target = trials
      .find((t) => t.id === next.trialId)
      ?.tetrodes.find((e) => e.number === next.tetNum && e.file);
    if (!target || (next.cutId && !target.cuts.some((c) => c.id === next.cutId))) {
      return;
    }
    if (trialId === next.trialId && tetNum === next.tetNum && cutId === next.cutId) {
      return;
    }
    if (tet) {
      lastCuts.current.set(tet.id, cutId);
    }
    ++loadGen.current; // Invalidate replies before the next load effect runs.
    setTrialId(next.trialId);
    setTetNum(next.tetNum);
    setCutId(next.cutId);
  };
  const rememberedCut = (target: Tetrode) =>
    target.id === tet?.id ? cutId : (lastCuts.current.get(target.id) ?? target.cuts[0]?.id ?? "");
  const navigateTo = (next: RecordingSelection) => {
    pushSelection(next);
    applySelection(next);
  };
  const chooseTrial = (t: Trial) => {
    const e =
      t.tetrodes.find((e) => e.number === tetNum && e.file) || t.tetrodes.find((e) => e.file);
    if (e) {
      navigateTo({
        trialId: t.id,
        tetNum: e.number,
        cutId: rememberedCut(e),
      });
    }
  };
  const chooseTet = (n: number) => {
    const e = trial?.tetrodes.find((t) => t.number === n && t.file);
    if (e && trial) {
      navigateTo({
        trialId: trial.id,
        tetNum: n,
        cutId: rememberedCut(e),
      });
    }
  };
  useEffect(() => {
    if (!tet?.file) {
      return;
    }
    if (data?.session === sessionKey(tet, cutId)) {
      return;
    }
    const gen = ++loadGen.current;
    setBusy(true);
    setProgress(0);
    setMessage("Opening recording…");
    setDragComparison(null);
    setHoverCell(null);
    setError("");
    clearAnalysis();
    request(
      "load",
      {
        file: tet.file,
        assetKey: `${tet.id}|${fileId(tet.file)}`,
        cut: cut?.file,
        cutKey: cut?.id,
        set: trial?.set,
        pos: trial?.pos,
      },
      (p, m) => {
        if (gen === loadGen.current) {
          setProgress(p);
          setMessage(m);
        }
      },
    )
      .then((d) => {
        if (gen !== loadGen.current) {
          return;
        }
        setData(d);
        const first = d.counts.findIndex((n, i) => n > 0 && i > 0);
        const c = first < 0 ? 0 : first;
        setCell(c);
        // Paint from the lowest populated group (usually noise, 0) into a new group.
        const lowest = d.counts.findIndex((n) => n > 0);
        setSources([lowest < 0 ? 0 : lowest]);
        const empty = d.counts.findIndex((n, i) => n === 0 && i > 0);
        setDest(empty < 0 ? 0 : empty);
        setBusy(false);
      })
      .catch((e) => {
        if (gen === loadGen.current) {
          setError(e.message);
          setBusy(false);
          setData(null);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when the tetrode or cut identity changes; other inputs are read at load time
  }, [tet?.id, tet?.file, cutId]);
  const displayCell = dragComparison?.source ?? hoverCell ?? cell;
  const { analysis, trajectory, speedDwell, comparisonAnalysis, clearAnalysis } = useAnalyses({
    data,
    busy,
    trial,
    settings,
    headerEdits,
    displayCell,
    dragComparison,
    speedDwell: shown.speed,
    onError: setError,
  });
  // The selected .egf file's header, for the headers panel: read here, as it's needed whether
  // or not its plots are on (a synthetic file is just its header until read in the worker).
  const egf = trial?.egfs?.find((e) => e.number === egfNum)?.file;
  const [lfpHeader, setLfpHeader] = useState<{ file: File; header: Header } | null>(null);
  useEffect(() => {
    let live = true;
    if (egf) {
      egf
        .slice(0, 65536)
        .arrayBuffer()
        .then((bytes) => {
          if (live) {
            setLfpHeader({ file: egf, header: parseHeader(new Uint8Array(bytes)).header });
          }
        })
        .catch(() => live && setLfpHeader(null));
    }
    return () => {
      live = false;
    };
  }, [egf]);
  const lfp = useLfp({
    trial,
    egfNum,
    settings,
    show: shown.phase,
    onError: setError,
  });
  // Time labels: kept as a preference (validated, as older or hand-edited values may not be),
  // and asked for while their window is open.
  const [timeLabelPreference, setTimeLabelPreference] = usePreference<TimeLabelConfig>(
    "time-labels",
    defaultTimeLabels,
  );
  const timeLabelConfig = useMemo(() => {
    try {
      return validTimeLabels(timeLabelPreference);
    } catch {
      return defaultTimeLabels;
    }
  }, [timeLabelPreference]);
  const timeLabels = useTimeLabels({
    trial,
    recording: data?.key,
    config: timeLabelConfig,
    show: timeline || panels.includes("labels"),
    onError: setError,
  });
  // A timeline label's row hovered in the pane: the position pane shows its times' path.
  const [hoverLabel, setHoverLabel] = useState<number | null>(null);
  const labelPath = useLabelPath({
    trial,
    headerEdits,
    settings,
    recording: data?.key,
    config: timeLabelConfig,
    label: timeline ? hoverLabel : null,
    onError: setError,
  });
  const chooseEgf = (t: Trial, n: number) => {
    setEgfNum(n);
    if (t.id !== trialId) {
      chooseTrial(t);
    }
  };
  const {
    copies,
    popOut,
    popPlot,
    copyToClipboard,
    copyMode,
    close: closeCopy,
    closeAll: closeAllCopies,
  } = useCopies({
    trial,
    trials,
    settings,
    headerEdits,
    shown,
    rememberedCut,
    tetNum,
    cell,
    data,
    tileWall,
    timeLabels: timeline ? timeLabelConfig : undefined,
    onNotice: setNotice,
  });
  useEffect(() => {
    if (pane) {
      setPanels((ps) => (ps.includes(pane) ? ps : [...ps, pane]));
    }
  }, [pane]);
  useEffect(() => {
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setGrabMode(false);
      }
    };
    const blur = () => {
      setGrabMode(false);
      setFocused(false);
    };
    const focus = () => setFocused(true);
    addEventListener("keyup", up);
    addEventListener("blur", blur);
    addEventListener("focus", focus);
    return () => {
      removeEventListener("keyup", up);
      removeEventListener("blur", blur);
      removeEventListener("focus", focus);
    };
  }, []);
  const newCut = () => ({ id: crypto.randomUUID(), name: editedCutName(trial!, tet!) });
  // Show a worker view; an edit that created a local cut also adds and selects it.
  const adopt = (d: ViewData) => {
    setData(d);
    if (d.localCut) {
      const localCut = d.localCut;
      setTrials((ts) => withLocalCut(ts, trial?.id, tet?.id, localCut, d.revision));
      setCutId(localCut.id);
    }
  };
  const prepareCut = async (t: Trial, e: Tetrode, c: CutFile) => {
    try {
      await cutDownloads.current.prepare(t, e, c);
      setDownloadVersion((v) => v + 1);
    } catch (error) {
      if (!(error instanceof Superseded)) {
        setNotice(`Could not prepare ${c.name}: ${String(error)}`);
      }
    }
  };
  useEffect(() => {
    if (!trial || !tet || !cut?.local || busy || splitPoint) {
      return;
    }
    const timer = setTimeout(() => prepareCut(trial, tet, cut), 150);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-prepare only when the local cut or its revision changes
  }, [cut?.id, cut?.revision, busy, splitPoint]);
  // Edits and undo/redo of the active cut; the first edit of an original also
  // names the new local cut.
  const operation = async (
    type: "edit" | "undo" | "redo" | "autocut",
    payload: Partial<EditRequest> | Partial<AutocutRequest> = {},
    quickMerging = false,
  ) => {
    // A live auto-cut owns the cut until it is kept or discarded.
    if (!ready || (liveControl.current && type !== "autocut")) {
      return;
    }
    // Any other edit ends a pending swap, copy mode and quick merge; quick merge's own
    // merges and undo or redo (of a mis-click, say) keep it going.
    setSwap(null);
    copyMode.end();
    if (!quickMerging && type !== "undo" && type !== "redo") {
      setQuickMerge(null);
    }
    const generation = loadGen.current;
    setHoverCell(null);
    setBusy(true);
    setProgress(0);
    setMessage(
      type === "edit"
        ? "Updating cut and saving undo…"
        : type === "autocut"
          ? "Auto-cut…"
          : `${type}…`,
    );
    try {
      const d = await request(
        type,
        {
          session: data!.session,
          ...((type === "edit" ||
            (type === "autocut" && "phase" in payload && payload.phase === "finish")) &&
          !cut?.local
            ? { newCut: newCut() }
            : {}),
          ...payload,
        } as EditRequest & AutocutRequest,
        (p, m) => {
          if (generation === loadGen.current) {
            setProgress(p);
            setMessage(m);
          }
        },
      );
      if (generation === loadGen.current) {
        adopt(d);
        return d as ViewData & Pick<ViewMessage, "autocut" | "autocutLive">;
      }
    } catch (e) {
      if (e instanceof Superseded) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation === loadGen.current) {
        setBusy(false);
      }
    }
  };
  const { previewSplit, finishSplit } = useSplit({
    splitPoint,
    setSplitPoint,
    ready,
    session: data?.session,
    newCut: () => (cut?.local ? undefined : newCut()),
    adopt,
    setData,
    onFinishing: () => setHoverCell(null),
    status: { setBusy, setProgress, setMessage, setError },
  });
  // Close every file and return to the start screen.
  const resetToStart = () => {
    ++loadGen.current; // Ignore replies for the closed recording.
    setTrials([]);
    setHeaderEdits({});
    setTrialId("");
    setTetNum(1);
    setCutId("");
    setEgfNum(1);
    setData(null);
    setBusy(false);
    setSwap(null);
    setQuickMerge(null);
    copyMode.end();
    closeAllCopies();
    setTileFeedback(null);
    setDragComparison(null);
    hoverTile(null);
    setPanels([]);
    setPane(null);
    setError("");
    setNotice("");
    lastCuts.current.clear();
    dirtySessions.current.clear();
  };
  const { push: pushSelection, pushHome } = useRecordingHistory(
    trial && tet?.file ? { trialId, tetNum, cutId } : null,
    async (next, current) => {
      // Back to the start screen loses unexported edits, so ask first.
      if (!next && dirtySessions.current.size) {
        if (!confirm("Close these files? Unexported cut edits will be lost.")) {
          history.forward();
          return;
        }
      }
      if (splitPoint) {
        await finishSplit(true);
      }
      if (!current()) {
        return;
      }
      if (next) {
        applySelection(next);
      } else {
        resetToStart();
      }
    },
  );
  const goHome = async () => {
    if (splitPoint) {
      await finishSplit(true);
    }
    pushHome();
    resetToStart();
  };
  const resetSettings = () => {
    const edits = dirtySessions.current.size ? " Unexported cut edits will be lost." : "";
    if (!confirm(`Reset settings and layout, and close open files?${edits}`)) {
      return;
    }
    // Already confirmed, and a cancelled unload prompt would strand a half-reset page.
    dirtySessions.current.clear();
    clearPreferences();
    location.reload();
  };
  const selectSource = (group: number, toggle = false) => {
    setSources((current) => nextSources(current, group, toggle));
  };
  const selectDest = (group: number) => {
    setDest(group);
    setSources((current) => current.filter((n) => n !== group));
  };
  const newDestination = () => {
    const group = data?.counts.findIndex((count, n) => n > 0 && !count) ?? -1;
    if (group > 0) {
      selectDest(group);
    }
  };
  // Swap groups `a` and `b`, carrying the selection along.
  const swapGroups = async (a: number, b: number) => {
    if (!ready || a === b) {
      return;
    }
    const result = await operation("edit", {
      action: "swap",
      source: a,
      dest: b,
      description: `Swap groups ${a} and ${b}`,
    });
    if (result) {
      const remap = (n: number) => (n === a ? b : n === b ? a : n);
      setCell(remap);
      setSources((current) => current.map(remap));
      setDest(remap);
      setTileFeedback({
        id: crypto.randomUUID(),
        session: result.session,
        revision: result.revision,
        cells: [a, b].filter((n) => result.counts[n] > 0),
      });
    }
  };
  // A tile clicked while a swap is pending fills the active box; the second group swaps.
  const pickSwapTile = (cell: number) => {
    if (!swap || !data) {
      return;
    }
    const picked = pickSwapGroup(swap, cell, data.counts.length);
    if (picked.swap) {
      swapGroups(...picked.swap);
    } else {
      setSwap(picked.state);
    }
  };
  // Renumber groups 1 and up by spike count, most first (as the worker does), carrying
  // the selection along.
  const sortGroups = async () => {
    if (!ready || !data) {
      return;
    }
    const counts = data.counts;
    const order = [...counts.keys()].filter((n) => n > 0 && counts[n] > 0);
    order.sort((a, b) => counts[b] - counts[a]);
    const to = new Map(order.map((n, i) => [n, i + 1]));
    const remap = (n: number) => to.get(n) ?? n;
    const result = await operation("edit", {
      action: "sort",
      description: "Sort groups by spike count",
    });
    if (result) {
      setCell(remap);
      setSources((current) => current.map(remap));
      setDest(remap);
      setTileFeedback({
        id: crypto.randomUUID(),
        session: result.session,
        revision: result.revision,
        cells: order.flatMap((n) => (remap(n) !== n ? [remap(n)] : [])),
      });
    }
  };
  // Cut one group automatically (core/src/autocut/divisive.rs), live: the cut grows
  // a split at a time, shown as it goes, and is recorded as one edit. Holding X (or the
  // toolbar button) grows it until release; a quick tap grows it until no split pays,
  // and X or Enter keeps it sooner. Escape discards it. Noise stays in the group and
  // clusters go just after it. With one group holding spikes the button cuts it;
  // otherwise a group is picked (as for a swap) or cut from under the pointer with X.
  const filled = data ? [...data.counts.keys()].filter((n) => data.counts[n] > 0) : [];
  // The group typed or picked for a pending auto-cut; null when none is pending.
  const [autocutPick, setAutocutPick] = useState<string | null>(null);
  // The live auto-cut, for its status line: null when none runs; clusters is null
  // while it reads the file. A draft has stopped growing and waits to be continued,
  // accepted or discarded; done means no further split pays. tooFew (the group's
  // spikes) is set when the group is too small to cut at all.
  const [live, setLive] = useState<{
    group: number;
    clusters: number | null;
    groups: number[];
    draft: boolean;
    done: boolean;
    tooFew?: number;
  } | null>(null);
  // The live cut's controls, read by its loop: whether to stop growing (into a draft)
  // or discard it, and, for a draft, the choice it waits on.
  type AutocutChoice = "continue" | "accept" | "discard";
  interface AutocutControl {
    stop: boolean;
    cancel: boolean;
    decide: ((choice: AutocutChoice) => void) | null;
  }
  const liveControl = useRef<AutocutControl | null>(null);
  // X (or the button) starts a cut, which grows until stopped or no split pays.
  const autocut = async (group: number) => {
    setAutocutPick(null);
    if (!ready || !data || liveControl.current) {
      return;
    }
    setSwap(null);
    setQuickMerge(null);
    setGrabMode(false);
    const control: AutocutControl = {
      stop: false,
      cancel: false,
      decide: null,
    };
    liveControl.current = control;
    const spikes = data.counts[group] ?? 0;
    try {
      if (spikes < AUTOCUT_MIN_SPIKES) {
        // Too few to cut: said in the cut's own prompt, which waits to be closed.
        setLive({ group, clusters: 1, groups: [], draft: true, done: true, tooFew: spikes });
        await new Promise<AutocutChoice>((resolve) => (control.decide = resolve));
        return;
      }
      setLive({ group, clusters: null, groups: [], draft: false, done: false });
      let d = await operation("autocut", {
        phase: "start",
        group,
      });
      // Grow until stopped or no split pays, then wait as a draft, which can grow again.
      // Splitting runs on in its own worker while each step shows its newest cut, so a
      // stop pauses it, to show (and keep) exactly the cut it stopped at.
      for (;;) {
        while (d?.autocutLive && !d.autocutLive.done && !control.stop && !control.cancel) {
          setLive({ ...d.autocutLive, draft: false });
          d = await operation("autocut", { phase: "step" });
        }
        if (d?.autocutLive && !d.autocutLive.done && !control.cancel) {
          d = await operation("autocut", { phase: "pause" });
        }
        if (d?.autocutLive && !control.cancel) {
          setLive({ ...d.autocutLive, draft: true });
        }
        if (!d) {
          // Failed or cancelled while reading: the worker has dropped it.
          return;
        }
        const choice = control.cancel
          ? "discard"
          : await new Promise<AutocutChoice>((resolve) => (control.decide = resolve));
        control.decide = null;
        if (choice === "discard") {
          await operation("autocut", { phase: "cancel" });
          return;
        }
        if (choice === "accept") {
          break;
        }
      }
      const result = await operation("autocut", { phase: "finish" });
      const made = result?.autocut;
      if (result && made) {
        // Groups above the cut one moved up to make room. The tile under the pointer
        // (numbered as the preview was, as recorded) becomes the selection, so it stays
        // where the person is looking; with no tile there, the selection follows its
        // cluster. The feature plots paint from the cut's largest cluster.
        const remap = (n: number) => (n > group ? n + made.shift : n);
        const under = hoveredTile.current;
        setCell((n) => under ?? remap(n));
        setDest(remap);
        setSources(made.groups.length ? [made.groups[0]] : [group]);
        setTileFeedback({
          id: crypto.randomUUID(),
          session: result.session,
          revision: result.revision,
          cells: made.groups,
        });
      }
    } finally {
      liveControl.current = null;
      setLive(null);
    }
  };
  // Stop the live cut so far, as a draft (X or Enter while it grows).
  const stopAutocut = () => {
    if (liveControl.current) {
      liveControl.current.stop = true;
    }
  };
  // Grow a draft again (X, or its Continue button).
  const continueAutocut = () => {
    const control = liveControl.current;
    if (control?.decide && !live?.done) {
      control.stop = false;
      control.decide("continue");
    }
  };
  // Accept a draft; one that found nothing just closes.
  const acceptAutocut = () =>
    liveControl.current?.decide?.((live?.clusters ?? 0) > 1 ? "accept" : "discard");
  const discardAutocut = () => {
    const control = liveControl.current;
    if (control?.decide) {
      control.decide("discard");
    } else if (control) {
      control.cancel = true;
      cancelAutocut();
    }
  };
  // The toolbar button, like X: stops a growing cut or continues a draft; otherwise
  // cuts the lone group straight away, or picks one.
  const startAutocut = () => {
    if (live) {
      if (live.draft) {
        continueAutocut();
      } else {
        stopAutocut();
      }
      return;
    }
    setGrabMode(false);
    setSwap(null);
    if (filled.length === 1) {
      autocut(filled[0]);
    } else {
      setAutocutPick("");
    }
  };
  // Quick merge: the box's text while the mode is on, else null, and the group merged
  // into (by M over a tile, too), 0 unless changed; kept for the session, not saved.
  const [quickMerge, setQuickMerge] = useState<string | null>(null);
  const [mergeTarget, setMergeTarget] = useState(0);
  const startQuickMerge = () => {
    setGrabMode(false);
    setSwap(null);
    setAutocutPick(null);
    copyMode.end();
    setQuickMerge(String(mergeTarget));
  };
  const changeMergeTarget = (value: string) => {
    setQuickMerge(value);
    const n = data && mergeTargetOf(value, data.counts.length);
    if (n !== undefined && n !== null) {
      setMergeTarget(n);
    }
  };
  // Merge `group` into the target straight away, as its own edit (moving it there if
  // the target is empty), carrying the selection along.
  const quickMergeGroup = async (group: number) => {
    const target = mergeTarget;
    if (!ready || !data || group === target || !data.counts[group]) {
      return;
    }
    if (quickMerge !== null && mergeTargetOf(quickMerge, data.counts.length) === undefined) {
      return;
    }
    const result = await operation(
      "edit",
      {
        action: "merge",
        source: group,
        dest: target,
        description: `Quick merge group ${group} into ${target}`,
      },
      true,
    );
    if (result) {
      const remap = (n: number) => (n === group ? target : n);
      setCell(remap);
      setSources((current) => [...new Set(current.map(remap))]);
      setDest(remap);
      setTileFeedback({
        id: crypto.randomUUID(),
        session: result.session,
        revision: result.revision,
        cells: [target],
      });
    }
  };
  // A brush or lasso stroke; `invert` (a right-button stroke) moves the spikes outside it.
  const polygon = (
    points: number[],
    ax: number,
    ay: number,
    invert: boolean,
    projection?: FeatureProjection,
  ) => {
    if (!featureSpace.coordinates) {
      return;
    }
    if (!sources.length) {
      setNotice("Select one or more source cells in feature space.");
      return;
    }
    operation("edit", {
      action: tool === "brush" ? "paint" : "polygon",
      sources,
      dest,
      ax,
      ay,
      polygon: points,
      projection,
      invert,
      featureKey: featureMode === "pca" ? featureSpace.coordinates.key : undefined,
      description: `${tool === "brush" ? "Brush" : "Lasso"}${invert ? " (inverse)" : ""}${projection ? " 3D" : ""}${featureMode === "pca" ? " (PCs)" : ""} ${sources.join(", ")} → ${dest}`,
    });
  };
  const exportCut = async () => {
    if (!ready) {
      return;
    }
    try {
      const b = await request("export", {
        session: data!.session,
        format: "cut",
        trial: trial!.name,
      });
      downloadBlob(b, `${trial!.name}_${tetNum}.cut`);
      setNotice("Cut exported. Original files are never overwritten.");
    } catch (e) {
      setError(String(e));
    }
  };
  const update = <K extends keyof Settings>(k: K, v: Settings[K]) =>
    setSettings((s) => ({ ...s, [k]: v }));
  // Actions are wrapped so they are looked up when a key is pressed (some are
  // declared further down this component).
  useShortcuts({
    defaultTool: feature3D ? "orbit" : "brush",
    toggleFeatures: () => setFeatureMode((mode) => (mode === "pca" ? "amplitudes" : "pca")),
    ready,
    dragging: !!dragComparison,
    swap,
    splitPoint,
    copying: !!copyMode.cells,
    pane,
    tool,
    hoverCell,
    hoveredTile,
    settings,
    tetNum,
    cutId,
    trial,
    trials,
    setGrabMode,
    openFiles: () => fileInput.current?.click(),
    operation: (type) => operation(type),
    copyPlot: () => copyToClipboard(positionHovered.current ? "path" : "cells"),
    startCopyMode: (hovered) => {
      setGrabMode(false);
      setQuickMerge(null);
      copyMode.start(hovered, positionHovered.current ? "path" : "cells");
    },
    selectAllCopies: () => copyMode.selectAll(),
    endCopyMode: () => copyMode.end(),
    toggleToolbar: () => setToolbar(!toolbar),
    exportCut: () => exportCut(),
    cancelSwap: () => setSwap(null),
    autocutPending: autocutPick !== null,
    cancelAutocut: () => setAutocutPick(null),
    autocutGroup: autocut,
    startAutocut: () => filled.length > 0 && startAutocut(),
    autocutLive: !!live,
    autocutDraft: !!live?.draft,
    stopAutocut,
    continueAutocut,
    acceptAutocut,
    discardAutocut,
    quickMerging: quickMerge !== null,
    endQuickMerge: () => setQuickMerge(null),
    startQuickMerge,
    quickMergeGroup: (n) => void quickMergeGroup(n),
    startSwap: (n) => {
      setGrabMode(false);
      setQuickMerge(null);
      setCell(n);
      setSwap({ groups: [String(n), ""], active: 1 });
    },
    switchSwapBox: () => setSwap((s) => s && { ...s, active: s.active === 0 ? 1 : 0 }),
    sortGroups: () => sortGroups(),
    closePane: () => {
      if (pane) {
        setPanels((ps) => ps.filter((p) => p !== pane));
      }
      setPane(null);
      if (!feature3D) {
        setTool("brush");
      }
    },
    togglePane: (name) => {
      if (panels.includes(name)) {
        setPanels((open) => open.filter((panel) => panel !== name));
        setPane((focused) => (focused === name ? null : focused));
      } else {
        setPanels((open) => [...open, name]);
        setPane(name);
      }
    },
    setTool,
    update,
    selectDest: (g) => selectDest(g),
    selectSource: (g, toggle) => selectSource(g, toggle),
    newDestination: () => newDestination(),
    chooseTet: (n) => chooseTet(n),
    chooseTrial: (t) => chooseTrial(t),
    chooseCut: (id) => navigateTo({ trialId, tetNum, cutId: id }),
    showPlot,
  });
  const startDemo = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setMessage("Preparing simulated recordings…");
    try {
      const quick = new URLSearchParams(location.search).get("demo") === "quick";
      const demo = new URLSearchParams(location.search).get("demo");
      const stress = demo === "stress" ? "1m" : demo === "stress-9m" ? "9m" : undefined;
      const seed = quick ? 4271 : crypto.getRandomValues(new Uint32Array(1))[0];
      const files = await request(
        "demo",
        { options: { quick, stress, seed } },
        (value, message) => {
          setProgress(value);
          setMessage(message);
        },
      );
      setBusy(false);
      await importFiles(files);
    } catch (error) {
      setBusy(false);
      setError(String(error));
    }
  };
  const drop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDrag(false);
    // Cut files dragged out of the organiser are not imports.
    if (e.dataTransfer.types.includes("application/x-waveform-cut")) {
      return;
    }
    const files = await droppedFiles(e.dataTransfer);
    if (files.length) {
      await importFiles(files);
    }
  };
  const mergeCells = async (a: number, b: number) => {
    const source = Math.max(a, b);
    const dest = Math.min(a, b);
    const result = await operation("edit", {
      action: "merge",
      source,
      dest,
      description: `Merge cells ${a} and ${b}`,
    });
    if (result) {
      setCell(dest);
      setSources([dest]);
      setTileFeedback({
        id: crypto.randomUUID(),
        session: result.session,
        revision: result.revision,
        cells: [dest],
      });
    }
  };
  // Pick a tetrode in a trial; without an explicit cut, restore its last one.
  const chooseRecording = (t: Trial, n: number, c?: string) => {
    const target = t.tetrodes.find((e) => e.number === n && e.file);
    if (target) {
      navigateTo({ trialId: t.id, tetNum: n, cutId: c ?? rememberedCut(target) });
    }
  };
  // Dragging a cut out needs its file ready; start preparing it otherwise.
  const dragCut = (event: React.DragEvent, t: Trial, e: Tetrode, c: CutFile) => {
    event.stopPropagation();
    const prepared = cutDownloads.current.entries.get(cutDownloadKey(e, c));
    if (!prepared) {
      event.preventDefault();
      prepareCut(t, e, c);
      setNotice(`Preparing ${c.name}. Drag it once it is ready.`);
      return;
    }
    writeCutDrag(event.dataTransfer, prepared);
  };
  const hoverTile = (group: number | null) => {
    hoveredTile.current = group;
    setHoverCell(group);
  };
  const closePanel = (name: PanelName) => {
    setPanels((ps) => ps.filter((p) => p !== name));
    setPane(null);
  };
  const headerFiles = {
    tetrode: tet?.file && fileId(tet.file),
    cut: cut?.file && fileId(cut.file),
    set: trial?.set && fileId(trial.set),
    position: trial?.pos && fileId(trial.pos),
    lfp: egf && fileId(egf),
  };
  const estimatedHeaders: Record<string, Header> = trajectory?.ppmEstimated
    ? { position: { pixels_per_metre: trajectory.ppm.toFixed(1) } }
    : {};
  const panelContext: PanelContext = {
    settings,
    update,
    resetSettings: () => setSettings(defaultSettings),
    restoreSettings: setSettings,
    notify: showTimedNotice,
    ready,
    operation: (type) => operation(type),
    history: data,
    headers: {
      ...data?.headers,
      ...(egf && lfpHeader?.file === egf ? { lfp: lfpHeader.header } : {}),
    },
    headerFiles,
    headerEdits,
    estimatedHeaders,
    setHeaderEdits,
    timeLabels: {
      config: timeLabelConfig,
      setConfig: (change) => setTimeLabelPreference(change(timeLabelConfig)),
      data: timeLabels,
      trialName: trial?.name,
      logNames: logFiles(trial, timeLabelConfig).map((f) => f.name),
      notify: showTimedNotice,
      onHoverLabel: setHoverLabel,
    },
  };
  // Files dragged in from outside (not a cut dragged out of the organiser).
  const dragOver = (e: React.DragEvent) => {
    e.preventDefault();
    const types = e.dataTransfer.types;
    if (types.includes("Files") && !types.includes("application/x-waveform-cut")) {
      setDrag(true);
    }
  };
  const openFiles = () => fileInput.current?.click();
  const openFolder = () => folderInput.current?.click();
  const painting: Painting = {
    sources,
    dest,
    tool,
    onSource: selectSource,
    onDest: selectDest,
    onNewGroup: newDestination,
    onTool: setTool,
  };
  const tileActions: TileActions = {
    onSelect: setCell,
    onHover: hoverTile,
    onCompare: setDragComparison,
    onMerge: mergeCells,
    onWaveSplit: previewSplit,
    onPopOut: popOut,
    onPickGroup: (cell) =>
      autocutPick !== null
        ? autocut(cell)
        : quickMerge !== null
          ? quickMergeGroup(cell)
          : pickSwapTile(cell),
    onCopyToggle: copyMode.toggle,
  };
  return (
    <div
      className={`app desktop-app ${grabMode ? "grab-mode" : ""} ${splitPoint || live ? "splitting" : ""} ${focused ? "" : "unfocused"}`}
      data-ready={ready ? "true" : "false"}
      onDragOver={dragOver}
      onDragLeave={(e) => !e.relatedTarget && setDrag(false)}
      onDrop={drop}
    >
      <GrabOutline active={grabMode} />
      <FileInputs fileInput={fileInput} folderInput={folderInput} onImport={importFiles} />
      {trials.length > 0 ? (
        <>
          {toolbar ? (
            <Toolbar
              {...{ data, ready, busy, progress, message, shown }}
              headersChanged={headersChanged(headerFiles, headerEdits, estimatedHeaders)}
              timeline={timeline}
              // On, the pane shows and its window opens; off, both go.
              onTimeline={() => {
                setTimeline(!timeline);
                if (timeline) {
                  closePanel("labels");
                } else {
                  setPane("labels");
                }
              }}
              onHome={goHome}
              onOpenFiles={openFiles}
              onOpenFolder={openFolder}
              onResetSettings={resetSettings}
              onOperation={operation}
              onSort={sortGroups}
              onAutocut={startAutocut}
              canAutocut={filled.length > 0}
              onSwap={() => {
                setGrabMode(false);
                setAutocutPick(null);
                setQuickMerge(null);
                setSwap({ groups: ["", ""], active: 0 });
              }}
              onQuickMerge={startQuickMerge}
              onPanel={setPane}
              onToggle={showPlot}
            >
              <RenderingToggles
                mode={settings.renderMode}
                onChange={(mode) => update("renderMode", mode)}
              />
            </Toolbar>
          ) : (
            <button
              className="toolbar-show"
              title="Show toolbar [Esc]"
              aria-label="Show toolbar"
              onClick={() => setToolbar(true)}
            >
              <PanelTopOpen size={16} />
            </button>
          )}
          <div
            className="desktop-workspace"
            ref={panes.workspace}
            style={{ gridTemplateColumns: panes.columns }}
          >
            <div
              className="left-workspace"
              ref={panes.left}
              style={{ gridTemplateRows: panes.rows }}
            >
              <FilesPane
                {...{ trials, trial, tetNum, cutId }}
                cutDownloads={cutDownloads.current}
                onTrial={chooseTrial}
                onTet={chooseTet}
                onRecording={chooseRecording}
                onPrepareCut={prepareCut}
                onCutDrag={dragCut}
                copying={copyMode.cells !== null}
                copyTrialIds={copyMode.trialIds}
                onCopyTrial={copyMode.toggleTrial}
                copyCuts={copyMode.cuts}
                onCopyCut={copyMode.chooseCut}
                egfNum={egfNum}
                onEgf={chooseEgf}
              />
              <Divider part="files" onDrag={panes.dragDivider} />
              <PositionPane
                {...{ data, trial, settings, trajectory, speedDwell, analysis, comparisonAnalysis }}
                {...{ hoverCell, dragComparison, grabMode, lfp }}
                // The tiles' plot toggles: speed shows the trial's speed dwell, phase its LFP
                // frequency.
                plots={{ speed: shown.speed, lfp: shown.phase }}
                onPopPlot={popPlot}
                onOpenHeaders={() => setPane("headers")}
                onHover={(hovered) => {
                  positionHovered.current = hovered;
                }}
                copyLayers={
                  copyMode.cells !== null && copyMode.kind === "path" ? copyMode.pathLayers : null
                }
                labelPath={labelPath}
              />
              <Divider part="position" onDrag={panes.dragDivider} />
              {timeline && (
                <>
                  <TimelinePane
                    c={panelContext.timeLabels}
                    settingsOpen={panels.includes("labels")}
                    onSettings={() =>
                      panels.includes("labels") ? closePanel("labels") : setPane("labels")
                    }
                  />
                  <Divider part="timeline" onDrag={panes.dragDivider} />
                </>
              )}
              <FeaturePane
                {...{ data, settings, cell, painting, grabMode }}
                threeD={feature3D}
                onThreeD={(enabled) => {
                  setFeature3D(enabled);
                  setTool(enabled ? "orbit" : "brush");
                }}
                onNotice={showTimedNotice}
                mode={featureMode}
                onMode={setFeatureMode}
                coordinates={featureSpace.coordinates}
                featureMessage={featureSpace.message}
                featureError={featureSpace.error}
                canPaint={ready && !swap}
                splitting={!!splitPoint}
                onHover={setHoverCell}
                onPolygon={polygon}
                onPopPlot={popPlot}
              />
            </div>
            <Divider part="columns" onDrag={panes.dragDivider} />
            <section className="right-workspace">
              {live && (
                <TilePrompt
                  label="Auto-cut"
                  instructions={
                    live.clusters === null
                      ? `Reading group ${live.group} for auto-cut… Esc cancels.`
                      : live.draft
                        ? live.tooFew !== undefined
                          ? `Group ${live.group} has ${live.tooFew} spike${live.tooFew === 1 ? "" : "s"}; auto-cut needs at least ${AUTOCUT_MIN_SPIKES}.`
                          : live.done && live.clusters <= 1
                            ? `Auto-cut found nothing to split in group ${live.group}.`
                            : `Auto-cut of group ${live.group}: ${live.clusters} cluster${live.clusters === 1 ? "" : "s"}${
                                live.done ? "; no further split pays." : "."
                              }`
                        : `Auto-cutting group ${live.group}: ${live.clusters} cluster${live.clusters === 1 ? "" : "s"} so far. ${"X stops, Esc discards."}`
                  }
                >
                  {live.draft && (
                    <div>
                      {!live.done && (
                        <button
                          type="button"
                          title="Split further, until stopped or no split pays [X]"
                          onClick={continueAutocut}
                        >
                          Continue [X]
                        </button>
                      )}
                      {(live.clusters ?? 0) > 1 ? (
                        <>
                          <button type="button" onClick={acceptAutocut}>
                            Accept [Enter]
                          </button>
                          <button type="button" onClick={discardAutocut}>
                            Discard [Esc]
                          </button>
                        </>
                      ) : (
                        <button type="button" onClick={discardAutocut}>
                          Close [Esc]
                        </button>
                      )}
                    </div>
                  )}
                </TilePrompt>
              )}
              {quickMerge !== null && data && (
                <QuickMergePrompt
                  value={quickMerge}
                  groups={data.counts.length}
                  onChange={changeMergeTarget}
                  onEnd={() => setQuickMerge(null)}
                />
              )}
              {autocutPick !== null && data && (
                <AutocutPrompt
                  value={autocutPick}
                  counts={data.counts}
                  onChange={setAutocutPick}
                  onCut={autocut}
                  onCancel={() => setAutocutPick(null)}
                />
              )}
              {swap && data && (
                <SwapPrompt
                  state={swap}
                  counts={data.counts}
                  onChange={setSwap}
                  onSwap={swapGroups}
                  onCancel={() => setSwap(null)}
                />
              )}
              {splitPoint && (
                <TilePrompt
                  label="Split cell"
                  instructions={`Split cell ${splitPoint.source}: right-click either waveform to move the gate. Click elsewhere to finish, Esc to cancel.`}
                />
              )}
              {dragComparison && (
                <TilePrompt
                  label="Merge cells"
                  instructions={
                    dragComparison.target === null
                      ? `Merge cell ${dragComparison.source}: drop it on another tile. Esc to cancel.`
                      : `Release to merge cells ${dragComparison.source} and ${dragComparison.target}. Esc to cancel.`
                  }
                />
              )}
              {copyMode.cells && (
                <TilePrompt
                  label={copyMode.kind === "path" ? "Copy position paths" : "Copy cells"}
                  instructions={
                    copyMode.kind === "path"
                      ? `Copy paths: click cells to add or remove spike dots (${copyMode.cells.length} selected). Click more trials to include their paths. Esc to finish.`
                      : copyMode.trialIds.length > 1
                        ? `Copy mode: ${copyMode.cells.length} cells across ${copyMode.trialIds.length} trials. Click tiles or trials to toggle them. Esc to finish.`
                        : `Copy mode: click tiles to add or remove them (${copyMode.cells.length} ${copyMode.cells.length === 1 ? "cell" : "cells"} on the clipboard). Click more trials to compare. Esc to finish.`
                  }
                >
                  {copyMode.preparing && <div role="status">Preparing clipboard…</div>}
                  <button type="button" onClick={copyMode.selectAll}>
                    Select all [⌘/Ctrl A]
                  </button>
                  <button type="button" onClick={copyMode.end}>
                    Done [Esc]
                  </button>
                </TilePrompt>
              )}
              {data ? (
                <TileWall
                  ref={tileWall}
                  copying={copyMode.cells}
                  copyingPath={copyMode.kind === "path"}
                  {...{ data, settings, trial, shown, splitPoint, swap, grabMode, headerEdits }}
                  picking={autocutPick !== null || quickMerge !== null}
                  mergeTarget={quickMerge !== null ? mergeTarget : null}
                  cutting={live && [live.group, ...live.groups]}
                  egfNum={egfNum}
                  // While the timeline is on, a rate map for each row ticked in its pane.
                  timeLabels={
                    timeline
                      ? {
                          ...timeLabelSource(trial, timeLabelConfig),
                          selections: timeSelections(timeLabelConfig),
                        }
                      : undefined
                  }
                  selected={cell}
                  feedback={tileFeedback}
                  busy={!ready}
                  actions={tileActions}
                />
              ) : (
                <div className="pane-placeholder">{message || "Loading recording…"}</div>
              )}
            </section>
          </div>
        </>
      ) : (
        <StartScreen
          {...{ busy, progress, message, drag }}
          onOpenFiles={openFiles}
          onOpenFolder={openFolder}
          onDemo={startDemo}
        />
      )}
      <Notice
        error={error || (noticeIsError ? notice : "")}
        notice={notice}
        onDismiss={() => (error ? setError("") : setNotice(""))}
      />
      {drag && trials.length > 0 && (
        <div className="drag-overlay">
          <p className="drop-title-wobble">drag &amp; drop files here</p>
          <small>.set · .pos · .egf, .egf2, … · .1, .2, … · .cut · .clu.N</small>
        </div>
      )}
      {panels.map((name) => {
        const panel = TOOL_PANELS[name];
        return (
          <FloatingWindow
            key={name}
            preferenceKey={`window:${name}`}
            grabMode={grabMode}
            label={panel.title}
            title={panel.title}
            x={panel.x}
            y={panel.y}
            height={panel.height}
            autoHeight={name === "settings" || name === "labels"}
            onFocus={() => setPane(name)}
            onClose={() => closePanel(name)}
          >
            <div className="drawer-content">{panel.render(panelContext)}</div>
          </FloatingWindow>
        );
      })}
      {copies.map((copy) => (
        <CopyWindow
          key={copy.id}
          copy={copy}
          grabMode={grabMode}
          onClose={() => closeCopy(copy.id)}
        />
      ))}
    </div>
  );
}
