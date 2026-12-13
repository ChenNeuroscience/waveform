import { defaultSettings, RENDERING_MODES, type Settings } from "../types";

const limits: Record<Exclude<keyof Settings, "renderMode">, [number, number]> = {
  pcaSamples: [500, 20000],
  autocutSamples: [2000, 50000],
  autocutStart: [10, 150],
  autocutMerge: [0.2, 1.2],
  autocutSplit: [0.05, 0.8],
  binCm: [0.5, 10],
  smooth: [0, 5],
  maxRate: [0, 50],
  rateMapSteps: [2, 32],
  acWindow: [20, 1000],
  acBinMs: [0.5, 50],
  scMinOverlap: [2, 200],
  leds: [1, 2],
  maxSpeed: [0, 10],
  posSmooth: [0, 2],
  dirBin: [2, 30],
  dirSmooth: [0, 10],
  speedBin: [1, 10],
  speedMax: [10, 200],
  lfpLow: [1, 30],
  lfpHigh: [2, 60],
  lfpFreqBin: [0.05, 2],
  lfpPhaseBin: [5, 90],
};
/** Settings added later, so older copies without them are still complete. */
const OPTIONAL = [
  "autocutSamples",
  "autocutStart",
  "autocutMerge",
  "autocutSplit",
  "acBinMs",
  "dirSmooth",
  "lfpLow",
  "lfpHigh",
  "lfpFreqBin",
  "lfpPhaseBin",
];

/** A flat YAML mapping, deliberately readable in notes and editable by hand. */
export function encodeSettings(settings: Settings): string {
  return [
    "waveform-settings: 1",
    ...Object.keys(defaultSettings).map((key) => `${key}: ${settings[key as keyof Settings]}`),
    "",
  ].join("\n");
}

export function decodeSettings(text: string): Settings {
  const fields = new Map<string, string>();
  for (const line of text.trim().split(/\r?\n/)) {
    const content = line.replace(/\s+#.*$/, "").trim();
    if (!content || content.startsWith("#")) {
      continue;
    }
    const match = /^([\w-]+):\s*(\S.*?)\s*$/.exec(content);
    if (!match || fields.has(match[1])) {
      throw new Error("Paste a complete Waveform settings mapping.");
    }
    fields.set(match[1], match[2]);
  }
  if (fields.get("waveform-settings") !== "1") {
    throw new Error("These are not supported Waveform settings.");
  }
  fields.delete("waveform-settings");
  if (Object.keys(defaultSettings).some((key) => !OPTIONAL.includes(key) && !fields.has(key))) {
    throw new Error("Paste a complete Waveform settings mapping.");
  }
  const result = { ...defaultSettings };
  for (const [key, raw] of fields) {
    if (key === "renderMode") {
      const mode = raw.replace(/^(["'])(.*)\1$/, "$2");
      if (!RENDERING_MODES.includes(mode as Settings["renderMode"])) {
        throw new Error("Unknown rendering mode.");
      }
      result.renderMode = mode as Settings["renderMode"];
    } else {
      if (!Object.hasOwn(limits, key)) {
        throw new Error(`Unknown setting: ${key}.`);
      }
      const setting = key as keyof typeof limits;
      const value = Number(raw);
      const [min, max] = limits[setting];
      if (
        !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) ||
        !Number.isFinite(value) ||
        value < min ||
        value > max ||
        (setting === "leds" && !Number.isInteger(value))
      ) {
        throw new Error(`Invalid value for ${key} (expected ${min}–${max}).`);
      }
      result[setting] = value;
    }
  }
  if (!fields.has("dirSmooth")) {
    result.dirSmooth = result.smooth;
  }
  return result;
}
