#!/usr/bin/env node
// Lyric styles: compare Wallsong with the reference recordings, frame by frame.
//
// 1. Extracts reference frames (30 fps) for every clip range into reference/frames/.
// 2. Captures the same moments from Wallsong's debug view (?lyricsDebug=1) with a headless browser.
// 3. Puts them side by side (reference left, Wallsong right) in reference/compare/.
//
// Needs: ffmpeg on PATH (winget install Gyan.FFmpeg), reference/1.mp4, 2.mp4, 3.mp4, Edge or
// Chrome, and the dev server running (npm run dev, http://localhost:1420).
//
//   npm run lyrics:compare                 every range
//   npm run lyrics:compare -- cascade      ranges whose name contains "cascade"
//   npm run lyrics:compare -- --ws-only    only capture Wallsong frames (no ffmpeg / videos needed)
//
// The recordings are phone videos of a screen. Crop each to the screen with reference/crop.json,
// e.g. { "1": "1080:675:0:620" } (ffmpeg crop w:h:x:y), and shift Wallsong's time for a range with
// reference/align.json, e.g. { "tape": 0.033 } (seconds added), until the first word lines up.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Clip ranges from the brief, and where the matching test timeline (src/lyrics/transitions/timelines.ts) starts. */
const RANGES = [
  { name: "cascade-fast", video: 1, from: 0.3, to: 1.9, style: "cascade", timeline: "cascade-fast", at: 0.5 },
  { name: "cascade-slow", video: 1, from: 11.35, to: 13.4, style: "cascade", timeline: "cascade-slow", at: 1.65 },
  { name: "tape", video: 1, from: 1.75, to: 2.95, style: "tape", timeline: "tape", at: 0.5 },
  { name: "slam-column-row", video: 1, from: 5.9, to: 8.4, style: "slam", timeline: "slam", at: 0.5 },
  { name: "slam-turn", video: 2, from: 10.1, to: 12.6, style: "slam", timeline: "slam", at: 5.75 },
  { name: "orbit-deep", video: 3, from: 1.9, to: 4.4, style: "orbit", timeline: "orbit", at: 0.5, look: "deep" },
  { name: "orbit-flat", video: 3, from: 7.3, to: 9.9, style: "orbit", timeline: "orbit", at: 0.5, look: "flat" },
];

const FPS = 30;
const SERVER = "http://localhost:1420/";
const args = process.argv.slice(2);
const wsOnly = args.includes("--ws-only");
const outArg = args.indexOf("--out");
const filter = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--out");

const ROOT = process.cwd();
const REF = join(ROOT, "reference");
const OUT = outArg >= 0 ? args[outArg + 1] : REF;
const FRAMES = join(OUT, "frames");
const COMPARE = join(OUT, "compare");

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const crop = readJson(join(REF, "crop.json"));
const align = readJson(join(REF, "align.json"));

function fail(msg) {
  console.error(`lyrics-compare: ${msg}`);
  process.exit(1);
}

function findBrowser() {
  const candidates = [
    process.env.BROWSER,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  return candidates.find((p) => p && existsSync(p));
}

const ffmpeg = (...a) => execFileSync("ffmpeg", ["-y", "-v", "error", ...a], { stdio: "inherit" });

async function main() {
  const ranges = RANGES.filter((r) => !filter || r.name.includes(filter));
  if (ranges.length === 0) fail(`no range matches "${filter}" (ranges: ${RANGES.map((r) => r.name).join(", ")})`);

  if (!wsOnly) {
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    } catch {
      fail("ffmpeg is not on PATH. Install it with: winget install Gyan.FFmpeg (then open a new terminal).");
    }
    for (const v of new Set(ranges.map((r) => r.video))) {
      if (!existsSync(join(REF, `${v}.mp4`))) fail(`missing reference/${v}.mp4`);
    }
  }
  try {
    await fetch(SERVER);
  } catch {
    fail(`the dev server isn't running at ${SERVER} (start it with: npm run dev)`);
  }
  const browser = findBrowser();
  if (!browser) fail("no Edge or Chrome found (set BROWSER to its path)");
  mkdirSync(FRAMES, { recursive: true });
  mkdirSync(COMPARE, { recursive: true });
  const profile = join(tmpdir(), "wallsong-lyrics-compare");

  for (const r of ranges) {
    const dur = r.to - r.from;
    const n = Math.round(dur * FPS);
    const c = crop[String(r.video)];
    console.log(`${r.name}: video ${r.video} ${r.from}–${r.to} s, ${n} frames`);

    // 7.1 Reference frames.
    if (!wsOnly) {
      const vf = [c ? `crop=${c}` : null, `fps=${FPS}`].filter(Boolean).join(",");
      ffmpeg("-ss", String(r.from), "-t", String(dur), "-i", join(REF, `${r.video}.mp4`), "-vf", vf, join(FRAMES, `${r.name}_%03d.png`));
    }

    // Wallsong frames at the same moments (sized to the cropped screen's aspect).
    let [w, h] = [1920, 1080];
    if (c) {
      const [cw, ch] = c.split(":").map(Number);
      h = Math.round((1920 * ch) / cw);
    }
    for (let k = 0; k < n; k++) {
      const t = (r.at + (align[r.name] ?? 0) + k / FPS).toFixed(6);
      const q = new URLSearchParams({ lyricsDebug: "1", bar: "0", clean: "1", paused: "1", style: r.style, timeline: r.timeline, t });
      if (r.look) q.set("look", r.look);
      const file = join(FRAMES, `${r.name}_ws_${String(k + 1).padStart(3, "0")}.png`);
      execFileSync(browser, [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        `--user-data-dir=${profile}`,
        `--window-size=${w},${h}`,
        "--virtual-time-budget=6000",
        `--screenshot=${file}`,
        `${SERVER}?${q}`,
      ], { stdio: "ignore" });
    }

    // 7.3 Side by side: reference left, Wallsong right, both 720 px tall.
    if (!wsOnly) {
      ffmpeg(
        "-framerate", String(FPS), "-i", join(FRAMES, `${r.name}_%03d.png`),
        "-framerate", String(FPS), "-i", join(FRAMES, `${r.name}_ws_%03d.png`),
        "-filter_complex", "[0:v]scale=-2:720[a];[1:v]scale=-2:720[b];[a][b]hstack=inputs=2",
        join(COMPARE, `${r.name}_%03d.png`),
      );
    }
  }
  console.log(wsOnly ? `Wallsong frames in ${FRAMES}` : `Side-by-side frames in ${COMPARE}`);
}

main().catch((e) => fail(e.message));
