//! Write a simulated dataset to a directory.
//!
//!   cargo run --release --manifest-path core/Cargo.toml --features cli --bin synthetic -- OUT_DIR [options]
use clap::{CommandFactory, Parser};
use std::{fs::File, io::Write, path::PathBuf};
use waveform_core::synthetic::{Dataset, Params, Realism, SyntheticFile};

/// Write a simulated dataset (.set, .pos, tetrode and .cut files) to a directory, with
/// ground truth in its `truth` folder: a full `.cut` per recording, labelling every
/// record with its source (neurons, then artefacts), and a `.truth.json` describing
/// each label.
#[derive(Parser)]
#[command(name = "synthetic")]
struct Args {
    /// Output directory, created if missing.
    out: PathBuf,
    /// Random seed [default: random].
    #[arg(long)]
    seed: Option<u32>,
    /// File name prefix.
    #[arg(long, default_value = "synthetic")]
    name: String,
    /// Trials, named NAME-a, NAME-b, ...
    #[arg(long, default_value_t = 5)]
    trials: usize,
    /// Tetrodes per trial; the last is uncut and the one before partly cut.
    #[arg(long, default_value_t = 8)]
    tetrodes: usize,
    /// Seconds per trial.
    #[arg(long, default_value_t = 1200)]
    duration: usize,
    /// Cells per tetrode, cycled over tetrodes.
    #[arg(long, value_delimiter = ',', default_value = "24,36,48")]
    cells: Vec<usize>,
    /// Requested spikes per recording, trial-major and cycled (one value for all,
    /// one per tetrode, or one per recording).
    #[arg(long, value_delimiter = ',', default_value = "50000")]
    spikes: Vec<usize>,
    /// Exponent of amplitude fall-off with distance from each current source.
    #[arg(long, default_value_t = Realism::default().falloff)]
    falloff: f32,
    /// Scale for weak overlapping spikes from the far population.
    #[arg(long, default_value_t = Realism::default().background)]
    background: f32,
    /// Scale for artefact rates: electrical pickup, chewing, poor connection (0 = none).
    #[arg(long, default_value_t = Realism::default().artefacts)]
    artefacts: f32,
}

fn write(dir: &std::path::Path, f: &SyntheticFile, buf: &mut [u8]) -> std::io::Result<()> {
    let mut w = File::create(dir.join(&f.name))?;
    for offset in (0..f.size()).step_by(buf.len()) {
        let part = &mut buf[..(f.size() - offset).min(216 << 15)];
        f.read(offset, part);
        w.write_all(part)?;
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let params = Params {
        seed: args.seed.unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos()
        }),
        name: args.name,
        trials: args.trials,
        tetrodes: args.tetrodes,
        duration: args.duration,
        cells: args.cells,
        spikes: args.spikes,
        realism: Realism {
            falloff: args.falloff,
            background: args.background,
            artefacts: args.artefacts,
        },
    };
    let dataset = Dataset::new(&params).unwrap_or_else(|e| {
        Args::command()
            .error(clap::error::ErrorKind::ValueValidation, e)
            .exit()
    });
    std::fs::create_dir_all(&args.out)?;
    eprintln!("seed {} -> {}", params.seed, args.out.display());
    let mut buf = vec![0; 216 << 15];
    for f in &dataset.files {
        write(&args.out, f, &mut buf)?;
    }
    let truth = args.out.join("truth");
    std::fs::create_dir_all(&truth)?;
    let files = dataset.truth();
    for f in &files {
        write(&truth, f, &mut buf)?;
    }
    eprintln!(
        "wrote {} files, and {} in truth/",
        dataset.files.len(),
        files.len()
    );
    Ok(())
}
