/** Bounded file I/O for auto-cut; the sampling plan and all numeric work live in Rust
 * (core/src/autocut.rs). */
import { streamFile, copyU32, type Core } from "./wasm";
import { AUTOCUT_MIN_SPIKES } from "../types";

/** Prepares a live cut of one group of a recording's spikes into a new builder
 * handle: `select` points it at the group (see `selectAutocut`), a sample of the
 * group's waveforms fits its features (`dims` of them; the cut worker splits the
 * sample's, see `Divider` in core/src/autocut/divisive.rs), and one pass over the file
 * keeps every member's features, so any model the cut worker posts can label them
 * without reading the file again. The caller frees the handle with `autocut_free`. */
export async function prepareAutocut(
  w: Core,
  recording: { n: number; file: File; offset: number },
  group: number,
  select: (cut: number) => Promise<void>,
  check: () => void,
  progress: (fraction: number, message: string) => void,
): Promise<{ handle: number; dims: number }> {
  const { n, file, offset } = recording;
  const cut = w.autocut_new(n);
  try {
    await select(cut);
    const spikes = w.autocut_spikes(cut);
    if (spikes < AUTOCUT_MIN_SPIKES) {
      throw new Error(
        `Group ${group} has ${spikes} spikes; auto-cut needs at least ${AUTOCUT_MIN_SPIKES}.`,
      );
    }
    const ranges = copyU32(w, w.autocut_ranges(cut), w.autocut_ranges_len(cut));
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
      progress((0.3 * (i + 2)) / ranges.length, "Sampling waveforms…");
    }
    check();
    progress(0.3, "Finding features…");
    await new Promise((resolve) => setTimeout(resolve));
    const dims = w.autocut_begin(cut);
    await streamFile(
      w,
      file,
      offset,
      n * 216,
      32768 * 216,
      (p, bytes, at) => {
        check();
        w.autocut_project(cut, at / 216, p, bytes);
      },
      (fraction) => progress(0.4 + 0.6 * fraction, `Reading group ${group}'s spikes…`),
    );
    check();
    return { handle: cut, dims };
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
