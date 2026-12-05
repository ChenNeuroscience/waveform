// The tutorial's scenes, in order. Each scene's `setup` runs unrecorded (usually
// loading the recordings); its `run` is recorded. `caption` is shown from the start,
// and `await d.say` changes it once the previous line has been spoken. In captions,
// [[Key]] draws a keycap. Captions are narrated as written, with keycaps read by name;
// where that reads badly aloud, a scene's `words` or a second argument to `d.say` gives
// the words to speak instead. Don't end a spoken line on "tetrode": the voice mangles the
// word at the end of a sentence (though not elsewhere).
//
// Scenes start from a fresh browser with nothing saved, so each can be rerecorded on
// its own (`npm run tutorial -- --only <id>`). See record.mjs for the `d` helpers.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { amplitudes, blobs, cutLabels, splitGate, toScreen } from "./clusters.mjs";

/** The simulated recordings: 3 trials of 4 tetrodes, the third partly cut and the
 * fourth uncut. Change `stamp` when changing `args` so they are written again. */
export const DATA = {
  stamp: "seed7-3x4-c12",
  args: ["--seed", "7", "--name", "box", "--trials", "3", "--tetrodes", "4", "--cells", "12,16,10"],
};

/** The video's thumbnail: a frame `at` this fraction of the way through `scene`. Written
 * beside the video, embedded in it as its cover, and shown on the start screen in the
 * "open" scene, where the app shows its video introduction. */
export const THUMBNAIL = { scene: "groups", at: 0.5 };

const tile = (d, n) => d.page.locator(`.cell-tile[data-cell="${n}"]`);
const waves = (d, n) => tile(d, n).locator(".tile-waves");
const button = (d, name) => d.page.getByRole("button", { name, exact: true });
const chip = (d, n) => d.page.locator(`.group-selector button[data-group="${n}"]`);
const projection = (d, i) => d.page.locator(".projection-labels > div").nth(i);

/** Loads the recordings, then picks a tetrode (its last cut) if not the first. */
const loadTetrode = (n) => async (d) => {
  await d.load();
  if (n !== 1) {
    await button(d, String(n).padStart(2, "0")).click();
    await d.ready();
    await d.pause(1000);
  }
};

/** Keeps cluster colours fixed (unrecorded): cutting needs each group's own colour,
 * not the density or drift palettes. */
async function fixedColours(d) {
  const toggle = button(d, "Fixed cluster colours");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
}

/** The main blob of `group`'s spikes on trial box-a's tetrode 1, in projection `plot`. */
function groupBlob(d, group, plot) {
  const amps = amplitudes(join(d.data, "box-a.1"));
  const labels = cutLabels(join(d.data, "box-a_1.cut"));
  return blobs(amps, plot, { labels, groups: [group], minSpikes: 50 })[0];
}

/** Screen points for feature-space points in projection `plot`. */
async function onPlot(d, plot, points) {
  const box = await projection(d, plot).boundingBox();
  return points.map((p) => toScreen(box, p));
}

/** `outline` scaled about `centre`, closed back at its start. */
const ring = (outline, centre, scale = 1) =>
  [...outline, outline[0]].map(([x, y]) => [
    centre[0] + (x - centre[0]) * scale,
    centre[1] + (y - centre[1]) * scale,
  ]);

/** Where the pointer rests (CSS px) when it should hover nothing: right of the tiles. */
const REST = [1450, 450];

const newGroup = (d) => d.page.getByRole("button", { name: "New destination group" });

/** Pastes the clipboard into a blank document over the app, to show what a copy holds
 * (enlarged by `zoom`, to be legible), and closes it after `ms`. */
async function showPaste(d, title, { ms = 5000, zoom = 1 } = {}) {
  await d.page.evaluate(([t, z]) => window.__tutorialDocument(t, z), [title, zoom]);
  await d.pause(600);
  await d.press("Meta+v", { after: 800 });
  // Where headless Chromium ignores the keyboard paste, insert what a paste would.
  if (!(await d.page.evaluate(() => window.__tutorialDocumentFilled()))) {
    await d.page.evaluate(async () => {
      for (const item of await navigator.clipboard.read()) {
        if (item.types.includes("text/html")) {
          const html = await (await item.getType("text/html")).text();
          document.execCommand("insertHTML", false, html);
          return;
        }
      }
    });
  }
  await d.pause(ms);
  await d.page.evaluate(() => window.__tutorialDocumentClose());
  await d.pause(400);
}

export const scenes = [
  {
    id: "intro",
    title: "Waveform",
    caption: "Explore tetrode recordings and refine spike clusters, in the browser.",
    setup: (d) => d.card("Waveform", "A tour of the features"),
    run: (d) => d.pause(3500),
  },
  {
    id: "open",
    title: "Opening recordings",
    caption: "Drop a folder of recordings onto the window, or choose files or a folder.",
    setup: async (d) => {
      await d.page.goto("http://127.0.0.1:4181/");
      // Show this video's thumbnail (from the last run), rather than the app's current one.
      if (existsSync(d.thumbnail)) {
        const src = `data:image/jpeg;base64,${readFileSync(d.thumbnail).toString("base64")}`;
        await d.page.locator(".intro-video img").evaluate((img, s) => (img.src = s), src);
      }
    },
    run: async (d) => {
      await d.move(button(d, "Choose folder"));
      await d.pause(1500);
      await d.say(
        "Tetrode, cut, position (.pos), settings (.set) and LFP (.egf) files are matched up by name.",
        "Tetrode, cut, position, settings and LFP files are matched up by their names.",
      );
      const files = readdirSync(d.data).filter((f) => !f.startsWith("."));
      await d.page
        .getByLabel("Import recording files", { exact: true })
        .setInputFiles(files.map((f) => join(d.data, f)));
      await d.ready();
      await d.pause(3000);
      await d.say("Nothing is uploaded: files are read in your browser, and never changed.");
      await d.pause(3500);
    },
  },
  {
    id: "navigate",
    title: "Trials, tetrodes and cuts",
    caption: "Each trial lists its files. Pick a tetrode at the top, or a trial on the left.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.click(button(d, "02"));
      await d.ready();
      await d.pause(1200);
      await d.click(button(d, "box-b 4"));
      await d.ready();
      await d.pause(1200);
      await d.say(
        "Each tetrode's cut files sit beside it; the plain .2 button shows it uncut.",
        "Each tetrode's cut files sit beside it; the plain button shows the tetrode uncut.",
      );
      await d.click(d.page.getByRole("button", { name: "box-b tetrode 2", exact: true }));
      await d.ready();
      await d.pause(1500);
      // Trials list in order, so box-b's cut is the second of that name.
      await d.click(d.page.getByRole("button", { name: "~_2.cut", exact: true }).nth(1));
      await d.ready();
      await d.pause(1200);
      await d.say(
        "Keys: [[←]] [[→]] tetrodes, [[↑]] [[↓]] trials, [[⇧]] [[←]] [[→]] cuts, and [[1]]–[[9]] jump to a tetrode.",
        "The arrow keys step through tetrodes and trials, with Shift for cuts, and a tetrode's number key jumps straight to it.",
      );
      await d.move(REST);
      for (const key of ["ArrowRight", "ArrowDown", "ArrowUp", "ArrowLeft", "1"]) {
        await d.press(key, { after: 0 });
        await d.ready();
        await d.pause(900);
      }
    },
  },
  {
    id: "tiles",
    title: "The tile wall",
    caption: "Each tile is one cell: its waveforms on the four channels, then its plots.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.move(waves(d, 3));
      await d.pause(1500);
      await d.say("Hover a tile for its statistics, and to see its spikes on the path, top left.");
      await d.move(tile(d, 3), { position: { x: 600, y: 60 } });
      await d.pause(2000);
      await d.move(tile(d, 4), { position: { x: 600, y: 60 } });
      await d.pause(2000);
      // Each plot alone, named as its button is clicked.
      for (const [name, caption] of [
        ["Spatial rate", "Rate maps [[R]]: where in the arena the cell fires."],
        [
          "Spatial autocorrelation",
          "Spatial autocorrelation [[A]]: repeating patterns in the rate map, as in grid cells.",
        ],
        ["Head direction", "Head direction [[C]]: firing by the direction the animal faces."],
        ["Speed", "Speed [[V]]: firing by running speed."],
        ["Autocorrelation", "Temporal autocorrelation [[T]]: rhythm and bursting in the spikes."],
        ["LFP phase", "LFP phase [[B]]: the phase of the theta rhythm at each spike."],
      ]) {
        await d.say(caption, caption.replace(/ \[\[.\]\]/, ""));
        await d.click(button(d, name));
        await d.ready();
        await d.pause(1200);
      }
      await d.say("A click shows just that plot; [[⇧]]-click adds or removes one.");
      await d.click(button(d, "Spatial rate"));
      await d.pause(1200);
      await d.click(button(d, "Head direction"), { modifiers: ["Shift"] });
      await d.pause(1200);
      await d.click(button(d, "Autocorrelation"), { modifiers: ["Shift"] });
      await d.pause(1200);
      await d.click(button(d, "Waveforms"), { modifiers: ["Shift"] });
      await d.pause(2000);
    },
  },
  {
    id: "colours",
    title: "Colour modes",
    caption: "Waveforms and plots can be drawn in fixed colours, by density or by drift over time.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.click(button(d, "Fixed colours"));
      await d.ready();
      await d.pause(2000);
      await d.say(
        "Drift colours each spike by its time in the trial, to show a cell that changes during it.",
      );
      await d.click(button(d, "Drift (colour by recording time)"));
      await d.ready();
      await d.pause(2500);
      await d.say("Density shows where spikes overlap most. [[P]] cycles the modes.");
      await d.click(button(d, "Density rendering"));
      await d.ready();
      await d.pause(2500);
      await d.say(
        "The palette button keeps the cluster plots in each cell's own colour, whatever the mode.",
      );
      await d.click(button(d, "Fixed cluster colours"));
      await d.pause(2500);
    },
  },
  {
    id: "features",
    title: "Feature space",
    caption: "Bottom left, every spike in six pairings of the four channels' amplitudes.",
    setup: async (d) => {
      await loadTetrode(1)(d);
      await fixedColours(d);
    },
    run: async (d) => {
      await d.move(projection(d, 0));
      await d.pause(1500);
      await d.say(
        "[[Q]] switches to principal components of the whole waveform, which often separate cells better.",
      );
      await d.click(button(d, "Principal components"));
      await d.ready();
      await d.pause(2500);
      await d.say(
        "3D shows three of them at once: drag to rotate, [[⇧]]-drag to pan and scroll to zoom.",
      );
      await d.click(button(d, "3D clusters"));
      await d.ready();
      await d.pause(800);
      const view = d.page.locator(".cluster-3d");
      const box = await view.boundingBox();
      const cx = box.x + box.width / 2,
        cy = box.y + box.height / 2;
      // A slow turn one way and back, so the clusters' separation shows in depth.
      await d.drag(
        [cx - 60, cy],
        [
          [cx + 30, cy + 15],
          [cx + 110, cy + 25],
          [cx + 20, cy - 10],
          [cx - 70, cy - 25],
        ],
        { ms: 1100 },
      );
      await d.page.mouse.wheel(0, -200);
      await d.pause(1200);
      await d.say("The axis buttons choose which three of the four features to show.");
      await d.click(button(d, "Cycle omitted feature"));
      await d.pause(1500);
      await d.click(button(d, "Cycle omitted feature"));
      await d.pause(1500);
      await d.click(button(d, "3D clusters"));
      await d.pause(1200);
    },
  },
  {
    id: "groups",
    title: "Choosing groups",
    caption:
      "Cuts move spikes from source groups into a destination group, shown above the group buttons.",
    setup: async (d) => {
      await loadTetrode(1)(d);
      await fixedColours(d);
    },
    run: async (d) => {
      await d.move(d.page.locator(".painting-set"));
      await d.pause(2500);
      await d.say(
        "Left-click a group to make it the destination; right-click to make it the source.",
      );
      await d.click(chip(d, 4));
      await d.pause(1200);
      await d.click(chip(d, 2), { button: "right" });
      await d.pause(1500);
      await d.say(
        "[[⇧]] right-click adds more sources. [[+]] or [[↵]] picks the first empty group as destination.",
      );
      await d.click(chip(d, 3), { button: "right", modifiers: ["Shift"] });
      await d.pause(1200);
      await d.click(newGroup(d));
      await d.pause(1500);
      await d.say(
        "Or point at a tile or a spike in the plots and press [[E]] for destination, [[F]] for source.",
      );
      await d.move(waves(d, 3));
      await d.press("f", { after: 1000 });
      await d.move(tile(d, 1), { position: { x: 600, y: 60 } });
      await d.press("e", { after: 1500 });
    },
  },
  {
    id: "cutting",
    title: "Painting and lasso",
    caption: "Paint over spikes to move those of the source groups into the destination group.",
    setup: async (d) => {
      await loadTetrode(1)(d);
      await fixedColours(d);
    },
    run: async (d) => {
      const blue = groupBlob(d, 1, 0);
      const magenta = groupBlob(d, 4, 0);
      await d.click(chip(d, 1), { button: "right" });
      await d.click(newGroup(d));
      await d.pause(800);
      // Zigzag over the blue blob's outer half, away from the origin.
      const [cx, cy] = blue.centre;
      const far = blue.outline.reduce((a, b) => (b[0] + b[1] > a[0] + a[1] ? b : a));
      const [ux, uy] = [far[0] - cx, far[1] - cy];
      const zigzag = [0.1, 0.3, 0.5, 0.7, 0.9].map((t, i) => [
        cx + ux * t + (i % 2 ? 1 : -1) * uy * 0.6,
        cy + uy * t - (i % 2 ? 1 : -1) * ux * 0.6,
      ]);
      const paint = await onPlot(d, 0, zigzag);
      await d.drag(
        paint[0],
        paint.slice(1).map((p) => [p.x, p.y]),
        { ms: 350 },
      );
      await d.ready();
      await d.pause(1500);
      await d.say(
        "Only the source groups' spikes move; the others are left alone. [[L]] switches to the lasso.",
      );
      await d.click(button(d, "Lasso cut"));
      await d.click(chip(d, 4), { button: "right" });
      await d.click(newGroup(d));
      await d.pause(600);
      const loop = await onPlot(d, 0, ring(magenta.outline, magenta.centre));
      await d.drag(
        loop[0],
        loop.slice(1).map((p) => [p.x, p.y]),
        { ms: 220 },
      );
      await d.ready();
      await d.pause(1800);
      await d.say(
        "With the right button, either tool takes the inverse: here, trimming the new group's outliers back to group 0.",
      );
      await d.click(chip(d, 0));
      await d.click(chip(d, 14), { button: "right" });
      await d.pause(600);
      const core = await onPlot(d, 0, ring(magenta.outline, magenta.centre, 0.55));
      await d.drag(
        core[0],
        core.slice(1).map((p) => [p.x, p.y]),
        { button: "right", ms: 220 },
      );
      await d.ready();
      await d.pause(2500);
    },
  },
  {
    id: "merge-split",
    title: "Merging and splitting cells",
    caption: "Drag one tile onto another to compare them; release on it to merge.",
    setup: loadTetrode(1),
    run: async (d) => {
      // Two clearly different cells, merged here as if by mistake, then split apart.
      const labels = cutLabels(join(d.data, "box-a_1.cut"));
      const gate = splitGate(join(d.data, "box-a.1"), labels, [1, 2, 3, 4]);
      const [keep, merged] = gate.pair;
      const from = await d.point(waves(d, merged));
      const to = await d.point(waves(d, keep));
      await d.drag(
        from,
        [
          [from.x + 20, from.y - 30],
          [to.x, to.y + 10],
          [to.x, to.y],
        ],
        { ms: 900 },
      );
      await d.ready();
      await d.pause(1500);
      await d.say(
        "Right-click a cell's waveforms to split it with a gate: spikes above it become a new cell.",
      );
      // The gate's point on the merged tile, as the app draws it (src/plots/plot-geometry.ts).
      const wave = waves(d, keep);
      const box = await wave.boundingBox();
      const row = await tile(d, keep).boundingBox();
      const frame = await wave.evaluate((el) => ({ ...el.dataset }));
      const at = (threshold) => [
        box.x + ((gate.channel + 0.01 + (0.98 * gate.sample) / 49) / 4) * Number(frame.plotWidth),
        row.y + Number(frame.plotTop || 0) + (0.5 - threshold / 256) * Number(frame.plotHeight),
      ];
      await d.click(at(gate.threshold + 10), { button: "right" });
      await d.ready();
      await d.pause(1500);
      await d.say(
        "Right-click again to move the gate, then click anywhere to keep the split, or [[Esc]] to cancel.",
      );
      await d.click(at(gate.threshold), { button: "right" });
      await d.ready();
      await d.pause(1500);
      await d.click(REST);
      await d.ready();
      await d.pause(2000);
    },
  },
  {
    id: "swap-sort",
    title: "Swapping and sorting",
    caption:
      "Press [[S]] over a tile, then click another tile or type its number, to swap the two groups.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.move(waves(d, 4));
      await d.press("s", { after: 1200 });
      await d.click(waves(d, 2));
      await d.ready();
      await d.pause(1800);
      await d.say(
        "The swap button asks for both groups: [[Space]] or [[Tab]] moves between the boxes.",
      );
      await d.click(button(d, "Swap groups"));
      await d.type("3");
      await d.press("Tab", { after: 300 });
      await d.type("7");
      await d.pause(500);
      await d.press("Enter", { after: 0 });
      await d.ready();
      await d.pause(1800);
      await d.say(
        "Sort [[N]] renumbers the cells by spike count, most first.",
        "Sort, or N, renumbers the cells by spike count, most first.",
      );
      await d.click(button(d, "Sort groups by spike count"));
      await d.ready();
      await d.pause(2500);
    },
  },
  {
    id: "history",
    title: "Undo and history",
    caption: "Every edit can be undone [[⌘]] [[Z]] and redone [[⌘]] [[⇧]] [[Z]].",
    words: "Every edit can be undone with Command Z, and redone with Command Shift Z.",
    setup: loadTetrode(1),
    run: async (d) => {
      const from = await d.point(waves(d, 4));
      const to = await d.point(waves(d, 3));
      await d.drag(from, [[to.x, to.y]], { ms: 800 });
      await d.ready();
      await d.pause(800);
      await d.click(button(d, "Sort groups by spike count"));
      await d.ready();
      await d.pause(1000);
      await d.click(button(d, "Undo"));
      await d.ready();
      await d.pause(1000);
      await d.say(
        "The history [[Z]] lists the edits, with any undone ones still there to redo.",
        "The history, Z, lists the edits, with any undone ones still there to redo.",
      );
      await d.click(button(d, "Edit history"));
      await d.pause(2000);
      await d.say("Edits make a new cut file beside the original, which is never changed.");
      await d.move(d.page.locator('[data-tetrode="1"]').first());
      await d.pause(3000);
    },
  },
  {
    id: "timeline",
    title: "Timeline labels",
    caption: "Label parts of a trial, such as light on and off, by time or from a log file.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.click(button(d, "Timeline labels"));
      await d.pause(1500);
      const panel = d.page.getByRole("dialog", { name: "Timeline labels", exact: true });
      await d.click(panel.getByRole("button", { name: "Add section" }));
      await d.click(panel.getByRole("button", { name: "Add section" }));
      await d.pause(1200);
      await d.say(
        "Rules match lines of the trial's log; here TTL 4 turns a light on and off.",
        "Rules match lines of the trial's log. Here, T T L 4 turns a light on and off.",
      );
      await d.click(panel.getByRole("button", { name: "Log file" }));
      await d.pause(2500);
      await d.say("Show any labels in the plots: each tile gains a rate map per label.");
      const pane = d.page.getByRole("region", { name: "Timeline labels" });
      await d.click(pane.getByLabel("Show 0 in plots"));
      await d.click(pane.getByLabel("Show 1 in plots"));
      await d.click(pane.getByLabel("Show Total in plots"));
      await d.ready();
      await d.pause(2000);
      await d.say("Hover a label to see its times on the path.");
      await d.click(panel.getByRole("button", { name: "Close panel" }));
      await d.move(pane.locator(".time-stats tbody tr:not(.total)").nth(1));
      await d.pause(2500);
    },
  },
  {
    id: "copy",
    title: "Copying plots",
    caption:
      "[[⌘]] [[C]] over a tile copies its plots and statistics, ready to paste into a document.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.move(tile(d, 2), { position: { x: 600, y: 60 } });
      await d.press("Meta+c", { after: 1000 });
      await d.say("Pasted into a document, the plots come as images, with the statistics.");
      await showPaste(d, "Notes · cell 2", { zoom: 1.8 });
      await d.say(
        "[[Space]]-click a plot to keep a copy in a window, to compare as you move around.",
      );
      await d.page.keyboard.down("Space");
      await d.click(waves(d, 3));
      await d.page.keyboard.up("Space");
      await d.pause(1200);
      const copy = d.page.getByRole("dialog").filter({ has: d.page.locator(".tile-copy") });
      await d.drag(copy.locator(".floating-titlebar"), [[1100, 520]], { ms: 700 });
      await d.click(button(d, "02"));
      await d.ready();
      await d.pause(2000);
      await d.page.keyboard.down("Space");
      await d.click(copy.locator(".plot-copy"));
      await d.page.keyboard.up("Space");
      await d.say(
        "Hold [[⌘]] [[C]] for copy mode: pick cells and trials, and copy them as one aligned chart.",
      );
      await d.move(tile(d, 1), { position: { x: 600, y: 60 } });
      await d.page.keyboard.down("Meta");
      await d.page.keyboard.down("c");
      await d.pause(700);
      await d.page.keyboard.down("c");
      await d.page.keyboard.up("c");
      await d.page.keyboard.up("Meta");
      await d.pause(800);
      await d.click(tile(d, 3), { position: { x: 600, y: 60 } });
      await d.click(tile(d, 4), { position: { x: 600, y: 60 } });
      await d.click(button(d, "box-b 4"));
      await d.ready();
      await d.pause(2500);
      await d.say("The chart has a row per cell and a column per trial, each with its plots.");
      await showPaste(d, "Notes · cells 1, 3 and 4 in two trials", { ms: 6000, zoom: 1.15 });
      await d.press("Escape", { after: 1000 });
    },
  },
  {
    id: "panels",
    title: "Headers and settings",
    caption:
      "File headers [[H]] shows each file's header; values can be corrected for this session.",
    words: "File headers, H, shows each file's header. Values can be corrected for this session.",
    setup: loadTetrode(1),
    run: async (d) => {
      await d.click(button(d, "File headers"));
      await d.pause(3000);
      await d.press("h", { after: 600 });
      await d.say(
        "Settings hold the analysis windows, bins and smoothing, and what a copy includes.",
      );
      await d.click(button(d, "Settings"));
      await d.pause(3500);
      await d.press("Escape", { after: 600 });
      await d.say("[[K]] lists every keyboard shortcut.");
      await d.press("k", { after: 3500 });
    },
  },
  {
    id: "export",
    title: "Saving the cut",
    caption:
      "[[⌘]] [[S]] exports the edited cut as a .cut file; the originals are never overwritten.",
    setup: async (d) => {
      await loadTetrode(1)(d);
      const from = await d.point(waves(d, 4));
      const to = await d.point(waves(d, 3));
      await d.drag(from, [[to.x, to.y]], { ms: 800 });
      await d.ready();
    },
    run: async (d) => {
      await d.move([700, 400]);
      await d.press("Meta+s", { after: 2500 });
      await d.say("Or drag an edited cut out of the file list, straight into a folder.");
      await d.move(d.page.getByRole("button", { name: /edited/ }).first());
      await d.pause(3000);
    },
  },
  {
    id: "outro",
    title: "Waveform",
    caption: "Try it with simulated data from the start screen, or drop in your own recordings.",
    setup: (d) => d.card("Waveform", "chenneuroscience.github.io/waveform"),
    run: (d) => d.pause(4000),
  },
];
