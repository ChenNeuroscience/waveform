/** The live auto-cut's splitting, in a worker of its own so it runs on while the
 * engine worker labels spikes and redraws (see core/src/autocut/divisive.rs). It
 * holds only the sample's features: the engine sends them at the start and takes back
 * a model after every split, labelling every member with the latest it has time for.
 *
 * In: "start" (a new cut, which waits), "run" (split until paused or no split pays),
 * "pause" and "free". Out: the model so far, after the start, every split and every
 * pause, tagged with its cut. */
import { copyU8, withU8, type Core } from "./wasm";
import type { CutModel, CutWorkerMessage } from "./cut-protocol";

let w: Core | undefined;
let handle = 0;
let cut = 0;
let splits = 0;
let done = false;
let running = false;

function post(paused: number) {
  if (!w || !handle) {
    return;
  }
  const model = copyU8(w, w.divider_model(handle), w.divider_model_len(handle));
  const message: CutModel = { cut, model, splits, done, paused };
  self.postMessage(message, { transfer: [model.buffer] });
}

function free() {
  running = false;
  if (w && handle) {
    w.divider_free(handle);
  }
  handle = 0;
}

/** Splits until paused, freed or done, letting messages in between splits. */
async function run() {
  while (running && w && handle && !done) {
    done = !w.divider_split(handle);
    if (!done) {
      splits++;
    }
    post(0);
    await new Promise((resolve) => setTimeout(resolve));
  }
  running = false;
}

let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<CutWorkerMessage>) => {
  const m = event.data;
  queue = queue.then(async () => {
    if (m.type === "start") {
      w ??= (await WebAssembly.instantiate(m.module, {})).exports as unknown as Core;
      free();
      ({ cut } = m);
      handle = withU8(w, m.points, (p, n) => w!.divider_new(m.dims, p, n));
      splits = 0;
      done = false;
      post(0);
    } else if (m.cut !== cut) {
      // For a cut since replaced.
    } else if (m.type === "run") {
      if (!running) {
        running = true;
        void run();
      }
    } else if (m.type === "pause") {
      running = false;
      post(m.token);
    } else {
      free();
    }
  });
};
