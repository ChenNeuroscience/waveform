#!/usr/bin/env node
// Records the Waveform video tutorial: drives the built app through each scene in
// scenes.mjs with Playwright, captures its frames with Chromium's screencast, adds a
// caption band and encodes everything with ffmpeg into docs/tutorial/.
//
//   npm run tutorial                      every scene, then the full video
//   npm run tutorial -- --only sort,swap  rerecord some scenes, reusing the others
//   npm run tutorial -- --list            list the scenes
//   npm run tutorial -- --skip-build      use the existing dist/
//   npm run tutorial -- --gpu swiftshader software WebGL (default: the real GPU)
//   npm run tutorial -- --headed          watch it run
//   npm run tutorial -- --mute            no narration
//   npm run tutorial -- --encode-only     re-encode the recorded scenes, recording none
//   npm run tutorial -- --voice "Jamie (Premium)" --rate 170
//                                         narrate in another voice or speed than the
//                                         system's default (see narration.mjs)
//
// Needs ffmpeg and ffprobe on the PATH, and Rust (to write the simulated recordings).
// Intermediate files (data, frames, per-scene clips) live in artifacts/tutorial/, which
// git ignores; only the video, its chapter list and thumbnail go to docs/tutorial/.
import { chromium } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { speak, spoken } from "./narration.mjs";
import { scenes, DATA, THUMBNAIL } from "./scenes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const WORK = join(ROOT, "artifacts/tutorial");
const OUT_DIR = join(ROOT, "docs/tutorial");
const VIDEO = join(OUT_DIR, "waveform-tutorial.mp4");
const THUMB = join(OUT_DIR, "thumbnail.jpg");
const PORT = 4181;
const FPS = 30;
// The app is laid out at 1600×800 CSS px and captured at 1.2× scale, filling the top
// 1920×960 of a 1080p frame; the caption band fills the 120 px below.
const VIEW = { width: 1600, height: 800 };
const SCALE = 1.2;
/** The left column's width (CSS px), wider than the app's default for larger feature
 * plots: the tile wall needs less room than the default leaves it. */
const LEFT = 520;
const FRAME = { width: 1920, height: 960 };
/** Silence (s) after a narrated line before the next caption may start. */
const GAP = 0.5;
const BAND = { width: 1920, height: 120 };

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (flag("list")) {
  for (const s of scenes) console.log(`${s.id.padEnd(14)} ${s.title}`);
  process.exit(0);
}
const only = option("only")?.split(",");
for (const id of only ?? []) {
  if (!scenes.some((s) => s.id === id)) throw new Error(`No scene "${id}"; see --list.`);
}
const chosen = scenes.filter((s) => !only || only.includes(s.id));
const voice = flag("mute")
  ? null
  : { dir: join(WORK, "voice"), voice: option("voice"), rate: option("rate") };

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The simulated recordings, written once with a fixed seed so every run matches. */
function ensureData() {
  const stamp = join(WORK, "data", `.${DATA.stamp}`);
  if (existsSync(stamp)) return;
  rmSync(join(WORK, "data"), { recursive: true, force: true });
  run("cargo", [
    "run",
    "-q",
    "--release",
    "--manifest-path",
    "core/Cargo.toml",
    "--features",
    "cli",
    "--bin",
    "synthetic",
    "--",
    join(WORK, "data"),
    ...DATA.args,
  ]);
  writeFileSync(stamp, "");
}

/** Serves dist/ with Vite's preview server until the process exits. */
async function serve() {
  const server = spawn(
    "npx",
    ["vite", "preview", "--host", "127.0.0.1", "--port", `${PORT}`, "--strictPort"],
    {
      cwd: ROOT,
      stdio: "ignore",
    },
  );
  process.on("exit", () => server.kill());
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return server;
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error("The preview server did not start.");
}

/** Drives one scene: smooth pointer movement, clicks, drags and keys, with captions.
 * Times are recorded on the same clock as the screencast frames. */
class Demo {
  constructor(page, scene, number) {
    this.page = page;
    this.scene = scene;
    this.number = number;
    this.x = VIEW.width / 2;
    this.y = VIEW.height / 2;
    this.captions = [];
    this.data = join(WORK, "data");
    this.thumbnail = THUMB;
  }
  /** A locator for `selector`, or `selector` itself if it is one. */
  at(target) {
    return typeof target === "string" ? this.page.locator(target).first() : target;
  }
  /** The point to aim for: {x, y}, or a locator's centre (or `position` within it). */
  async point(target, position) {
    if (Array.isArray(target)) return { x: target[0], y: target[1] };
    if ("x" in target && "y" in target && typeof target.x === "number") return target;
    const box = await this.at(target).boundingBox();
    if (!box) throw new Error(`Not visible: ${target}`);
    return position
      ? { x: box.x + position.x, y: box.y + position.y }
      : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  /** Shows `text` in the caption band, and speaks it (or `words` in its place, where the
   * caption reads badly aloud), once the previous line has been spoken. */
  async say(text, words) {
    await this.quiet();
    const caption = { t: Date.now() / 1000, text };
    if (voice && text) {
      caption.audio = speak(words ?? spoken(text), voice);
      this.speaking = caption;
    }
    this.captions.push(caption);
  }
  /** Waits until the last line has been spoken. */
  async quiet() {
    const last = this.speaking;
    if (last) {
      const { seconds } = await last.audio;
      await sleep(Math.max(0, (last.t + seconds + GAP) * 1000 - Date.now()));
    }
  }
  pause(ms = 1000) {
    return sleep(ms);
  }
  /** Moves the pointer to `target` along an eased path, in real time. */
  async move(target, { position, ms } = {}) {
    const to = await this.point(target, position);
    const distance = Math.hypot(to.x - this.x, to.y - this.y);
    const duration = ms ?? Math.min(900, 250 + distance * 0.8);
    const steps = Math.max(1, Math.round(duration / 16));
    const from = { x: this.x, y: this.y };
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      await this.page.mouse.move(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
      await sleep(duration / steps);
    }
    this.x = to.x;
    this.y = to.y;
  }
  async click(target, { button = "left", position, modifiers = [], hold = 90 } = {}) {
    await this.move(target, { position });
    for (const m of modifiers) await this.page.keyboard.down(m);
    await this.page.mouse.down({ button });
    await sleep(hold);
    await this.page.mouse.up({ button });
    for (const m of modifiers) await this.page.keyboard.up(m);
    await sleep(250);
  }
  /** Presses at `from`, moves through each point of `path` and releases at the last. */
  async drag(from, path, { button = "left", ms, modifiers = [] } = {}) {
    await this.move(from);
    for (const m of modifiers) await this.page.keyboard.down(m);
    await this.page.mouse.down({ button });
    await sleep(120);
    for (const p of Array.isArray(path) && Array.isArray(path[0]) ? path : [path]) {
      await this.move(p, { ms });
    }
    await sleep(120);
    await this.page.mouse.up({ button });
    for (const m of modifiers) await this.page.keyboard.up(m);
    await sleep(250);
  }
  /** Presses a key (Playwright's names, e.g. "Meta+c"), leaving time to see it. */
  async press(key, { after = 600 } = {}) {
    await this.page.keyboard.press(key);
    await sleep(after);
  }
  async type(text) {
    await this.page.keyboard.type(text, { delay: 120 });
  }
  /** Waits until the app is idle (no edit or load in progress). */
  async ready(timeout = 120000) {
    await this.page.locator('.app[data-ready="true"]').waitFor({ timeout });
  }
  /** Shows a full-frame title card in place of the app. */
  async card(title, subtitle) {
    await this.page.setContent(cardHtml(title, subtitle));
  }
  /** Opens the app and loads the simulated recordings through the file picker. */
  async load() {
    await this.page.goto(`http://127.0.0.1:${PORT}/`);
    const files = readdirSync(this.data)
      .filter((f) => !f.startsWith("."))
      .map((f) => join(this.data, f));
    await this.page.getByLabel("Import recording files", { exact: true }).setInputFiles(files);
    await this.ready();
    // Widen the left column, for larger feature plots, as the tile wall needs less room.
    const split = await this.page.locator(".desktop-splitter").boundingBox();
    await this.page.mouse.move(split.x + 2, split.y + split.height / 2);
    await this.page.mouse.down();
    await this.page.mouse.move(LEFT, split.y + split.height / 2, { steps: 5 });
    await this.page.mouse.up();
    await sleep(500);
    // Then shorten the position pane until both rows of feature plots fit.
    const grid = await this.page.locator(".projection-labels").boundingBox();
    const over = grid.y + grid.height - VIEW.height + 6;
    if (over > 0) {
      const divider = this.page.getByTitle("Resize position and feature panes");
      const box = await divider.boundingBox();
      await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await this.page.mouse.down();
      await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - over, {
        steps: 5,
      });
      await this.page.mouse.up();
    }
    await sleep(1500);
  }
}

/** A full-frame title card (the opening and closing scenes). */
function cardHtml(title, subtitle) {
  return `<!doctype html><html><body style="margin:0;height:100vh;display:flex;flex-direction:column;
    align-items:center;justify-content:center;background:#fff;font-family:-apple-system,'Segoe UI',sans-serif">
    <img src="data:image/svg+xml;base64,${readFileSync(join(ROOT, "img/icon.svg")).toString("base64")}"
      width="140" height="140">
    <h1 style="font-size:64px;font-weight:600;color:#1f2933;margin:28px 0 8px">${title}</h1>
    <p style="font-size:26px;color:#52606d;margin:0">${subtitle}</p></body></html>`;
}

/** Records frames from the page's screencast until `stop` is called. */
async function screencast(page, dir) {
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const file = `${String(frames.length).padStart(6, "0")}.jpg`;
    writeFileSync(join(dir, file), Buffer.from(data, "base64"));
    frames.push({ file, t: metadata.timestamp ?? Date.now() / 1000 });
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 92,
    maxWidth: FRAME.width,
    maxHeight: FRAME.height,
  });
  return async () => {
    await cdp.send("Page.stopScreencast");
    return frames;
  };
}

/** The caption band: chapter number and title, then the current caption. */
function bandHtml(number, title, text) {
  const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // `key` spans render keyboard keys in captions: write them as [[Key]].
  const rich = escape(text ?? "").replace(/\[\[(.+?)\]\]/g, "<kbd>$1</kbd>");
  return `<!doctype html><html><body style="margin:0">
    <div style="box-sizing:border-box;width:${BAND.width}px;height:${BAND.height}px;display:flex;align-items:center;
      gap:36px;padding:0 48px;background:#1f2933;color:#f5f7fa;font-family:-apple-system,'Segoe UI',sans-serif">
      <div style="flex:none;width:400px;font-size:26px;font-weight:600;color:#9fd3c7">
        <span style="color:#61707d;margin-right:14px">${number}</span>${escape(title)}</div>
      <div style="font-size:27px;line-height:1.35">${rich}</div>
    </div>
    <style>kbd{font:600 22px/1 inherit;background:#e9edf1;color:#1f2933;border-radius:6px;padding:3px 9px;
      border-bottom:3px solid #9aa5b1;margin:0 2px}</style></body></html>`;
}

/** Lays `items` (files with times) out as a constant-rate image sequence in `dir`, each
 * output frame a hard link to the latest item at its time. */
function resample(items, start, end, dir, ext) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const count = Math.max(1, Math.round((end - start) * FPS));
  let j = 0;
  for (let k = 0; k < count; k++) {
    const t = start + k / FPS;
    while (j + 1 < items.length && items[j + 1].t <= t) j++;
    linkSync(items[j].path, join(dir, `${String(k).padStart(6, "0")}.${ext}`));
  }
}

async function recordScene(browser, scene, number) {
  const dir = join(WORK, "scenes", scene.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "captions"), { recursive: true });
  const context = await browser.newContext({ viewport: VIEW, deviceScaleFactor: SCALE });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  await page.addInitScript({ path: join(ROOT, "scripts/tutorial/overlay.js") });
  page.on("pageerror", (e) => console.warn(`  page error: ${e.message}`));
  const demo = new Demo(page, scene, number);
  console.log(`● ${number} ${scene.id}: ${scene.title}`);
  let start, end, frames;
  try {
    await scene.setup?.(demo);
    await page.mouse.move(demo.x, demo.y);
    await page.evaluate(([x, y]) => window.__tutorialCursor?.(x, y), [demo.x, demo.y]);
    await sleep(300);
    const stop = await screencast(page, join(dir, "frames"));
    start = Date.now() / 1000;
    await demo.say(scene.caption ?? "", scene.words);
    await scene.run(demo);
    await demo.quiet();
    await sleep(scene.tail ?? 800);
    end = Date.now() / 1000;
    frames = (await stop()).filter((f) => f.t <= end);
  } catch (error) {
    // Keep a picture of where it went wrong.
    await page.screenshot({ path: join(dir, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
  if (!frames.length) throw new Error(`No frames recorded for ${scene.id}.`);
  // The first frame stands in from the start; captions run on the same clock.
  frames[0].t = Math.min(frames[0].t, start);
  const captions = [];
  for (const { audio, ...c } of demo.captions) {
    captions.push(audio ? { ...c, audio: await audio } : c);
  }
  writeFileSync(join(dir, "timeline.json"), JSON.stringify({ start, end, frames, captions }));
}

/** Renders the scene's caption band images, then encodes frames and band to scene.mp4. */
async function encodeScene(browser, scene, number) {
  const dir = join(WORK, "scenes", scene.id);
  const { end, frames, captions } = JSON.parse(readFileSync(join(dir, "timeline.json"), "utf8"));
  const page = await browser.newPage({ viewport: BAND });
  const bands = [];
  for (const [i, c] of captions.entries()) {
    const file = `captions/${i}.png`;
    await page.setContent(bandHtml(number, scene.title, c.text));
    await page.screenshot({ path: join(dir, file) });
    bands.push({ file, t: i === 0 ? frames[0].t : c.t });
  }
  await page.close();
  const start = frames[0].t;
  resample(
    frames.map((f) => ({ ...f, path: join(dir, "frames", f.file) })),
    start,
    end,
    join(dir, "video"),
    "jpg",
  );
  resample(
    bands.map((b) => ({ ...b, path: join(dir, b.file) })),
    start,
    end,
    join(dir, "band"),
    "png",
  );
  // The narration: each line from its caption's time, over silence as long as the video
  // (every clip has a sound track, so the clips join without re-encoding).
  const lines = captions.filter((c) => c.audio);
  const audio = [
    ["-f", "lavfi", "-t", `${end - start}`, "-i", "anullsrc=r=48000:cl=mono"],
    ...lines.map((c) => ["-i", c.audio.file]),
  ].flat();
  const delays = lines.map(
    // `say` writes lines peaking at full scale: turned down, they leave some headroom.
    (c, i) => `[${i + 3}:a]volume=0.8,adelay=${Math.round((c.t - start) * 1000)}:all=1[l${i}];`,
  );
  const mix =
    `${delays.join("")}[2:a]${lines.map((_, i) => `[l${i}]`).join("")}` +
    `amix=inputs=${lines.length + 1}:duration=first:normalize=0,aresample=48000[s]`;
  run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-framerate",
      `${FPS}`,
      "-i",
      "video/%06d.jpg",
      "-framerate",
      `${FPS}`,
      "-i",
      "band/%06d.png",
      ...audio,
      "-filter_complex",
      `[0:v]scale=${FRAME.width}:${FRAME.height}:flags=lanczos,setsar=1[a];` +
        `[1:v]scale=${BAND.width}:${BAND.height},setsar=1[b];` +
        `[a][b]vstack=inputs=2:shortest=1,format=yuv420p[v];` +
        mix,
      "-map",
      "[v]",
      "-map",
      "[s]",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-r",
      `${FPS}`,
      "-c:v",
      "libx264",
      "-preset",
      "slow",
      "-crf",
      "22",
      "-tune",
      "animation",
      "scene.part.mp4",
    ],
    { cwd: dir },
  );
  // Only a finished clip replaces the last: an interrupted encode leaves no partial one.
  renameSync(join(dir, "scene.part.mp4"), join(dir, "scene.mp4"));
}

const seconds = (file) =>
  Number(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      file,
    ]).toString(),
  );

/** Joins every scene's clip, with chapters, into the video. */
function assemble() {
  const clips = scenes.map((s) => ({ scene: s, file: join(WORK, "scenes", s.id, "scene.mp4") }));
  const missing = clips.filter((c) => !existsSync(c.file)).map((c) => c.scene.id);
  if (missing.length) {
    console.warn(
      `Not assembling: no clip yet for ${missing.join(", ")} (record them with --only).`,
    );
    return;
  }
  mkdirSync(OUT_DIR, { recursive: true });
  const list = join(WORK, "clips.txt");
  writeFileSync(
    list,
    "ffconcat version 1.0\n" + clips.map((c) => `file '${c.file}'`).join("\n") + "\n",
  );
  let t = 0;
  const chapters = [];
  const meta = [";FFMETADATA1", "title=Waveform tutorial"];
  for (const c of clips) {
    const d = seconds(c.file);
    chapters.push({ t, title: c.scene.title });
    meta.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${Math.round(t * 1000)}`,
      `END=${Math.round((t + d) * 1000)}`,
      `title=${c.scene.title}`,
    );
    t += d;
  }
  writeFileSync(join(WORK, "chapters.ffmeta"), meta.join("\n") + "\n");
  const cover = clips.find((c) => c.scene.id === THUMBNAIL.scene).file;
  run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-ss",
    `${seconds(cover) * THUMBNAIL.at}`,
    "-i",
    cover,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    THUMB,
  ]);
  run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    list,
    "-i",
    join(WORK, "chapters.ffmeta"),
    "-i",
    THUMB,
    "-map",
    "0",
    "-map",
    "2",
    "-map_metadata",
    "1",
    "-map_chapters",
    "1",
    "-c",
    "copy",
    "-disposition:v:1",
    "attached_pic",
    "-movflags",
    "+faststart",
    `${VIDEO}.part.mp4`,
  ]);
  renameSync(`${VIDEO}.part.mp4`, VIDEO);
  const stamp = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  writeFileSync(
    join(OUT_DIR, "chapters.txt"),
    chapters.map((c) => `${stamp(c.t)} ${c.title}`).join("\n") + "\n",
  );
  const mb = (readFileSync(VIDEO).length / 1048576).toFixed(1);
  console.log(`\n${relative(ROOT, VIDEO)}: ${stamp(t)}, ${mb} MB`);
}

ensureData();
if (!flag("encode-only")) {
  if (!flag("skip-build")) run("npm", ["run", "build"]);
  await serve();
}
const gpu = option("gpu") ?? (process.platform === "darwin" ? "metal" : "swiftshader");
const browser = await chromium.launch({
  headless: !flag("headed"),
  args: [
    "--enable-webgl",
    "--use-gl=angle",
    `--use-angle=${gpu}`,
    ...(gpu === "swiftshader" ? ["--enable-unsafe-swiftshader"] : ["--enable-gpu"]),
  ],
});
// A failing scene is reported and skipped; the rest still record.
const failed = [];
try {
  for (const scene of chosen) {
    const number = scenes.indexOf(scene) + 1;
    try {
      if (!flag("encode-only")) await recordScene(browser, scene, number);
      await encodeScene(browser, scene, number);
    } catch (error) {
      console.error(`✗ ${scene.id}: ${error.message.split("\n")[0]}`);
      failed.push(scene.id);
    }
  }
} finally {
  await browser.close();
}
if (failed.length) {
  console.error(
    `\nFailed: ${failed.join(", ")}. Fix them and rerun with --only ${failed.join(",")}.`,
  );
  process.exit(1);
}
assemble();
process.exit(0);
