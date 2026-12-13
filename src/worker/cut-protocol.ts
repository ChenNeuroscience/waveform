/** Messages between the engine worker and the auto-cut's splitting worker
 * (cut.worker.ts). */

/** To the cut worker. Every message but "start" names the cut it is for, and is
 * ignored once another cut has started. */
export type CutWorkerMessage =
  | {
      type: "start";
      cut: number;
      module: WebAssembly.Module;
      /** Features per spike, and the sample's features as little-endian f64 rows
       * (`autocut_points`). */
      dims: number;
      points: Uint8Array;
    }
  | { type: "run"; cut: number }
  /** Stop splitting and post the model, tagged with `token`. */
  | { type: "pause"; cut: number; token: number }
  | { type: "free"; cut: number };

/** From the cut worker: the model so far (`divider_model`, for `autocut_model`), the
 * splits made, whether no split pays any more, and the token of the pause it answers
 * (0 for none). */
export interface CutModel {
  cut: number;
  model: Uint8Array;
  splits: number;
  done: boolean;
  paused: number;
}
