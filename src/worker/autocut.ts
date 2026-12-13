/** Bounded file I/O for auto-cut; the sampling plan and all numeric work live in Rust
 * (core/src/autocut.rs). */
import { streamFile, copyU32, type Core } from "./wasm";
import { AUTOCUT_MIN_SPIKES } from "../types";

export interface AutocutOptions {
  /** Records sampled for fitting. */
  samples: number;
  /** Pieces in the initial over-clustering. */
  start: number;
  /** Merge pieces whose dip is shallower than this (0–1). */
  mergeDip: number;
  /** Split clusters whose dip is deeper than this (0–1). */
  splitDip: number;
  /** Directions of variation per cluster; 0 for full covariance. */
  ppca: number;
}

/** Fits an automatic cut to one group of a recording's spikes and labels each of them,
 * into a new builder handle for `command_autocut`. `select` points the handle at the
 * group (see `selectAutocut`). The caller frees the handle with `autocut_free`. */
export async function runAutocut(
  w: Core,
  recording: { n: number; file: File; offset: number },
  o: AutocutOptions,
  group: number,
  select: (cut: number) => Promise<void>,
  check: () => void,
  /** `log` has a line per finished fitting stage. */
  progress: (fraction: number, message: string, log?: string[]) => void,
): Promise<number> {
  const { n, file, offset } = recording;
  const cut = w.autocut_new(n, o.samples, o.start, o.mergeDip, o.splitDip, o.ppca);
  try {
    await select(cut);
    const spikes = w.autocut_spikes(cut);
    if (spikes < AUTOCUT_MIN_SPIKES) {
      throw new Error(
        `Group ${group} has ${spikes} spikes; auto-cut needs at least ${AUTOCUT_MIN_SPIKES}.`,
      );
    }
    const ranges = copyU32(w, w.autocut_ranges(cut), w.autocut_ranges_len(cut));
    // Share the bar by rough cost: the fit passes over its sample some tens of times,
    // labelling passes over the group's spikes once, and sampling reads little.
    let sampled = 0;
    for (let i = 1; i < ranges.length; i += 2) {
      sampled += ranges[i];
    }
    const fitShare = (0.95 * 40 * sampled) / (40 * sampled + spikes);
    for (let i = 0; i < ranges.length; i += 2) {
      check();
      const [first, count] = ranges.subarray(i, i + 2);
      await streamFile(
        w,
        file,
        offset + first * 216,
        count * 216,
        Math.min(count, 32768) * 216,
        (p, bytes, at) => {
          check();
          w.autocut_sample(cut, first + at / 216, p, bytes);
        },
      );
      progress((0.05 * (i + 2)) / ranges.length, "Sampling waveforms…");
    }
    // The fit runs in short steps, yielding between them so progress reaches the page
    // and a cancel request (see `check`) is seen.
    let done = false;
    while (!done) {
      check();
      done = !!w.autocut_step(cut);
      const text = new TextDecoder().decode(
        new Uint8Array(w.memory.buffer, w.autocut_text(cut), w.autocut_text_len(cut)),
      );
      const [message, ...log] = text.split("\n");
      progress(0.05 + fitShare * w.autocut_progress(cut), message, log);
      await new Promise((resolve) => setTimeout(resolve));
    }
    const clusters = w.autocut_clusters(cut);
    await streamFile(
      w,
      file,
      offset,
      n * 216,
      32768 * 216,
      (p, bytes, at) => {
        check();
        w.autocut_label(cut, at / 216, p, bytes);
      },
      (fraction) =>
        progress(
          0.05 + fitShare + fraction * (0.95 - fitShare),
          `Labelling spikes into ${clusters} clusters…`,
        ),
    );
    check();
    if (!w.autocut_finish(cut)) {
      throw new Error("Incomplete auto-cut.");
    }
    return cut;
  } catch (error) {
    w.autocut_free(cut);
    throw error;
  }
}

/** Groups as a short list, runs of three or more as ranges: "8, 9 and 15–23". */
export function groupList(groups: number[]) {
  const sorted = [...groups].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) {
      j++;
    }
    if (j - i >= 2) {
      parts.push(`${sorted[i]}–${sorted[j]}`);
    } else {
      parts.push(...sorted.slice(i, j + 1).map(String));
    }
    i = j + 1;
  }
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join("");
}
/** A history entry for an auto-cut of `group`: "Auto-cut group 2 into 5 groups: 2–6". */
export function autocutDescription(group: number, groups: number[]) {
  return groups.length
    ? `Auto-cut group ${group} into ${groups.length} group${groups.length === 1 ? "" : "s"}: ${groupList(groups)}`
    : `Auto-cut group ${group}: all noise`;
}
