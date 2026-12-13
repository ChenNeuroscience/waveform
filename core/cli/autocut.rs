//! Cut a tetrode recording automatically and, given ground truth, score the result.
//!
//!   cargo run --release --manifest-path core/Cargo.toml --features cli --bin autocut -- FILE [options]
//!
//! For simulated data (`synthetic`), truth is found beside the recording in
//! `truth/NAME_N.cut` and `truth/NAME_N.truth.json`.
use clap::Parser;
use regex_lite::Regex;
use std::{collections::HashMap, path::PathBuf, time::Instant};
use waveform_core::autocut::{autocut, divisive::divide, number, oracle, Fitted, Options, Outcome};

#[derive(Parser)]
#[command(name = "autocut")]
struct Args {
    /// Tetrode recording, e.g. synthetic-a.3.
    file: PathBuf,
    /// Write the cut here [default: none].
    #[arg(long)]
    out: Option<PathBuf>,
    /// Most PCA features.
    #[arg(long, default_value_t = Options::default().max_dims)]
    dims: usize,
    /// Records used for fitting (see `Options` in core/src/autocut.rs for the trade-off).
    #[arg(long, default_value_t = Options::default().sample)]
    sample: usize,
    /// Pieces in the initial over-clustering.
    #[arg(long, default_value_t = Options::default().start_clusters)]
    start: usize,
    /// Separation needed to keep two clusters apart, as a multiple of BIC's penalty.
    #[arg(long, default_value_t = Options::default().penalty)]
    penalty: f32,
    /// Directions of variation per cluster; 0 for full covariance.
    #[arg(long, default_value_t = 0)]
    ppca: usize,
    #[arg(long, default_value_t = 1)]
    seed: u64,
    /// Instead of cutting, classify with Gaussians fitted to the true labels: the best
    /// any cut could do with these features.
    #[arg(long)]
    oracle: bool,
    /// Cut divisively (one split at a time, as holding X does) and print the score
    /// after every split.
    #[arg(long)]
    divisive: bool,
    /// Print every neuron, not just the summary.
    #[arg(long)]
    verbose: bool,
}

fn records(bytes: &[u8]) -> Result<&[u8], String> {
    let start = bytes
        .windows(10)
        .position(|w| w == b"data_start")
        .ok_or("no data_start")?
        + 10;
    let header = String::from_utf8_lossy(&bytes[..start]);
    let n: usize = Regex::new(r"num_spikes (\d+)")
        .unwrap()
        .captures(&header)
        .ok_or("no num_spikes")?[1]
        .parse()
        .map_err(|_| "bad num_spikes")?;
    bytes
        .get(start..start + n * 216)
        .ok_or_else(|| "file shorter than num_spikes".into())
}

fn cut_labels(text: &str) -> Vec<usize> {
    let body = text.find("Exact_cut_for").map_or(text, |i| {
        let rest = &text[i..];
        &rest[rest.find('\n').map_or(rest.len(), |j| j + 1)..]
    });
    body.split_whitespace()
        .filter_map(|v| v.parse().ok())
        .collect()
}

struct Truth {
    labels: Vec<usize>,
    /// Per label: kind and signal-to-noise ratio (neurons only).
    kinds: HashMap<usize, (String, Option<f64>)>,
}
fn truth(file: &std::path::Path) -> Option<Truth> {
    let name = file.file_name()?.to_str()?;
    let (stem, tet) = name.rsplit_once('.')?;
    let dir = file.parent()?.join("truth");
    let labels = cut_labels(&std::fs::read_to_string(dir.join(format!("{stem}_{tet}.cut"))).ok()?);
    let json = std::fs::read_to_string(dir.join(format!("{stem}_{tet}.truth.json"))).ok()?;
    let entry =
        Regex::new(r#"\{"label": (\d+), "kind": "([^"]+)"[^}]*?(?:"snr": ([\d.]+))?\}"#).unwrap();
    let kinds = entry
        .captures_iter(&json)
        .map(|c| {
            (
                c[1].parse().unwrap(),
                (
                    c[2].to_string(),
                    c.get(3).map(|s| s.as_str().parse().unwrap()),
                ),
            )
        })
        .collect();
    Some(Truth { labels, kinds })
}

/// Neurons isolated (recall and precision at least 0.8), mean F1 over neurons, and
/// clusters found.
fn score(t: &Truth, labels: &[u16]) -> (usize, f64, usize) {
    let mut overlap: HashMap<(usize, u16), usize> = HashMap::new();
    let mut truth_size: HashMap<usize, usize> = HashMap::new();
    let mut cluster_size: HashMap<u16, usize> = HashMap::new();
    for (&tl, &c) in t.labels.iter().zip(labels) {
        *overlap.entry((tl, c)).or_default() += 1;
        *truth_size.entry(tl).or_default() += 1;
        *cluster_size.entry(c).or_default() += 1;
    }
    let neurons: Vec<usize> = t
        .kinds
        .iter()
        .filter(|(l, (_, snr))| snr.is_some() && truth_size.contains_key(l))
        .map(|(&l, _)| l)
        .collect();
    let (mut isolated, mut f1_sum) = (0, 0.);
    for &l in &neurons {
        let (best, hit) = overlap
            .iter()
            .filter(|((tl, c), _)| *tl == l && *c > 0)
            .map(|((_, c), &v)| (*c, v))
            .max_by_key(|&(_, v)| v)
            .unwrap_or((0, 0));
        if hit == 0 {
            continue;
        }
        let recall = hit as f64 / truth_size[&l] as f64;
        let precision = hit as f64 / cluster_size[&best] as f64;
        f1_sum += 2. * recall * precision / (recall + precision);
        isolated += (recall >= 0.8 && precision >= 0.8) as usize;
    }
    let clusters = cluster_size.keys().filter(|&&c| c > 0).count();
    (isolated, f1_sum / neurons.len().max(1) as f64, clusters)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a = Args::parse();
    let bytes = std::fs::read(&a.file)?;
    let data = records(&bytes)?;
    let options = Options {
        max_dims: a.dims,
        sample: a.sample,
        start_clusters: a.start,
        penalty: a.penalty,
        ppca: (a.ppca > 0).then_some(a.ppca),
        seed: a.seed,
    };
    let clock = Instant::now();
    let found = truth(&a.file);
    let outcome = match (&found, a.oracle) {
        (Some(t), true) => oracle(data, &t.labels, &options),
        (None, true) => return Err("--oracle needs truth beside the recording".into()),
        _ if a.divisive => {
            let n = data.len() / 216;
            let label = |f: &Fitted| {
                let mut raw = Vec::with_capacity(n);
                f.assign(data, &mut raw);
                number(&raw, f.clusters())
            };
            let fitted = divide(data, &options, |splits, f| {
                if let Some(t) = &found {
                    let (isolated, f1, clusters) = score(t, &label(f));
                    eprintln!(
                        "  {splits:>3} splits, {:5.2} s: {isolated} isolated, mean F1 {f1:.3}, {clusters} clusters",
                        clock.elapsed().as_secs_f64()
                    );
                }
            });
            Outcome {
                labels: label(&fitted),
                dims: fitted.dims,
                log: fitted.log,
            }
        }
        _ => autocut(data, &options),
    };
    let elapsed = clock.elapsed();
    for line in &outcome.log {
        eprintln!("{line}");
    }
    eprintln!("{:.2} s", elapsed.as_secs_f64());
    let labels = &outcome.labels;
    if let Some(path) = &a.out {
        let k = labels.iter().max().copied().unwrap_or(0) as usize + 1;
        let mut text = format!(
            "n_clusters: {k}\nn_channels: 4\nExact_cut_for: autocut spikes: {}\n",
            labels.len()
        );
        for l in labels {
            text.push_str(&format!("{l} "));
        }
        std::fs::write(path, text)?;
    }
    let Some(t) = found else {
        eprintln!("no truth found beside {}", a.file.display());
        return Ok(());
    };
    if t.labels.len() != labels.len() {
        return Err("truth and recording differ in length".into());
    }
    // overlap[(truth, cluster)] and sizes.
    let mut overlap: HashMap<(usize, u16), usize> = HashMap::new();
    let mut truth_size: HashMap<usize, usize> = HashMap::new();
    let mut cluster_size: HashMap<u16, usize> = HashMap::new();
    for (&t, &c) in t.labels.iter().zip(labels) {
        *overlap.entry((t, c)).or_default() += 1;
        *truth_size.entry(t).or_default() += 1;
        *cluster_size.entry(c).or_default() += 1;
    }
    let mut neurons: Vec<(usize, f64)> = t
        .kinds
        .iter()
        .filter_map(|(&l, (_, snr))| snr.map(|s| (l, s)))
        .filter(|(l, _)| truth_size.contains_key(l))
        .collect();
    neurons.sort_by(|a, b| b.1.total_cmp(&a.1));
    let (mut isolated, mut f1_sum) = (0, 0.);
    if a.verbose {
        println!("label  kind           snr  records  cluster  recall  precision");
    }
    for &(l, snr) in &neurons {
        let size = truth_size[&l];
        let (best, hit) = overlap
            .iter()
            .filter(|((tl, c), _)| *tl == l && *c > 0)
            .map(|((_, c), &v)| (*c, v))
            .max_by_key(|&(_, v)| v)
            .unwrap_or((0, 0));
        let recall = hit as f64 / size as f64;
        let precision = if best > 0 {
            hit as f64 / cluster_size[&best] as f64
        } else {
            0.
        };
        let f1 = if hit > 0 {
            2. * recall * precision / (recall + precision)
        } else {
            0.
        };
        f1_sum += f1;
        isolated += (recall >= 0.8 && precision >= 0.8) as usize;
        if a.verbose {
            println!(
                "{l:>5}  {:<12} {snr:>5.1} {size:>8} {best:>8} {recall:>7.2} {precision:>10.2}",
                t.kinds[&l].0
            );
        }
    }
    let clusters = cluster_size.keys().filter(|&&c| c > 0).count();
    println!(
        "{} neurons: {isolated} isolated (recall and precision >= 0.8), mean F1 {:.3}; {clusters} clusters; {:.1}% labelled noise",
        neurons.len(),
        f1_sum / neurons.len().max(1) as f64,
        100. * cluster_size.get(&0).copied().unwrap_or(0) as f64 / labels.len() as f64
    );
    let mut others: Vec<_> = t.kinds.iter().filter(|(_, (_, s))| s.is_none()).collect();
    others.sort_by_key(|(l, _)| **l);
    let parts: Vec<String> = others
        .iter()
        .filter_map(|(l, (kind, _))| {
            let size = *truth_size.get(l)?;
            let noise = overlap.get(&(**l, 0)).copied().unwrap_or(0);
            Some(format!(
                "{kind} {size} ({:.0}% to noise)",
                100. * noise as f64 / size as f64
            ))
        })
        .collect();
    println!("other records: {}", parts.join(", "));
    Ok(())
}
