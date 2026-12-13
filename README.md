<img src="img/icon.svg" width="96" height="96" alt="Waveform over blue, green and red tiles">

# Waveform

Waveform is a browser-based workspace for exploring tetrode recordings and editing spike clusters. Drop in a folder of [LTX files](https://github.com/ChenNeuroscience/ltx-format) to inspect waveforms and firing patterns, refine clusters and export your cuts.

**[Open Waveform](https://chenneuroscience.github.io/waveform/)**, then try the simulated data on the start screen or drop in your own files.

[![Waveform video introduction](img/demo_youtube.jpg)](https://youtu.be/BWF-gPB1xoo)

## Developing

The engine is Rust compiled to WebAssembly (`core/`), running in a Web Worker; the interface is React and TypeScript, built with Vite and drawn with WebGL2. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together.

With Node 24 and stable Rust:

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run build:wasm
npm run dev          # http://localhost:5173
```

Checks:

```sh
npm run lint
npm run test:rust
npm test             # unit tests (Vitest)
npm run build
npx playwright install chromium
npm run test:e2e     # browser tests (Playwright)
```

To write the simulated recordings to disk as real files (`.set`, `.pos`, `.egf`, `.ttl`, tetrode and `.cut`), run `cargo run --release --manifest-path core/Cargo.toml --features cli --bin synthetic -- OUT_DIR`; add `--help` for options such as `--seed`, `--trials`, `--duration`, `--cells` and `--spikes`, and `--falloff`, `--background` and `--artefacts` for how hard the recordings are to cut. It also writes the ground truth to `OUT_DIR/truth/`: each tetrode's true labels as a `.cut` and a `.truth.json` describing every neuron and artefact.

`--bin autocut -- FILE` runs auto-cut on a tetrode file outside the browser (`--divisive` for the app's live cutter, split by split) and, given that truth, scores it per neuron; `--oracle` scores the best a cut could do with the same features. It is there for developing the algorithm, not for cutting data: auto-cut is built to be fast and to be checked by a person in the app, so it isn't recommended as a standalone cutter.

The video tutorial (`docs/tutorial/waveform-tutorial.mp4`, with `chapters.txt`) is recorded from the built app by `npm run tutorial`, which needs ffmpeg. Its scenes are in `scripts/tutorial/scenes.mjs`; `npm run tutorial -- --only <scene>` rerecords some and reuses the rest, and `--list` names them. Intermediate files go to `artifacts/tutorial/`.

The default browser stress test uses 1M spikes. To opt into the 9M case, run `WAVEFORM_STRESS_9M=1 npm run test:e2e -- e2e/synthetic.spec.ts`; it is skipped in ordinary runs and CI.

GitHub Actions runs these checks on pull requests and pushes to `main`, skipping Markdown-only changes. GitHub Pages deployment is restricted to `main` on pushes and manual workflow runs.

MIT licence.
