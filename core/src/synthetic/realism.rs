//! Rough physics that makes the simulated tetrodes hard to cut. Each approximation
//! targets a difficulty seen in real recordings, not physical accuracy:
//!
//! - Neurons sit at random in 3D around the four contacts, and amplitude falls with
//!   distance (inverse square by default). A few near cells are strong; many distant
//!   ones are weak and look alike on all four channels.
//! - Each neuron is a few current sources, not a point: the cell body, a dendrite
//!   carrying the return current and an axon segment. Shape varies by channel with
//!   the contact's position along the cell, and some spikes start in the dendrite.
//! - A far population adds weak spikes under every record, and a couple of fast-spiking
//!   neurons at moderate distance often overlap the spikes of nearer cells.
//! - Background noise has a shaped spectrum: band-pass, a 1/f tilt, two tones and a
//!   little high-frequency leakage.
//! - Artefacts come in episodes: electrical pickup (brief, the same on every channel),
//!   chewing (rhythmic muscle bursts lasting seconds) and a poor connection (crackle
//!   on one channel). Each adds records of its own and contaminates spikes recorded
//!   during the episode.
use super::{hash, normal, unit, NOISE};
use rustfft::{num_complex::Complex, FftPlanner};
use std::f32::consts::TAU;

/// Artefact kinds, which follow the neurons in the label order.
pub(super) const ARTEFACTS: [&str; 3] = ["electrical", "chewing", "connection"];
pub(super) const ELECTRICAL: usize = 0;
pub(super) const CHEWING: usize = 1;
pub(super) const CONNECTION: usize = 2;
/// Peak trigger rate (Hz) of each artefact kind during an episode, at `artefacts` 1.
const PEAK_RATE: [f32; 3] = [150., 40., 30.];
/// Weak far-population spikes per record, at `background` 1.
pub(super) const BACKGROUND_PER_RECORD: f64 = 1.5;
/// Chance that each fast-spiking partner overlaps a record, at `background` 1.
pub(super) const PARTNER_OVERLAP: f32 = 0.05;
pub(super) const POOL: usize = 48;
pub(super) const PARTNERS: usize = 2;
/// Per-record noise RMS before its log-normal variation and the recording gain.
pub const NOISE_RMS: f32 = 5.5;
/// Sample rate of the spike records.
const RATE: f32 = 48000.;
/// Detection threshold, before the recording gain: four times the noise RMS. A record
/// exists only where some channel crosses it.
pub const THRESHOLD: f32 = 4. * NOISE_RMS;
/// Samples kept before the threshold crossing, which is always the 8th sample.
pub(super) const PRE: usize = 7;
/// Samples per channel in a record.
pub(super) const LEN: usize = 50;
/// Each candidate event is generated over this window, then cut to `LEN` samples around
/// its first crossing. The crossing must leave `PRE` samples before it and the rest of
/// the record after it inside the window.
pub(super) const WINDOW: usize = 66;
/// Window sample `i` is at time `i - FRAME` in the waveforms' own time base, where
/// spikes peak at about 13.
pub(super) const FRAME: usize = 3;

/// Tuning for the simulation's difficulty; the browser demo uses the defaults.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Realism {
    /// Exponent of the amplitude's fall-off with distance.
    pub falloff: f32,
    /// Scale for the far population's overlapping spikes.
    pub background: f32,
    /// Scale for artefact trigger rates (0 disables artefacts).
    pub artefacts: f32,
}
impl Default for Realism {
    fn default() -> Self {
        Self {
            falloff: 2.,
            background: 1.,
            artefacts: 1.,
        }
    }
}

/// Contact positions (µm) at a tetrode's tip: about 20 µm apart, slightly staggered.
const CONTACTS: [[f32; 3]; 4] = [
    [-10., -10., 0.],
    [10., -10., 4.],
    [10., 10., 0.],
    [-10., 10., 4.],
];

/// A position spread uniformly by volume through the shell `inner..outer` µm from the
/// tetrode's centre, so far positions are much more common than near ones.
pub(super) fn place(seed: u32, inner: f32, outer: f32) -> [f32; 3] {
    let u = unit(hash(seed));
    let r = (inner.powi(3) + u * (outer.powi(3) - inner.powi(3))).cbrt();
    let z = 2. * unit(hash(seed ^ 0x51)) - 1.;
    let phi = TAU * unit(hash(seed ^ 0x52));
    let s = (1. - z * z).sqrt();
    [r * s * phi.cos(), r * s * phi.sin(), r * z]
}

/// Distance (µm) from each contact.
pub(super) fn distances(p: [f32; 3]) -> [f32; 4] {
    CONTACTS.map(|c| ((p[0] - c[0]).powi(2) + (p[1] - c[1]).powi(2) + (p[2] - c[2]).powi(2)).sqrt())
}

/// Field strength at distance `d` µm, scaled so a lone point source reads about 160
/// ADC units at 15 µm or closer and falls as distance to the power `falloff`.
fn field(d: f32, falloff: f32) -> f32 {
    110. * (18. / d.max(15.)).powf(falloff)
}

/// Unit-peak spike shape at sample `t`: a sharp peak then a slower opposite dip, which
/// comes sooner and deeper for fast-spiking cells.
pub(super) fn shape(t: f32, peak: f32, width: f32, fast: bool) -> f32 {
    let (lag, dip, spread) = if fast { (5., 0.5, 3.) } else { (8., 0.35, 5.5) };
    (-((t - peak) / width).powi(2)).exp() - dip * (-((t - peak - lag) / spread).powi(2)).exp()
}

/// How one spike of a neuron differs from its typical spike.
#[derive(Clone, Copy, Default)]
pub(super) struct Variant {
    /// Position late in a burst (0 = first spike): smaller, wider and later.
    pub late: f32,
    /// Starts in the dendrite rather than the cell body: broad, and largest near it.
    pub dendritic: bool,
}

/// A neuron as a few current sources rather than a point. The cell body is the main
/// sink; the dendrite carries the return current, broader and delayed as the spike
/// travels; the axon fires slightly first. Contacts near the dendrite therefore see a
/// different shape, sometimes inverted, and far signals fall faster than one source.
pub(super) struct Neuron {
    pub soma: [f32; 3],
    /// Unit vector along the main dendrite.
    axis: [f32; 3],
    pub fast: bool,
    peak: f32,
    width: f32,
    /// -1 for the occasional cell seen inverted.
    sign: f32,
}
impl Neuron {
    pub fn new(seed: u32, soma: [f32; 3], fast: bool) -> Self {
        let z = 0.6 + 0.4 * unit(hash(seed ^ 0xa1));
        let phi = TAU * unit(hash(seed ^ 0xa2));
        let s = (1. - z * z).sqrt();
        // Pyramidal dendrites mostly run along the cell layer's axis (z), either way.
        let up = if hash(seed ^ 0xa3) & 1 == 0 { 1. } else { -1. };
        Self {
            soma,
            axis: [s * phi.cos(), s * phi.sin(), up * z],
            fast,
            peak: 13. + (hash(seed ^ 0x9e) % 4) as f32 * 0.5,
            width: (2.4 + (hash(seed ^ 0x9f) % 8) as f32 * 0.12) * if fast { 0.6 } else { 1. },
            sign: if hash(seed ^ 0xa4) % 10 == 0 { -1. } else { 1. },
        }
    }
    /// Sources as (offset along the dendrite axis in µm, weight, delay in samples,
    /// width scale). Weights roughly balance, as membrane currents must.
    fn sources(&self, v: Variant) -> [(f32, f32, f32, f32); 5] {
        if v.dendritic {
            // A dendritic spike: the sink is out on the dendrite, the body returns it.
            [
                (40., 1., 0., 2.2),
                (70., 0.6, 2., 2.4),
                (0., -0.9, 1., 2.),
                (-20., 0., 0., 1.),
                (100., -0.4, 3., 2.5),
            ]
        } else if self.fast {
            // Short radial dendrites: a compact, nearly closed field.
            [
                (0., 1., 0., 1.),
                (-15., 0.3, -0.7, 0.8),
                (20., -0.5, 0.8, 1.6),
                (35., -0.3, 1.5, 1.8),
                (50., 0., 0., 1.),
            ]
        } else {
            [
                (0., 1., 0., 1.),
                (-20., 0.35, -1., 0.8),
                (35., -0.45, 2., 1.8),
                (70., -0.3, 4., 2.2),
                (105., -0.15, 6., 2.6),
            ]
        }
    }
    /// Peak amplitude per channel of the typical spike, before the recording gain.
    pub fn peaks(&self, falloff: f32) -> [f32; 4] {
        let mut out = [0.; 200];
        self.render(falloff, Variant::default(), 0., 50, &mut out);
        [0, 1, 2, 3].map(|c| out[c * 50..][..50].iter().fold(0f32, |m, v| m.max(v.abs())))
    }
    /// Largest positive excursion of the typical spike on any channel, before the
    /// recording gain: what the threshold sees.
    pub fn trigger_peak(&self, falloff: f32) -> f32 {
        let mut out = [0.; 200];
        self.render(falloff, Variant::default(), 0., 50, &mut out);
        out.iter().fold(0f32, |m, &v| m.max(v))
    }
    /// Write the spike seen at each contact into `out`: `len` samples per channel,
    /// starting at time `first`.
    pub fn render(&self, falloff: f32, v: Variant, first: f32, len: usize, out: &mut [f32]) {
        let gain = self.sign * (1. - v.late * 0.025);
        let peak = self.peak + v.late * 0.04;
        let width = self.width * (1. + v.late * 0.02);
        let sources = self.sources(v);
        for channel in 0..4 {
            let row = &mut out[channel * len..][..len];
            row.fill(0.);
            for &(along, weight, delay, broad) in &sources {
                if weight == 0. {
                    continue;
                }
                let at = [0, 1, 2].map(|i| self.soma[i] + self.axis[i] * along);
                let d = distances(at)[channel];
                // Far signals lose their sharpest components.
                let w = width * broad * (1. + (d - 15.).max(0.) / 300.);
                let a = gain * weight * field(d, falloff);
                for (k, value) in row.iter_mut().enumerate() {
                    *value += a * shape(first + k as f32, peak + delay, w, self.fast);
                }
            }
        }
    }
}

/// Far neurons whose spikes overlap records, and fast-spiking partners at moderate
/// distance that overlap more often. Waveforms are 4 × 50, already scaled.
pub(super) struct Background {
    pub pool: Vec<f32>,
    pub partners: Vec<f32>,
}
impl Background {
    pub fn new(seed: u32, falloff: f32) -> Self {
        let mut pool = vec![0.; POOL * 200];
        for (i, w) in pool.chunks_exact_mut(200).enumerate() {
            let s = hash(seed ^ 0xb6 ^ (i as u32).wrapping_mul(0x2f1));
            let neuron = Neuron::new(s, place(s, 60., 160.), hash(s ^ 4) % 5 == 0);
            neuron.render(falloff, Variant::default(), 0., 50, w);
        }
        let mut partners = vec![0.; PARTNERS * 200];
        for (i, w) in partners.chunks_exact_mut(200).enumerate() {
            let s = hash(seed ^ 0xfa ^ (i as u32).wrapping_mul(0x3b9));
            Neuron::new(s, place(s, 45., 60.), true).render(falloff, Variant::default(), 0., 50, w);
        }
        Self { pool, partners }
    }
}

/// One artefact episode, in seconds of the trial.
#[derive(Clone, Debug)]
pub(super) struct Episode {
    pub start: f32,
    pub end: f32,
    /// Per-channel gain.
    pub gain: [f32; 4],
    /// Chewing rhythm (Hz) or electrical pickup frequency (Hz).
    pub frequency: f32,
    pub phase: f32,
}

/// Artefact episodes for one recording. Electrical pickup and chewing are shared by
/// every tetrode in a trial; a poor connection belongs to one tetrode and channel.
pub(super) struct Episodes {
    pub kinds: [Vec<Episode>; 3],
    pub bad_channel: usize,
    seed: u32,
}
impl Episodes {
    pub fn new(trial_seed: u32, tetrode_seed: u32, duration: usize, scale: f32) -> Self {
        let duration = duration as f32;
        let schedule = |seed: u32, gap: f32, shortest: f32, longest: f32, frequency: [f32; 2]| {
            let mut out = vec![];
            if scale <= 0. {
                return out;
            }
            let mut t = 0.;
            for k in 0u32.. {
                let r = |j: u32| unit(hash(seed ^ k.wrapping_mul(0x9e37) ^ j << 20));
                t += -gap * (1. - r(1)).ln();
                if t >= duration {
                    break;
                }
                let length = shortest + (longest - shortest) * r(2);
                out.push(Episode {
                    start: t,
                    end: (t + length).min(duration),
                    gain: [0, 1, 2, 3].map(|c| 0.4 + 0.6 * r(3 + c)),
                    frequency: frequency[0] + (frequency[1] - frequency[0]) * r(7),
                    phase: TAU * r(8),
                });
                t += length;
            }
            out
        };
        let mut electrical = schedule(trial_seed ^ 0xe1ec, 200., 0.05, 0.4, [7000., 14000.]);
        // Pickup is nearly identical on every channel.
        for e in &mut electrical {
            let g = e.gain[0];
            e.gain = [0, 1, 2, 3].map(|c| g * (0.9 + 0.2 * unit(hash(trial_seed ^ c ^ 0xe2))));
        }
        let chewing = schedule(trial_seed ^ 0xc4e3, 75., 3., 12., [5., 7.]);
        // About half of tetrodes have an intermittent connection.
        let connection = if hash(tetrode_seed ^ 0xc0) & 1 == 0 {
            schedule(tetrode_seed ^ 0xc011, 150., 0.5, 8., [0., 0.])
        } else {
            vec![]
        };
        Self {
            kinds: [electrical, chewing, connection],
            bad_channel: hash(tetrode_seed ^ 0xbad) as usize % 4,
            seed: tetrode_seed,
        }
    }
    /// The episode of `kind` in progress at `t` seconds, with its intensity 0–1.
    pub fn at(&self, kind: usize, t: f32) -> Option<(&Episode, f32)> {
        let list = &self.kinds[kind];
        let i = list.partition_point(|e| e.start <= t).checked_sub(1)?;
        let e = &list[i];
        if t >= e.end {
            return None;
        }
        let level = match kind {
            // Jaw closures: bursts at the chewing rhythm.
            CHEWING => (0.5 + 0.5 * (TAU * e.frequency * (t - e.start) + e.phase).sin()).powi(2),
            // The contact makes and breaks in 100 ms steps.
            CONNECTION => {
                if hash(self.seed ^ (t * 10.) as u32 ^ 0xc2) % 3 == 0 {
                    0.
                } else {
                    1.
                }
            }
            _ => 1.,
        };
        (level > 0.).then_some((e, level))
    }
    /// Trigger rate (Hz) of `kind` at `t`.
    pub fn rate(&self, kind: usize, t: f32, scale: f32) -> f32 {
        self.at(kind, t)
            .map_or(0., |(_, level)| PEAK_RATE[kind] * scale * level)
    }
    /// Add artefacts in progress at `t` to a record; `trigger` is the artefact that
    /// caused the record, if any, which is drawn at full strength.
    pub fn contaminate(
        &self,
        t: f32,
        trigger: Option<usize>,
        h: u32,
        table: &[f32],
        acc: &mut [[f32; WINDOW]; 4],
    ) {
        let r = |k: u32| hash(h ^ k.wrapping_mul(0x85eb_ca6b));
        let window = |x: u32| &table[x as usize % (NOISE - WINDOW - 1)..][..WINDOW + 1];
        if let Some((e, level)) = self.at(ELECTRICAL, t) {
            let strong = trigger == Some(ELECTRICAL);
            // The ongoing tone stays under threshold; records trigger on the transient.
            let amp = (if strong { 9. } else { 6. }) * level * e.gain[0] / e.gain[0].max(0.4);
            let step = TAU * e.frequency / RATE;
            let phase = TAU * e.frequency * t + e.phase;
            // A switching transient on every channel at once.
            let edge = FRAME + 8 + r(1) as usize % 6;
            let sign = if r(2) & 1 == 0 { 1. } else { -1. };
            for (channel, a) in acc.iter_mut().enumerate() {
                let g = e.gain[channel] / e.gain[0].max(0.4);
                for (i, v) in a.iter_mut().enumerate() {
                    *v += amp * g * (phase + step * i as f32).sin();
                    if strong && i >= edge {
                        *v += sign * 60. * g * (-((i - edge) as f32) / 1.5).exp();
                    }
                }
            }
        }
        if let Some((e, level)) = self.at(CHEWING, t) {
            // Muscle activity is volume-conducted: mostly shared, gain varying by channel.
            let amp = if trigger == Some(CHEWING) {
                60.
            } else {
                30. * level
            };
            let common = window(r(3));
            for (channel, a) in acc.iter_mut().enumerate() {
                let own = window(r(4 + channel as u32));
                for (i, v) in a.iter_mut().enumerate() {
                    // Averaging neighbours shifts the energy lower, as in muscle signals.
                    let shared = 0.5 * (common[i] + common[i + 1]);
                    let local = 0.5 * (own[i] + own[i + 1]);
                    *v += amp * e.gain[channel] * (1.2 * shared + 0.5 * local);
                }
            }
        }
        if self.at(CONNECTION, t).is_some() {
            let strong = trigger == Some(CONNECTION);
            let a = &mut acc[self.bad_channel];
            for (i, v) in a.iter_mut().enumerate() {
                let x = r(16 + i as u32);
                *v += (if strong { 10. } else { 6. }) * normal(x);
                // Sparse sharp pops, and one where the record was triggered.
                if x % 40 == 0 || (strong && i == FRAME + 12) {
                    let size = 40. + 80. * unit(hash(x));
                    *v += if x & 2 == 0 { size } else { -size };
                }
            }
        }
    }
}

/// Unit-RMS noise with a shaped spectrum, from random phases and an inverse FFT:
/// the acquisition band-pass (300 Hz–6 kHz) with a gentle 1/f tilt, plus two weak
/// tones and some leakage around 10 kHz.
pub(super) fn shaped_noise(len: usize) -> Vec<f32> {
    let mut spectrum = vec![Complex::new(0f64, 0.); len];
    let bin = 48000. / len as f64;
    let mut power = 0.;
    for k in 1..len / 2 {
        let f = k as f64 * bin;
        let band = (f / 300.) / (1. + (f / 300.).powi(2)).sqrt() / (1. + (f / 6000.).powi(2));
        let tilt = (1000. / f).powf(0.25);
        let leak = 0.08 * (-((f - 10500.) / 1500.).powi(2)).exp();
        let m = band * tilt + leak;
        let phase = std::f64::consts::TAU * hash(k as u32 ^ 0x5eed) as f64 / 4294967296.;
        spectrum[k] = Complex::from_polar(m, phase);
        power += m * m;
    }
    // Each tone carries about 2% of the noise power.
    for f in [1750., 3100.] {
        let k = (f / bin).round() as usize;
        spectrum[k] = Complex::from_polar((0.02 * power).sqrt(), hash(k as u32) as f64);
    }
    for k in 1..len / 2 {
        spectrum[len - k] = spectrum[k].conj();
    }
    FftPlanner::new()
        .plan_fft_inverse(len)
        .process(&mut spectrum);
    let rms = (spectrum.iter().map(|c| c.re * c.re).sum::<f64>() / len as f64).sqrt();
    spectrum.iter().map(|c| (c.re / rms) as f32).collect()
}
