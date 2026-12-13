//! Automatic cutting of tetrode spikes into clusters.
//!
//! 1. Features: PCA of the 200-sample waveforms on a sample of records, keeping the
//!    components that stand above the noise floor, scaled so noise has unit variance.
//! 2. Over-cluster the sample with k-means, so each piece belongs to one source.
//! 3. Merge neighbouring pieces whose spikes form one hump along the direction that
//!    best separates them.
//! 4. Refine boundaries by hard assignment to Gaussians (PPCA or full covariance)
//!    plus a uniform noise cluster.
//! 5. Split any cluster whose spikes form two humps along its main direction.
//! 6. Label every record with the final models; noise is group 0.
use nalgebra::{DMatrix, DVector, SymmetricEigen};

const DIM: usize = 200;

#[derive(Clone, Debug)]
pub struct Options {
    /// Most PCA features kept.
    pub max_dims: usize,
    /// Records used to fit the model; all are labelled.
    pub sample: usize,
    /// Pieces in the initial over-clustering.
    pub start_clusters: usize,
    /// Merge two pieces when the dip between them is shallower than this: the
    /// valley's height as a fraction of the lower peak.
    pub merge_dip: f32,
    /// Split a cluster when the dip along its main direction is deeper than this.
    pub split_dip: f32,
    /// Directions of variation per cluster (PPCA); `None` for full covariance.
    pub ppca: Option<usize>,
    pub seed: u64,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            max_dims: 16,
            sample: 20000,
            start_clusters: 60,
            merge_dip: 0.8,
            split_dip: 0.7,
            ppca: Some(2),
            seed: 1,
        }
    }
}

pub struct Outcome {
    /// Per record: 0 for noise, then clusters numbered from 1 by size, largest first.
    pub labels: Vec<u16>,
    pub dims: usize,
    /// One line per stage, for the CLI's log.
    pub log: Vec<String>,
}

/// splitmix64: a small seeded generator, so results depend only on the seed.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
}

/// The 200 waveform samples of record `i` (4 channels × 50, after each timestamp).
fn waveform(records: &[u8], i: usize, out: &mut [f64; DIM]) {
    let r = &records[i * 216..][..216];
    for c in 0..4 {
        for t in 0..50 {
            out[c * 50 + t] = r[c * 54 + 4 + t] as i8 as f64;
        }
    }
}

struct Features {
    mean: [f64; DIM],
    /// `dims` rows of 200 weights, already divided by the noise scale.
    basis: Vec<[f64; DIM]>,
}
impl Features {
    fn fit(records: &[u8], sample: &[usize], max_dims: usize, log: &mut Vec<String>) -> Self {
        let mut mean = [0.; DIM];
        let mut w = [0.; DIM];
        for &i in sample {
            waveform(records, i, &mut w);
            mean.iter_mut().zip(&w).for_each(|(m, v)| *m += v);
        }
        mean.iter_mut().for_each(|m| *m /= sample.len() as f64);
        let mut cov = DMatrix::<f64>::zeros(DIM, DIM);
        for &i in sample {
            waveform(records, i, &mut w);
            let x = DVector::from_iterator(DIM, w.iter().zip(&mean).map(|(v, m)| v - m));
            cov.syger(1., &x, &x, 1.);
        }
        cov /= (sample.len().max(2) - 1) as f64;
        let eig = SymmetricEigen::new(cov);
        let mut order: Vec<usize> = (0..DIM).collect();
        order.sort_by(|&a, &b| eig.eigenvalues[b].total_cmp(&eig.eigenvalues[a]));
        // Most of the 200 directions are noise, so the median eigenvalue is the floor.
        let mut sorted: Vec<f64> = order.iter().map(|&k| eig.eigenvalues[k]).collect();
        let floor = {
            let mut s = sorted.clone();
            s.sort_by(f64::total_cmp);
            s[DIM / 2].max(1e-6)
        };
        let dims = sorted
            .iter()
            .take_while(|&&l| l > 2. * floor)
            .count()
            .clamp(2, max_dims);
        sorted.truncate(8);
        log.push(format!(
            "features: {dims} PCs above 2x noise floor {floor:.2}; top eigenvalues {:?}",
            sorted
                .iter()
                .map(|l| (l * 10.).round() / 10.)
                .collect::<Vec<_>>()
        ));
        let scale = floor.sqrt();
        let basis = order[..dims]
            .iter()
            .map(|&k| {
                let mut row = [0.; DIM];
                for (j, r) in row.iter_mut().enumerate() {
                    *r = eig.eigenvectors[(j, k)] / scale;
                }
                row
            })
            .collect();
        Self { mean, basis }
    }
    fn dims(&self) -> usize {
        self.basis.len()
    }
    fn project(&self, records: &[u8], i: usize, out: &mut [f64]) {
        let mut w = [0.; DIM];
        waveform(records, i, &mut w);
        for (o, row) in out.iter_mut().zip(&self.basis) {
            *o = row
                .iter()
                .zip(w.iter().zip(&self.mean))
                .map(|(b, (v, m))| b * (v - m))
                .sum();
        }
    }
}

/// Points as rows of `d` features.
struct Points {
    d: usize,
    x: Vec<f64>,
}
impl Points {
    fn n(&self) -> usize {
        self.x.len() / self.d
    }
    fn row(&self, i: usize) -> &[f64] {
        &self.x[i * self.d..][..self.d]
    }
}

fn distance2(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum()
}

/// k-means++ seeding: `k` centres spread out in proportion to squared distance.
fn seed(p: &Points, k: usize, rng: &mut Rng) -> Vec<Vec<f64>> {
    let n = p.n();
    let mut centres: Vec<Vec<f64>> = vec![p.row(rng.next() as usize % n).to_vec()];
    let mut nearest: Vec<f64> = (0..n).map(|i| distance2(p.row(i), &centres[0])).collect();
    while centres.len() < k.min(n) {
        let total: f64 = nearest.iter().sum();
        let mut u = rng.unit() * total;
        let mut pick = n - 1;
        for (i, &w) in nearest.iter().enumerate() {
            if u < w {
                pick = i;
                break;
            }
            u -= w;
        }
        let c = p.row(pick).to_vec();
        for (i, m) in nearest.iter_mut().enumerate() {
            *m = m.min(distance2(p.row(i), &c));
        }
        centres.push(c);
    }
    centres
}

/// One Lloyd iteration: assign to the nearest centre, then move centres to their
/// members' means. Returns how many points changed piece.
fn lloyd(p: &Points, centres: &mut [Vec<f64>], labels: &mut [usize]) -> usize {
    let d = p.d;
    let mut moved = 0;
    for (i, l) in labels.iter_mut().enumerate() {
        let best = (0..centres.len())
            .min_by(|&a, &b| {
                distance2(p.row(i), &centres[a]).total_cmp(&distance2(p.row(i), &centres[b]))
            })
            .unwrap();
        moved += (best != *l) as usize;
        *l = best;
    }
    let mut sums = vec![vec![0.; d]; centres.len()];
    let mut counts = vec![0usize; centres.len()];
    for (i, &l) in labels.iter().enumerate() {
        counts[l] += 1;
        sums[l].iter_mut().zip(p.row(i)).for_each(|(s, v)| *s += v);
    }
    for (c, (s, &m)) in centres.iter_mut().zip(sums.iter().zip(&counts)) {
        if m > 0 {
            c.iter_mut().zip(s).for_each(|(c, s)| *c = s / m as f64);
        }
    }
    moved
}

/// Renumber labels 0.. in order of first appearance, dropping unused values.
fn renumber(labels: &mut [usize]) -> usize {
    let mut map = std::collections::HashMap::new();
    for l in labels.iter_mut() {
        let next = map.len();
        *l = *map.entry(*l).or_insert(next);
    }
    map.len()
}

fn members(labels: &[usize], k: usize) -> Vec<Vec<usize>> {
    let mut out = vec![vec![]; k];
    for (i, &l) in labels.iter().enumerate() {
        if l < k {
            out[l].push(i);
        }
    }
    out
}

fn moments(p: &Points, idx: &[usize]) -> (DVector<f64>, DMatrix<f64>) {
    let d = p.d;
    let mut mean = DVector::zeros(d);
    for &i in idx {
        mean += DVector::from_row_slice(p.row(i));
    }
    mean /= idx.len().max(1) as f64;
    let mut cov = DMatrix::zeros(d, d);
    for &i in idx {
        let x = DVector::from_row_slice(p.row(i)) - &mean;
        cov.syger(1., &x, &x, 1.);
    }
    cov /= (idx.len().max(2) - 1) as f64;
    (mean, cov)
}

/// How far a 1-D sample is from one hump, between two reference positions `a` and
/// `b`: the lowest smoothed histogram value between them as a fraction of the lower
/// of the highest values either side. Near 1 means no dip; near 0 a clear gap.
/// Also returns the valley's position.
fn dip(values: &[f64], a: f64, b: f64) -> (f32, f64) {
    let mut v = values.to_vec();
    v.sort_by(f64::total_cmp);
    let n = v.len();
    let (lo, hi) = (v[n / 200], v[n - 1 - n / 200]);
    if hi <= lo {
        return (1., lo);
    }
    let bins = ((n as f64).sqrt() * 1.5).clamp(15., 80.) as usize;
    let width = (hi - lo) / bins as f64;
    let mut h = vec![0f64; bins];
    for &x in &v {
        if (lo..=hi).contains(&x) {
            h[(((x - lo) / width) as usize).min(bins - 1)] += 1.;
        }
    }
    let kernel = [1., 2., 3., 2., 1.];
    let smooth: Vec<f64> = (0..bins)
        .map(|i| {
            let mut s = 0.;
            for (j, k) in kernel.iter().enumerate() {
                let at = i as isize + j as isize - 2;
                if (0..bins as isize).contains(&at) {
                    s += k * h[at as usize];
                }
            }
            s
        })
        .collect();
    let bin = |x: f64| (((x - lo) / width).max(0.) as usize).min(bins - 1);
    let (pa, pb) = {
        let (x, y) = (bin(a), bin(b));
        (x.min(y), x.max(y))
    };
    if pb <= pa + 1 {
        return (1., (a + b) / 2.);
    }
    let valley = (pa..=pb)
        .min_by(|&x, &y| smooth[x].total_cmp(&smooth[y]))
        .unwrap();
    let left = smooth[..=valley].iter().cloned().fold(0., f64::max);
    let right = smooth[valley..].iter().cloned().fold(0., f64::max);
    let ratio = smooth[valley] / left.min(right).max(1e-9);
    (ratio as f32, lo + (valley as f64 + 0.5) * width)
}

/// Merge the closest pair of neighbouring pieces whose spikes form one hump along
/// the direction that best separates them (pooled-covariance discriminant). Returns
/// whether a pair merged.
fn merge_once(p: &Points, labels: &mut [usize], threshold: f32) -> bool {
    let d = p.d;
    let k = renumber(labels);
    let groups = members(labels, k);
    let stats: Vec<_> = groups.iter().map(|g| moments(p, g)).collect();
    // Candidate pairs: each piece with its three nearest by mean, closest first.
    let mut pairs = vec![];
    for a in 0..k {
        let mut near: Vec<(f64, usize)> = (0..k)
            .filter(|&b| b != a)
            .map(|b| ((&stats[a].0 - &stats[b].0).norm_squared(), b))
            .collect();
        near.sort_by(|x, y| x.0.total_cmp(&y.0));
        for &(dist, b) in near.iter().take(3) {
            pairs.push((dist, a.min(b), a.max(b)));
        }
    }
    pairs.sort_by(|x, y| x.0.total_cmp(&y.0));
    pairs.dedup_by(|x, y| x.1 == y.1 && x.2 == y.2);
    for &(_, a, b) in &pairs {
        let pooled = &stats[a].1 + &stats[b].1 + DMatrix::identity(d, d) * 1e-3;
        let Some(chol) = pooled.cholesky() else {
            continue;
        };
        let w = chol.solve(&(&stats[b].0 - &stats[a].0));
        let project = |i: usize| w.iter().zip(p.row(i)).map(|(w, x)| w * x).sum::<f64>();
        let values: Vec<f64> = groups[a]
            .iter()
            .chain(&groups[b])
            .map(|&i| project(i))
            .collect();
        let (ma, mb) = (w.dot(&stats[a].0), w.dot(&stats[b].0));
        if dip(&values, ma, mb).0 >= threshold {
            for l in labels.iter_mut() {
                if *l == b {
                    *l = a;
                }
            }
            return true;
        }
    }
    false
}

/// A Gaussian cluster: mean and Cholesky factor of its covariance.
struct Gaussian {
    mean: DVector<f64>,
    chol: DMatrix<f64>,
    /// 0.5 log det + -log(weight).
    constant: f64,
}
impl Gaussian {
    fn fit(p: &Points, idx: &[usize], weight: f64, ppca: Option<usize>) -> Option<Self> {
        let d = p.d;
        let (mean, mut cov) = moments(p, idx);
        if let Some(q) = ppca {
            let eig = SymmetricEigen::new(cov.clone());
            let mut order: Vec<usize> = (0..d).collect();
            order.sort_by(|&a, &b| eig.eigenvalues[b].total_cmp(&eig.eigenvalues[a]));
            let q = q.min(d - 1);
            let sigma2 =
                order[q..].iter().map(|&k| eig.eigenvalues[k]).sum::<f64>() / (d - q) as f64;
            cov = DMatrix::identity(d, d) * sigma2;
            for &k in &order[..q] {
                let v = eig.eigenvectors.column(k);
                cov += (eig.eigenvalues[k] - sigma2).max(0.) * &v * v.transpose();
            }
        }
        cov += DMatrix::identity(d, d) * 1e-3;
        let chol = cov.cholesky()?.l();
        let logdet: f64 = (0..d).map(|i| chol[(i, i)].ln()).sum::<f64>() * 2.;
        Some(Self {
            mean,
            chol,
            constant: 0.5 * logdet - weight.ln(),
        })
    }
    /// Negative log-likelihood up to a shared constant.
    fn score(&self, x: &[f64], z: &mut [f64]) -> f64 {
        let d = z.len();
        let mut sum = 0.;
        for i in 0..d {
            let mut s = x[i] - self.mean[i];
            for j in 0..i {
                s -= self.chol[(i, j)] * z[j];
            }
            z[i] = s / self.chol[(i, i)];
            sum += z[i] * z[i];
        }
        0.5 * sum + self.constant
    }
}

struct Model {
    clusters: Vec<Gaussian>,
    /// Score of the uniform noise cluster.
    noise: f64,
}
impl Model {
    /// Best cluster for `x`: `None` for noise.
    fn assign(&self, x: &[f64], z: &mut [f64]) -> Option<usize> {
        let mut best = (self.noise, None);
        for (k, g) in self.clusters.iter().enumerate() {
            let s = g.score(x, z);
            if s < best.0 {
                best = (s, Some(k));
            }
        }
        best.1
    }
}

/// One round of hard-assignment EM: fit each cluster with enough members, then move
/// every point to its most likely cluster or noise. `labels` use `usize::MAX` for
/// noise and afterwards index `model.clusters`. Returns how many points moved.
fn refine_step(
    p: &Points,
    labels: &mut [usize],
    ppca: Option<usize>,
    log_volume: f64,
    min_size: usize,
    model: &mut Model,
) -> usize {
    let n = p.n() as f64;
    let mut z = vec![0.; p.d];
    let k = labels
        .iter()
        .filter(|&&l| l != usize::MAX)
        .max()
        .map_or(0, |m| m + 1);
    let groups = members(labels, k);
    let noise_count = labels.iter().filter(|&&l| l == usize::MAX).count().max(1);
    model.clusters = groups
        .iter()
        .filter(|g| g.len() >= min_size)
        .filter_map(|g| Gaussian::fit(p, g, g.len() as f64 / n, ppca))
        .collect();
    model.noise = log_volume - (noise_count as f64 / n).max(0.005).ln();
    let mut moved = 0;
    for (i, l) in labels.iter_mut().enumerate() {
        let next = model.assign(p.row(i), &mut z).unwrap_or(usize::MAX);
        moved += (next != *l) as usize;
        *l = next;
    }
    moved
}

/// Split clusters whose spikes form two humps along their main direction. Returns
/// how many were split.
fn split(p: &Points, labels: &mut [usize], threshold: f32, min_size: usize) -> usize {
    let k = labels
        .iter()
        .filter(|&&l| l != usize::MAX)
        .max()
        .map_or(0, |m| m + 1);
    let groups = members(labels, k);
    let mut next = k;
    let mut splits = 0;
    for g in groups.iter().filter(|g| g.len() >= 2 * min_size) {
        let (mean, cov) = moments(p, g);
        let eig = SymmetricEigen::new(cov);
        let top = (0..p.d)
            .max_by(|&a, &b| eig.eigenvalues[a].total_cmp(&eig.eigenvalues[b]))
            .unwrap();
        let v = eig.eigenvectors.column(top);
        let values: Vec<f64> = g
            .iter()
            .map(|&i| {
                p.row(i)
                    .iter()
                    .zip(v.iter())
                    .zip(mean.iter())
                    .map(|((x, v), m)| v * (x - m))
                    .sum()
            })
            .collect();
        // Two reference positions from 1-D 2-means.
        let mut sorted = values.clone();
        sorted.sort_by(f64::total_cmp);
        let (mut a, mut b) = (sorted[sorted.len() / 4], sorted[sorted.len() * 3 / 4]);
        for _ in 0..20 {
            let cut = (a + b) / 2.;
            let (left, right): (Vec<f64>, Vec<f64>) = values.iter().partition(|&&x| x < cut);
            if left.is_empty() || right.is_empty() {
                break;
            }
            a = left.iter().sum::<f64>() / left.len() as f64;
            b = right.iter().sum::<f64>() / right.len() as f64;
        }
        let (ratio, valley) = dip(&values, a, b);
        let below = values.iter().filter(|&&x| x < valley).count();
        if ratio < threshold && below >= min_size && g.len() - below >= min_size {
            for (&i, &x) in g.iter().zip(&values) {
                if x >= valley {
                    labels[i] = next;
                }
            }
            next += 1;
            splits += 1;
        }
    }
    splits
}

/// A fitted cut: features and cluster models, ready to label any record.
pub struct Fitted {
    features: Features,
    model: Model,
    pub dims: usize,
    pub log: Vec<String>,
}
impl Fitted {
    pub fn clusters(&self) -> usize {
        self.model.clusters.len()
    }
    /// The cluster (0-based) of each 216-byte record, or `None` for noise.
    pub fn assign(&self, records: &[u8], out: &mut Vec<Option<usize>>) {
        let d = self.dims;
        let (mut z, mut f) = (vec![0.; d], vec![0.; d]);
        for i in 0..records.len() / 216 {
            self.features.project(records, i, &mut f);
            out.push(self.model.assign(&f, &mut z));
        }
    }
}

const LLOYD_ITERATIONS: u32 = 50;
const REFINE_ITERATIONS: u32 = 30;
const SPLIT_ROUNDS: u32 = 3;

enum Stage {
    Features,
    Seed,
    Lloyd(u32),
    Merge,
    Refine { iteration: u32, round: u32 },
    Split { round: u32 },
    Done,
}

/// Fits a cut one short step at a time, so a caller can report progress and stop
/// between steps (see `autocut_step`). `fit` runs every step at once.
pub struct Fitter {
    o: Options,
    sample: Vec<u8>,
    stage: Stage,
    rng: Rng,
    features: Option<Features>,
    p: Points,
    centres: Vec<Vec<f64>>,
    labels: Vec<usize>,
    pieces: usize,
    merges: usize,
    log_volume: f64,
    min_size: usize,
    model: Model,
    /// A line per finished stage.
    pub log: Vec<String>,
    /// What the last step did, and the approximate fraction of the fit done.
    pub message: String,
    pub progress: f32,
}
impl Fitter {
    /// `sample` holds the sampled records back to back (see `sample_plan`).
    pub fn new(sample: Vec<u8>, o: &Options) -> Self {
        Self {
            rng: Rng(o.seed),
            o: o.clone(),
            sample,
            stage: Stage::Features,
            features: None,
            p: Points { d: 1, x: vec![] },
            centres: vec![],
            labels: vec![],
            pieces: 0,
            merges: 0,
            log_volume: 0.,
            min_size: 0,
            model: Model {
                clusters: vec![],
                noise: 0.,
            },
            log: vec![],
            message: "Extracting features…".into(),
            progress: 0.,
        }
    }
    pub fn done(&self) -> bool {
        matches!(self.stage, Stage::Done)
    }
    /// Run the next step; returns whether the fit is done.
    pub fn step(&mut self) -> bool {
        let o = &self.o;
        let p = &self.p;
        match self.stage {
            Stage::Features => {
                let m = self.sample.len() / 216;
                let all: Vec<usize> = (0..m).collect();
                let features = Features::fit(&self.sample, &all, o.max_dims, &mut self.log);
                let d = features.dims();
                let mut x = vec![0.; m * d];
                for i in 0..m {
                    features.project(&self.sample, i, &mut x[i * d..][..d]);
                }
                self.p = Points { d, x };
                self.sample = vec![];
                self.min_size = (2 * d).max(20);
                // The noise cluster is uniform over the sample's bounding box.
                let p = &self.p;
                self.log_volume = (0..d)
                    .map(|j| {
                        let (lo, hi) = (0..m).fold((f64::MAX, f64::MIN), |(lo, hi), i| {
                            (lo.min(p.row(i)[j]), hi.max(p.row(i)[j]))
                        });
                        (hi - lo).max(1e-6).ln()
                    })
                    .sum();
                self.features = Some(features);
                self.message = format!("{d} features from {m} spikes");
                self.progress = 0.05;
                self.stage = Stage::Seed;
            }
            Stage::Seed => {
                self.centres = seed(p, o.start_clusters, &mut self.rng);
                self.labels = vec![0; p.n()];
                self.message = format!("Seeded {} pieces", self.centres.len());
                self.progress = 0.1;
                self.stage = Stage::Lloyd(0);
            }
            Stage::Lloyd(i) => {
                let moved = lloyd(p, &mut self.centres, &mut self.labels);
                self.message = format!("k-means pass {}: {moved} spikes moved", i + 1);
                self.progress = 0.1 + 0.3 * (i + 1) as f32 / LLOYD_ITERATIONS as f32;
                if moved == 0 || i + 1 == LLOYD_ITERATIONS {
                    self.pieces = renumber(&mut self.labels);
                    self.log.push(format!("k-means: {} pieces", self.pieces));
                    self.progress = 0.4;
                    self.stage = Stage::Merge;
                } else {
                    self.stage = Stage::Lloyd(i + 1);
                }
            }
            Stage::Merge => {
                if merge_once(p, &mut self.labels, o.merge_dip) {
                    self.merges += 1;
                    self.message = format!("Merged pieces: {} left", self.pieces - self.merges);
                    self.progress = 0.4 + 0.2 * self.merges as f32 / self.pieces.max(1) as f32;
                } else {
                    let k = renumber(&mut self.labels);
                    self.log
                        .push(format!("merge: {} merges leave {k} clusters", self.merges));
                    self.progress = 0.6;
                    self.stage = Stage::Refine {
                        iteration: 0,
                        round: 0,
                    };
                }
            }
            Stage::Refine { iteration, round } => {
                let moved = refine_step(
                    p,
                    &mut self.labels,
                    o.ppca,
                    self.log_volume,
                    self.min_size,
                    &mut self.model,
                );
                let k = self.model.clusters.len();
                self.message = format!("Refining {k} clusters: {moved} spikes moved");
                let base = 0.6 + 0.4 * round as f32 / (SPLIT_ROUNDS + 1) as f32;
                self.progress = base + 0.08 * (iteration + 1) as f32 / REFINE_ITERATIONS as f32;
                if moved == 0 || iteration + 1 == REFINE_ITERATIONS {
                    self.log.push(if round == 0 {
                        format!("refine: {k} clusters")
                    } else {
                        format!("split round {round}: {k} clusters")
                    });
                    self.stage = if round == SPLIT_ROUNDS {
                        Stage::Done
                    } else {
                        Stage::Split { round: round + 1 }
                    };
                } else {
                    self.stage = Stage::Refine {
                        iteration: iteration + 1,
                        round,
                    };
                }
            }
            Stage::Split { round } => {
                let splits = split(p, &mut self.labels, o.split_dip, self.min_size);
                self.message = format!("Split check {round}: {splits} clusters split");
                if splits == 0 {
                    self.stage = Stage::Done;
                } else {
                    self.log
                        .push(format!("split round {round}: {splits} splits"));
                    self.stage = Stage::Refine {
                        iteration: 0,
                        round,
                    };
                }
            }
            Stage::Done => {}
        }
        if self.done() {
            self.progress = 1.;
            self.message = format!("Found {} clusters", self.model.clusters.len());
        }
        self.done()
    }
    pub fn finish(self) -> Fitted {
        Fitted {
            dims: self.p.d,
            features: self.features.expect("fit finished"),
            model: self.model,
            log: self.log,
        }
    }
}

/// Fit a cut to `sample`, which holds the sampled records back to back (see
/// `sample_plan`).
pub fn fit(sample: &[u8], o: &Options) -> Fitted {
    let mut fitter = Fitter::new(sample.to_vec(), o);
    while !fitter.step() {}
    fitter.finish()
}

/// Final labels from per-record clusters: 0 for noise, then clusters numbered from 1
/// by size, largest first.
pub fn number(raw: &[Option<usize>], clusters: usize) -> Vec<u16> {
    let mut sizes = vec![0usize; clusters];
    raw.iter().flatten().for_each(|&k| sizes[k] += 1);
    let mut order: Vec<usize> = (0..clusters).filter(|&k| sizes[k] > 0).collect();
    order.sort_by(|&a, &b| sizes[b].cmp(&sizes[a]).then(a.cmp(&b)));
    let mut rank = vec![0u16; clusters];
    for (r, &k) in order.iter().enumerate() {
        rank[k] = r as u16 + 1;
    }
    raw.iter().map(|l| l.map_or(0, |k| rank[k])).collect()
}

/// The records `sample_plan` picks, back to back.
fn gather(records: &[u8], ranges: &[u32]) -> Vec<u8> {
    let mut out = vec![];
    for r in ranges.chunks_exact(2) {
        out.extend_from_slice(&records[r[0] as usize * 216..][..r[1] as usize * 216]);
    }
    out
}

/// Records sampled for fitting: `limit` of `spikes`, as (first, count) pairs.
pub fn sample_plan(spikes: usize, limit: usize) -> Vec<u32> {
    crate::pca::sample_plan(spikes, limit)
}

/// Cut `records` (216-byte tetrode records) into clusters, as the browser does.
pub fn autocut(records: &[u8], o: &Options) -> Outcome {
    let n = records.len() / 216;
    let fitted = fit(&gather(records, &sample_plan(n, o.sample)), o);
    let mut raw = Vec::with_capacity(n);
    fitted.assign(records, &mut raw);
    let labels = number(&raw, fitted.clusters());
    let mut log = fitted.log;
    let noise = labels.iter().filter(|&&l| l == 0).count();
    log.push(format!(
        "labelled {n} records: {} clusters, {:.1}% noise",
        labels.iter().max().copied().unwrap_or(0),
        100. * noise as f64 / n.max(1) as f64
    ));
    Outcome {
        labels,
        dims: fitted.dims,
        log,
    }
}

/// Auto-cut for one recording, built as the worker streams its file: sample blocks
/// (`autocut_ranges`), the fit, then every record's label. Its labels are applied by
/// `command_autocut`, which keeps them as an undoable edit.
pub struct AutocutBuilder {
    options: Options,
    spikes: usize,
    /// The records to cut, ascending; every record if None.
    members: Option<Vec<u32>>,
    /// Once applied: the groups the clusters went to, and how far higher groups moved.
    groups: Vec<u16>,
    shift: u16,
    /// Sampled records, ascending, and the file ranges (first, count) covering them.
    sampled: Vec<u32>,
    ranges: Vec<u32>,
    sample: Vec<u8>,
    fitter: Option<Fitter>,
    fitted: Option<Fitted>,
    /// Per member, in order: its cluster, or `None` for noise.
    raw: Vec<Option<usize>>,
    /// The fit's latest message, then its log, one line each.
    text: String,
    /// Per member, once finished: 0 for noise, then clusters from 1 by size.
    pub(crate) labels: Option<Vec<u16>>,
}
impl AutocutBuilder {
    /// The cut applied to `labels`: members, all in `group`, are relabelled. Spikes
    /// the cut calls noise stay in `group`; clusters, largest first, take the groups
    /// just after it, and higher groups move up to make room, as a split does. A
    /// `group` other than 0 left with no noise keeps the largest cluster instead; group
    /// 0 always stays noise. When moving up would run past the last group, clusters
    /// take unused groups, lowest first, and any beyond those (the smallest) join the
    /// noise in `group`. Err if the members have moved.
    pub(crate) fn apply(&mut self, labels: &mut [u16], group: u16, max: usize) -> Result<(), i32> {
        let found = self.labels.as_ref().ok_or(-1)?;
        let members: Vec<usize> = (0..found.len()).map(|k| self.member(k) as usize).collect();
        if members.iter().any(|&i| labels.get(i) != Some(&group)) {
            return Err(-1);
        }
        let clusters = found.iter().copied().max().unwrap_or(0) as usize;
        let mut reuse = group != 0 && !found.contains(&0);
        let top = labels.iter().copied().max().unwrap_or(0) as usize;
        let inserted = clusters - reuse as usize;
        let mut target = vec![group; clusters + 1];
        if top + inserted < max {
            for l in labels.iter_mut().filter(|l| **l > group) {
                *l += inserted as u16;
            }
            let fresh = target.iter_mut().skip(1 + reuse as usize);
            for (t, g) in fresh.zip(group + 1..) {
                *t = g;
            }
            self.shift = inserted as u16;
        } else {
            let mut used = vec![false; max];
            for &l in labels.iter() {
                used[l as usize] = true;
            }
            used[0] = true;
            used[group as usize] = true;
            let free: Vec<u16> = (1..max).filter(|&g| !used[g]).map(|g| g as u16).collect();
            // `group` holds noise when the cut found some, or when clusters overflow.
            reuse &= free.len() + 1 >= clusters;
            let fresh = target.iter_mut().skip(1 + reuse as usize);
            for (t, &g) in fresh.zip(&free) {
                *t = g;
            }
            self.shift = 0;
        }
        for (&i, &l) in members.iter().zip(found) {
            labels[i] = target[l as usize];
        }
        self.groups = (1..=clusters)
            .filter(|&r| target[r] != group || (r == 1 && reuse))
            .map(|r| target[r])
            .collect();
        Ok(())
    }
}
/// After `command_autocut`: the groups holding the cut's clusters, largest first.
#[no_mangle]
pub unsafe extern "C" fn autocut_groups(b: *const AutocutBuilder) -> *const u16 {
    (*b).groups.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn autocut_groups_len(b: *const AutocutBuilder) -> usize {
    (*b).groups.len()
}
/// After `command_autocut`: how far the groups above the cut group moved up.
#[no_mangle]
pub unsafe extern "C" fn autocut_shift(b: *const AutocutBuilder) -> u32 {
    (*b).shift as u32
}
#[no_mangle]
pub extern "C" fn autocut_new(
    spikes: usize,
    sample: usize,
    start: usize,
    merge_dip: f32,
    split_dip: f32,
    ppca: usize,
) -> *mut AutocutBuilder {
    let options = Options {
        sample: sample.clamp(1000, 100_000),
        start_clusters: start.clamp(2, 200),
        merge_dip: merge_dip.clamp(0., 2.),
        split_dip: split_dip.clamp(0., 1.),
        ppca: (ppca > 0).then_some(ppca.min(8)),
        ..Options::default()
    };
    let mut b = AutocutBuilder {
        members: None,
        groups: vec![],
        shift: 0,
        sampled: vec![],
        ranges: vec![],
        options,
        spikes,
        sample: vec![],
        fitter: None,
        fitted: None,
        raw: Vec::with_capacity(spikes),
        text: String::new(),
        labels: None,
    };
    b.plan();
    Box::into_raw(Box::new(b))
}
impl AutocutBuilder {
    fn count(&self) -> usize {
        self.members.as_ref().map_or(self.spikes, Vec::len)
    }
    fn member(&self, k: usize) -> u32 {
        self.members.as_ref().map_or(k as u32, |m| m[k])
    }
    /// Cut only the records labelled `group`, re-planning the sample.
    pub(crate) fn select(&mut self, labels: &[u16], group: u16) {
        self.members = (!labels.iter().all(|&l| l == group)).then(|| {
            (0..labels.len() as u32)
                .filter(|&i| labels[i as usize] == group)
                .collect()
        });
        self.plan();
    }
    /// Choose the sample among the members, and file ranges to read it with. Nearby
    /// sampled records share a read, so a scattered group costs few file reads.
    fn plan(&mut self) {
        self.sampled = sample_plan(self.count(), self.options.sample)
            .chunks_exact(2)
            .flat_map(|r| r[0]..r[0] + r[1])
            .map(|k| self.member(k as usize))
            .collect();
        self.ranges.clear();
        for &i in &self.sampled {
            match self.ranges.len() {
                n if n >= 2 && i <= self.ranges[n - 2] + self.ranges[n - 1] + 256 => {
                    self.ranges[n - 1] = i + 1 - self.ranges[n - 2];
                }
                _ => self.ranges.extend([i, 1]),
            }
        }
        self.raw = Vec::with_capacity(self.count());
    }
}
/// How many records the auto-cut covers: every record, or its group's (see
/// `command_autocut_group`).
#[no_mangle]
pub unsafe extern "C" fn autocut_spikes(b: *const AutocutBuilder) -> usize {
    (*b).count()
}
#[no_mangle]
pub unsafe extern "C" fn autocut_ranges(b: *const AutocutBuilder) -> *const u32 {
    (*b).ranges.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn autocut_ranges_len(b: *const AutocutBuilder) -> usize {
    (*b).ranges.len()
}
/// Add records read for `autocut_ranges`, starting at record `first`; only the
/// sampled ones are kept.
#[no_mangle]
pub unsafe extern "C" fn autocut_sample(
    b: *mut AutocutBuilder,
    first: usize,
    p: *const u8,
    bytes: usize,
) {
    let b = &mut *b;
    let data = std::slice::from_raw_parts(p, bytes);
    let end = first + bytes / 216;
    let from = b.sampled.partition_point(|&i| (i as usize) < first);
    for &i in &b.sampled[from..] {
        if i as usize >= end {
            break;
        }
        b.sample
            .extend_from_slice(&data[(i as usize - first) * 216..][..216]);
    }
}
/// Run the fit's next short step; returns 1 when the fit is done. Between steps,
/// `autocut_text` and `autocut_progress` describe it.
#[no_mangle]
pub unsafe extern "C" fn autocut_step(b: *mut AutocutBuilder) -> u32 {
    let b = &mut *b;
    if b.fitted.is_some() {
        return 1;
    }
    let fitter = b
        .fitter
        .get_or_insert_with(|| Fitter::new(std::mem::take(&mut b.sample), &b.options));
    let done = fitter.step();
    b.text = std::iter::once(fitter.message.as_str())
        .chain(fitter.log.iter().map(|l| l.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    if done {
        b.fitted = b.fitter.take().map(Fitter::finish);
    }
    done as u32
}
/// The fit's approximate fraction done.
#[no_mangle]
pub unsafe extern "C" fn autocut_progress(b: *const AutocutBuilder) -> f32 {
    let b = &*b;
    match (&b.fitter, &b.fitted) {
        (_, Some(_)) => 1.,
        (Some(f), _) => f.progress,
        _ => 0.,
    }
}
/// UTF-8 text: the fit's latest message, then a line per finished stage.
#[no_mangle]
pub unsafe extern "C" fn autocut_text(b: *const AutocutBuilder) -> *const u8 {
    let b = &*b;
    b.text.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn autocut_text_len(b: *const AutocutBuilder) -> usize {
    let b = &*b;
    b.text.len()
}
/// The number of clusters found, once the fit is done.
#[no_mangle]
pub unsafe extern "C" fn autocut_clusters(b: *const AutocutBuilder) -> u32 {
    (*b).fitted.as_ref().map_or(0, |f| f.clusters() as u32)
}
/// Label the members among records starting at record `first`, in file order.
#[no_mangle]
pub unsafe extern "C" fn autocut_label(
    b: *mut AutocutBuilder,
    first: usize,
    p: *const u8,
    bytes: usize,
) {
    let b = &mut *b;
    let Some(f) = &b.fitted else { return };
    let data = std::slice::from_raw_parts(p, bytes);
    let Some(members) = &b.members else {
        f.assign(data, &mut b.raw);
        return;
    };
    let end = first + bytes / 216;
    let from = members.partition_point(|&i| (i as usize) < first);
    for &i in &members[from..] {
        if i as usize >= end {
            break;
        }
        f.assign(&data[(i as usize - first) * 216..][..216], &mut b.raw);
    }
}
/// Number the clusters by size once every record is labelled; 0 if records are
/// missing.
#[no_mangle]
pub unsafe extern "C" fn autocut_finish(b: *mut AutocutBuilder) -> u32 {
    let b = &mut *b;
    let Some(f) = &b.fitted else { return 0 };
    if b.raw.len() != b.count() {
        return 0;
    }
    b.labels = Some(number(&b.raw, f.clusters()));
    b.raw = vec![];
    1
}
#[no_mangle]
pub unsafe extern "C" fn autocut_free(b: *mut AutocutBuilder) {
    drop(Box::from_raw(b));
}

/// Supervised ceiling for evaluation: fit one Gaussian per true label (full
/// covariance) on the sample, in the same features, and assign every record to the
/// most likely. Labels with too few sampled records join noise. A cutter can do no
/// better with these features than this does.
pub fn oracle(records: &[u8], truth: &[usize], o: &Options) -> Outcome {
    let n = records.len() / 216;
    let mut log = vec![];
    let sample: Vec<usize> = sample_plan(n, o.sample)
        .chunks_exact(2)
        .flat_map(|r| r[0] as usize..(r[0] + r[1]) as usize)
        .collect();
    let m = sample.len();
    let features = Features::fit(records, &sample, o.max_dims, &mut log);
    let d = features.dims();
    let mut x = vec![0.; m * d];
    for (j, &i) in sample.iter().enumerate() {
        features.project(records, i, &mut x[j * d..][..d]);
    }
    let p = Points { d, x };
    let k = truth.iter().max().map_or(0, |m| m + 1);
    let groups = members(&sample.iter().map(|&i| truth[i]).collect::<Vec<_>>(), k);
    let fitted: Vec<(usize, Gaussian)> = groups
        .iter()
        .enumerate()
        .filter(|(_, g)| g.len() > d + 1)
        .filter_map(|(l, g)| Gaussian::fit(&p, g, g.len() as f64 / m as f64, None).map(|g| (l, g)))
        .collect();
    let (labels_of, clusters): (Vec<usize>, Vec<Gaussian>) = fitted.into_iter().unzip();
    let model = Model {
        clusters,
        noise: f64::INFINITY,
    };
    let (mut z, mut f) = (vec![0.; d], vec![0.; d]);
    let labels = (0..n)
        .map(|i| {
            features.project(records, i, &mut f);
            model.assign(&f, &mut z).map_or(0, |k| labels_of[k] as u16)
        })
        .collect();
    Outcome {
        labels,
        dims: d,
        log,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A finished cut of `members` (empty for every record) giving `found`.
    fn finished(spikes: usize, members: &[u32], found: &[u16]) -> Box<AutocutBuilder> {
        let mut b = unsafe { Box::from_raw(autocut_new(spikes, 1000, 10, 0.8, 0.7, 2)) };
        b.members = (!members.is_empty()).then(|| members.to_vec());
        b.labels = Some(found.to_vec());
        b
    }

    #[test]
    fn noise_stays_in_the_cut_group_and_clusters_take_unused_groups_by_size() {
        // Groups 0-2 in use; cutting group 2 finds noise and two clusters.
        let mut b = finished(6, &[2, 3, 4, 5], &[0, 1, 2, 1]);
        let mut labels = vec![0, 1, 2, 2, 2, 2];
        b.apply(&mut labels, 2, 64).unwrap();
        assert_eq!(labels, [0, 1, 2, 3, 4, 3]);
        // With no noise left, group 2 keeps the largest cluster.
        let mut b = finished(6, &[2, 3, 4, 5], &[1, 2, 1, 1]);
        let mut labels = vec![0, 1, 2, 2, 2, 2];
        b.apply(&mut labels, 2, 64).unwrap();
        assert_eq!(labels, [0, 1, 2, 3, 2, 2]);
    }

    #[test]
    fn higher_groups_move_up_to_make_room_after_the_cut_group() {
        let mut b = finished(6, &[1, 2, 3, 4], &[0, 1, 2, 1]);
        let mut labels = vec![0, 2, 2, 2, 2, 5];
        b.apply(&mut labels, 2, 64).unwrap();
        assert_eq!(labels, [0, 2, 3, 4, 3, 7]);
        assert_eq!((&b.groups[..], b.shift), (&[3, 4][..], 2));
        // Group 2 kept no noise, so it keeps the largest cluster and one is inserted.
        let mut b = finished(6, &[1, 2, 3, 4], &[1, 2, 1, 1]);
        let mut labels = vec![0, 2, 2, 2, 2, 5];
        b.apply(&mut labels, 2, 64).unwrap();
        assert_eq!(labels, [0, 2, 3, 2, 2, 6]);
        assert_eq!((&b.groups[..], b.shift), (&[2, 3][..], 1));
    }

    #[test]
    fn group_zero_stays_noise_even_when_emptied() {
        let mut b = finished(3, &[], &[1, 1, 2]);
        let mut labels = vec![0, 0, 0];
        b.apply(&mut labels, 0, 64).unwrap();
        assert_eq!(labels, [1, 1, 2]);
        let mut b = finished(4, &[], &[0, 1, 2, 1]);
        let mut labels = vec![0; 4];
        b.apply(&mut labels, 0, 64).unwrap();
        assert_eq!(labels, [0, 1, 2, 1]);
    }

    #[test]
    fn a_changed_group_changes_nothing() {
        let mut b = finished(4, &[1, 2], &[1, 2]);
        let mut labels = vec![0, 3, 1, 0];
        assert_eq!(b.apply(&mut labels, 3, 64), Err(-1));
        let mut labels = vec![0, 1, 1, 2];
        let mut b = finished(4, &[1, 2], &[1, 1]);
        b.apply(&mut labels, 1, 64).unwrap();
        assert_eq!(labels, [0, 1, 1, 2]);
    }

    #[test]
    fn clusters_beyond_the_unused_groups_join_the_noise() {
        // Only group 3 is free: the largest cluster takes it, the rest stay in group 2.
        let mut b = finished(7, &[2, 3, 4, 5, 6], &[1, 1, 2, 3, 0]);
        let mut labels = vec![0, 1, 2, 2, 2, 2, 2];
        b.apply(&mut labels, 2, 4).unwrap();
        assert_eq!(labels, [0, 1, 3, 3, 2, 2, 2]);
        // With no noise and room for all but one cluster, group 2 keeps the largest.
        let mut b = finished(7, &[2, 3, 4, 5, 6], &[1, 1, 2, 2, 3]);
        let mut labels = vec![0, 1, 2, 2, 2, 2, 2];
        b.apply(&mut labels, 2, 5).unwrap();
        assert_eq!(labels, [0, 1, 2, 2, 3, 3, 4]);
        // One fewer free group: group 2 holds the overflow, so takes no cluster.
        let mut labels = vec![0, 1, 2, 2, 2, 2, 2];
        b.apply(&mut labels, 2, 4).unwrap();
        assert_eq!(labels, [0, 1, 3, 3, 2, 2, 2]);
    }

    #[test]
    fn selecting_a_group_cuts_only_its_records() {
        let mut b = finished(5, &[], &[]);
        b.select(&[0, 2, 2, 1, 2], 2);
        assert_eq!((b.count(), b.member(1)), (3, 2));
        b.select(&[0, 0, 1], 3);
        assert_eq!(b.count(), 0);
        b.select(&[4; 5], 4);
        assert_eq!((b.count(), b.member(4)), (5, 4));
    }
}
