/** The worker request protocol: each request type's payload and result, shared by
 * the client (client.ts) and the worker (engine.worker.ts) so a renamed request or
 * field fails to compile rather than at runtime. */
import type {
  AnalysisData,
  AnalysisPart,
  Header,
  LfpDistribution,
  Settings,
  TimeLabelsData,
  Trajectory,
  ViewData,
  ViewMessage,
  FeatureMode,
  FeatureProjection,
  PcaFeatures,
} from "../types";

/** A request dropped because a newer one replaced it (another recording, a newer
 * analysis batch, an outdated export). Callers ignore these rather than report them. */
export class Superseded extends Error {
  name = "Superseded";
}
/** A new local cut created by the first edit of an original. */
export interface NewCut {
  id: string;
  name: string;
}
interface Session {
  session: string;
}
/** A brush or lasso region in one feature projection, applied to source cells. */
interface RegionEdit {
  sources: number[];
  ax: number;
  ay: number;
  polygon: number[];
  /** Identify the displayed PCA basis so a stale plot cannot cut another basis. */
  featureKey?: string;
  projection?: FeatureProjection;
  /** Move the sources' spikes outside the region instead (a right-button stroke). */
  invert?: boolean;
}
export type EditRequest = Session & {
  description: string;
  newCut?: NewCut;
} & (
    | { action: "merge"; source: number; dest: number }
    | { action: "swap"; source: number; dest: number }
    | ({ action: "paint"; dest: number } & RegionEdit)
    | ({ action: "polygon"; dest: number } & RegionEdit)
    /** Renumber cells 1 and up by spike count, most first; cell 0 stays. */
    | { action: "sort" }
  );
/** A live auto-cut of one group, shown as it grows and recorded as one edit: "start"
 * prepares it (reading the file), each "step" lets the cut worker split on and
 * previews the newest cut it has made, "pause" stops it there, "finish" records the
 * cut shown (noise stays in the group, clusters go just after it, largest first; see
 * `AutocutBuilder::apply`) and "cancel" drops it. */
export type AutocutRequest = Session &
  (
    | { phase: "start"; group: number }
    | { phase: "step" }
    | { phase: "pause" }
    | { phase: "finish"; newCut?: NewCut }
    | { phase: "cancel" }
  );
export type SplitRequest = Session &
  (
    | {
        phase: "preview";
        source: number;
        channel: number;
        sample: number;
        threshold: number;
      }
    | { phase: "finish"; newCut?: NewCut }
    | { phase: "cancel" }
  );
/** A trial's position (see `positionSource`) and the settings to process it with. */
export interface PositionRequest {
  pos?: File;
  /** The position file's identity: its trial and `fileId`. */
  posFile?: string;
  /** An edited calibration, in place of the file's. */
  ppm?: number;
  /** ms added to position times, from the in-memory sync header. */
  sync?: number;
  settings: Settings;
}

/** A trial's `.egf` file (see `egfSource`) and the settings to analyse it with. */
export interface LfpRequest {
  egf?: File;
  /** The `.egf` file's identity: its trial and `fileId`. */
  egfFile?: string;
  settings: Settings;
}

/** Time labels for a cell's rate maps by label (see `timeLabelSource`): the log, the rules,
 * and the labels to make a map for. */
export interface TimeLabelRequest {
  log?: File;
  logFile?: string;
  timeRules?: string;
  timeLabelValues?: number[];
}

/** A secondary trial to analyse for the clipboard without activating its recording. */
export interface CopyRecording extends TimeLabelRequest {
  trialId: string;
  file: File;
  assetKey: string;
  cut?: File;
  cutKey?: string;
  pos?: File;
  posFile?: string;
  ppm?: number;
  sync?: number;
  set?: File;
}
export interface CopyTrialAnalysis {
  trialId: string;
  cells: { cell: number; spikes: number; data: AnalysisData | null }[];
  /** Included only for path copies, even when no cells are selected. */
  position?: {
    trajectory: Trajectory | null;
    overview: AnalysisData;
    header: Header;
    duration: number;
  };
}

/** [payload, result] for each request type. */
export interface Requests {
  features: [
    { asset: string; mode: FeatureMode; samples: number; knownKey?: string },
    (Omit<PcaFeatures, "values"> & { values?: Float32Array }) | null,
  ];
  copy_analysis: [
    {
      recordings: CopyRecording[];
      cells: number[];
      settings: Settings;
      spatialAc?: boolean;
      path?: boolean;
    },
    CopyTrialAnalysis[],
  ];
  demo: [{ options: { quick?: boolean; stress?: "1m" | "9m"; seed: number } }, File[]];
  load: [
    {
      file: File;
      assetKey: string;
      cut?: File;
      cutKey?: string;
      set?: File;
      pos?: File;
    },
    ViewData,
  ];
  view: [Session, ViewData];
  edit: [EditRequest, ViewData];
  split: [SplitRequest, ViewData];
  autocut: [AutocutRequest, ViewData];
  undo: [Session, ViewData];
  redo: [Session, ViewData];
  export: [Session & { format: "cut" | "clu"; trial: string }, Blob];
  /** Export a cut that may not be the active one (by its session key). */
  export_cut: [Session & { revision?: number; trial: string }, Blob];
  wave_batch: [{ asset: string; first: number; count: number }, { waves: Uint8Array }];
  trajectory: [PositionRequest, Trajectory | null];
  lfp: [LfpRequest, LfpDistribution | null];
  /** The trajectory in one time label's times (see `timeMaskSource`), broken where it leaves
   * them, for the loaded recording's trial. */
  label_path: [PositionRequest & TimeLabelRequest & { timeLabel: string }, Float32Array];
  /** The loaded recording's trial's time labels (see `timeLabelSource`). */
  time_labels: [{ log?: File; logFile?: string; timeRules: string }, TimeLabelsData];
  analysis: [
    Partial<Session> &
      PositionRequest &
      Omit<LfpRequest, "settings"> &
      TimeLabelRequest & {
        cell: number;
        /** What to compute: only what will be shown. */
        parts: readonly AnalysisPart[];
        batch?: string;
      },
    AnalysisData,
  ];
}
export type RequestType = keyof Requests;
export type Payload<K extends RequestType> = Requests[K][0];
export type Result<K extends RequestType> = Requests[K][1];
/** What the worker sends: views omit population arrays the client already has. */
export type WorkerResult<K extends RequestType> = K extends RequestType
  ? Result<K> extends ViewData
    ? ViewMessage
    : Result<K>
  : never;
/** A request as posted to the worker. */
export type WorkerMessage = {
  [K in RequestType]: { id: number; type: K } & Payload<K>;
}[RequestType];
