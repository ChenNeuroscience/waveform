// Narration for the tutorial: each caption is spoken with macOS `say`, in the system's
// default voice (System Settings → Accessibility → Spoken Content) unless a voice or rate
// is given, and cached by its words and voice so unchanged lines aren't spoken again.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Spoken names of keycaps in captions; other keys are read as written. */
const KEYS = {
  "⌘": "Command",
  "⇧": "Shift",
  "⌥": "Option",
  "↵": "Enter",
  "←": "left",
  "→": "right",
  "↑": "up",
  "↓": "down",
  "+": "plus",
  Esc: "Escape",
};

/** A caption's words as spoken: keycaps by name ("[[⌘]] [[Z]]" is "Command Z", and
 * "[[1]]–[[9]]" is "1 to 9"), and file extensions such as ".cut" as "dot cut". */
export function spoken(caption) {
  return caption
    .replace(/\]\]–\[\[/g, "]] to [[")
    .replace(/\[\[(.+?)\]\]/g, (_, key) => KEYS[key] ?? key)
    .replace(/(^|[\s(])\.(\w+)/g, "$1dot $2");
}

/** Speaks `words` to an AIFF file (cached), resolving to its path and length in seconds. */
export async function speak(words, { dir, voice, rate }) {
  const options = [...(voice ? ["-v", voice] : []), ...(rate ? ["-r", `${rate}`] : [])];
  const key = createHash("sha1")
    .update(JSON.stringify([options, words]))
    .digest("hex")
    .slice(0, 16);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${key}.aiff`);
  if (!existsSync(file)) {
    // Written aside first, so an interrupted run leaves no partial file in the cache.
    await run("say", [...options, "-o", `${file}.part.aiff`, words]);
    renameSync(`${file}.part.aiff`, file);
  }
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    file,
  ]);
  return { file, seconds: Number(stdout) };
}
