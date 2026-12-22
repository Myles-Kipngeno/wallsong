import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import "@fontsource/anton/400.css";
import "./LyricPoster.css";
import { buildTimedLines, type LyricLineIn } from "../lib/wordTiming";
import { BeatTracker, WordStepper } from "../lib/beat";
import { READ_S } from "../lib/wordGroups";
import { emojiFor } from "../lib/emojiWords";
import type { WordInsets } from "../lib/shelfLayout";
import { usePosterImage } from "../lib/posterImage";

// The "Poster" lyric style: a kinetic lyric video.
//
// Each lyric line is a scene: a picture (the artist cut out of their photo, when
// there is one) and the line set in huge condensed capitals, the first
// words smaller and the last word (the punchline) giant. Words appear as
// they're sung, soft at first and snapping to full brightness. The page is a deep
// shade of the song's album colour (--c1, set by the wallpaper), so the light
// words, the clock and the white controls all read on it. The camera never
// stops: inside a scene it keeps pushing in, pulling back, rolling or panning,
// and the words and picture move together as one world.
//
// Scenes change with the cuts of a lyric video: the scene rushes into the
// camera and the screen flashes; it whips up or sideways with a blur and
// the next one swings in from the other side; it shrinks away while the next
// starts close and pulls back; or after a flash the picture flies in from a
// corner. Scene layouts: the artist beside the words, standing in the middle
// of a giant word, a close-up of the face with the words printed across it,
// small at the top over the words, a crowd of copies at different depths
// in front of the words, the words lying on the floor in perspective, or the
// words alone. Without an artist photo: the words alone, or on the floor.
//
// The words keep to the space the controls leave free ("insets"): below the
// clock, above the player bar, right of the song list.
//
// Beats: word changes land on the beat (shared WordStepper) and every kick
// gives the page a small punch. Words like money, love or fire send a shower of
// that emoji across the page.

export interface LyricPosterProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Bass level 0..1, read every frame. Used to find beats if getBeatCount is missing. */
  getPulse?: () => number;
  /** Optional counter from the native beat detector: increments on every beat. */
  getBeatCount?: () => number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
  /** The artist as the player reports it, to find their photo. */
  artist?: string;
  /** Emoji showers for matching words; follows the app's emoji toggle. */
  emojis?: boolean;
  /** For previews: a photo to cut the person out of instead of looking the artist up. */
  photo?: string;
  /** Space (px) the clock, the player bar and the song list take: words stay out of it. */
  insets?: WordInsets;
}

const NO_INSETS: WordInsets = { top: 0, bottom: 0, left: 0 };

type Look = "beside" | "between" | "close" | "top" | "crowd" | "floor" | "plain";
type Enter = "cut" | "below" | "right" | "pull" | "fly" | "fadein";
type Exit = "through" | "up" | "left" | "shrink" | "fade";
type Drift = "push" | "pull" | "roll" | "pan" | "float";

/** The cuts between scenes: how the old one leaves, how the new one arrives, and a flash or not. */
const CUTS: Array<{ exit: Exit; enter: Enter; flash: boolean }> = [
  { exit: "through", enter: "cut", flash: true },
  { exit: "up", enter: "below", flash: false },
  { exit: "shrink", enter: "pull", flash: false },
  { exit: "through", enter: "fly", flash: true },
  { exit: "left", enter: "right", flash: false },
];
const DRIFTS: Drift[] = ["push", "pull", "roll", "pan", "float"];
const PERSON_LOOKS: Look[] = ["beside", "between", "close", "top", "crowd", "floor", "plain", "beside", "between"];
const PLAIN_LOOKS: Look[] = ["plain", "floor", "plain"];

/** Longest line kept as one scene; longer lines are split in two. */
const MAX_SCENE_WORDS = 9;
/** A line of one or two words joins the next if it follows within this long (s). */
const MERGE_GAP = 1.5;
/** In a gap this long (s) between lines, and before the first and after the last, the page rests on the picture. */
const IDLE_GAP = 2.2;
/** Cut timings (ms). */
const EXIT_MS = 260;
const ENTER_MS = 430;
const FADE_MS = 650;
/** In a flash cut, the flash comes this long (ms) into the old scene rushing at the camera. */
const FLASH_AT_MS = 130;
/** Emoji showers: how many, and at most one every this long (ms). */
const SHOWER_COUNT = 9;
const SHOWER_EVERY_MS = 6500;
const SHOWER_MS = 2400;
/** Only things that look good falling from the sky get a shower (money, love, fire, rain...). */
const SHOWER_EMOJI = new Set(["❤️", "💋", "💰", "💸", "💎", "🔥", "❄️", "⭐", "🌧️", "💧", "🌹"]);
/** The resting page (no words): a scene index of its own. */
const REST = -2;
/** A scene mounts hidden; the next animation frame gives it its place and look. */
const HIDDEN: CSSProperties = { opacity: 0 };

interface PWord {
  text: string;
  start: number;
  end: number;
  scene: number;
}

interface Scene {
  first: number;
  last: number;
  start: number;
  /** Word indices per printed row; the last row is the punchline. */
  rows: number[][];
  look: Look;
  cut: number;
  drift: Drift;
  /** -1..1, for small per-scene variations. */
  jitter: number;
}

/** Small deterministic hash so a song always gets the same scenes. */
function rand(i: number): number {
  let h = Math.imul(i + 1, 2654435761) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function letters(s: string): number {
  return s.replace(/[^\p{L}\p{N}]/gu, "").length;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

function easeOutBack(p: number): number {
  const c = 1.3;
  return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2);
}

function easeInOut(p: number): number {
  return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
}

function smoothstep(a: number, b: number, v: number): number {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Rows for a scene: the first words in rows of up to three, then the punchline on its own. */
function rowsFor(ids: number[], words: PWord[]): number[][] {
  const n = ids.length;
  if (n === 1) return [ids];
  // Two short last words ("ON ME", "OWE ME") make the punchline together.
  const lastTwo = n >= 3 && letters(words[ids[n - 1]].text) <= 3 && letters(words[ids[n - 2]].text) <= 5;
  const punch = lastTwo ? ids.slice(n - 2) : ids.slice(n - 1);
  const pre = ids.slice(0, n - punch.length);
  const limit = pre.length > 6 ? 16 : 11;
  const rows: number[][] = [];
  let row: number[] = [];
  let chars = 0;
  for (const id of pre) {
    const len = words[id].text.length;
    if (row.length && (row.length >= 3 || chars + 1 + len > limit)) {
      rows.push(row);
      row = [];
      chars = 0;
    }
    row.push(id);
    chars += (row.length > 1 ? 1 : 0) + len;
  }
  if (row.length) {
    if (rows.length && row.length === 1 && letters(words[row[0]].text) <= 3 && rows[rows.length - 1].length <= 3) rows[rows.length - 1].push(row[0]);
    else rows.push(row);
  }
  rows.push(punch);
  return rows;
}

/** Splits the song into scenes (one lyric line each), with their rows, layout, cut and camera move. */
function buildScenes(lines: LyricLineIn[], songEnd: number | undefined, hasPerson: boolean): { words: PWord[]; scenes: Scene[] } {
  const words: PWord[] = [];
  const groups: number[][] = [];
  let group: number[] = [];
  let groupEnd = -1e9;
  for (const line of buildTimedLines(lines, songEnd)) {
    if (!line.words.length) continue;
    const ids: number[] = [];
    for (const w of line.words) {
      ids.push(words.length);
      words.push({ text: w.text.toUpperCase(), start: w.start, end: w.end, scene: 0 });
    }
    if (group.length && group.length <= 2 && line.time - groupEnd < MERGE_GAP && group.length + ids.length <= MAX_SCENE_WORDS) {
      group.push(...ids);
    } else {
      if (group.length) groups.push(group);
      group = ids;
    }
    groupEnd = line.end;
  }
  if (group.length) groups.push(group);

  // Long lines: split after a comma near the middle, or at the middle.
  const split: number[][] = [];
  for (const g of groups) {
    if (g.length <= MAX_SCENE_WORDS) {
      split.push(g);
      continue;
    }
    const mid = Math.floor(g.length / 2);
    let at = mid;
    for (let d = 0; d <= 2; d++) {
      if (/[,;:]$/.test(words[g[mid - 1 + d]]?.text ?? "")) {
        at = mid + d;
        break;
      }
      if (/[,;:]$/.test(words[g[mid - 1 - d]]?.text ?? "")) {
        at = mid - d;
        break;
      }
    }
    split.push(g.slice(0, at), g.slice(at));
  }

  const looks = hasPerson ? PERSON_LOOKS : PLAIN_LOOKS;
  const scenes: Scene[] = [];
  const recent: Look[] = [];
  let lastCut = -1;
  let lastDrift: Drift | null = null;
  split.forEach((ids, s) => {
    const r = (k: number) => rand(s * 131 + k);
    let look = looks[Math.floor(r(1) * looks.length)];
    for (let tries = 0; tries < looks.length && (recent.includes(look) || (ids.length === 1 && (look === "close" || look === "top"))); tries++) {
      look = looks[(looks.indexOf(look) + 1) % looks.length];
    }
    const rows = rowsFor(ids, words);
    if (look === "floor" && rows.length > 3) look = hasPerson ? "between" : "plain";
    recent.push(look);
    if (recent.length > 2) recent.shift();
    let cut = Math.floor(r(2) * CUTS.length);
    if (cut === lastCut) cut = (cut + 1 + Math.floor(r(3) * (CUTS.length - 1))) % CUTS.length;
    lastCut = cut;
    let drift = DRIFTS[Math.floor(r(4) * DRIFTS.length)];
    if (drift === lastDrift) drift = DRIFTS[(DRIFTS.indexOf(drift) + 2) % DRIFTS.length];
    lastDrift = drift;
    for (const id of ids) words[id].scene = s;
    scenes.push({ first: ids[0], last: ids[ids.length - 1], start: words[ids[0]].start, rows, look, cut, drift, jitter: r(5) * 2 - 1 });
  });
  return { words, scenes };
}

function useScreenSize() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return size;
}

/** Anton width of `text` at 100 px. */
const measureCtx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
function width100(text: string): number {
  if (!measureCtx) return text.length * 45;
  measureCtx.font = "400 100px Anton, Impact, sans-serif";
  return Math.max(1, measureCtx.measureText(text).width);
}

/** Per look: [first rows width, punchline width, first rows max height, punchline max height, whole block max height] as shares of the space the words have. */
const BOX: Record<Look, [number, number, number, number, number]> = {
  beside: [0.5, 0.58, 0.17, 0.42, 0.94],
  between: [0.66, 0.92, 0.17, 0.54, 0.94],
  close: [0.42, 0.46, 0.14, 0.32, 0.8],
  top: [0.7, 0.86, 0.13, 0.3, 0.52],
  crowd: [0.7, 0.9, 0.14, 0.36, 0.62],
  floor: [0.8, 0.94, 0.2, 0.5, 0.75],
  plain: [0.7, 0.9, 0.18, 0.56, 0.94],
};
/** The punchline of a "between" scene is spread out so the artist can stand in it. */
const SPREAD_EM = 0.42;

/** Font size of each row (px): the first rows share one width, the punchline is wider and bigger. */
function rowSizes(scene: Scene, words: PWord[], W: number, H: number): number[] {
  const [preW, punchW, preMax, punchMax, blockMax] = BOX[scene.look];
  const last = scene.rows.length - 1;
  const sizes = scene.rows.map((row, r) => {
    const text = row.map((i) => words[i].text).join(" ");
    const isPunch = r === last;
    const spread = isPunch && scene.look === "between" ? SPREAD_EM * 100 * Math.max(0, text.length - 1) : 0;
    const width = (isPunch ? punchW : preW) * W;
    const fit = (width * 100) / (width100(text) * 1.02 + spread);
    return Math.min(fit, H * (isPunch ? punchMax : preMax));
  });
  const total = sizes.reduce((a, s) => a + s * 0.9, 0);
  const fit = Math.min(1, (H * blockMax) / total);
  return sizes.map((s) => Math.round(s * fit));
}

/** Where the block of words sits (% of the space the words have) and whether it's in front of the picture. */
function blockPlace(look: Look, jitter: number): { x: number; y: number; front: boolean } {
  const side = jitter < 0 ? -1 : 1;
  switch (look) {
    case "beside":
      return { x: 50 - side * 16, y: 44, front: false };
    case "between":
      return { x: 50, y: 50, front: false };
    case "close":
      return { x: 27, y: 56, front: true };
    case "top":
      return { x: 50, y: 70, front: true };
    case "crowd":
      return { x: 50, y: 36, front: false };
    case "floor":
      return { x: 50, y: 74, front: true };
    default:
      return { x: 50, y: 48, front: true };
  }
}

/** Height of the cut-out at scale 1, as a share of the screen. */
const PERSON_SHARE = 0.86;

/**
 * The artist's transform for a look ("rest" is the page with no words). The cut-out stands on
 * the bottom edge, scaled from the feet, and never taller than the space under the clock.
 */
function placeImage(look: Look | "rest", stageW: number, H: number, top: number, wordsH: number, jitter: number): string | null {
  const side = jitter < 0 ? -1 : 1;
  const tallest = (H - top) / (H * PERSON_SHARE);
  const stand = (s: number) => Math.min(s, tallest).toFixed(3);
  switch (look) {
    case "rest":
      return `translateX(-50%) scale(${stand(0.92)})`;
    case "beside":
      return `translateX(-50%) translateX(${(side * (0.2 + 0.06 * Math.abs(jitter)) * stageW).toFixed(0)}px) scale(${stand(0.95)})`;
    case "between":
      return `translateX(-50%) scale(${stand(0.72)})`;
    case "close": {
      // Zoom on the face (about a fifth down the cut-out), a bit right of centre.
      const s = 2.3;
      const ty = 40 - 100 + 100 * PERSON_SHARE * (1 - 0.2) * s;
      return `translateX(-50%) translateX(${(0.14 * stageW).toFixed(0)}px) translateY(${ty.toFixed(1)}vh) scale(${s})`;
    }
    case "top": {
      // Small, in the upper part of the free space; the words start over their feet.
      const tall = 0.5 * wordsH;
      return `translateX(-50%) translateY(${(top + tall - H).toFixed(0)}px) scale(${(tall / (H * PERSON_SHARE)).toFixed(3)})`;
    }
    case "crowd":
      return "translateX(-50%) translateY(-6vh) scale(0.6)";
    case "floor": {
      const tall = 0.6 * wordsH;
      return `translateX(-50%) translateY(${(top + tall - H).toFixed(0)}px) scale(${(tall / (H * PERSON_SHARE)).toFixed(3)})`;
    }
    default:
      return null;
  }
}

/** A crowd of copies of the artist at different depths: [dx % of the stage, lift vh, scale], far ones first. */
const CROWD_PERSON: Array<[number, number, number]> = [
  [30, -22, 0.28],
  [-30, -20, 0.3],
  [-14, -14, 0.4],
  [16, -12, 0.42],
];
const CROWD_PERSON_NEAR: Array<[number, number, number]> = [
  [-40, -1, 0.78],
  [40, 0, 0.84],
];
interface Pose {
  x: number;
  y: number;
  s: number;
  r: number;
  sk: number;
  blur: number;
  op: number;
}

const still = (): Pose => ({ x: 0, y: 0, s: 1, r: 0, sk: 0, blur: 0, op: 1 });

/** The slow camera move inside a scene; p runs 0..1 over the scene. */
function driftPose(d: Drift, p: number, W: number, H: number, jitter: number): Pose {
  const e = easeInOut(clamp01(p));
  const pose = still();
  switch (d) {
    case "push":
      pose.s = 1 + 0.08 * e;
      break;
    case "pull":
      pose.s = 1.12 - 0.12 * e;
      break;
    case "roll":
      pose.r = (jitter < 0 ? 1 : -1) * (2.5 - 5 * e);
      pose.s = 1.05 + 0.02 * e;
      break;
    case "pan":
      pose.x = (jitter < 0 ? 1 : -1) * (0.025 - 0.05 * e) * W;
      pose.s = 1.06;
      break;
    case "float":
      pose.y = (0.02 - 0.04 * e) * H;
      pose.s = 1.04 + 0.04 * e;
      break;
  }
  return pose;
}

/** How a scene arrives; q runs 0..1. */
function enterPose(type: Enter, q: number, W: number, H: number): Pose {
  const pose = still();
  const e = easeOutCubic(clamp01(q));
  const o = 1 - e;
  switch (type) {
    case "cut":
      pose.s = 1.06 - 0.06 * e;
      pose.op = clamp01(q * 10);
      break;
    case "below":
      pose.y = o * 0.72 * H;
      pose.r = o * 9;
      pose.blur = o * 16;
      break;
    case "right":
      pose.x = o * 0.85 * W;
      pose.r = -o * 7;
      pose.sk = o * 14;
      pose.blur = o * 16;
      break;
    case "pull":
      pose.s = 1 + 1.6 * o;
      pose.blur = o * 18;
      pose.op = clamp01(q * 3);
      break;
    case "fly": {
      const b = easeOutBack(clamp01(q));
      pose.x = (1 - b) * 0.45 * W;
      pose.y = (1 - b) * 0.55 * H;
      pose.s = 0.2 + 0.8 * b;
      pose.r = (1 - b) * 26;
      pose.blur = o * 12;
      pose.op = clamp01(q * 4);
      break;
    }
    case "fadein":
      pose.s = 1.08 - 0.08 * e;
      pose.op = e;
      break;
  }
  return pose;
}

/** How a scene leaves; q runs 0..1. */
function exitPose(type: Exit, q: number, W: number, H: number): Pose {
  const pose = still();
  const c = clamp01(q);
  const e = c * c * c;
  switch (type) {
    case "through":
      pose.s = 1 + 2.6 * c * c;
      pose.blur = 22 * c;
      pose.op = 1 - smoothstep(0.7, 1, c);
      break;
    case "up":
      pose.y = -0.78 * H * e;
      pose.r = -15 * e;
      pose.s = 1 + 0.14 * e;
      pose.blur = 18 * e;
      break;
    case "left":
      pose.x = -0.88 * W * e;
      pose.r = 9 * e;
      pose.sk = -16 * e;
      pose.blur = 18 * e;
      break;
    case "shrink":
      pose.s = 1 - 0.88 * (c * c);
      pose.blur = 8 * c;
      pose.op = 1 - smoothstep(0.75, 1, c);
      break;
    case "fade":
      pose.s = 1 + 0.05 * c;
      pose.op = 1 - c;
      break;
  }
  return pose;
}

function combine(a: Pose, b: Pose): Pose {
  return { x: a.x + b.x, y: a.y + b.y, s: a.s * b.s, r: a.r + b.r, sk: a.sk + b.sk, blur: a.blur + b.blur, op: a.op * b.op };
}

function applyPose(el: HTMLElement, p: Pose) {
  el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0) rotate(${p.r.toFixed(2)}deg) skewX(${p.sk.toFixed(2)}deg) scale(${p.s.toFixed(4)})`;
  el.style.filter = p.blur > 0.4 ? `blur(${p.blur.toFixed(1)}px)` : "";
  el.style.opacity = p.op >= 0.999 ? "" : p.op.toFixed(3);
}

interface Shower {
  id: number;
  emoji: string;
  bits: Array<{ x: number; delay: number; size: number; spin: number; drift: number }>;
}

export function LyricPoster({ lines, getTime, getPulse, getBeatCount, songEnd, artist, emojis = true, photo, insets = NO_INSETS }: LyricPosterProps) {
  const { w: W, h: H } = useScreenSize();
  const image = usePosterImage(artist, photo);
  const hasPerson = !!image;
  // The free space: the stage sits right of the song list, the words between clock and player bar.
  const { top, bottom, left } = insets;
  const stageW = left ? W * 0.98 - left : W;
  const wordsH = Math.max(120, H - top - bottom);
  const [fontReady, setFontReady] = useState(() => (typeof document === "undefined" ? true : document.fonts.check("400 100px Anton")));
  useEffect(() => {
    if (fontReady) return;
    let alive = true;
    document.fonts.load("400 100px Anton").finally(() => alive && setFontReady(true));
    return () => {
      alive = false;
    };
  }, [fontReady]);

  const { words, scenes } = useMemo(() => buildScenes(lines, songEnd, hasPerson), [lines, songEnd, hasPerson]);
  const sizes = useMemo(() => scenes.map((s) => rowSizes(s, words, stageW, wordsH)), [scenes, words, stageW, wordsH, fontReady]);

  const [shown, setShown] = useState<{ cur: number; prev: number | null }>({ cur: REST, prev: null });
  const [showers, setShowers] = useState<Shower[]>([]);
  const stageEl = useRef<HTMLDivElement>(null);
  const flashEl = useRef<HTMLDivElement>(null);
  const sceneEls = useRef(new Map<number, HTMLDivElement>());
  const wordEls = useRef(new Map<number, HTMLSpanElement>());
  const live = useRef({ getTime, getPulse, getBeatCount, emojis, W, H });
  live.current = { getTime, getPulse, getBeatCount, emojis, W, H };

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const beats = new BeatTracker(9);
    const stepper = new WordStepper();
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    // The scene on screen, the one leaving, and when each cut started.
    const m = {
      cur: REST,
      curAt: -1e9,
      enter: "fadein" as Enter,
      prev: null as number | null,
      prevAt: -1e9,
      exit: "fade" as Exit,
      flashAt: -1e9,
      lastShower: -1e9,
      showerId: 0,
      punchCss: "",
    };
    setShown({ cur: REST, prev: null });
    // A restart (new lyrics) begins unpunched: m.punchCss starts empty, so clear what's on the page.
    if (stageEl.current) stageEl.current.style.transform = "";

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const { getTime, getPulse, getBeatCount, emojis, W, H } = live.current;
      const t = getTime();
      const calm = reduce.matches;
      const beat = beats.update(now, dt, getPulse, getBeatCount);
      if (!words.length) return;
      const change = stepper.update(now, t, words, beats, beat);
      const k = stepper.k;

      // Resting on the picture before the first word, after the last, and in long gaps.
      const next = words[k + 1];
      const rest =
        t < words[0].start - 0.1 ||
        (t > words[k].end + 1.2 && (!next || next.start - t > IDLE_GAP - 1.2) && (next ? next.start - words[k].end > IDLE_GAP : true));
      // A long gap's rest ends a moment before the next line: go straight to that line's scene
      // (its words still appear as they're sung), not back to the scene before the gap.
      const inGap = !!next && next.start - words[k].end > IDLE_GAP && t > words[k].end + 1.2;
      const target = rest ? REST : inGap ? next.scene : words[k].scene;

      // A cut.
      if (target !== m.cur) {
        if (change === "jump" || calm) {
          m.prev = null;
          m.curAt = now - 5000;
        } else {
          const cut = target === REST ? { exit: "fade" as Exit, enter: "fadein" as Enter, flash: false } : CUTS[scenes[target].cut];
          m.prev = m.cur;
          m.prevAt = now;
          m.exit = cut.exit;
          m.enter = m.cur === REST && target !== REST && cut.enter === "cut" ? "pull" : cut.enter;
          m.curAt = now + (cut.flash ? FLASH_AT_MS + 70 : cut.exit === "shrink" ? 90 : 30);
          if (cut.flash) m.flashAt = now + FLASH_AT_MS;
        }
        m.cur = target;
        setShown({ cur: target, prev: m.prev });
      }
      if (m.prev !== null && now - m.prevAt > (m.exit === "fade" ? FADE_MS : EXIT_MS) + 30) {
        m.prev = null;
        setShown((s) => ({ cur: s.cur, prev: null }));
      }

      // Words of the scene appear as they're sung.
      if (m.cur >= 0) {
        const sc = scenes[m.cur];
        const readyBy = (scenes[m.cur + 1]?.start ?? Infinity) - READ_S;
        for (let i = sc.first; i <= sc.last; i++) {
          const el = wordEls.current.get(i);
          if (!el) continue;
          // In fast lines the punchline would only flash: everything is up this long before the cut.
          const on = i <= k || (t >= readyBy && t >= sc.start);
          if (on !== el.classList.contains("is-on")) el.classList.toggle("is-on", on);
        }
      }

      // The camera: the current scene drifts and arrives; the old one leaves.
      const nextStart = (s: number) => (scenes[s + 1] ? scenes[s + 1].start : words[scenes[s].last].end + 1.5);
      const posed = (s: number, extra: Pose) => {
        const el = sceneEls.current.get(s);
        if (!el) return;
        let pose = extra;
        if (!calm) {
          if (s >= 0) {
            const sc = scenes[s];
            const p = (t - sc.start) / Math.max(1.5, nextStart(s) - sc.start);
            pose = combine(driftPose(sc.drift, p, W, H, sc.jitter), extra);
          } else pose = combine(driftPose("push", ((now / 1000) % 12) / 12, W, H, 0), extra);
        }
        applyPose(el, pose);
      };
      const qIn = (now - m.curAt) / (m.enter === "fadein" ? FADE_MS : ENTER_MS);
      posed(m.cur, calm ? still() : now < m.curAt ? { ...still(), op: 0 } : enterPose(m.enter, qIn, W, H));
      if (m.prev !== null) posed(m.prev, exitPose(m.exit, (now - m.prevAt) / (m.exit === "fade" ? FADE_MS : EXIT_MS), W, H));

      // The flash of a cut.
      const flash = flashEl.current;
      if (flash) {
        const f = now - m.flashAt;
        const a = f < 0 || calm ? 0 : f < 70 ? f / 70 : f < 130 ? 1 : 1 - clamp01((f - 130) / 110);
        const css = a > 0.002 ? a.toFixed(3) : "0";
        if (flash.style.opacity !== css) flash.style.opacity = css;
      }

      // A shower of the word's emoji.
      if (change === "step" && emojis && !calm && now - m.lastShower > SHOWER_EVERY_MS) {
        const emoji = emojiFor(words[k].text);
        if (emoji && SHOWER_EMOJI.has(emoji)) {
          m.lastShower = now;
          const id = ++m.showerId;
          const bits = Array.from({ length: SHOWER_COUNT }, (_, j) => ({
            x: 6 + rand(id * 31 + j) * 88,
            delay: rand(id * 37 + j) * 420,
            size: 6 + rand(id * 41 + j) * 6,
            spin: (rand(id * 43 + j) - 0.5) * 540,
            drift: (rand(id * 47 + j) - 0.5) * 18,
          }));
          setShowers((list) => [...list.slice(-2), { id, emoji, bits }]);
          window.setTimeout(() => setShowers((list) => list.filter((s) => s.id !== id)), SHOWER_MS + 500);
        }
      }

      // The beat punch.
      const stage = stageEl.current;
      if (stage) {
        const p = calm ? 0 : beats.punch;
        const css = p > 0.004 ? `scale(${(1 + 0.028 * p).toFixed(4)})` : "";
        if (css !== m.punchCss) {
          m.punchCss = css;
          stage.style.transform = css;
        }
      }
    };
    stepper.reset();
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [words, scenes]);

  const personH = H * PERSON_SHARE;

  const renderPicture = (look: Look | "rest", jitter: number): ReactElement | null => {
    if (!image) return null;
    const transform = placeImage(look, stageW, H, top, wordsH, jitter);
    if (!transform) return null;
    const crowd = (list: Array<[number, number, number]>, id: string) =>
      look === "crowd"
        ? list.map(([dx, lift, s], j) => (
            <img
              key={`${id}${j}`}
              className="poster__pic"
              src={image.src}
              alt=""
              style={{ height: `${personH * s}px`, transform: `translateX(-50%) translateX(${((dx / 100) * stageW).toFixed(0)}px) translateY(${lift}vh)` }}
            />
          ))
        : null;
    return (
      <div className="poster__pics">
        {crowd(CROWD_PERSON, "f")}
        <img className="poster__pic" src={image.src} alt="" style={{ transform, height: `${personH}px` }} />
        {crowd(CROWD_PERSON_NEAR, "n")}
      </div>
    );
  };

  const sceneRef = (idx: number) => (el: HTMLDivElement | null) => {
    if (el) sceneEls.current.set(idx, el);
    else sceneEls.current.delete(idx);
  };

  const renderScene = (idx: number) => {
    if (idx === REST) {
      return (
        <div key="rest" className="poster__scene" style={HIDDEN} ref={sceneRef(REST)}>
          {renderPicture("rest", 0)}
        </div>
      );
    }
    const sc = scenes[idx];
    const sz = sizes[idx];
    const place = blockPlace(sc.look, sc.jitter);
    // Keep the whole block inside the free space.
    const blockH = sz.reduce((a, s) => a + s * 0.9, 0);
    const half = Math.min(wordsH, blockH) / 2;
    const y = top + Math.min(wordsH - half, Math.max(half, (place.y / 100) * wordsH));
    const front = place.front || !image;
    const last = sc.rows.length - 1;
    const block = (
      <div
        className={`poster__block look-${sc.look}`}
        style={{ left: `${place.x}%`, top: `${y.toFixed(1)}px` }}
      >
        <div className={sc.look === "floor" ? "poster__floor" : "poster__flat"}>
          {sc.rows.map((row, r) => (
            <div className={`poster__row${r === last ? " is-punch" : ""}${r === last && sc.look === "between" ? " is-spread" : ""}`} key={r} style={{ fontSize: `${sz[r]}px` }}>
              {row.map((i) => (
                <span
                  key={i}
                  className="poster__word"
                  ref={(el) => {
                    if (el) wordEls.current.set(i, el);
                    else wordEls.current.delete(i);
                  }}
                >
                  {words[i].text}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
    return (
      <div key={`s${idx}`} className="poster__scene" style={HIDDEN} ref={sceneRef(idx)}>
        {!front && block}
        {renderPicture(sc.look, sc.jitter)}
        {front && block}
      </div>
    );
  };

  const order = shown.prev !== null && shown.prev !== shown.cur ? [shown.prev, shown.cur] : [shown.cur];

  return (
    <div className="poster" aria-hidden="true">
      <div className="poster__paper" />
      <div className="poster__stage" ref={stageEl} style={{ left, width: stageW }}>
        {order.map((idx) => renderScene(idx))}
      </div>
      <div className="poster__showers">
        {showers.map((s) =>
          s.bits.map((b, j) => (
            <span
              key={`${s.id}-${j}`}
              className="poster__prop"
              style={
                {
                  left: `${b.x}%`,
                  fontSize: `${b.size}vh`,
                  animationDelay: `${b.delay}ms`,
                  "--spin": `${b.spin}deg`,
                  "--drift": `${b.drift}vw`,
                } as CSSProperties
              }
            >
              {s.emoji}
            </span>
          )),
        )}
      </div>
      <div className="poster__flash" ref={flashEl} />
      {/* The page's own colour under the clock, the song list and the player bar. */}
      {top > 0 && <div className="poster__shade is-top" style={{ height: top }} />}
      {bottom > 0 && <div className="poster__shade is-bottom" style={{ height: bottom }} />}
      {left > 0 && <div className="poster__shade is-left" style={{ width: left }} />}
    </div>
  );
}
