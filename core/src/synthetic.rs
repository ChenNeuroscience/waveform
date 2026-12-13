//! Seeded virtual LTX recordings. Any record can be regenerated independently.
//!
//! [`Dataset`] lays them out as a dataset: trials of tetrode recordings with .set, .pos, .egf,
//! raw tetrode and .cut files. Every file is a random-access byte range, so the browser can
//! synthesise multi-GB recordings only when read and the `synthetic` CLI (core/cli)
//! can write the same bytes to disk.
mod realism;
use realism::{Background, Episodes, Neuron, Variant, ARTEFACTS, FRAME, LEN, PRE, WINDOW};
pub use realism::{Realism, NOISE_RMS, THRESHOLD};
use std::{
    cell::RefCell,
    collections::HashMap,
    rc::{Rc, Weak},
    slice,
    sync::OnceLock,
};
thread_local! {
    // Shared source data in the existing Wasm instance; this starts no threads.
    static TRAJECTORIES: RefCell<HashMap<(u32, usize), Weak<Vec<[u16; 5]>>>> = RefCell::new(HashMap::new());
}
const VARIANTS: usize = 16;
/// Position ticks are 20 ms (1,920 timestamp units at 96 kHz).
const DT: f64 = 0.02;
const TICK: u32 = 1920;
const GRID: usize = 32;
/// Shared theta rhythm phase (radians) at time `t` seconds: about 7.3 Hz, with the
/// frequency wandering ±0.4 Hz over a 37 s cycle.
fn theta(t: f64) -> f64 {
    let tau = std::f64::consts::TAU;
    tau * (7.3 * t - 0.4 * 37. / tau * (tau * t / 37.).cos())
}
const NOISE: usize = 1 << 16;
/// Template samples per channel: the generation window plus one sample each side, so
/// sub-sample jitter interpolation reads contiguous slices. Sample `k` is at time
/// `k - FRAME - 1`.
const PADDED: usize = WINDOW + 2;
const TEMPLATE: usize = 4 * PADDED;
/// Unit-RMS background noise shared by every recording, with a shaped spectrum (see
/// [`realism::shaped_noise`]). Spikes read random windows of it, keeping generation one
/// lookup per sample.
fn noise_table() -> &'static [f32] {
    static TABLE: OnceLock<Vec<f32>> = OnceLock::new();
    TABLE.get_or_init(|| realism::shaped_noise(NOISE))
}
fn unit(x: u32) -> f32 {
    x as f32 / 4294967296.
}
/// Approximately standard normal (Irwin-Hall over the hash's four bytes).
fn normal(x: u32) -> f32 {
    (x.to_le_bytes().iter().map(|&b| b as f32).sum::<f32>() / 255. - 2.) * 3f32.sqrt()
}
fn hash(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846ca68b);
    x ^ (x >> 16)
}
/// LED positions (x1, y1, x2, y2 in 300 px/m) plus the true heading (0..65536 = 0..360°).
fn trajectory(seed: u32, duration: usize) -> Vec<[u16; 5]> {
    // A 50 Hz correlated walk. Low-occupancy 10 cm squares attract exploration,
    // while angular inertia, noise, speed changes and pauses keep motion varied.
    let mut state = seed;
    let mut random = || {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        (state >> 8) as f64 / 16777216.
    };
    let (mut x, mut y) = (0.4 + 0.2 * random(), 0.4 + 0.2 * random());
    let mut heading = random() * std::f64::consts::TAU;
    let (mut speed, mut target_speed, mut turn) = (0.12f64, 0.18f64, 0f64);
    let (mut pause, mut target_ticks) = (0usize, 0usize);
    let (mut target_x, mut target_y) = (0.5f64, 0.5f64);
    let mut visits = [0u32; 100];
    let mut positions = Vec::with_capacity(duration * 50);
    for step in 0..duration * 50 {
        let bin_x = ((x * 10.) as usize).min(9);
        let bin_y = ((y * 10.) as usize).min(9);
        visits[bin_x + bin_y * 10] += 1;
        if target_ticks == 0 || (target_x - x).hypot(target_y - y) < 0.035 {
            let mut best = f64::INFINITY;
            for (bin, &count) in visits.iter().enumerate() {
                let tx = (bin % 10) as f64 / 10. + 0.015 + random() * 0.07;
                let ty = (bin / 10) as f64 / 10. + 0.015 + random() * 0.07;
                let score = count as f64 + 75. * (tx - x).hypot(ty - y) + random() * 25.;
                if score < best {
                    best = score;
                    target_x = tx;
                    target_y = ty;
                }
            }
            target_ticks = 50 + (random() * 100.) as usize;
        }
        target_ticks -= 1;
        if step % 35 == 0 {
            target_speed = 0.06 + 0.24 * random();
        }
        if pause == 0 && random() < 0.0006 {
            pause = ((0.4 + 2.1 * random()) * 50.) as usize;
        }
        let look_x = x + heading.cos() * speed * 0.18;
        let look_y = y + heading.sin() * speed * 0.18;
        let wall_x = ((0.04 - look_x).max(0.) - (look_x - 0.96).max(0.)) * 18.;
        let wall_y = ((0.04 - look_y).max(0.) - (look_y - 0.96).max(0.)) * 18.;
        let distance = (target_x - x).hypot(target_y - y).max(0.001);
        let wanted = ((target_y - y) / distance + heading.sin() * 0.3 + wall_y)
            .atan2((target_x - x) / distance + heading.cos() * 0.3 + wall_x);
        let delta = (wanted - heading + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU)
            - std::f64::consts::PI;
        turn += ((delta * 3.).clamp(-3., 3.) - turn) * 0.1 + (random() - 0.5) * 0.3;
        heading += turn * 0.02;
        let desired_speed = if pause > 0 {
            pause -= 1;
            0.
        } else {
            target_speed * (1. - 0.6 * wall_x.hypot(wall_y).min(1.))
        };
        speed = (speed + (desired_speed - speed) * 0.04).clamp(0., 0.35);
        x += heading.cos() * speed * 0.02;
        y += heading.sin() * speed * 0.02;
        if !(0.025..=0.975).contains(&x) {
            x = x.clamp(0.025, 0.975);
            heading = std::f64::consts::PI - heading;
        }
        if !(0.025..=0.975).contains(&y) {
            y = y.clamp(0.025, 0.975);
            heading = -heading;
        }
        heading = heading.rem_euclid(std::f64::consts::TAU);
        let jitter_x = (random() - 0.5) * 0.003;
        let jitter_y = (random() - 0.5) * 0.003;
        positions.push([
            ((x + jitter_x) * 300.).round() as u16,
            ((y + jitter_y) * 300.).round() as u16,
            ((x + heading.cos() * 0.02 + jitter_x) * 300.).round() as u16,
            ((y + heading.sin() * 0.02 + jitter_y) * 300.).round() as u16,
            (heading / std::f64::consts::TAU * 65536.) as u16,
        ]);
    }
    positions
}

/// A cell's firing rate (Hz) as a function of position or heading, as a lookup table.
enum Tuning {
    /// Gaussian place field over a GRID x GRID map of the 1 m arena.
    Place(Vec<f32>),
    Grid(Vec<f32>),
    /// Gaussian head-direction tuning over 360 one-degree bins.
    Direction(Vec<f32>),
    Flat(f32),
}

struct GridSpec {
    spacing: f32,
    orientation: f32,
    phase: [f32; 2],
    baseline: f32,
    peak: f32,
}

/// Keep grid membership stable across trials, including both sorted cells on T7.
fn grid_cells(family: u32, tetrode: u32, cells: usize) -> Vec<bool> {
    let mut selected = vec![false; cells + 1];
    if !(5..=8).contains(&tetrode) {
        return selected;
    }
    let count = if tetrode == 7 {
        2
    } else {
        2 + hash(family ^ tetrode.wrapping_mul(131) ^ 0x6a1d) as usize % 4
    };
    let mut candidates: Vec<_> = (1..=cells).collect();
    if tetrode != 7 {
        candidates.sort_by_key(|&cell| {
            hash(family ^ tetrode.wrapping_mul(131) ^ (cell as u32).wrapping_mul(977))
        });
    }
    for cell in candidates.into_iter().take(count) {
        selected[cell] = true;
    }
    selected
}
impl GridSpec {
    fn rate(&self, x: f32, y: f32) -> f32 {
        let (sin, cos) = self.orientation.sin_cos();
        let rx = (x * cos + y * sin) / self.spacing;
        let ry = (-x * sin + y * cos) / self.spacing;
        // Invert the 60-degree lattice basis, then wrap into its unit phase tile.
        let v = ry / (3f32.sqrt() / 2.);
        let u = (rx - v / 2. - self.phase[0]).rem_euclid(1.);
        let v = (v - self.phase[1]).rem_euclid(1.);
        // The phase tile is oblique: use physical distance to the nearest periodic
        // image, so fields are circular and remain continuous across tile edges.
        let mut distance = f32::INFINITY;
        for a in [-1., 0., 1.] {
            for b in [-1., 0., 1.] {
                let (du, dv) = (u + a, v + b);
                distance = distance.min(du * du + du * dv + dv * dv);
            }
        }
        self.baseline + self.peak * (-distance / (2. * 0.13f32.powi(2))).exp()
    }
}
fn grid_spec(family: u32, trial_seed: u32, tetrode: u32, cell: usize) -> GridSpec {
    let r = |k: u32| {
        unit(hash(
            family ^ tetrode.wrapping_mul(131) ^ (cell as u32).wrapping_mul(977) ^ k,
        ))
    };
    let orientation = unit(hash(family ^ 0x6a01)) * std::f32::consts::PI / 3.
        + (unit(hash(trial_seed ^ 0x6a02)) - 0.5) * std::f32::consts::PI / 30.;
    let base = 0.36 * (0.97 + 0.06 * unit(hash(trial_seed ^ 0x6a03)));
    GridSpec {
        spacing: base * 1.4f32.powi(tetrode.saturating_sub(5) as i32),
        orientation,
        phase: [r(0x6a04), r(0x6a05)],
        baseline: 0.05 + 0.25 * r(0x6a06),
        peak: 4. + 16. * r(0x6a07),
    }
}
pub struct Synthetic {
    seed: u32,
    cells: usize,
    total: usize,
    positions: Rc<Vec<[u16; 5]>>,
    tunings: Vec<Tuning>,
    /// Per-cell theta modulation: depth m and m·cos/m·sin of the preferred phase, so
    /// rate × (1 + m·cos(theta − phase)) needs one sin/cos per tick, not per cell.
    modulation: Vec<[f32; 4]>,
    /// Spikes before each position tick; tick t holds starts[t]..starts[t + 1].
    starts: Vec<u32>,
    /// Per neuron and variant, 4 channels of PADDED samples.
    waves: Vec<f32>,
    neurons: Vec<Neuron>,
    background: Background,
    episodes: Episodes,
    realism: Realism,
    /// Recording gain: the experimenter sets it so the strongest neuron's peak nearly
    /// fills the ADC's ±127 range. Noise and artefacts are amplified with it.
    gain: f32,
    /// Per label, the chance that one of its events crosses threshold; firing rates are
    /// scaled by it, so faint neurons give few records and very faint ones none.
    detect: Vec<f32>,
    drift: Vec<f32>,
    /// Per-channel fractional amplitude change over the whole session. Non-zero for
    /// one or two cells per tetrode, as when the electrode moves relative to a cell;
    /// unequal channels move the cluster across the feature projections.
    trend: Vec<[f32; 4]>,
}
fn tuning(seed: u32, cell: usize, tetrode: u32) -> Tuning {
    let r = |k: u32| {
        unit(hash(
            seed ^ 0x7a11 ^ (cell as u32).wrapping_mul(977) ^ k << 24,
        ))
    };
    match hash(seed ^ 0x3c6e ^ cell as u32) % 4 {
        0 | 1 => {
            let (cx, cy) = (0.1 + 0.8 * r(1), 0.1 + 0.8 * r(2));
            let peak = 4. + 16. * r(4);
            // Broader fields and substantial background activity make the
            // non-grid spatial cells on T5–8 less sharply tuned.
            let (sigma, base) = if (5..=8).contains(&tetrode) {
                (0.16 + 0.12 * r(3), peak * (0.2 + 0.2 * r(5)))
            } else {
                (0.07 + 0.08 * r(3), 0.05 + 0.25 * r(5))
            };
            Tuning::Place(
                (0..GRID * GRID)
                    .map(|i| {
                        let x = ((i % GRID) as f32 + 0.5) / GRID as f32 - cx;
                        let y = ((i / GRID) as f32 + 0.5) / GRID as f32 - cy;
                        base + peak * (-(x * x + y * y) / (2. * sigma * sigma)).exp()
                    })
                    .collect(),
            )
        }
        2 => {
            // Tuning width (full width at half maximum) between 30 and 180 degrees.
            let (preferred, width) = (360. * r(1), 30. + 150. * r(2));
            let sigma = width / 2.355;
            let (peak, base) = (3. + 12. * r(3), 0.1 + 0.4 * r(4));
            Tuning::Direction(
                (0..360)
                    .map(|d| {
                        let delta = (d as f32 + 0.5 - preferred + 540.).rem_euclid(360.) - 180.;
                        base + peak * (-delta * delta / (2. * sigma * sigma)).exp()
                    })
                    .collect(),
            )
        }
        _ => Tuning::Flat(0.3 + 5.7 * r(1)),
    }
}
/// Poisson count by inversion; `u` is uniform on [0, 1).
/// Where a template's variable tail starts, in template samples: two after the dip
/// that follows the largest peak (on its strongest channel).
fn template_knee(template: &[f32]) -> f32 {
    let (mut at, mut top) = (0, 0f32);
    for (i, &v) in template.iter().enumerate() {
        if v.abs() > top.abs() {
            (at, top) = (i, v);
        }
    }
    let (channel, peak) = (at / PADDED, at % PADDED);
    let wave = &template[channel * PADDED..][..PADDED];
    let end = (peak + 16).min(PADDED);
    let dip = (peak + 1..end)
        .min_by(|&a, &b| (top.signum() * wave[a]).total_cmp(&(top.signum() * wave[b])))
        .unwrap_or(peak);
    (dip + 2) as f32
}
fn poisson(mean: f64, u: f64) -> u32 {
    let (mut k, mut p) = (0, (-mean).exp());
    let mut cdf = p;
    while u > cdf && k < 1000 {
        k += 1;
        p *= mean / k as f64;
        cdf += p;
    }
    k
}
impl Synthetic {
    #[cfg(test)]
    fn new(seed: u32, cells: usize, total: usize, duration: usize, tetrode: u32) -> Self {
        Self::new_trial(seed, 0, cells, total, duration, tetrode)
    }
    #[cfg(test)]
    pub(crate) fn new_trial(
        family: u32,
        trial: u32,
        cells: usize,
        total: usize,
        duration: usize,
        tetrode: u32,
    ) -> Self {
        Self::new_trial_with(
            family,
            trial,
            cells,
            total,
            duration,
            tetrode,
            Realism::default(),
        )
    }
    pub(crate) fn new_trial_with(
        family: u32,
        trial: u32,
        cells: usize,
        total: usize,
        duration: usize,
        tetrode: u32,
        realism: Realism,
    ) -> Self {
        let seed = family.wrapping_add(trial.wrapping_mul(173));
        let trial_seed = seed;
        let cells = cells.clamp(1, 100);
        let positions = TRAJECTORIES.with(|cache| {
            let mut cache = cache.borrow_mut();
            if let Some(existing) = cache.get(&(seed, duration)).and_then(Weak::upgrade) {
                return existing;
            }
            let positions = Rc::new(trajectory(seed, duration));
            cache.insert((seed, duration), Rc::downgrade(&positions));
            positions
        });
        let seed = hash(seed ^ tetrode.wrapping_mul(131));
        // Neurons that trigger records sit 20-60 µm from the tetrode; one in five is
        // fast-spiking. Each is placed again until its typical spike reaches threshold,
        // so `cells` counts neurons that give records; fainter ones are the background
        // population. Index 0 is a placeholder for multi-unit records.
        let neurons: Vec<Neuron> = (0..=cells)
            .map(|cell| {
                let base = hash(seed ^ (cell as u32).wrapping_mul(701) ^ 0x6e0);
                let fast = cell > 0 && hash(base ^ 0xfa57) % 5 == 0;
                let mut neuron = Neuron::new(base, realism::place(base, 20., 60.), fast);
                for attempt in 1..64u32 {
                    if cell == 0 || neuron.trigger_peak(realism.falloff) >= THRESHOLD {
                        break;
                    }
                    let s = hash(base ^ attempt.wrapping_mul(0x632b_e5ab));
                    neuron = Neuron::new(s, realism::place(s, 20., 60.), fast);
                }
                neuron
            })
            .collect();
        let mut waves = vec![0.; (cells + 1) * VARIANTS * TEMPLATE];
        for (cell, neuron) in neurons.iter().enumerate().skip(1) {
            // Variants 0-3 are typical spikes, 4-5 start in the dendrite, and 6-15 are
            // attenuated, slightly wider and later, like spikes late in a burst.
            for variant in 0..VARIANTS {
                let v = Variant {
                    late: if variant >= 6 { variant as f32 } else { 0. },
                    dendritic: (4..6).contains(&variant),
                };
                let out = &mut waves[(cell * VARIANTS + variant) * TEMPLATE..][..TEMPLATE];
                neuron.render(realism.falloff, v, -(FRAME as f32) - 1., PADDED, out);
            }
        }
        let drift = (0..=cells)
            .map(|cell| unit(hash(seed ^ 0xd1f7 ^ cell as u32)) * std::f32::consts::TAU)
            .collect();
        let mut trend = vec![[0f32; 4]; cells + 1];
        // Drift is shown on clearly visible cells where there are any.
        let strong: Vec<usize> = (1..=cells)
            .filter(|&c| neurons[c].peaks(realism.falloff).iter().any(|&p| p > 40.))
            .collect();
        let candidates = if strong.is_empty() {
            (1..=cells).collect()
        } else {
            strong
        };
        for k in 0..1 + (hash(seed ^ 0xd21f) & 1) {
            let cell = candidates[hash(seed ^ 0xd220 ^ k) as usize % candidates.len()];
            for (channel, t) in trend[cell].iter_mut().enumerate() {
                *t = (unit(hash(seed ^ 0xd230 ^ (k * 4 + channel as u32))) - 0.5) * 0.5;
            }
            // One channel changes strongly (±35-55%), so the drift is easy to see.
            let strong = hash(seed ^ 0xd240 ^ k) as usize % 4;
            let size = 0.35 + 0.2 * unit(hash(seed ^ 0xd250 ^ k));
            trend[cell][strong] = if hash(seed ^ 0xd260 ^ k) & 1 == 0 {
                size
            } else {
                -size
            };
        }
        noise_table();
        let grid_cells = grid_cells(family, tetrode, cells);
        let mut synthetic = Self {
            seed,
            cells,
            total,
            positions,
            tunings: (0..=cells)
                .map(|cell| {
                    if grid_cells[cell] {
                        let spec = grid_spec(
                            family,
                            family.wrapping_add(trial.wrapping_mul(173)),
                            tetrode,
                            cell,
                        );
                        Tuning::Grid(
                            (0..GRID * GRID)
                                .map(|i| {
                                    spec.rate(
                                        ((i % GRID) as f32 + 0.5) / GRID as f32,
                                        ((i / GRID) as f32 + 0.5) / GRID as f32,
                                    )
                                })
                                .collect(),
                        )
                    } else {
                        tuning(seed, cell, tetrode)
                    }
                })
                .collect(),
            modulation: (0..=cells)
                .map(|cell| {
                    let r = |k: u32| {
                        unit(hash(
                            seed ^ 0x7e7a ^ (cell as u32).wrapping_mul(613) ^ k << 24,
                        ))
                    };
                    // Mostly weak, sometimes strong; noise events are unmodulated.
                    let depth = if cell == 0 { 0. } else { 0.9 * r(1).powf(1.6) };
                    let phase = r(2) * std::f32::consts::TAU;
                    [depth, depth * phase.cos(), depth * phase.sin(), phase]
                })
                .collect(),
            starts: vec![],
            waves,
            background: Background::new(seed, realism.falloff),
            episodes: Episodes::new(trial_seed, seed, duration, realism.artefacts),
            gain: {
                let strongest = neurons[1..]
                    .iter()
                    .flat_map(|n| n.peaks(realism.falloff))
                    .fold(1f32, f32::max);
                (100. + 20. * unit(hash(seed ^ 0x6a1))) / strongest
            },
            detect: vec![],
            neurons,
            realism,
            drift,
            trend,
        };
        for (cell, neuron) in synthetic.neurons.iter().enumerate() {
            // Fast-spiking interneurons fire fast and are not spatially tuned.
            if neuron.fast && !matches!(synthetic.tunings[cell], Tuning::Grid(_)) {
                let r = unit(hash(seed ^ 0xf5 ^ cell as u32));
                synthetic.tunings[cell] = Tuning::Flat(8. + 17. * r);
            }
        }
        // Artefacts follow the neurons as extra labels; their rates come from episodes.
        for kind in 0..ARTEFACTS.len() {
            synthetic.tunings.push(Tuning::Flat(kind as f32));
            synthetic.modulation.push([0.; 4]);
            synthetic.drift.push(0.);
            synthetic.trend.push([0.; 4]);
        }
        synthetic.detect = (0..synthetic.labels())
            .map(|l| synthetic.detection(l))
            .collect();
        synthetic.spike_counts();
        synthetic
    }
    /// Labels: 0 for multi-unit records, 1..=cells for neurons, then one per artefact.
    pub(crate) fn labels(&self) -> usize {
        self.tunings.len()
    }
    /// Firing rates at a position tick, as a running sum over cells (for sampling
    /// which cell fired); returns the total rate.
    fn rates(&self, tick: usize, cumulative: &mut Vec<f32>) -> f32 {
        let p = self.positions[tick];
        let bin = (p[0] as usize * GRID / 300).min(GRID - 1)
            + (p[1] as usize * GRID / 300).min(GRID - 1) * GRID;
        let degree = p[4] as usize * 360 >> 16;
        let (sin, cos) = (theta((tick as f64 + 0.5) * DT) as f32).sin_cos();
        cumulative.clear();
        let mut sum = 0.;
        let seconds = ((tick as f64 + 0.5) * DT) as f32;
        for (label, (t, [_, a, b, _])) in self.tunings.iter().zip(&self.modulation).enumerate() {
            sum += if label > self.cells {
                let kind = label - self.cells - 1;
                self.episodes.rate(kind, seconds, self.realism.artefacts) * self.detect[label]
            } else {
                let rate = match t {
                    Tuning::Place(map) | Tuning::Grid(map) => map[bin],
                    Tuning::Direction(curve) => curve[degree],
                    Tuning::Flat(rate) => *rate,
                };
                rate * (1. + a * cos + b * sin) * if label > 0 { self.detect[label] } else { 1. }
            };
            cumulative.push(sum);
        }
        sum
    }
    /// Inhomogeneous Poisson spike counts per tick, with rates scaled so the
    /// expected total is the requested `total`. The actual total varies around it.
    fn spike_counts(&mut self) {
        let ticks = self.positions.len();
        let mut cumulative = Vec::with_capacity(self.cells + 1);
        // Multi-unit records (label 0) are about 10% of neuron-triggered records.
        self.tunings[0] = Tuning::Flat(0.);
        let mut expected: Vec<f64> = (0..ticks)
            .map(|t| self.rates(t, &mut cumulative) as f64)
            .collect();
        let noise = expected.iter().sum::<f64>() / ticks.max(1) as f64 * 0.1 / 0.9;
        self.tunings[0] = Tuning::Flat(noise as f32);
        expected.iter_mut().for_each(|r| *r = (*r + noise) * DT);
        let scale = self.total as f64 / expected.iter().sum::<f64>();
        self.starts = std::iter::once(0)
            .chain(expected.iter().enumerate().scan(0u32, |sum, (t, &e)| {
                let u = unit(hash(self.seed ^ hash(t as u32 ^ 0x9015))) as f64;
                *sum += poisson(e * scale, u);
                Some(*sum)
            }))
            .collect();
        self.total = *self.starts.last().unwrap() as usize;
    }
    /// Visit spikes first..first+n in time order as (index, cell, timestamp). Each
    /// spike in a tick picks a cell by rate share, then an offset within the tick by
    /// rejection against that cell's theta modulation.
    fn each_spike(&self, first: usize, n: usize, mut f: impl FnMut(usize, usize, u32)) {
        let end = first + n;
        let mut tick = self.starts.partition_point(|&s| s as usize <= first) - 1;
        let mut cumulative = Vec::with_capacity(self.cells + 1);
        let mut spikes: Vec<(u32, usize)> = vec![];
        let mut index = first;
        while index < end {
            let (a, b) = (self.starts[tick] as usize, self.starts[tick + 1] as usize);
            if b > index {
                let sum = self.rates(tick, &mut cumulative);
                spikes.clear();
                for j in 0..b - a {
                    let mut h =
                        hash(self.seed ^ hash(tick as u32) ^ (j as u32).wrapping_mul(0x2545f491));
                    let u = unit(hash(h)) * sum;
                    let cell = cumulative
                        .partition_point(|&c| c <= u)
                        .min(self.labels() - 1);
                    let [depth, .., phase] = self.modulation[cell];
                    let mut offset = unit(h);
                    for _ in 0..16 {
                        let t = (tick as f64 + offset as f64) * DT;
                        let accept = (1. + depth * (theta(t) as f32 - phase).cos()) / (1. + depth);
                        if unit(hash(h ^ 0xacce)) < accept {
                            break;
                        }
                        h = hash(h);
                        offset = unit(h);
                    }
                    spikes.push(((offset * TICK as f32) as u32, cell));
                }
                spikes.sort_unstable();
                for (j, &(offset, cell)) in spikes.iter().enumerate().take(end - a).skip(index - a)
                {
                    f(a + j, cell, tick as u32 * TICK + offset);
                }
                index = b.min(end);
            }
            tick += 1;
        }
    }
    /// The chance that an event of `label` crosses threshold cleanly, from trial
    /// events; under 5% counts as never. Artefacts are tried during their episodes.
    fn detection(&self, label: usize) -> f32 {
        const TRIALS: u32 = 48;
        let mut acc = [[0f32; WINDOW]; 4];
        let mut hits = 0;
        for k in 0..TRIALS {
            let h = hash(self.seed ^ 0xde7 ^ (label as u32).wrapping_mul(0x51ed) ^ k << 20);
            let seconds = if label > self.cells {
                let list = &self.episodes.kinds[label - self.cells - 1];
                if list.is_empty() {
                    return 0.;
                }
                let e = &list[k as usize % list.len()];
                e.start + (e.end - e.start) * unit(hash(h ^ 0x5ec))
            } else {
                -1. // Outside every episode.
            };
            hits += self
                .event(label, h, seconds, unit(hash(h ^ 0x9a)), &mut acc)
                .is_some() as u32;
        }
        let p = hits as f32 / TRIALS as f32;
        if p < 0.05 {
            0.
        } else {
            p
        }
    }
    /// Generate one candidate event of `label` over the window, before the recording
    /// gain, into `acc`. Returns the window sample of its first threshold crossing on
    /// any channel, if that leaves `PRE` samples before it and the rest of the record
    /// after it; otherwise the event would not be recorded as this record.
    fn event(
        &self,
        label: usize,
        h: u32,
        seconds: f32,
        phase: f32,
        acc: &mut [[f32; WINDOW]; 4],
    ) -> Option<usize> {
        let table = noise_table();
        let window = |x: u32| &table[x as usize % (NOISE - WINDOW)..][..WINDOW];
        let r = |k: u32| hash(h ^ k.wrapping_mul(0x9e3779b9));
        acc.iter_mut().for_each(|a| a.fill(0.));
        // Add a 4 × 50 waveform (time base 0..50) starting at time `offset`.
        let add = |acc: &mut [[f32; WINDOW]; 4], w: &[f32], offset: isize, scale: f32| {
            // Window samples i with 0 <= i - FRAME - offset < 50.
            let shift = FRAME as isize + offset;
            let (lo, hi) = (
                shift.max(0) as usize,
                (shift + 50).clamp(0, WINDOW as isize) as usize,
            );
            for (channel, a) in acc.iter_mut().enumerate() {
                let w = &w[channel * 50..][..50];
                for i in lo..hi {
                    a[i] += scale * w[(i as isize - shift) as usize];
                }
            }
        };
        let artefact = (label > self.cells).then(|| label - self.cells - 1);
        if label == 0 {
            // A distant neuron that crossed threshold only with the noise's help.
            let w = &self.background.pool[(r(1) as usize % realism::POOL) * 200..][..200];
            let top = w.iter().fold(0f32, |m, &v| m.max(v)).max(0.1);
            let scale = (0.75 + 0.5 * unit(r(2))) * THRESHOLD / top;
            add(acc, w, 0, scale);
        } else if artefact.is_none() {
            // About one spike in six falls late in a burst, and one in forty
            // pyramidal-cell events starts in the dendrite.
            let variant = if r(1) % 6 == 0 {
                6 + r(2) as usize % 10
            } else if !self.neurons[label].fast && r(8) % 40 == 0 {
                4 + r(2) as usize % 2
            } else {
                r(2) as usize % 4
            };
            let template = &self.waves[(label * VARIANTS + variant) * TEMPLATE..][..TEMPLATE];
            // Slow per-cell drift over the session and small per-spike gain jitter.
            let gain = (1.
                + 0.08 * (std::f32::consts::TAU * 1.5 * phase + self.drift[label]).sin())
                * (1. + 0.05 * normal(r(3)));
            // Sub-sample timing jitter (±0.45 samples).
            let jitter = (unit(r(4)) - 0.5) * 0.9;
            let start = jitter + 1.;
            // The sharp spike and the dip just after it repeat closely, but what follows
            // (repolarisation and after-hyperpolarisation) varies with firing history:
            // past a knee two samples after the dip, each spike scales and stretches it.
            let knee = template_knee(template);
            let tail = (1. + 0.4 * normal(r(14))).max(0.2);
            let stretch = (1. + 0.15 * normal(r(15))).clamp(0.7, 1.5);
            for (channel, a) in acc.iter_mut().enumerate() {
                let wave = &template[channel * PADDED..][..PADDED];
                let gain = gain * (1. + self.trend[label][channel] * (phase - 0.5));
                for (i, v) in a.iter_mut().enumerate() {
                    let mut x = start + i as f32;
                    let mut scale = gain;
                    if x > knee {
                        let past = x - knee;
                        x = knee + past / stretch;
                        // Ease in over three samples so the knee leaves no step.
                        scale *= 1. + (tail - 1.) * (past / 3.).min(1.);
                    }
                    let k = (x as usize).min(PADDED - 2);
                    let f = (x - k as f32).min(1.);
                    *v += scale * (wave[k] + (wave[k + 1] - wave[k]) * f);
                }
            }
        }
        // Weak spikes from the far population, and the fast-spiking partners.
        let background = self.realism.background;
        let far = poisson(
            realism::BACKGROUND_PER_RECORD * background as f64,
            unit(r(20)) as f64,
        );
        for j in 0..far {
            let k = r(21 + j);
            let w = &self.background.pool[(k as usize % realism::POOL) * 200..][..200];
            // Distance and orientation vary each far spike's size (heavy-tailed).
            let size = 0.7 * (0.5 * normal(hash(k ^ 0x5a))).exp();
            add(acc, w, (hash(k) % 100) as isize - 45, size);
        }
        for p in 0..realism::PARTNERS {
            if unit(r(40 + p as u32)) < realism::PARTNER_OVERLAP * background {
                let w = &self.background.partners[p * 200..][..200];
                add(acc, w, (r(42 + p as u32) % 70) as isize - 30, 1.);
            }
        }
        // Occasional overlapping spike from another neuron that triggers records.
        if label <= self.cells && r(11) % if label == 0 { 6 } else { 25 } == 0 {
            let other = 1 + r(12) as usize % self.cells;
            let w = &self.waves[other * VARIANTS * TEMPLATE..][..TEMPLATE];
            let offset = (r(13) % 60) as isize - 20;
            for (channel, a) in acc.iter_mut().enumerate() {
                for (i, v) in a.iter_mut().enumerate() {
                    let k = i as isize + 1 - offset;
                    if (0..PADDED as isize).contains(&k) {
                        *v += w[channel * PADDED + k as usize];
                    }
                }
            }
        }
        self.episodes
            .contaminate(seconds, artefact, r(30), table, acc);
        // Slow activity the 300 Hz high-pass lets through (high gamma, ripples): a wander
        // across the record, mostly shared by the channels, and in about one record in
        // twenty-five a ripple several times larger.
        let ripple = if r(50) % 25 == 0 { 3. } else { 1. };
        let slow = NOISE_RMS * 0.7 * ripple * (-2. * unit(r(51)).max(1e-6).ln()).sqrt();
        let hz = 150. + 250. * unit(r(52));
        let at = std::f32::consts::TAU * unit(r(53));
        for (channel, a) in acc.iter_mut().enumerate() {
            let own = 0.8 + 0.4 * unit(r(54 + channel as u32));
            let lag = 0.3 * (unit(r(58 + channel as u32)) - 0.5);
            for (i, v) in a.iter_mut().enumerate() {
                let t = i as f32 / 48000.;
                *v += slow * own * (std::f32::consts::TAU * hz * t + at + lag).sin();
            }
        }
        // Log-normal noise level gives heavy tails; multi-unit records are noisier.
        let level = NOISE_RMS * (0.35 * normal(r(5))).exp() * if label == 0 { 1.5 } else { 1. };
        let common = window(r(6));
        for (channel, a) in acc.iter_mut().enumerate() {
            let own = window(r(7 + channel as u32));
            for (i, v) in a.iter_mut().enumerate() {
                *v += level * (0.45 * common[i] + 0.9 * own[i]);
            }
        }
        // The first sample at or over threshold on any channel triggers the record.
        let first = (0..WINDOW).find(|&i| acc.iter().any(|a| a[i] >= THRESHOLD))?;
        (PRE..=WINDOW - (LEN - PRE))
            .contains(&first)
            .then_some(first)
    }
    fn records(&self, first: usize, output: &mut [u8]) {
        let mut acc = [[0f32; WINDOW]; 4];
        self.each_spike(first, output.len() / 216, |index, label, ticks| {
            let record = &mut output[(index - first) * 216..][..216];
            let seconds = ticks as f32 / 96000.;
            let phase = index as f32 / self.total as f32;
            // Redraw the event's random parts until it crosses threshold cleanly. Rates
            // are already scaled by the chance of that, so this keeps the right count.
            let base = hash(self.seed.wrapping_add(index as u32).wrapping_add(0x12345));
            let mut found = None;
            for attempt in 0..1000u32 {
                let h = if attempt == 0 {
                    base
                } else {
                    hash(base ^ attempt.wrapping_mul(0x2c1b_3c6d))
                };
                if let Some(at) = self.event(label, h, seconds, phase, &mut acc) {
                    found = Some(at);
                    break;
                }
            }
            // Detection under 5% gives no events, so this is never reached in practice.
            let at = found.unwrap_or(PRE);
            for (channel, a) in acc.iter().enumerate() {
                let p = channel * 54;
                record[p..p + 4].copy_from_slice(&ticks.to_be_bytes());
                let out: &mut [u8; 50] = (&mut record[p + 4..p + 54]).try_into().unwrap();
                for (o, v) in out.iter_mut().zip(&a[at - PRE..at - PRE + LEN]) {
                    // `round_ties_even` is one Wasm instruction (`round` is a libm call); the
                    // saturating float-to-int cast also clips like the ADC.
                    *o = (self.gain * v).round_ties_even() as i8 as u8;
                }
            }
        });
    }
}
/// Byte-level output used by `dataset`; each fills fixed-size records so any
/// range can be produced independently.
impl Synthetic {
    /// The simulated spike count (Poisson, so close to but not exactly the requested total).
    /// The truth file's description of every label, with its record count.
    pub(crate) fn truth_json(&self) -> String {
        let mut counts = vec![0usize; self.labels()];
        self.each_spike(0, self.total, |_, label, _| counts[label] += 1);
        let list = |v: &[f32]| {
            v.iter()
                .map(|x| format!("{x:.1}"))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let mut labels = vec![format!(
            "    {{\"label\": 0, \"kind\": \"multi-unit\", \"records\": {}}}",
            counts[0]
        )];
        for (label, n) in self.neurons.iter().enumerate().skip(1) {
            let peaks = n.peaks(self.realism.falloff).map(|p| p * self.gain);
            let distance = n.soma.iter().map(|v| v * v).sum::<f32>().sqrt();
            let snr = peaks.iter().fold(0f32, |m, &v| m.max(v)) / (NOISE_RMS * self.gain);
            labels.push(format!(
                "    {{\"label\": {label}, \"kind\": \"{}\", \"records\": {}, \"detected\": {:.2}, \"distance_um\": {distance:.1}, \"position_um\": [{}], \"peaks\": [{}], \"snr\": {snr:.2}}}",
                if n.fast { "fast-spiking" } else { "pyramidal" },
                counts[label],
                self.detect[label],
                list(&n.soma),
                list(&peaks),
            ));
        }
        for (kind, name) in ARTEFACTS.iter().enumerate() {
            let episodes = &self.episodes.kinds[kind];
            let seconds: f32 = episodes.iter().map(|e| e.end - e.start).sum();
            let channel = if kind == realism::CONNECTION {
                format!(", \"channel\": {}", self.episodes.bad_channel + 1)
            } else {
                String::new()
            };
            labels.push(format!(
                "    {{\"label\": {}, \"kind\": \"{name}\", \"records\": {}, \"episodes\": {}, \"seconds\": {seconds:.1}{channel}}}",
                self.cells + 1 + kind,
                counts[self.cells + 1 + kind],
                episodes.len(),
            ));
        }
        format!(
            "{{\n  \"gain\": {:.3}, \"noise_rms\": {:.2}, \"threshold\": {:.1}, \"falloff\": {}, \"background\": {}, \"artefacts\": {},\n  \"labels\": [\n{}\n  ]\n}}\n",
            self.gain,
            NOISE_RMS * self.gain,
            THRESHOLD * self.gain,
            self.realism.falloff,
            self.realism.background,
            self.realism.artefacts,
            labels.join(",\n")
        )
    }
    pub(crate) fn spikes(&self) -> usize {
        self.total
    }
    pub(crate) fn ticks(&self) -> usize {
        self.positions.len()
    }
    /// 216-byte tetrode records for spikes `first..`, one per 216 bytes of `output`.
    pub(crate) fn tetrode(&self, first: usize, output: &mut [u8]) {
        assert!(first + output.len() / 216 <= self.total);
        self.records(first, output);
    }
    /// 4-byte cut labels for spikes `first..`.
    pub(crate) fn cut(&self, first: usize, output: &mut [u8], sorted: Sorted) {
        let n = output.len() / 4;
        assert!(first + n <= self.total);
        self.each_spike(first, n, |index, cell, _| {
            let cell = match sorted {
                Sorted::Truth => cell,
                Sorted::All if cell <= self.cells => cell,
                Sorted::First(keep) if cell <= keep => cell,
                _ => 0,
            };
            output[(index - first) * 4..][..4].copy_from_slice(&[
                b'0' + (cell / 100) as u8,
                b'0' + (cell / 10 % 10) as u8,
                b'0' + (cell % 10) as u8,
                b' ',
            ]);
        });
    }
    /// One `.egf` byte per sample for samples `first..` of LFP channel `channel` (1 or 2), at
    /// `EGF_RATE`: the theta rhythm that modulates the spikes, larger when running faster,
    /// with slow delta waves, theta-nested gamma and noise. Channel 2 is smaller and a little
    /// later in phase, as from a nearby site.
    pub(crate) fn egf(&self, first: usize, output: &mut [u8], channel: u32) {
        let tau = std::f64::consts::TAU;
        let (scale, lag) = if channel == 1 { (1., 0.) } else { (0.75, 0.35) };
        let offset = hash(self.seed ^ 0xe6f0 ^ channel) as usize;
        let noise = noise_table();
        let per_tick = EGF_RATE / 50;
        let dt = 1. / EGF_RATE as f64;
        let last = self.positions.len() - 1;
        // A unit phasor and its per-sample rotation.
        let phasor = |phase: f64| (phase.cos(), phase.sin());
        let rotate = |(re, im): (f64, f64), (c, s): (f64, f64)| (re * c - im * s, re * s + im * c);
        // Each 20 ms position tick starts from exact phases and rotates them sample by sample
        // (theta's frequency taken as constant over the tick), so any range reads the same.
        let end = first + output.len();
        for tick in first / per_tick..end.div_ceil(per_tick) {
            let s0 = tick * per_tick;
            let t0 = s0 as f64 * dt;
            // Speed (cm/s at 300 px/m) over the surrounding 200 ms of the walk.
            let (a, b) = (
                self.positions[tick.min(last).saturating_sub(5)],
                self.positions[(tick + 5).min(last)],
            );
            let distance = (a[0] as f64 - b[0] as f64).hypot(a[1] as f64 - b[1] as f64);
            let speed = (distance / 3. / 0.2).min(40.);
            let amplitude = scale * (20. + 1.2 * speed);
            let theta0 = theta(t0) - lag;
            let step = (theta(t0 + per_tick as f64 * dt) - lag - theta0) / per_tick as f64;
            let mut th = phasor(theta0);
            let mut slow = phasor(tau * 1.3 * t0 + channel as f64);
            let mut slower = phasor(tau * 2.9 * t0);
            let mut gamma = phasor(tau * 55. * t0);
            let (r_th, r_slow, r_slower, r_gamma) = (
                phasor(step),
                phasor(tau * 1.3 * dt),
                phasor(tau * 2.9 * dt),
                phasor(tau * 55. * dt),
            );
            let harmonic = phasor(0.6);
            for i in s0..s0 + per_tick {
                if i >= first && i < end {
                    // sin(2θ + 0.6) from θ's phasor squared, turned by 0.6.
                    let double = rotate(rotate(th, th), harmonic);
                    let value = amplitude * (th.1 + 0.2 * double.1)
                        + 14. * slow.1
                        + 7. * slower.1
                        + 5. * (1. + th.0) * gamma.1
                        + 4. * noise[(offset + i) % NOISE] as f64;
                    output[i - first] = value.round().clamp(-128., 127.) as i8 as u8;
                }
                th = rotate(th, r_th);
                slow = rotate(slow, r_slow);
                slower = rotate(slower, r_slower);
                gamma = rotate(gamma, r_gamma);
            }
        }
    }
    /// 20-byte position records for ticks `first..`.
    pub(crate) fn position(&self, first: usize, output: &mut [u8]) {
        output.fill(0);
        for (k, record) in output.chunks_exact_mut(20).enumerate() {
            let i = first + k;
            record[..4].copy_from_slice(&(i as u32 * TICK).to_be_bytes());
            for channel in 0..4 {
                record[4 + channel * 2..6 + channel * 2]
                    .copy_from_slice(&self.positions[i][channel].to_be_bytes());
            }
            record[12..14].copy_from_slice(&12u16.to_be_bytes());
            record[14..16].copy_from_slice(&8u16.to_be_bytes());
        }
    }
}
const TAIL: &[u8] = b"\r\ndata_end";
/// `.egf` samples per second.
const EGF_RATE: usize = 5000;
/// `.egf` files per trial.
const EGF_CHANNELS: u32 = 2;
/// The trials (from 0) with a `.ttl` log.
const TTL_TRIALS: [usize; 2] = [0, 2];

/// A `.ttl` log like an acquisition system writes: a light on TTL 4, switched on and off in
/// blocks of about two minutes (from about a minute in), and brief reward pulses on TTL 2
/// every 10 to 40 s. Times in seconds.
fn ttl_log(seed: u32, trial: u32, duration: usize) -> String {
    let mut events: Vec<(f64, u32, u8)> = vec![];
    let draw = |salt: u32, i: u32| {
        unit(hash(
            seed ^ trial.wrapping_mul(7919) ^ salt ^ i.wrapping_mul(0x9e37),
        )) as f64
    };
    let end = duration as f64;
    let (mut t, mut on, mut i) = (55. + 10. * draw(0x7110, 0), true, 0);
    while t < end {
        events.push((t, 4, on as u8));
        on = !on;
        i += 1;
        t += 110. + 20. * draw(0x7111, i);
    }
    let (mut t, mut i) = (5. + 10. * draw(0x7220, 0), 0);
    while t + 0.05 < end {
        events.push((t, 2, 1));
        events.push((t + 0.05, 2, 0));
        i += 1;
        t += 10. + 30. * draw(0x7221, i);
    }
    events.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut text = format!(
        "trial_date SIMULATED\ntrial_time {}:00\ncreated_by Waveform simulated data\nduration {duration}\ndata_start",
        if trial > 0 { 13 } else { 12 }
    );
    for (t, channel, level) in events {
        text += &format!("ttl_{channel} {t:.4} {level}\n");
    }
    text + "\ndata_end"
}

/// What to simulate. Files are named `{name}-a.set`, `{name}-a.1`, `{name}-a_1.cut`, ...
pub struct Params {
    pub seed: u32,
    pub name: String,
    pub trials: usize,
    pub tetrodes: usize,
    /// Seconds per trial.
    pub duration: usize,
    /// Cells per tetrode, cycled over tetrodes.
    pub cells: Vec<usize>,
    /// Requested spikes per recording in trial-major order, cycled: one value for
    /// all, `tetrodes` values for per-tetrode counts, or one per recording.
    pub spikes: Vec<usize>,
    pub realism: Realism,
}
impl Params {
    fn check(&self) -> Result<(), String> {
        let bad = |what: &str| Err(format!("invalid {what}"));
        if self.name.is_empty() || self.name.contains(['/', '\\']) {
            return bad("name");
        }
        if !(1..=26).contains(&self.trials) {
            return bad("trials (1-26)");
        }
        if !(1..=64).contains(&self.tetrodes) {
            return bad("tetrodes (1-64)");
        }
        if !(1..=36000).contains(&self.duration) {
            return bad("duration (1-36000 s)");
        }
        if self.cells.is_empty() || self.cells.iter().any(|c| !(1..=100).contains(c)) {
            return bad("cells (1-100)");
        }
        if self.spikes.is_empty() || self.spikes.iter().any(|s| !(1..=20_000_000).contains(s)) {
            return bad("spikes (1-20000000)");
        }
        let r = self.realism;
        if !(0.5..=4.).contains(&r.falloff) {
            return bad("falloff (0.5-4)");
        }
        if !(0. ..=10.).contains(&r.background) {
            return bad("background (0-10)");
        }
        if !(0. ..=20.).contains(&r.artefacts) {
            return bad("artefacts (0-20)");
        }
        Ok(())
    }
}

/// Which labels a cut file gives.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Sorted {
    /// Every neuron, with artefacts left in noise group 0, as a person would cut it.
    All,
    /// Only neurons 1..=n; everything else stays in group 0, like a partial cut.
    First(usize),
    /// The source of every record, artefacts included (see `Dataset::truth`).
    Truth,
}

enum Body {
    Text,
    Tetrode(Rc<Synthetic>),
    Position(Rc<Synthetic>),
    Cut(Rc<Synthetic>, Sorted),
    Egf(Rc<Synthetic>, u32),
}

pub struct SyntheticFile {
    pub name: String,
    header: Vec<u8>,
    body: Body,
}
impl SyntheticFile {
    /// Raw tetrode recordings and continuous signals, which are too large to materialise up
    /// front.
    pub fn is_lazy(&self) -> bool {
        matches!(self.body, Body::Tetrode(_) | Body::Egf(..))
    }
    fn record(&self) -> usize {
        match self.body {
            Body::Text => 1,
            Body::Tetrode(_) => 216,
            Body::Position(_) => 20,
            Body::Cut(..) => 4,
            Body::Egf(..) => 1,
        }
    }
    fn body_len(&self) -> usize {
        match &self.body {
            Body::Text => 0,
            Body::Tetrode(s) => s.spikes() * 216,
            Body::Position(s) => s.ticks() * 20,
            Body::Cut(s, _) => s.spikes() * 4,
            Body::Egf(s, _) => s.ticks() * (EGF_RATE / 50),
        }
    }
    fn tail(&self) -> &'static [u8] {
        match self.body {
            Body::Tetrode(_) | Body::Position(_) | Body::Egf(..) => TAIL,
            _ => b"",
        }
    }
    pub fn size(&self) -> usize {
        self.header.len() + self.body_len() + self.tail().len()
    }
    /// Fill `out` with the file's bytes starting at `offset`.
    pub fn read(&self, offset: usize, mut out: &mut [u8]) {
        assert!(offset + out.len() <= self.size());
        let (h, b) = (self.header.len(), self.body_len());
        let mut pos = offset;
        while !out.is_empty() {
            let end = if pos < h {
                h
            } else if pos < h + b {
                h + b
            } else {
                self.size()
            };
            let n = (end - pos).min(out.len());
            let (part, rest) = std::mem::take(&mut out).split_at_mut(n);
            if pos < h {
                part.copy_from_slice(&self.header[pos..][..part.len()]);
            } else if pos < h + b {
                self.read_body(pos - h, part);
            } else {
                part.copy_from_slice(&self.tail()[pos - h - b..][..part.len()]);
            }
            pos += part.len();
            out = rest;
        }
    }
    /// Generate whole records covering the range, then copy the requested bytes.
    fn read_body(&self, offset: usize, out: &mut [u8]) {
        let size = self.record();
        let first = offset / size;
        let mut buf = vec![0; (offset + out.len()).div_ceil(size) * size - first * size];
        match &self.body {
            Body::Text => unreachable!(),
            Body::Tetrode(s) => s.tetrode(first, &mut buf),
            Body::Position(s) => s.position(first, &mut buf),
            Body::Cut(s, sorted) => s.cut(first, &mut buf, *sorted),
            Body::Egf(s, channel) => s.egf(first, &mut buf, *channel),
        }
        out.copy_from_slice(&buf[offset - first * size..][..out.len()]);
    }
}

pub struct Dataset {
    pub files: Vec<SyntheticFile>,
    /// Each recording's name (`{name}-a_1`) and generator, for `truth`.
    sources: Vec<(String, Rc<Synthetic>)>,
}
impl Dataset {
    pub fn new(p: &Params) -> Result<Self, String> {
        p.check()?;
        let (seed, duration) = (p.seed, p.duration);
        let (mut files, mut sources) = (vec![], vec![]);
        for trial in 0..p.trials {
            let name = format!("{}-{}", p.name, (b'a' + trial as u8) as char);
            files.push(SyntheticFile {
                name: format!("{name}.set"),
                header: format!(
                    "duration {duration}\ntrial_date SIMULATED\ntrial_time {}:00:00\nexperimenter Simulated data\nsynthetic_seed {seed}\n",
                    if trial > 0 { 13 } else { 12 }
                )
                .into(),
                body: Body::Text,
            });
            if TTL_TRIALS.contains(&trial) {
                files.push(SyntheticFile {
                    name: format!("{name}.ttl"),
                    header: ttl_log(seed, trial as u32, duration).into(),
                    body: Body::Text,
                });
            }
            for tet in 1..=p.tetrodes {
                let cells = p.cells[(tet - 1) % p.cells.len()];
                let requested = p.spikes[(trial * p.tetrodes + tet - 1) % p.spikes.len()];
                let s = Rc::new(Synthetic::new_trial_with(
                    seed,
                    trial as u32,
                    cells,
                    requested,
                    duration,
                    tet as u32,
                    p.realism,
                ));
                // Poisson spiking: the count is near the requested size, not exact.
                let spikes = s.spikes();
                files.push(SyntheticFile {
                    name: format!("{name}.{tet}"),
                    header: format!("duration {duration}\nnum_spikes {spikes}\nnum_chans 4\nsamples_per_spike 50\nbytes_per_sample 1\nbytes_per_timestamp 4\ntimebase 96000 hz\nspike_format t,ch1,t,ch2,t,ch3,t,ch4\r\ndata_start").into(),
                    body: Body::Tetrode(s.clone()),
                });
                if tet == 1 {
                    files.push(SyntheticFile {
                        name: format!("{name}.pos"),
                        header: format!("duration {duration}\nnum_pos_samples {}\nsample_rate 50 hz\ntimestamp_timebase 96000 hz\npixels_per_metre 300\nwindow_min_x 0\nwindow_min_y 0\nwindow_max_x 300\nwindow_max_y 300\npos_format t,x1,y1,x2,y2,numpix1,numpix2\r\ndata_start", duration * 50).into(),
                        body: Body::Position(s.clone()),
                    });
                    for channel in 1..=EGF_CHANNELS {
                        let suffix = if channel == 1 {
                            String::new()
                        } else {
                            channel.to_string()
                        };
                        files.push(SyntheticFile {
                            name: format!("{name}.egf{suffix}"),
                            header: format!("duration {duration}\nnum_chans 1\nsample_rate 5000 hz\nstream_name eeg\nchan_name CH{channel}\nnum_EEG_samples {}\nrange_uv 1000.0\r\ndata_start", s.ticks() * (EGF_RATE / 50)).into(),
                            body: Body::Egf(s.clone(), channel),
                        });
                    }
                }
                sources.push((format!("{name}_{tet}"), s.clone()));
                // Like data you come to yourself: the last tetrode is uncut and the
                // one before has only two cells sorted, the rest left in noise group 0.
                if tet != p.tetrodes {
                    let sorted = if tet + 1 == p.tetrodes {
                        Sorted::First(2)
                    } else {
                        Sorted::All
                    };
                    let groups = match sorted {
                        Sorted::First(keep) => keep.min(s.cells),
                        _ => s.cells,
                    } + 1;
                    files.push(SyntheticFile {
                        name: format!("{name}_{tet}.cut"),
                        header: format!(
                            "n_clusters: {groups}\nn_channels: 4\nExact_cut_for: {name} spikes: {spikes}\n"
                        )
                        .into(),
                        body: Body::Cut(s, sorted),
                    });
                }
            }
        }
        Ok(Self { files, sources })
    }
    /// Ground truth for every recording: a `.cut` file labelling each record with its
    /// source (neurons, then artefacts), and a `.truth.json` describing the labels.
    /// Counting records reads every spike once, so this is for the CLI, not the browser.
    pub fn truth(&self) -> Vec<SyntheticFile> {
        let mut files = vec![];
        for (name, s) in &self.sources {
            let spikes = s.spikes();
            let trial = name.split('_').next().unwrap_or(name);
            files.push(SyntheticFile {
                name: format!("{name}.cut"),
                header: format!(
                    "n_clusters: {}\nn_channels: 4\nExact_cut_for: {trial} spikes: {spikes}\n",
                    s.labels()
                )
                .into(),
                body: Body::Cut(s.clone(), Sorted::Truth),
            });
            files.push(SyntheticFile {
                name: format!("{name}.truth.json"),
                header: s.truth_json().into(),
                body: Body::Text,
            });
        }
        files
    }
}

/// `cells` and `spikes` are u32 arrays (see `Params`); null if the parameters are invalid.
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_new(
    seed: u32,
    name: *const u8,
    name_len: usize,
    trials: usize,
    tetrodes: usize,
    duration: usize,
    cells: *const u32,
    cells_len: usize,
    spikes: *const u32,
    spikes_len: usize,
) -> *mut Dataset {
    let list = |p: *const u32, n: usize| {
        if n == 0 {
            vec![]
        } else {
            slice::from_raw_parts(p, n)
                .iter()
                .map(|&v| v as usize)
                .collect()
        }
    };
    let params = Params {
        seed,
        name: String::from_utf8_lossy(if name_len == 0 {
            &[]
        } else {
            slice::from_raw_parts(name, name_len)
        })
        .into(),
        trials,
        tetrodes,
        duration,
        cells: list(cells, cells_len),
        spikes: list(spikes, spikes_len),
        realism: Realism::default(),
    };
    Dataset::new(&params).map_or(std::ptr::null_mut(), |d| Box::into_raw(Box::new(d)))
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_free(d: *mut Dataset) {
    drop(Box::from_raw(d));
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_files(d: *const Dataset) -> usize {
    (&(*d).files).len()
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_name(d: *const Dataset, i: usize) -> *const u8 {
    (&(*d).files)[i].name.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_name_len(d: *const Dataset, i: usize) -> usize {
    (&(*d).files)[i].name.len()
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_size(d: *const Dataset, i: usize) -> usize {
    (&(*d).files)[i].size()
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_header_len(d: *const Dataset, i: usize) -> usize {
    (&(*d).files)[i].header.len()
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_is_lazy(d: *const Dataset, i: usize) -> u32 {
    (&(*d).files)[i].is_lazy() as u32
}
#[no_mangle]
pub unsafe extern "C" fn synthetic_dataset_read(
    d: *const Dataset,
    i: usize,
    offset: usize,
    n: usize,
    out: *mut u8,
) {
    (&(*d).files)[i].read(offset, slice::from_raw_parts_mut(out, n));
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn later_tetrodes_have_broader_place_fields_and_higher_background() {
        let mut places = 0;
        for cell in 1..=48 {
            match (tuning(4271, cell, 1), tuning(4271, cell, 5)) {
                (Tuning::Place(sharp), Tuning::Place(diffuse)) => {
                    places += 1;
                    let minimum = diffuse.iter().copied().fold(f32::INFINITY, f32::min);
                    let maximum = diffuse.iter().copied().fold(0., f32::max);
                    assert!(minimum > maximum * 0.16);
                    assert!(diffuse.iter().zip(&sharp).all(|(a, b)| a > b));
                    let half_area = |map: &[f32]| {
                        let low = map.iter().copied().fold(f32::INFINITY, f32::min);
                        let high = map.iter().copied().fold(0., f32::max);
                        map.iter().filter(|&&v| v > (low + high) / 2.).count()
                    };
                    assert!(half_area(&diffuse) > half_area(&sharp));
                }
                (Tuning::Direction(a), Tuning::Direction(b)) => assert_eq!(a, b),
                (Tuning::Flat(a), Tuning::Flat(b)) => assert_eq!(a, b),
                _ => panic!("Only the sharpness of place tuning should change"),
            }
        }
        assert!(places > 10);
    }
    #[test]
    fn only_a_few_grid_cells_are_selected_and_membership_survives_trial_changes() {
        for family in [9, 4271, 1729] {
            for tetrode in 1..=8 {
                let membership = grid_cells(family, tetrode, 12);
                let n = membership.iter().filter(|&&selected| selected).count();
                if tetrode < 5 {
                    assert_eq!(n, 0);
                } else {
                    assert!((2..=5).contains(&n));
                    for trial in 0..3 {
                        let s = Synthetic::new_trial(family, trial, 12, 500, 10, tetrode);
                        let actual: Vec<_> = s.tunings[..=s.cells]
                            .iter()
                            .map(|t| matches!(t, Tuning::Grid(_)))
                            .collect();
                        assert_eq!(actual, membership);
                    }
                }
                if tetrode == 7 {
                    assert!(membership[1] && membership[2]);
                }
            }
        }
    }
    #[test]
    fn grid_modules_and_cell_phases_remain_related_across_trials() {
        for trial in 0..5 {
            let seed = 4271 + trial * 173;
            let reference = grid_spec(4271, seed, 5, 1);
            assert!((0.349..0.371).contains(&reference.spacing));
            for tetrode in 5..=8 {
                for cell in 1..=12 {
                    let spec = grid_spec(4271, seed, tetrode, cell);
                    let initial = grid_spec(4271, 4271, tetrode, cell);
                    assert_eq!(spec.phase, initial.phase);
                    assert_eq!(spec.orientation, reference.orientation);
                    assert!(
                        (spec.spacing / reference.spacing - 1.4f32.powi(tetrode as i32 - 5)).abs()
                            < 1e-5
                    );
                }
            }
        }
        let a = grid_spec(4271, 4271, 5, 1);
        let b = grid_spec(4271, 4444, 5, 1);
        assert_ne!(a.orientation, b.orientation);
        assert_ne!(a.spacing, b.spacing);
        assert_ne!(a.phase, grid_spec(4271, 4271, 5, 2).phase);
    }
    #[test]
    fn grid_rate_is_periodic_on_a_rotated_triangular_lattice() {
        let spec = grid_spec(4271, 4271, 5, 1);
        let (sin, cos) = spec.orientation.sin_cos();
        let point = |u: f32, v: f32| {
            let x = spec.spacing * (u + v / 2.);
            let y = spec.spacing * v * 3f32.sqrt() / 2.;
            (x * cos - y * sin, x * sin + y * cos)
        };
        let (u, v) = (spec.phase[0], spec.phase[1]);
        for (a, b) in [
            (0., 0.),
            (1., 0.),
            (0., 1.),
            (-1., 1.),
            (-1., 0.),
            (0., -1.),
            (1., -1.),
        ] {
            let (x, y) = point(u + a, v + b);
            assert!((spec.rate(x, y) - spec.baseline - spec.peak).abs() < 1e-4);
        }
        let (x, y) = point(u + 0.5, v + 0.5);
        assert!(spec.rate(x, y) < spec.baseline + spec.peak * 0.01);
        let s = Synthetic::new_trial(4271, 1, 12, 1000, 20, 5);
        assert!((2..=5).contains(
            &s.tunings[1..]
                .iter()
                .filter(|t| matches!(t, Tuning::Grid(_)))
                .count()
        ));
    }
    fn spikes(s: &Synthetic) -> Vec<(usize, u32)> {
        let mut out = vec![];
        s.each_spike(0, s.total, |_, cell, t| out.push((cell, t)));
        out
    }
    #[test]
    fn records_are_seeded_random_access_and_match_cut_membership() {
        let s = Synthetic::new(4271, 100, 1025, 60, 0);
        let n = s.total;
        assert!(
            (800..1250).contains(&n),
            "Poisson total near the target: {n}"
        );
        let mut whole = vec![0; n * 216];
        s.records(0, &mut whole);
        let mut piece = vec![0; 19 * 216];
        s.records(n - 30, &mut piece);
        assert_eq!(piece, whole[(n - 30) * 216..(n - 11) * 216]);
        let other = Synthetic::new(4272, 100, 1025, 60, 0);
        let mut raw = vec![0; other.total * 216];
        other.records(0, &mut raw);
        assert_ne!(whole[..216 * 100], raw[..216 * 100]);
        let mut e = crate::Population::new(n);
        e.push(&whole);
        assert_eq!(e.times.len(), n);
        assert!(e.times.windows(2).all(|w| w[0] <= w[1]));
        assert!(e.amplitudes.iter().any(|&a| a > 50));
        for keep in [0, 2] {
            let sorted = if keep == 0 {
                Sorted::All
            } else {
                Sorted::First(keep)
            };
            let mut cut = vec![0; n * 4];
            s.cut(0, &mut cut, sorted);
            let labels: Vec<usize> = std::str::from_utf8(&cut)
                .unwrap()
                .split_whitespace()
                .map(|v| v.parse().unwrap())
                .collect();
            for (label, (cell, _)) in labels.iter().zip(spikes(&s)) {
                let neuron = cell <= s.cells;
                let want = if neuron && (keep == 0 || cell <= keep) {
                    cell
                } else {
                    0
                };
                assert_eq!(*label, want);
            }
        }
    }
    #[test]
    fn cells_are_place_direction_or_untuned_with_varied_theta_modulation() {
        let s = Synthetic::new(9, 48, 200000, 1200, 1);
        let kinds = |f: fn(&Tuning) -> bool| s.tunings[1..=48].iter().filter(|t| f(t)).count();
        assert!(kinds(|t| matches!(t, Tuning::Place(_))) > 10);
        assert!(kinds(|t| matches!(t, Tuning::Direction(_))) > 4);
        assert!(kinds(|t| matches!(t, Tuning::Flat(_))) > 4);
        let all = spikes(&s);
        let noise = all.iter().filter(|(c, _)| *c == 0).count() as f64 / all.len() as f64;
        assert!((0.06..0.14).contains(&noise), "multi-unit fraction {noise}");
        // The most theta-modulated cell with enough spikes to measure has more spike
        // pairs one theta cycle apart (~137 ms) than half a cycle apart (~68 ms).
        let cell = (1..=48)
            .filter(|&c| all.iter().filter(|(l, _)| *l == c).count() >= 1500)
            .max_by(|&a, &b| s.modulation[a][0].total_cmp(&s.modulation[b][0]))
            .unwrap();
        let times: Vec<u32> = all
            .iter()
            .filter(|(c, _)| *c == cell)
            .map(|&(_, t)| t)
            .collect();
        let mut lags = [0usize; 40];
        for (i, &a) in times.iter().enumerate() {
            for &b in &times[i + 1..] {
                let ms = (b - a) as usize / 96;
                if ms >= 200 {
                    break;
                }
                lags[ms / 5] += 1;
            }
        }
        let (half, full) = (lags[12] + lags[13], lags[26] + lags[27]);
        assert!(
            full > half * 3 / 2,
            "theta rhythmicity: {half} at ~68 ms, {full} at ~137 ms"
        );
        // A place cell fires most near its field centre; a head-direction cell most
        // near its preferred heading.
        let mut best = (0., 0.);
        for (c, t) in s.tunings.iter().enumerate().skip(1) {
            let ticks: Vec<usize> = all
                .iter()
                .filter(|(x, _)| *x == c)
                .map(|&(_, t)| (t / TICK) as usize)
                .collect();
            let peak = |f: &dyn Fn(&[u16; 5]) -> bool| {
                let occupied = s.positions.iter().filter(|p| f(p)).count().max(1);
                ticks.iter().filter(|&&k| f(&s.positions[k])).count() as f64
                    / occupied as f64
                    / (ticks.len() as f64 / s.positions.len() as f64)
            };
            match t {
                Tuning::Place(map) | Tuning::Grid(map) => {
                    let i = (0..map.len())
                        .max_by(|&a, &b| map[a].total_cmp(&map[b]))
                        .unwrap();
                    let (x, y) = (i % GRID * 300 / GRID, i / GRID * 300 / GRID);
                    let r = peak(&|p| {
                        (p[0] as usize).abs_diff(x) < 25 && (p[1] as usize).abs_diff(y) < 25
                    });
                    best.0 = f64::max(best.0, r);
                }
                Tuning::Direction(curve) => {
                    let d = (0..360)
                        .max_by(|&a, &b| curve[a].total_cmp(&curve[b]))
                        .unwrap();
                    let r = peak(&|p| {
                        ((p[4] as usize * 360 >> 16) + 360 - d) % 360 < 15
                            || (d + 360 - (p[4] as usize * 360 >> 16)) % 360 < 15
                    });
                    best.1 = f64::max(best.1, r);
                }
                Tuning::Flat(_) => {}
            }
        }
        assert!(best.0 > 3. && best.1 > 2., "in-field rate ratios {best:?}");
    }
    #[test]
    fn one_or_two_cells_drift_in_amplitude_across_the_session() {
        let s = Synthetic::new(31, 24, 50000, 1200, 3);
        let drifting: Vec<usize> = (1..=24).filter(|&c| s.trend[c] != [0.; 4]).collect();
        assert!((1..=2).contains(&drifting.len()), "{drifting:?}");
        let cell = drifting[0];
        let channel = (0..4)
            .max_by(|&a, &b| s.trend[cell][a].abs().total_cmp(&s.trend[cell][b].abs()))
            .unwrap();
        let mut raw = vec![0u8; s.total * 216];
        s.records(0, &mut raw);
        let cells = spikes(&s);
        // Peak-to-peak amplitude of the mean waveform (which averages the noise away) on
        // the strongly drifting channel, first vs last tenth of the session.
        let amplitude = |range: std::ops::Range<usize>| {
            let mut mean = [0f32; 50];
            let mut n = 0;
            for i in range.filter(|&i| cells[i].0 == cell) {
                for (m, &b) in mean
                    .iter_mut()
                    .zip(&raw[i * 216 + channel * 54 + 4..][..50])
                {
                    *m += b as i8 as f32;
                }
                n += 1;
            }
            let (lo, hi) = mean
                .iter()
                .fold((f32::MAX, f32::MIN), |(lo, hi), &v| (lo.min(v), hi.max(v)));
            (hi - lo) / n.max(1) as f32
        };
        let (early, late) = (
            amplitude(0..s.total / 10),
            amplitude(s.total * 9 / 10..s.total),
        );
        let change = late / early - 1.;
        assert!(
            change.abs() > 0.15 && change.signum() == s.trend[cell][channel].signum(),
            "amplitude {early} -> {late}, trend {:?}",
            s.trend[cell]
        );
    }
    #[test]
    fn noise_is_band_limited_and_its_level_varies_between_spikes() {
        let table = noise_table();
        let lag1 = table.windows(2).map(|w| w[0] * w[1]).sum::<f32>() / table.len() as f32;
        assert!(lag1 > 0.5, "neighbouring samples should correlate: {lag1}");
        let s = Synthetic::new(17, 10, 20000, 60, 0);
        let mut raw = vec![0u8; s.total * 216];
        s.records(0, &mut raw);
        // Per-spike spread on the flat pre-spike samples of one cell.
        let cells = spikes(&s);
        let cell = cells.iter().map(|&(c, _)| c).find(|&c| c > 0).unwrap();
        let rms: Vec<f32> = (0..s.total)
            .filter(|&i| cells[i].0 == cell)
            .map(|i| &raw[i * 216 + 4..i * 216 + 4 + 8])
            .map(|w| (w.iter().map(|&b| (b as i8 as f32).powi(2)).sum::<f32>() / 8.).sqrt())
            .collect();
        let (lo, hi) = rms
            .iter()
            .fold((f32::MAX, 0f32), |(a, b), &v| (a.min(v), b.max(v)));
        assert!(hi > 3. * lo.max(0.5), "noise level should vary: {lo}..{hi}");
    }
    #[test]
    fn position_clock_and_arena_are_consistent() {
        let s = Synthetic::new(12, 100, 1000, 60, 0);
        let mut raw = vec![0; 60 * 50 * 20];
        s.position(0, &mut raw);
        assert_eq!(u32::from_be_bytes(raw[20..24].try_into().unwrap()), 1920);
        for p in s.positions.iter() {
            assert!(p[0] < 300 && p[1] < 300 && p[2] < 300 && p[3] < 300);
        }
    }
    #[test]
    fn twenty_minute_walk_is_bounded_continuous_and_shared_by_tetrodes() {
        let a = Synthetic::new(12, 24, 50000, 1200, 1);
        let b = Synthetic::new(12, 48, 45000, 1200, 2);
        assert_eq!(a.positions.len(), 1200 * 50);
        assert_eq!(a.positions, b.positions);
        assert!(Rc::ptr_eq(&a.positions, &b.positions));
        let mut distance = 0.;
        for pair in a.positions.windows(2) {
            let dx = pair[1][0] as f64 - pair[0][0] as f64;
            let dy = pair[1][1] as f64 - pair[0][1] as f64;
            assert!(dx * dx + dy * dy <= 25.);
            distance += dx.hypot(dy) / 300.;
        }
        assert!(distance > 20. && distance < 450.);
        let mut occupancy = [0usize; 100];
        for p in a.positions.iter() {
            occupancy[(p[0] as usize / 30).min(9) + (p[1] as usize / 30).min(9) * 10] += 1;
        }
        assert!(occupancy.iter().all(|&n| n > 0));
        let mean = a.positions.len() as f64 / 100.;
        let cv = (occupancy
            .iter()
            .map(|&n| (n as f64 - mean).powi(2))
            .sum::<f64>()
            / 100.)
            .sqrt()
            / mean;
        assert!(cv < 0.6, "occupancy coefficient of variation {cv}");
        let centre: usize = (3..7)
            .flat_map(|y| (3..7).map(move |x| x + y * 10))
            .map(|i| occupancy[i])
            .sum();
        let fraction = centre as f64 / a.positions.len() as f64;
        assert!(
            (0.10..0.24).contains(&fraction),
            "centre occupancy {fraction}"
        );
        for axis in 0..2 {
            let lo = a.positions.iter().map(|p| p[axis]).min().unwrap();
            let hi = a.positions.iter().map(|p| p[axis]).max().unwrap();
            assert!(hi - lo > 200);
        }
    }
    #[test]
    fn egf_theta_is_the_spikes_theta_and_grows_with_running_speed() {
        use crate::lfp::{analytic, instantaneous_frequency, EgfBuilder};
        let s = Synthetic::new(4271, 4, 2000, 300, 1);
        let n = s.ticks() * 100;
        let mut bytes = vec![0; n];
        s.egf(0, &mut bytes, 1);
        let mut b = EgfBuilder::new(n, 5000.);
        b.push(&bytes);
        let signal = b.finish();
        let z = analytic(&signal, 6., 12.);
        let f = instantaneous_frequency(&z, signal.rate);
        // The time-weighted distribution peaks within theta's 6.9-7.7 Hz wander.
        let mut d = vec![0f32; 60];
        for &f in &f {
            let i = ((f - 6.) / 0.1).floor();
            if (0. ..60.).contains(&i) {
                d[i as usize] += 1.;
            }
        }
        let peak = d
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap()
            .0;
        assert!(
            (9..17).contains(&peak),
            "peak at {} Hz",
            6. + peak as f64 * 0.1
        );
        let inside: f32 = d[9..17].iter().sum();
        assert!(inside / d.iter().sum::<f32>() > 0.8);
        // Faster running, larger theta: compare the envelope in the fastest and slowest
        // fifths of the walk.
        let speed = |tick: usize| {
            let (a, b) = (s.positions[tick - 5], s.positions[tick + 5]);
            (a[0] as f64 - b[0] as f64).hypot(a[1] as f64 - b[1] as f64)
        };
        let mut ticks: Vec<usize> = (50..s.ticks() - 50).collect();
        ticks.sort_by(|&a, &b| speed(a).total_cmp(&speed(b)));
        let envelope = |ticks: &[usize]| {
            ticks.iter().map(|&t| z[t * 5].norm()).sum::<f32>() / ticks.len() as f32
        };
        let fifth = ticks.len() / 5;
        let (slow, fast) = (
            envelope(&ticks[..fifth]),
            envelope(&ticks[ticks.len() - fifth..]),
        );
        assert!(fast > slow * 1.3, "envelope {slow} slow, {fast} fast");
    }

    #[test]
    fn egf_reads_of_any_range_match_one_whole_read() {
        let s = Synthetic::new(4271, 4, 2000, 10, 1);
        let mut whole = vec![0; 50000];
        s.egf(0, &mut whole, 2);
        for (a, b) in [(0, 1), (37, 250), (99, 101), (12345, 50000)] {
            let mut part = vec![0; b - a];
            s.egf(a, &mut part, 2);
            assert_eq!(part, whole[a..b], "{a}..{b}");
        }
    }

    #[test]
    fn reads_of_any_range_match_the_whole_file() {
        let dataset = Dataset::new(&Params {
            seed: 4271,
            name: "demo_box".into(),
            trials: 2,
            tetrodes: 8,
            duration: 60,
            cells: vec![12],
            spikes: vec![2000],
            realism: Realism::default(),
        })
        .unwrap();
        // Only the first trial of the two has a log.
        assert_eq!(dataset.files.len(), 2 * (1 + 8 + 1 + 2 + 7) + 1);
        for name in [
            "demo_box-a.1",
            "demo_box-a.pos",
            "demo_box-a.egf2",
            "demo_box-a_7.cut",
            "demo_box-a.set",
            "demo_box-a.ttl",
        ] {
            let f = dataset.files.iter().find(|f| f.name == name).unwrap();
            let mut whole = vec![0; f.size()];
            f.read(0, &mut whole);
            let n = f.size();
            for (a, b) in [(0, 1), (3, 500.min(n)), (37, n), (n - 11, n)] {
                let mut part = vec![0; b - a];
                f.read(a, &mut part);
                assert_eq!(part, whole[a..b], "{name} {a}..{b}");
            }
        }
    }

    #[test]
    fn ttl_logs_alternate_the_light_in_blocks_with_reward_pulses_between() {
        let log = ttl_log(4271, 0, 1200);
        let lines: Vec<&str> = crate::time_labels::data_lines(log.as_bytes()).collect();
        let light: Vec<(f64, &str)> = lines
            .iter()
            .filter_map(|l| l.strip_prefix("ttl_4 "))
            .map(|l| {
                let (t, v) = l.split_once(' ').unwrap();
                (t.parse().unwrap(), v)
            })
            .collect();
        assert!((9..=11).contains(&light.len()), "{}", light.len());
        assert!((55. ..65.).contains(&light[0].0) && light[0].1 == "1");
        for pair in light.windows(2) {
            assert_ne!(pair[0].1, pair[1].1);
            assert!((110. ..=130.).contains(&(pair[1].0 - pair[0].0)));
        }
        let rewards = lines.iter().filter(|l| l.starts_with("ttl_2 ")).count();
        assert!(rewards > 40 && rewards % 2 == 0, "{rewards}");
        assert!(log.ends_with("\n\ndata_end"));
        let names = |trials| {
            let d = Dataset::new(&Params {
                seed: 1,
                name: "x".into(),
                trials,
                tetrodes: 1,
                duration: 60,
                cells: vec![2],
                spikes: vec![100],
                realism: Realism::default(),
            })
            .unwrap();
            d.files
                .iter()
                .filter(|f| f.name.ends_with(".ttl"))
                .map(|f| f.name.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(5), ["x-a.ttl", "x-c.ttl"]);
    }
}
