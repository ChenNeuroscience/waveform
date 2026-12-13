//! Automatic cutting of tetrode spikes into clusters.
//!
//! 1. Features: PCA of the 200-sample waveforms on a sample of records, keeping the
//!    components that stand above the noise floor, scaled so noise has unit variance.
//! 2. Over-cluster the sample with k-means, so each piece belongs to one source.
//! 3. Merge pieces, least separated pair first, while one full-covariance Gaussian
//!    explains a pair better than two by less than a penalty per cluster (BIC times
//!    `Options::penalty`).
//! 4. Refine boundaries by hard assignment to Gaussians (PPCA or full covariance)
//!    plus a uniform noise cluster.
//! 5. Split clusters in two (2-means) where two Gaussians beat one by the same test.
//! 6. Look inside each cluster along its own principal directions of the raw
//!    waveforms for two sources, by the same test.
//! 7. Label every record with the final models; noise is group 0.
use nalgebra::{DMatrix, DVector, SymmetricEigen};

pub mod divisive;

const DIM: usize = 200;

#[derive(Clone, Debug)]
pub struct Options {
    /// Most PCA features kept.
    pub max_dims: usize,
    /// Records used to fit the model; all are labelled.
    pub sample: usize,
    /// Pieces in the initial over-clustering.
    pub start_clusters: usize,
    /// Directions of variation per cluster (PPCA); `None` for full covariance.
    pub ppca: Option<usize>,
    /// How much better two clusters must explain their spikes than one to stay apart,
    /// as a multiple of the BIC penalty for a cluster; lower splits more.
    pub penalty: f32,
    pub seed: u64,
}
/// The app's options: the live cut (`divisive`) fits its features to a sample of
/// 10000, and the person cutting decides when it has split enough.
///
/// The bottom-up `Fitter` (the CLI's default) trades time for quality through the
/// sample and its first over-clustering. Benchmark (2026-12-13), native release build
/// on an Apple M4 MacBook Pro (24 GB), simulated recordings at default realism, seeds 1
/// and 2, tetrodes 1 (24 neurons) and 3 (48), about 50k spikes each; mean F1 over the
/// four, and fit-and-label time:
///
/// | sample | pieces | mean F1 | time   |
/// |--------|--------|---------|--------|
/// | 10000  | 60     | 0.38    | ~1.4 s |
/// | 10000  | 100    | 0.41    | ~1.7 s |
/// | 20000  | 150    | 0.43    | ~5 s   |
/// | 40000  | 200    | 0.44    | ~13 s  |
///
/// The supervised ceiling (`oracle`) on the same data averages 0.58.
impl Default for Options {
    fn default() -> Self {
        Self {
            max_dims: 16,
            sample: 10000,
            start_clusters: 100,
            ppca: None,
            penalty: 0.25,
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

#[derive(Clone)]
struct Features {
    mean: [f64; DIM],
    /// The noise scale: the square root of the noise floor's eigenvalue.
    noise: f64,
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
        Self {
            mean,
            noise: scale,
            basis,
        }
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

/// Sufficient statistics of a set of points: count, sum and scatter (sum of outer
/// products), so sets can be combined without revisiting points.
#[derive(Clone)]
struct Stats {
    n: f64,
    sum: DVector<f64>,
    scatter: DMatrix<f64>,
}
impl Stats {
    fn of(p: &Points, idx: &[usize]) -> Self {
        let d = p.d;
        let mut sum = DVector::zeros(d);
        let mut scatter = DMatrix::zeros(d, d);
        for &i in idx {
            let x = DVector::from_row_slice(p.row(i));
            scatter.syger(1., &x, &x, 1.);
            sum += x;
        }
        Self {
            n: idx.len() as f64,
            sum,
            scatter,
        }
    }
    fn add(&self, o: &Stats) -> Stats {
        Stats {
            n: self.n + o.n,
            sum: &self.sum + &o.sum,
            scatter: &self.scatter + &o.scatter,
        }
    }
    fn mean(&self) -> DVector<f64> {
        &self.sum / self.n.max(1.)
    }
    /// n times the Gaussian log-likelihood per point, less constants shared by any
    /// partition of the same points: -n/2 log det(covariance) + n log n (the mixing
    /// weight).
    fn log_likelihood(&self) -> f64 {
        let d = self.sum.len();
        let m = self.mean();
        let cov =
            &self.scatter / self.n.max(1.) - &m * m.transpose() + DMatrix::identity(d, d) * 1e-2;
        let logdet = match cov.cholesky() {
            Some(c) => (0..d).map(|i| c.l()[(i, i)].ln()).sum::<f64>() * 2.,
            None => return f64::NEG_INFINITY,
        };
        -0.5 * self.n * logdet + self.n * self.n.max(1.).ln()
    }
}
/// The penalty for one more full-covariance Gaussian among `n` points in `d`
/// dimensions, times `scale` (1 is BIC).
fn cluster_penalty(d: usize, n: usize, scale: f32) -> f64 {
    let params = d + d * (d + 1) / 2 + 1;
    scale as f64 * 0.5 * params as f64 * (n.max(2) as f64).ln()
}
/// How much better two clusters explain their points than one, less the penalty for
/// the extra cluster: positive keeps them apart.
fn separation(a: &Stats, b: &Stats, penalty: f64) -> f64 {
    a.log_likelihood() + b.log_likelihood() - a.add(b).log_likelihood() - penalty
}

/// Merge pieces greedily, least separated pair first, while one cluster explains a
/// pair better than two (see `separation`). Returns the clusters left.
fn merge_all(p: &Points, labels: &mut [usize], penalty: f64) -> usize {
    let k = renumber(labels);
    let groups = members(labels, k);
    let mut stats: Vec<Option<Stats>> = groups.iter().map(|g| Some(Stats::of(p, g))).collect();
    let mut into: Vec<usize> = (0..k).collect();
    loop {
        let live: Vec<usize> = (0..k).filter(|&a| stats[a].is_some()).collect();
        let mut best: Option<(f64, usize, usize)> = None;
        for &a in &live {
            let sa = stats[a].as_ref().unwrap();
            let ma = sa.mean();
            let mut near: Vec<(f64, usize)> = live
                .iter()
                .filter(|&&b| b != a)
                .map(|&b| ((&ma - stats[b].as_ref().unwrap().mean()).norm_squared(), b))
                .collect();
            near.sort_by(|x, y| x.0.total_cmp(&y.0));
            for &(_, b) in near.iter().take(5) {
                let s = separation(sa, stats[b].as_ref().unwrap(), penalty);
                if s < 0. && best.is_none_or(|(v, _, _)| s < v) {
                    best = Some((s, a, b));
                }
            }
        }
        let Some((_, a, b)) = best else { break };
        let merged = stats[a].as_ref().unwrap().add(stats[b].as_ref().unwrap());
        stats[a] = Some(merged);
        stats[b] = None;
        into[b] = a;
    }
    let root = |mut x: usize| {
        while into[x] != x {
            x = into[x];
        }
        x
    };
    for l in labels.iter_mut() {
        *l = root(*l);
    }
    renumber(labels)
}

/// Split each cluster in two (2-means from its two most distant quartile points)
/// where two Gaussians explain it better than one (see `separation`). Returns how
/// many were split.
fn split_all(
    p: &Points,
    labels: &mut [usize],
    penalty: f64,
    min_size: usize,
    rng: &mut Rng,
) -> usize {
    let k = labels
        .iter()
        .filter(|&&l| l != usize::MAX)
        .max()
        .map_or(0, |m| m + 1);
    let groups = members(labels, k);
    let mut next = k;
    let mut splits = 0;
    for g in groups.iter().filter(|g| g.len() >= 2 * min_size) {
        if let Some((_, part)) = best_split(p, g, penalty, min_size, rng) {
            for (&i, &side) in g.iter().zip(&part) {
                if side == 1 {
                    labels[i] = next;
                }
            }
            next += 1;
            splits += 1;
        }
    }
    splits
}

/// The best of a few seeded 2-means splits of the points `g`, by `separation`, if
/// any keeps both sides at least `min_size` and beats one Gaussian: the separation
/// and each point's side (0 or 1).
fn best_split(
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
    let mut best: Option<(f64, Vec<usize>)> = None;
    for _ in 0..3 {
        let mut centres = seed(&sub, 2, rng);
        let mut part = vec![0; sub.n()];
        for _ in 0..30 {
            if lloyd(&sub, &mut centres, &mut part) == 0 {
                break;
            }
        }
        let (left, right): (Vec<usize>, Vec<usize>) = (0..sub.n()).partition(|&j| part[j] == 0);
        if left.len() < min_size || right.len() < min_size {
            continue;
        }
        let s = separation(&Stats::of(&sub, &left), &Stats::of(&sub, &right), penalty);
        if s > 0. && best.as_ref().is_none_or(|(v, _)| s > *v) {
            best = Some((s, part));
        }
    }
    best
}

/// A Gaussian cluster: mean and Cholesky factor of its covariance.
#[derive(Clone)]
struct Gaussian {
    mean: DVector<f64>,
    chol: DMatrix<f64>,
    /// 0.5 log det + -log(weight).
    constant: f64,
}
impl Gaussian {
    /// A placeholder unit Gaussian in `d` dimensions.
    fn empty(d: usize) -> Self {
        Self {
            mean: DVector::zeros(d),
            chol: DMatrix::identity(d, d),
            constant: 0.,
        }
    }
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

#[derive(Clone)]
struct Model {
    clusters: Vec<Gaussian>,
    /// Score of the uniform noise cluster.
    noise: f64,
}
/// Little-endian f64s from `bytes`, which may be unaligned.
fn f64s(bytes: &[u8]) -> Vec<f64> {
    bytes
        .chunks_exact(8)
        .map(|b| f64::from_le_bytes(b.try_into().unwrap()))
        .collect()
}
impl Model {
    /// Appends the model in `d` dimensions as little-endian f64s: the cluster count,
    /// the noise score, then per cluster its mean, Cholesky factor (column-major) and
    /// constant. `read` takes it back.
    fn write(&self, d: usize, out: &mut Vec<u8>) {
        let mut put = |v: f64| out.extend(v.to_le_bytes());
        put(self.clusters.len() as f64);
        put(self.noise);
        for g in &self.clusters {
            g.mean.iter().chain(g.chol.iter()).for_each(|&v| put(v));
            put(g.constant);
        }
        debug_assert!(self.clusters.iter().all(|g| g.mean.len() == d));
    }
    /// A model written by `write` in `d` dimensions, or None if malformed.
    fn read(d: usize, bytes: &[u8]) -> Option<Self> {
        let v = f64s(bytes);
        let (&k, &noise) = (v.first()?, v.get(1)?);
        let size = d + d * d + 1;
        let k = k as usize;
        if v.len() != 2 + k * size {
            return None;
        }
        let clusters = v[2..]
            .chunks_exact(size)
            .map(|c| Gaussian {
                mean: DVector::from_column_slice(&c[..d]),
                chol: DMatrix::from_column_slice(d, d, &c[d..d + d * d]),
                constant: c[size - 1],
            })
            .collect();
        Some(Self { clusters, noise })
    }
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

/// A split found inside one cluster: its own principal directions of the raw
/// waveforms, and two Gaussians there. Spikes of `from` more likely under the second
/// go to cluster `to`.
struct LocalSplit {
    from: usize,
    to: usize,
    mean: [f64; DIM],
    /// Rows of 200 weights, already divided by the noise scale.
    basis: Vec<[f64; DIM]>,
    sides: [Gaussian; 2],
}
impl LocalSplit {
    fn project(&self, w: &[f64; DIM], out: &mut [f64]) {
        for (o, row) in out.iter_mut().zip(&self.basis) {
            *o = row
                .iter()
                .zip(w.iter().zip(&self.mean))
                .map(|(b, (v, m))| b * (v - m))
                .sum();
        }
    }
    /// Whether waveform `w` belongs to the second side.
    fn moves(&self, w: &[f64; DIM], y: &mut [f64], z: &mut [f64]) -> bool {
        self.project(w, y);
        self.sides[1].score(y, z) < self.sides[0].score(y, z)
    }
}

/// Directions of variation inside each cluster, from its own raw waveforms.
const LOCAL_DIMS: usize = 4;
/// Most spikes of a cluster used to find its local directions.
const LOCAL_SAMPLE: usize = 3000;

/// Look inside one cluster (`g`, sample indices) for two sources: in the cluster's
/// own top principal directions (noise-scaled by `noise`), the best of a few 2-means
/// runs, kept if two Gaussians beat one (see `separation`).
fn local_split(
    records: &[u8],
    g: &[usize],
    noise: f64,
    scale: f32,
    min_size: usize,
    rng: &mut Rng,
) -> Option<(LocalSplit, Vec<bool>)> {
    let step = g.len().div_ceil(LOCAL_SAMPLE).max(1);
    let fit: Vec<usize> = g.iter().step_by(step).copied().collect();
    let mut mean = [0.; DIM];
    let mut w = [0.; DIM];
    for &i in &fit {
        waveform(records, i, &mut w);
        mean.iter_mut().zip(&w).for_each(|(m, v)| *m += v);
    }
    mean.iter_mut().for_each(|m| *m /= fit.len() as f64);
    let mut cov = DMatrix::<f64>::zeros(DIM, DIM);
    for &i in &fit {
        waveform(records, i, &mut w);
        let x = DVector::from_iterator(DIM, w.iter().zip(&mean).map(|(v, m)| v - m));
        cov.syger(1., &x, &x, 1.);
    }
    cov /= (fit.len().max(2) - 1) as f64;
    let eig = SymmetricEigen::new(cov);
    let mut order: Vec<usize> = (0..DIM).collect();
    order.sort_by(|&a, &b| eig.eigenvalues[b].total_cmp(&eig.eigenvalues[a]));
    let basis: Vec<[f64; DIM]> = order[..LOCAL_DIMS]
        .iter()
        .map(|&k| std::array::from_fn(|j| eig.eigenvectors[(j, k)] / noise))
        .collect();
    let mut split = LocalSplit {
        from: 0,
        to: 0,
        mean,
        basis,
        sides: [Gaussian::empty(LOCAL_DIMS), Gaussian::empty(LOCAL_DIMS)],
    };
    let mut x = vec![0.; g.len() * LOCAL_DIMS];
    for (j, &i) in g.iter().enumerate() {
        waveform(records, i, &mut w);
        split.project(&w, &mut x[j * LOCAL_DIMS..][..LOCAL_DIMS]);
    }
    let sub = Points { d: LOCAL_DIMS, x };
    let penalty = cluster_penalty(LOCAL_DIMS, sub.n(), scale);
    let mut best: Option<(f64, Vec<usize>)> = None;
    for _ in 0..3 {
        let mut centres = seed(&sub, 2, rng);
        let mut part = vec![0; sub.n()];
        for _ in 0..30 {
            if lloyd(&sub, &mut centres, &mut part) == 0 {
                break;
            }
        }
        let (a, b): (Vec<usize>, Vec<usize>) = (0..sub.n()).partition(|&j| part[j] == 0);
        if a.len() < min_size || b.len() < min_size {
            continue;
        }
        let s = separation(&Stats::of(&sub, &a), &Stats::of(&sub, &b), penalty);
        if s > 0. && best.as_ref().is_none_or(|(v, _)| s > *v) {
            best = Some((s, part));
        }
    }
    let (_, part) = best?;
    let (a, b): (Vec<usize>, Vec<usize>) = (0..sub.n()).partition(|&j| part[j] == 0);
    let n = sub.n() as f64;
    split.sides = [
        Gaussian::fit(&sub, &a, a.len() as f64 / n, None)?,
        Gaussian::fit(&sub, &b, b.len() as f64 / n, None)?,
    ];
    let mut z = vec![0.; LOCAL_DIMS];
    let moved: Vec<bool> = (0..sub.n())
        .map(|j| {
            split.sides[1].score(sub.row(j), &mut z) < split.sides[0].score(sub.row(j), &mut z)
        })
        .collect();
    let count = moved.iter().filter(|&&m| m).count();
    (count >= min_size && sub.n() - count >= min_size).then_some((split, moved))
}

/// One round of local splits over every cluster. `labels` index clusters,
/// `usize::MAX` noise; `clusters` is their count. Returns the new splits.
fn local_splits(
    records: &[u8],
    labels: &mut [usize],
    clusters: usize,
    noise: f64,
    scale: f32,
    min_size: usize,
    rng: &mut Rng,
) -> Vec<LocalSplit> {
    let groups = members(labels, clusters);
    let mut out = vec![];
    for (k, g) in groups.iter().enumerate() {
        if g.len() < 2 * min_size {
            continue;
        }
        if let Some((mut split, moved)) = local_split(records, g, noise, scale, min_size, rng) {
            split.from = k;
            split.to = clusters + out.len();
            for (&i, &m) in g.iter().zip(&moved) {
                if m {
                    labels[i] = split.to;
                }
            }
            out.push(split);
        }
    }
    out
}

/// A fitted cut: features and cluster models, ready to label any record.
pub struct Fitted {
    features: Features,
    model: Model,
    /// Splits found inside the model's clusters, in order.
    rules: Vec<LocalSplit>,
    pub dims: usize,
    pub log: Vec<String>,
}
impl Fitted {
    pub fn clusters(&self) -> usize {
        self.model.clusters.len() + self.rules.len()
    }
    /// The cluster (0-based) of each 216-byte record, or `None` for noise.
    pub fn assign(&self, records: &[u8], out: &mut Vec<Option<usize>>) {
        let d = self.dims;
        let (mut z, mut f) = (vec![0.; d], vec![0.; d]);
        let (mut w, mut y, mut zl) = ([0.; DIM], [0.; LOCAL_DIMS], [0.; LOCAL_DIMS]);
        for i in 0..records.len() / 216 {
            self.features.project(records, i, &mut f);
            let mut k = self.model.assign(&f, &mut z);
            if !self.rules.is_empty() {
                waveform(records, i, &mut w);
            }
            for rule in &self.rules {
                if k == Some(rule.from) && rule.moves(&w, &mut y, &mut zl) {
                    k = Some(rule.to);
                }
            }
            out.push(k);
        }
    }
}

const LLOYD_ITERATIONS: u32 = 50;
const REFINE_ITERATIONS: u32 = 30;
const SPLIT_ROUNDS: u32 = 3;
const WAVE_ROUNDS: u32 = 4;

enum Stage {
    Features,
    Seed,
    Lloyd(u32),
    Merge,
    Refine { iteration: u32, round: u32 },
    Split { round: u32 },
    Waves { round: u32 },
    Done,
}

/// Fits a cut one short step at a time, so a caller can report progress and stop
/// between steps (see `autocut_step`). `fit` runs every step at once.
pub struct Fitter {
    o: Options,
    /// The sampled records, back to back.
    sample: Vec<u8>,
    rules: Vec<LocalSplit>,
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
            rules: vec![],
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
                let project = |f: &Features| {
                    let d = f.dims();
                    let mut x = vec![0.; m * d];
                    for i in 0..m {
                        f.project(&self.sample, i, &mut x[i * d..][..d]);
                    }
                    Points { d, x }
                };
                self.p = project(&features);
                let d = self.p.d;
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
                let penalty = cluster_penalty(p.d, p.n(), o.penalty);
                let k = merge_all(p, &mut self.labels, penalty);
                self.merges = self.pieces - k;
                self.log
                    .push(format!("merge: {} merges leave {k} clusters", self.merges));
                self.message = format!("Merged pieces: {k} left");
                self.progress = 0.6;
                self.stage = Stage::Refine {
                    iteration: 0,
                    round: 0,
                };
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
                        Stage::Waves { round: 1 }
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
                let penalty = cluster_penalty(p.d, p.n(), o.penalty);
                let splits = split_all(p, &mut self.labels, penalty, self.min_size, &mut self.rng);
                self.message = format!("Split check {round}: {splits} clusters split");
                if splits == 0 {
                    self.stage = Stage::Waves { round: 1 };
                } else {
                    self.log
                        .push(format!("split round {round}: {splits} splits"));
                    self.stage = Stage::Refine {
                        iteration: 0,
                        round,
                    };
                }
            }
            Stage::Waves { round } => {
                let clusters = self.model.clusters.len() + self.rules.len();
                let noise = self.features.as_ref().map_or(1., |f| f.noise);
                let rules = local_splits(
                    &self.sample,
                    &mut self.labels,
                    clusters,
                    noise,
                    o.penalty,
                    self.min_size,
                    &mut self.rng,
                );
                let n = rules.len();
                self.rules.extend(rules);
                self.message = format!("Local split check {round}: {n} clusters split");
                self.progress = 0.95 + 0.05 * round as f32 / WAVE_ROUNDS as f32;
                if n > 0 {
                    self.log.push(format!(
                        "local splits {round}: {n} by each cluster's own components"
                    ));
                }
                self.stage = if n == 0 || round == WAVE_ROUNDS {
                    Stage::Done
                } else {
                    Stage::Waves { round: round + 1 }
                };
            }
            Stage::Done => {}
        }
        if self.done() {
            self.progress = 1.;
            self.message = format!(
                "Found {} clusters",
                self.model.clusters.len() + self.rules.len()
            );
        }
        self.done()
    }
    pub fn finish(self) -> Fitted {
        Fitted {
            dims: self.p.d,
            features: self.features.expect("fit finished"),
            model: self.model,
            rules: self.rules,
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
    /// Once begun: the features fitted to the sample, and the sample's own features
    /// as bytes for the cut worker (`autocut_points`).
    fit: Option<Features>,
    points: Vec<u8>,
    /// The latest model from the cut worker (`autocut_model`).
    model: Option<Model>,
    /// Per member, in order: its features (`autocut_project`).
    features: Vec<f32>,
    /// Per member, as published: 0 for noise, then clusters from 1.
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
pub extern "C" fn autocut_new(spikes: usize) -> *mut AutocutBuilder {
    let options = Options::default();
    let mut b = AutocutBuilder {
        members: None,
        groups: vec![],
        shift: 0,
        sampled: vec![],
        ranges: vec![],
        options,
        spikes,
        sample: vec![],
        fit: None,
        points: vec![],
        model: None,
        features: vec![],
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
/// Fit features to the sample, for the cut worker (`autocut_points`, see
/// `divisive::Divider`); then `autocut_project` every member. Returns the number of
/// features.
#[no_mangle]
pub unsafe extern "C" fn autocut_begin(b: *mut AutocutBuilder) -> u32 {
    let b = &mut *b;
    let (fit, p) = divisive::sample_points(&std::mem::take(&mut b.sample), &b.options, &mut vec![]);
    let d = fit.dims();
    b.points = p.x.iter().flat_map(|v| v.to_le_bytes()).collect();
    b.fit = Some(fit);
    b.features = Vec::with_capacity(b.count() * d);
    d as u32
}
/// The sample's features, as little-endian f64 rows, for `divider_new`; their byte
/// length is `autocut_points_len`.
#[no_mangle]
pub unsafe extern "C" fn autocut_points(b: *const AutocutBuilder) -> *const u8 {
    (*b).points.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn autocut_points_len(b: *const AutocutBuilder) -> usize {
    (*b).points.len()
}
/// Take a model from the cut worker (`divider_model`) for `autocut_publish`. Returns
/// its clusters, or 0 if it doesn't fit these features.
#[no_mangle]
pub unsafe extern "C" fn autocut_model(b: *mut AutocutBuilder, p: *const u8, bytes: usize) -> u32 {
    let b = &mut *b;
    let Some(fit) = &b.fit else { return 0 };
    b.model = Model::read(fit.dims(), std::slice::from_raw_parts(p, bytes));
    b.model.as_ref().map_or(0, |m| m.clusters.len() as u32)
}
/// Keep the features of the members among records starting at record `first`, in
/// file order, so the cut can be relabelled without reading the file again.
#[no_mangle]
pub unsafe extern "C" fn autocut_project(
    b: *mut AutocutBuilder,
    first: usize,
    p: *const u8,
    bytes: usize,
) {
    let b = &mut *b;
    let Some(fit) = &b.fit else { return };
    let data = std::slice::from_raw_parts(p, bytes);
    let mut x = vec![0.; fit.dims()];
    let mut keep = |record: usize| {
        fit.project(data, record, &mut x);
        b.features.extend(x.iter().map(|&v| v as f32));
    };
    let end = first + bytes / 216;
    match &b.members {
        None => (first..end).for_each(|i| keep(i - first)),
        Some(members) => {
            let from = members.partition_point(|&i| (i as usize) < first);
            for &i in &members[from..] {
                if i as usize >= end {
                    break;
                }
                keep(i as usize - first);
            }
        }
    }
}
/// Label every member with the cut so far, for `command_autocut`: clusters numbered
/// from 1 in the order they were made (stable while the cut grows) or, if `by_size`
/// is nonzero, by size, largest first. Returns the clusters, or 0 if the members'
/// features aren't all kept yet.
#[no_mangle]
pub unsafe extern "C" fn autocut_publish(b: *mut AutocutBuilder, by_size: u32) -> u32 {
    let b = &mut *b;
    let (Some(fit), Some(model)) = (&b.fit, &b.model) else {
        return 0;
    };
    let d = fit.dims();
    if b.features.len() != b.count() * d {
        return 0;
    }
    let (mut x, mut z) = (vec![0.; d], vec![0.; d]);
    let raw: Vec<Option<usize>> = b
        .features
        .chunks_exact(d)
        .map(|f| {
            x.iter_mut().zip(f).for_each(|(x, &v)| *x = v as f64);
            model.assign(&x, &mut z)
        })
        .collect();
    let clusters = model.clusters.len();
    b.labels = Some(if by_size != 0 {
        number(&raw, clusters)
    } else {
        raw.iter().map(|l| l.map_or(0, |k| k as u16 + 1)).collect()
    });
    clusters as u32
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
        let mut b = unsafe { Box::from_raw(autocut_new(spikes)) };
        b.members = (!members.is_empty()).then(|| members.to_vec());
        b.labels = Some(found.to_vec());
        b
    }

    #[test]
    fn a_model_posted_between_workers_labels_spikes_as_the_original() {
        // Two blobs in three dimensions, split once by a divider.
        let mut rng = Rng(7);
        let mut x = vec![];
        for i in 0..1800 {
            // Roughly normal: a sum of four uniforms.
            let noise: f64 = (0..4).map(|_| rng.unit()).sum::<f64>() * 1.7 - 3.4;
            x.push(if i / 3 % 2 == 0 { 0. } else { 12. } + noise);
        }
        let mut divider =
            divisive::Divider::new(Points { d: 3, x: x.clone() }, &Options::default(), vec![]);
        assert!(divider.step());
        let model = divider.model().clone();
        let mut bytes = vec![];
        model.write(3, &mut bytes);
        let back = Model::read(3, &bytes).unwrap();
        assert_eq!(back.clusters.len(), 2);
        assert!(Model::read(3, &bytes[..bytes.len() - 8]).is_none());
        let mut z = [0.; 3];
        for row in x.chunks_exact(3) {
            assert_eq!(back.assign(row, &mut z), model.assign(row, &mut z));
        }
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
