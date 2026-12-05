// Finds clusters in the simulated recordings, so cutting scenes stroke round real blobs
// of spikes rather than fixed guesses. Feature values here are the app's amplitude
// features: each channel's peak-to-trough height of the signed samples, over 255.
import { readFileSync } from "node:fs";

const RECORD = 216;
const GRID = 96;
/** The app's six 2D projections, as pairs of channels (src/plots/cluster-gpu.ts). */
export const PROJECTIONS = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3],
];

/** Each spike's four amplitudes, 0..255. */
export function amplitudes(file) {
  const bytes = readFileSync(file);
  const start = bytes.indexOf("data_start") + "data_start".length;
  const n = Math.floor((bytes.length - start) / RECORD);
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < 4; ch++) {
      const p = start + i * RECORD + ch * 54 + 4;
      let lo = 127,
        hi = -128;
      for (let s = 0; s < 50; s++) {
        const v = (bytes[p + s] << 24) >> 24;
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      out[i * 4 + ch] = hi - lo;
    }
  }
  return out;
}

/** Each spike's group in a .cut file. */
export function cutLabels(file) {
  const text = readFileSync(file, "utf8");
  const body = text.slice(text.indexOf("\n", text.indexOf("Exact_cut_for")) + 1);
  return Uint16Array.from(body.trim().split(/\s+/), Number);
}

function smooth(grid) {
  const kernel = [0.06, 0.24, 0.4, 0.24, 0.06];
  const pass = (src, dx, dy) => {
    const out = new Float64Array(GRID * GRID);
    for (let y = 0; y < GRID; y++)
      for (let x = 0; x < GRID; x++) {
        let sum = 0;
        kernel.forEach((k, i) => {
          const xx = x + (i - 2) * dx,
            yy = y + (i - 2) * dy;
          if (xx >= 0 && yy >= 0 && xx < GRID && yy < GRID) sum += k * src[yy * GRID + xx];
        });
        out[y * GRID + x] = sum;
      }
    return out;
  };
  return pass(pass(grid, 1, 0), 0, 1);
}

/** Convex hull (monotone chain) of [x, y] points. */
function hull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const h = [];
    for (const q of list) {
      while (h.length >= 2 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half([...p].reverse())];
}

/** Blobs of the spikes in `groups` (all spikes if omitted) in projection `index`, largest
 * first: each with its peak, a padded outline and the spikes it holds, in feature units
 * (0..1, y up). Faint blobs and the low-amplitude noise near the origin are left out. */
export function blobs(amps, index, { labels, groups, minSpikes = 300 } = {}) {
  const [ax, ay] = PROJECTIONS[index];
  const counts = new Float64Array(GRID * GRID);
  for (let i = 0; i < amps.length / 4; i++) {
    if (labels && groups && !groups.includes(labels[i])) continue;
    const x = Math.min(GRID - 1, Math.floor((amps[i * 4 + ax] / 256) * GRID));
    const y = Math.min(GRID - 1, Math.floor((amps[i * 4 + ay] / 256) * GRID));
    counts[y * GRID + x]++;
  }
  const density = smooth(counts);
  const found = [];
  for (let y = 1; y < GRID - 1; y++)
    for (let x = 1; x < GRID - 1; x++) {
      const v = density[y * GRID + x];
      let peak = v > 0;
      for (let dy = -1; dy <= 1 && peak; dy++)
        for (let dx = -1; dx <= 1; dx++)
          if ((dx || dy) && density[(y + dy) * GRID + x + dx] > v) peak = false;
      if (!peak) continue;
      // The blob: cells reached downhill from the peak while above a quarter of it.
      const region = new Set([y * GRID + x]);
      const queue = [[x, y]];
      while (queue.length) {
        const [cx, cy] = queue.pop();
        const here = density[cy * GRID + cx];
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nx = cx + dx,
            ny = cy + dy,
            k = ny * GRID + nx;
          if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID || region.has(k)) continue;
          if (density[k] <= here && density[k] >= v * 0.25) {
            region.add(k);
            queue.push([nx, ny]);
          }
        }
      }
      let spikes = 0;
      for (const k of region) spikes += counts[k];
      const cell = (k) => [((k % GRID) + 0.5) / GRID, (Math.floor(k / GRID) + 0.5) / GRID];
      const centre = cell(y * GRID + x);
      if (spikes < minSpikes || (centre[0] < 0.15 && centre[1] < 0.15)) continue;
      // Pad the outline away from its centre, so the stroke runs round the blob's edge.
      const outline = hull([...region].map(cell)).map(([px, py]) => [
        centre[0] + (px - centre[0]) * 1.15 + Math.sign(px - centre[0]) * 0.012,
        centre[1] + (py - centre[1]) * 1.15 + Math.sign(py - centre[1]) * 0.012,
      ]);
      found.push({ centre, outline, spikes });
    }
  return found.sort((a, b) => b.spikes - a.spikes);
}

/** A screen point for feature values (fx, fy) in a projection's plot `box` (CSS px), as
 * the app draws them (src/plots/plot-geometry.ts). */
export function toScreen(box, [fx, fy]) {
  const size = box.width - 4;
  return {
    x: box.x + 2 + (0.035 + 0.93 * fx) * size,
    y: box.y + 2 + (1 - 0.035 - 0.93 * fy) * size,
  };
}

/** The pair of `groups` whose waveforms differ most clearly at one channel's sample, with
 * the gate between them there: `channel`, `sample` and `threshold` (signed sample units),
 * and `above`, the group whose spikes lie above it. Clearest means the gap between their
 * means is largest against their spread. */
export function splitGate(file, labels, groups) {
  const bytes = readFileSync(file);
  const start = bytes.indexOf("data_start") + "data_start".length;
  const stats = new Map(
    groups.map((g) => [g, { n: 0, sum: new Float64Array(200), sq: new Float64Array(200) }]),
  );
  for (let i = 0; i < labels.length; i++) {
    const s = stats.get(labels[i]);
    if (!s) continue;
    s.n++;
    for (let ch = 0; ch < 4; ch++)
      for (let k = 0; k < 50; k++) {
        const v = (bytes[start + i * RECORD + ch * 54 + 4 + k] << 24) >> 24;
        s.sum[ch * 50 + k] += v;
        s.sq[ch * 50 + k] += v * v;
      }
  }
  const mean = (s, j) => s.sum[j] / s.n;
  const sd = (s, j) => Math.sqrt(Math.max(1, s.sq[j] / s.n - mean(s, j) ** 2));
  let best;
  for (const a of groups)
    for (const b of groups) {
      const [sa, sb] = [stats.get(a), stats.get(b)];
      if (a >= b || !sa.n || !sb.n) continue;
      for (let j = 0; j < 200; j++) {
        const score = Math.abs(mean(sa, j) - mean(sb, j)) / (sd(sa, j) + sd(sb, j));
        if (!best || score > best.score) {
          // The gate divides the gap in proportion to each side's spread.
          const threshold =
            (mean(sa, j) * sd(sb, j) + mean(sb, j) * sd(sa, j)) / (sd(sa, j) + sd(sb, j));
          const above = mean(sa, j) > mean(sb, j) ? a : b;
          best = {
            score,
            pair: [a, b],
            channel: Math.floor(j / 50),
            sample: j % 50,
            threshold,
            above,
          };
        }
      }
    }
  return best;
}
