//! Divisive auto-cut: a cut that only gets finer, one split at a time, so every
//! state between steps is a sensible cut to show.
//!
//! The group starts as one cluster (plus noise). Each step splits the cluster that
//! two Gaussians explain best beyond one (`separation`, BIC times
//! `Options::penalty`), then lets spikes settle between clusters with a few passes
//! of hard-assignment EM. It stops when no split pays.
//!
//! In the app the divider runs in a worker of its own (`divider_*`), on the sample's
//! features, and posts its model after each split; the main worker labels every
//! member with the latest model it has time for (`autocut_model`).
use super::*;
use std::collections::HashMap;

/// Hard-assignment EM passes after each split.
const SETTLE: u32 = 3;

pub struct Divider {
    p: Points,
    /// Per sampled spike: its cluster (an index of `model.clusters`), or
    /// `usize::MAX` for noise.
    labels: Vec<usize>,
    model: Model,
    ppca: Option<usize>,
    log_volume: f64,
    min_size: usize,
    penalty: f64,
    rng: Rng,
    /// Best splits already worked out, by cluster membership (count and a hash of
    /// its spikes), so unchanged clusters aren't tried again.
    tried: HashMap<(usize, u64), Option<(f64, Vec<usize>)>>,
    pub splits: usize,
    pub log: Vec<String>,
}

/// EM passes for a two-Gaussian mixture.
const EM_PASSES: u32 = 15;

/// A full-covariance Gaussian fitted to `points` with per-point `weights` (summing to
/// the component's share), or None if degenerate.
fn weighted_gaussian(points: &Points, weights: &[f64]) -> Option<Gaussian> {
    let d = points.d;
    let total: f64 = weights.iter().sum();
    if total < d as f64 + 1. {
        return None;
    }
    let mut mean = DVector::zeros(d);
    for (i, &w) in weights.iter().enumerate() {
        mean += DVector::from_row_slice(points.row(i)) * w;
    }
    mean /= total;
    let mut cov = DMatrix::zeros(d, d);
    for (i, &w) in weights.iter().enumerate() {
        let x = DVector::from_row_slice(points.row(i)) - &mean;
        cov.syger(w, &x, &x, 1.);
    }
    cov /= total;
    cov += DMatrix::identity(d, d) * 1e-2;
    let chol = cov.cholesky()?.l();
    let logdet: f64 = (0..d).map(|i| chol[(i, i)].ln()).sum::<f64>() * 2.;
    Some(Gaussian {
        mean,
        chol,
        constant: 0.5 * logdet - (total / points.n() as f64).ln(),
    })
}

/// Log-likelihood of every point under a mixture of `parts` (weights included), less
/// constants shared by any mixture; also each point's responsibilities.
fn mixture_fit(points: &Points, parts: &[Gaussian], resp: &mut [Vec<f64>]) -> f64 {
    let mut z = vec![0.; points.d];
    let mut total = 0.;
    let mut s = vec![0.; parts.len()];
    for i in 0..points.n() {
        for (k, g) in parts.iter().enumerate() {
            s[k] = -g.score(points.row(i), &mut z);
        }
        let top = s.iter().cloned().fold(f64::MIN, f64::max);
        let sum: f64 = s.iter().map(|v| (v - top).exp()).sum();
        total += top + sum.ln();
        for (k, r) in resp.iter_mut().enumerate() {
            r[i] = (s[k] - top).exp() / sum;
        }
    }
    total
}

/// Whether the points `g` are better explained as two sources than one: a
/// two-Gaussian mixture fitted by EM from each of a few 2-means starts, compared with
/// one Gaussian by log-likelihood less `penalty`. The best gain, if positive, and
/// each point's likelier side (0 or 1), each side keeping at least `min_size`.
fn mixture_split(
    p: &Points,
    g: &[usize],
    penalty: f64,
    min_size: usize,
    rng: &mut Rng,
) -> Option<(f64, Vec<usize>)> {
    if g.len() < 2 * min_size {
        return None;
    }
    let sub = Points {
        d: p.d,
        x: g.iter().flat_map(|&i| p.row(i).to_vec()).collect(),
    };
    let n = sub.n();
    let one = weighted_gaussian(&sub, &vec![1.; n])?;
    let mut resp1 = vec![vec![0.; n]];
    let single = mixture_fit(&sub, std::slice::from_ref(&one), &mut resp1);
    let mut best: Option<(f64, Vec<usize>)> = None;
    for _ in 0..3 {
        let mut centres = seed(&sub, 2, rng);
        let mut part = vec![0; n];
        for _ in 0..30 {
            if lloyd(&sub, &mut centres, &mut part) == 0 {
                break;
            }
        }
        let mut resp: Vec<Vec<f64>> = (0..2)
            .map(|k| part.iter().map(|&s| (s == k) as usize as f64).collect())
            .collect();
        let mut ll = f64::MIN;
        for _ in 0..EM_PASSES {
            let Some(parts) = resp
                .iter()
                .map(|r| weighted_gaussian(&sub, r))
                .collect::<Option<Vec<_>>>()
            else {
                ll = f64::MIN;
                break;
            };
            let next = mixture_fit(&sub, &parts, &mut resp);
            let done = next - ll < 1e-3 * n as f64;
            ll = next;
            if done {
                break;
            }
        }
        let gain = ll - single - penalty;
        let side: Vec<usize> = (0..n).map(|i| (resp[1][i] > resp[0][i]) as usize).collect();
        let moved = side.iter().sum::<usize>();
        if gain > 0.
            && moved >= min_size
            && n - moved >= min_size
            && best.as_ref().is_none_or(|(v, _)| gain > *v)
        {
            best = Some((gain, side));
        }
    }
    best
}

/// A cheap fingerprint of a cluster's spikes.
fn membership(g: &[usize]) -> (usize, u64) {
    let hash = g.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &i| {
        (h ^ i as u64).wrapping_mul(0x100_0000_01b3)
    });
    (g.len(), hash)
}

/// Features fitted to `sample` (sampled records back to back, see `sample_plan`),
/// and the sample's own features.
pub(super) fn sample_points(
    sample: &[u8],
    o: &Options,
    log: &mut Vec<String>,
) -> (Features, Points) {
    let m = sample.len() / 216;
    let all: Vec<usize> = (0..m).collect();
    let features = Features::fit(sample, &all, o.max_dims, log);
    let d = features.dims();
    let mut x = vec![0.; m * d];
    for i in 0..m {
        features.project(sample, i, &mut x[i * d..][..d]);
    }
    (features, Points { d, x })
}

impl Divider {
    /// A cut of the sample's features `p` as one cluster (plus noise).
    pub(super) fn new(p: Points, o: &Options, log: Vec<String>) -> Self {
        let (m, d) = (p.n(), p.d);
        let log_volume = (0..d)
            .map(|j| {
                let (lo, hi) = (0..m).fold((f64::MAX, f64::MIN), |(lo, hi), i| {
                    (lo.min(p.row(i)[j]), hi.max(p.row(i)[j]))
                });
                (hi - lo).max(1e-6).ln()
            })
            .sum();
        let mut divider = Self {
            penalty: cluster_penalty(d, m, o.penalty),
            min_size: (2 * d).max(20),
            labels: vec![0; m],
            p,
            model: Model {
                clusters: vec![],
                noise: 0.,
            },
            ppca: o.ppca,
            log_volume,
            rng: Rng(o.seed),
            tried: HashMap::new(),
            splits: 0,
            log,
        };
        divider.settle();
        divider
    }
    fn settle(&mut self) {
        for _ in 0..SETTLE {
            let moved = refine_step(
                &self.p,
                &mut self.labels,
                self.ppca,
                self.log_volume,
                self.min_size,
                &mut self.model,
            );
            if moved == 0 {
                break;
            }
        }
    }
    pub(super) fn model(&self) -> &Model {
        &self.model
    }
    pub fn clusters(&self) -> usize {
        self.model.clusters.len()
    }
    /// Split the cluster that gains most and settle; false once no split pays.
    pub fn step(&mut self) -> bool {
        let k = self.clusters();
        let groups = members(&self.labels, k);
        let mut best: Option<(f64, usize)> = None;
        for (c, g) in groups.iter().enumerate() {
            let key = membership(g);
            if !self.tried.contains_key(&key) {
                let split = mixture_split(&self.p, g, self.penalty, self.min_size, &mut self.rng);
                self.tried.insert(key, split);
            }
            if let Some((gain, _)) = &self.tried[&key] {
                if best.is_none_or(|b| *gain > b.0) {
                    best = Some((*gain, c));
                }
            }
        }
        let Some((gain, c)) = best else {
            return false;
        };
        let (_, part) = self.tried[&membership(&groups[c])].as_ref().unwrap();
        for (&i, &side) in groups[c].iter().zip(part) {
            if side == 1 {
                self.labels[i] = k;
            }
        }
        self.settle();
        self.splits += 1;
        self.log.push(format!(
            "split {}: cluster of {} (gain {gain:.0}) -> {} clusters",
            self.splits,
            groups[c].len(),
            self.clusters()
        ));
        true
    }
    /// The cut so far with `features`, ready to label any record.
    fn fitted(&self, features: &Features) -> Fitted {
        Fitted {
            dims: self.p.d,
            features: features.clone(),
            model: self.model.clone(),
            rules: vec![],
            log: self.log.clone(),
        }
    }
}

/// Cut `records` divisively, calling `report` with the number of splits and the cut
/// so far after every split (and once at the start).
pub fn divide(records: &[u8], o: &Options, mut report: impl FnMut(usize, &Fitted)) -> Fitted {
    let n = records.len() / 216;
    let mut log = vec![];
    let (features, p) = sample_points(&gather(records, &sample_plan(n, o.sample)), o, &mut log);
    let mut d = Divider::new(p, o, log);
    report(0, &d.fitted(&features));
    while d.step() {
        report(d.splits, &d.fitted(&features));
    }
    d.fitted(&features)
}

/// A divider for the cut worker, with its model as bytes for posting.
pub struct DividerHandle {
    divider: Divider,
    model: Vec<u8>,
}
/// Start a cut of `bytes` of sample features (rows of `d` little-endian f64s, from
/// `autocut_points`), with the app's options.
#[no_mangle]
pub unsafe extern "C" fn divider_new(d: usize, p: *const u8, bytes: usize) -> *mut DividerHandle {
    let x = f64s(std::slice::from_raw_parts(p, bytes));
    let divider = Divider::new(Points { d, x }, &Options::default(), vec![]);
    Box::into_raw(Box::new(DividerHandle {
        divider,
        model: vec![],
    }))
}
/// Split once more; returns 1 if a split was made, 0 once no split pays.
#[no_mangle]
pub unsafe extern "C" fn divider_split(h: *mut DividerHandle) -> u32 {
    (*h).divider.step() as u32
}
/// The model so far as bytes (see `Model::write`), for `autocut_model`; its length
/// is `divider_model_len`.
#[no_mangle]
pub unsafe extern "C" fn divider_model(h: *mut DividerHandle) -> *const u8 {
    let h = &mut *h;
    h.model.clear();
    h.divider.model().write(h.divider.p.d, &mut h.model);
    h.model.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn divider_model_len(h: *const DividerHandle) -> usize {
    (*h).model.len()
}
#[no_mangle]
pub unsafe extern "C" fn divider_free(h: *mut DividerHandle) {
    drop(Box::from_raw(h));
}
