import { useEffect, useMemo, useRef, useState } from "react";
import "@fontsource/inter/700.css";
import "@fontsource/inter/800.css";
import "./LyricStars.css";
import { buildTimedLines, type LyricLineIn } from "../lib/wordTiming";
import { BeatTracker, WordStepper } from "../lib/beat";
import { emitLyricWord } from "../lib/lyricEvents";

// The "Stars" lyric style: the lyrics draw a constellation.
//
// Every sung word becomes a star with its name written small under it, and a
// thin line joins it to the word before, so a line of lyrics draws a zig-zag
// across the screen. Some stars also link to a near neighbour, so the shape
// grows triangles like a real star chart. The word being sung is a bright star
// with long rays inside a thin ring, its name big and bold under it; when the
// next word comes the line draws out to the new star, the ring moves with it
// and the old name shrinks back to a small label.
//
// A constellation holds a few lines (about 16 words). When the next line would
// overflow it, or after a pause in the singing, the old one fades away and the
// new one starts with a single star near the middle.
//
// Beats: word changes land on the beat (shared WordStepper), and each kick
// makes the current star's rays and the lines flare a little.
//
// Everything is drawn on one canvas each frame; names are drawn from cached
// sprites so a frame is a few dozen drawImage calls and lines.

export interface LyricStarsProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Bass level 0..1, read every frame. Used to find beats if getBeatCount is missing. */
  getPulse?: () => number;
  /** Optional counter from the native beat detector: increments on every beat. */
  getBeatCount?: () => number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
}

/** Most words in one constellation before a new one starts (at a line break). */
const GROUP_MAX = 16;
/** A pause this long (s) between lines starts a new constellation. */
const GROUP_GAP = 4;
/** Where stars may sit, as shares of the screen (x of width, y of height). */
const AREA = { left: 0.1, right: 0.9, top: 0.2, bottom: 0.58 };
/** Distance from one star to the next, as a share of screen height. */
const STEP_MIN = 0.11;
const STEP_MAX = 0.19;
/** Stars keep at least this far apart (share of height). */
const KEEP_APART = 0.075;
/** A star links to its nearest older neighbour (besides the previous word) if
 *  it is this close (share of height), on about this share of words. */
const LINK_RANGE = 0.21;
const LINK_CHANCE = 0.62;

/** Small names: size as a share of screen height. */
const LABEL = 0.017;
/** The word being sung: size as a share of screen height. */
const BIG = 0.047;
/** Ring around the current star (radius, share of height). */
const RING = 0.026;
/** Current star's long rays (share of height), across and up. */
const RAY_X = 0.058;
const RAY_Y = 0.044;
/** Small stars' rays (share of height). */
const RAY_SMALL = 0.0095;

/** A new line draws out to the next star in this long (ms). */
const DRAW_MS = 180;
/** The old current name shrinks to a small label in this long (ms). */
const SHRINK_MS = 260;
/** A new star's flare settles in this long (ms). */
const FLARE_MS = 520;
/** The old constellation fades out in this long (ms). */
const CLEAR_MS = 260;

interface StarWord {
  text: string;
  start: number;
  end: number;
  group: number;
}

interface StarNode {
  /** Position in screen-height units (x from 0 to the aspect ratio, y from 0 to 1). */
  x: number;
  y: number;
  /** Index of an extra word this star links to, or -1. */
  extra: number;
  /** 0..1, for each star's own twinkle. */
  seed: number;
}

/** Small deterministic hash so a song always draws the same constellations. */
function rand(i: number): number {
  let h = Math.imul(i + 1, 2654435761) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

function easeOutBack(p: number): number {
  const c = 1.4;
  return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2);
}

function smoothstep(a: number, b: number, v: number): number {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Words with their constellation number, and where each one starts. */
function buildWords(lines: LyricLineIn[], songEnd?: number): { words: StarWord[]; groupStart: number[] } {
  const words: StarWord[] = [];
  const groupStart: number[] = [];
  let group = -1;
  let count = 0;
  let lastEnd = -1e9;
  for (const line of buildTimedLines(lines, songEnd)) {
    if (!line.words.length) continue;
    const n = line.words.length;
    if (group < 0 || count + n > GROUP_MAX || line.time - lastEnd > GROUP_GAP) {
      group += 1;
      count = 0;
      groupStart.push(words.length);
    }
    for (const w of line.words) words.push({ text: w.text, start: w.start, end: w.end, group });
    count += n;
    lastEnd = line.end;
  }
  return { words, groupStart };
}

/** Places every star of every constellation for a screen of this shape (width / height). */
function layout(words: StarWord[], groupStart: number[], aspect: number): StarNode[] {
  const nodes: StarNode[] = new Array(words.length);
  const left = AREA.left * aspect;
  const right = AREA.right * aspect;
  for (let g = 0; g < groupStart.length; g++) {
    const first = groupStart[g];
    const last = (groupStart[g + 1] ?? words.length) - 1;
    // The first star: a little left of the middle, so the shape has room to grow right.
    let x = aspect * (0.34 + 0.14 * rand(first * 11 + 1));
    let y = 0.4 + 0.1 * (rand(first * 13 + 2) - 0.5);
    let heading = (rand(first * 17 + 3) - 0.5) * 0.8;
    nodes[first] = { x, y, extra: -1, seed: rand(first * 19 + 4) };
    for (let i = first + 1; i <= last; i++) {
      let best = { x, y, score: -1e9, ang: heading };
      const zig = (i - first) % 2 === 0 ? -1.0 : 1.0;
      for (let c = 0; c < 16; c++) {
        const ang = heading + zig + (rand(i * 31 + c * 7) - 0.5) * 2.6;
        const dist = STEP_MIN + (STEP_MAX - STEP_MIN) * rand(i * 37 + c * 5 + 1);
        const px = x + Math.cos(ang) * dist;
        const py = y + Math.sin(ang) * dist;
        let near = 1;
        for (let j = first; j < i; j++) {
          const d = Math.hypot(nodes[j].x - px, nodes[j].y - py);
          if (d < near) near = d;
        }
        let score = Math.min(near, 0.2) * 3 + Math.cos(ang - heading) * 0.05;
        if (near < KEEP_APART) score -= 1;
        const out =
          Math.max(0, left - px) + Math.max(0, px - right) + Math.max(0, AREA.top - py) + Math.max(0, py - AREA.bottom);
        score -= out * 12;
        if (score > best.score) best = { x: px, y: py, score, ang };
      }
      x = Math.min(right, Math.max(left, best.x));
      y = Math.min(AREA.bottom, Math.max(AREA.top, best.y));
      // Turn gently toward where it went, and back toward the middle near the edges.
      heading = heading * 0.45 + best.ang * 0.55;
      if (x > right - 0.08 * aspect) heading = Math.PI - 0.4 + 0.8 * rand(i * 41);
      else if (x < left + 0.08 * aspect) heading = (rand(i * 43) - 0.5) * 0.8;
      // An extra link to the nearest older star (not the previous word), sometimes.
      let extra = -1;
      if (i - first >= 2 && rand(i * 47 + 9) < LINK_CHANCE) {
        let bestD = LINK_RANGE;
        for (let j = first; j < i - 1; j++) {
          const d = Math.hypot(nodes[j].x - x, nodes[j].y - y);
          if (d < bestD) {
            bestD = d;
            extra = j;
          }
        }
      }
      nodes[i] = { x, y, extra, seed: rand(i * 53 + 7) };
    }
  }
  return nodes;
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

/** A soft round glow, drawn once and stamped under every star. */
function makeGlow(px: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  const s = Math.max(8, Math.ceil(px));
  c.width = c.height = s;
  const g = c.getContext("2d");
  if (g) {
    const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    r.addColorStop(0, "rgba(255,255,255,0.9)");
    r.addColorStop(0.18, "rgba(255,255,255,0.45)");
    r.addColorStop(0.5, "rgba(255,255,255,0.1)");
    r.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = r;
    g.fillRect(0, 0, s, s);
  }
  return c;
}

/** A word's name drawn once (with its soft shadow) at device resolution. */
function makeLabel(text: string, sizePx: number, weight: number, dpr: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  const g = c.getContext("2d");
  const font = `${weight} ${sizePx * dpr}px Inter, system-ui, sans-serif`;
  if (!g) return c;
  g.font = font;
  const pad = Math.ceil(sizePx * 0.5 * dpr);
  const w = Math.ceil(g.measureText(text).width) + pad * 2;
  const h = Math.ceil(sizePx * 1.35 * dpr) + pad * 2;
  c.width = w;
  c.height = h;
  g.font = font;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.shadowColor = "rgba(0,0,0,0.55)";
  g.shadowBlur = sizePx * 0.28 * dpr;
  g.shadowOffsetY = sizePx * 0.05 * dpr;
  g.fillStyle = "#fff";
  g.fillText(text, w / 2, h / 2);
  g.shadowColor = "rgba(255,255,255,0.35)";
  g.shadowBlur = sizePx * 0.35 * dpr;
  g.shadowOffsetY = 0;
  g.fillText(text, w / 2, h / 2);
  return c;
}

/** A four-point star: a glow, two thin tapered rays and a bright core. */
function drawStar(
  g: CanvasRenderingContext2D,
  glow: HTMLCanvasElement,
  x: number,
  y: number,
  rayX: number,
  rayY: number,
  width: number,
  glowSize: number,
  alpha: number,
) {
  if (alpha <= 0.003) return;
  g.globalAlpha = alpha;
  g.drawImage(glow, x - glowSize / 2, y - glowSize / 2, glowSize, glowSize);
  g.beginPath();
  g.moveTo(x - rayX, y);
  g.lineTo(x, y - width);
  g.lineTo(x + rayX, y);
  g.lineTo(x, y + width);
  g.closePath();
  g.moveTo(x, y - rayY);
  g.lineTo(x + width, y);
  g.lineTo(x, y + rayY);
  g.lineTo(x - width, y);
  g.closePath();
  g.fill();
  g.beginPath();
  g.arc(x, y, width * 1.15, 0, Math.PI * 2);
  g.fill();
}

export function LyricStars({ lines, getTime, getPulse, getBeatCount, songEnd }: LyricStarsProps) {
  const { w: W, h: H } = useScreenSize();
  const aspect = W / Math.max(1, H);
  const { words, groupStart } = useMemo(() => buildWords(lines, songEnd), [lines, songEnd]);
  const nodes = useMemo(() => layout(words, groupStart, aspect), [words, groupStart, aspect]);

  const canvasEl = useRef<HTMLCanvasElement>(null);
  const anchorEl = useRef<HTMLSpanElement>(null);
  const live = useRef({ getTime, getPulse, getBeatCount });
  live.current = { getTime, getPulse, getBeatCount };

  useEffect(() => {
    const el = canvasEl.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const canvas: HTMLCanvasElement = el;
    const g: CanvasRenderingContext2D = ctx;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);

    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker(8);
    const stepper = new WordStepper();
    const glow = makeGlow(H * 0.06 * dpr);
    const labels = new Map<string, HTMLCanvasElement>();
    const label = (text: string, big: boolean) => {
      const key = `${big ? "B" : "s"}|${text}`;
      let c = labels.get(key);
      if (!c) {
        c = makeLabel(text, H * (big ? BIG : LABEL), big ? 800 : 700, dpr);
        if (labels.size > 400) labels.clear();
        labels.set(key, c);
      }
      return c;
    };
    // Names drawn before Inter has loaded come out in the fallback font and would stay that
    // way (they're cached): draw them again once it's in.
    const fontsIn = () => labels.clear();
    document.fonts.addEventListener("loadingdone", fontsIn);
    void Promise.all([
      document.fonts.load(`700 ${Math.round(H * LABEL)}px Inter`),
      document.fonts.load(`800 ${Math.round(H * BIG)}px Inter`),
    ]).then(fontsIn, () => {});
    /** When each star arrived (performance.now ms); stars missing here are fully shown. */
    const arrived = new Map<number, number>();
    let group = -1;
    let oldGroup = -1;
    let oldAt = -1e9;
    let shownFirst = false;
    let last = performance.now();
    let raf = 0;

    const px = (i: number) => nodes[i].x * H;
    const py = (i: number) => nodes[i].y * H;

    const placeAnchor = (k: number) => {
      const a = anchorEl.current;
      if (!a) return;
      a.textContent = words[k].text;
      a.style.fontSize = `${(H * BIG).toFixed(1)}px`;
      a.style.left = `${px(k).toFixed(1)}px`;
      a.style.top = `${(py(k) + H * (RING + 0.006 + BIG * 0.62)).toFixed(1)}px`;
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const { getTime, getPulse, getBeatCount } = live.current;
      const t = getTime();
      const calm = still.matches;

      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      if (!words.length) return;

      const beat = beats.update(now, dt, getPulse, getBeatCount);
      const change = stepper.update(now, t, words, beats, beat);
      const k = stepper.k;

      // Before the first word, nothing; the first star flares in when it's sung.
      if (k === 0 && t < words[0].start - 0.05) {
        shownFirst = false;
        group = -1;
        return;
      }
      if (change || !shownFirst) {
        const wasShown = shownFirst;
        shownFirst = true;
        if (words[k].group !== group) {
          if (group >= 0 && change === "step") {
            oldGroup = group;
            oldAt = now;
          } else {
            oldGroup = -1;
          }
          group = words[k].group;
          arrived.clear();
        }
        if (change === "jump" && wasShown) {
          // Seek or new song: show the constellation as it would be by now, no animation.
          arrived.clear();
        } else {
          arrived.set(k, now);
          for (const key of arrived.keys()) if (key < k - 3) arrived.delete(key);
        }
        placeAnchor(k);
        if (change === "step" || !wasShown) {
          emitLyricWord(words[k].text, anchorEl.current, { settleMs: 90, place: "side" });
        }
      }

      const punch = calm ? 0 : beats.punch;
      // Fade the whole constellation down during a long instrumental, and away at the end.
      const next = words[k + 1];
      const idle = next && next.start - t > 1.5 ? smoothstep(words[k].end + 1.5, words[k].end + 3.5, t) : 0;
      const ending = next ? 0 : smoothstep(words[k].end + 2, words[k].end + 4, t);
      const fade = (1 - 0.55 * idle) * (1 - ending);

      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      // A slow drift so the sky is never quite still.
      if (!calm) {
        const dx = Math.sin(now * 0.00011) * H * 0.006;
        const dy = Math.cos(now * 0.00008) * H * 0.005;
        g.translate(dx, dy);
      }
      g.fillStyle = "#fff";
      g.strokeStyle = "#fff";
      g.lineCap = "round";
      const lineW = Math.max(1, H * 0.0014);

      // The constellation that just finished: fades out and drifts toward the viewer.
      if (oldGroup >= 0) {
        const p = clamp01((now - oldAt) / CLEAR_MS);
        if (p >= 1 || calm) oldGroup = -1;
        else {
          const a = (1 - p) * (1 - p);
          const s = 1 + 0.06 * easeOutCubic(p);
          const cx = W / 2;
          const cy = H * 0.45;
          g.save();
          g.translate(cx, cy);
          g.scale(s, s);
          g.translate(-cx, -cy);
          const first = groupStart[oldGroup];
          const end = (groupStart[oldGroup + 1] ?? words.length) - 1;
          drawGroup(first, end, -1, a * 0.85, 0, now);
          g.restore();
        }
      }

      const first = groupStart[group];
      drawGroup(first, k, k, fade, punch, now);

      function drawGroup(from: number, to: number, current: number, alpha: number, kick: number, at: number) {
        if (alpha <= 0.003) return;
        // Lines: to the word before, and the odd extra link.
        g.lineWidth = lineW;
        for (let i = from + 1; i <= to; i++) {
          const born = arrived.get(i);
          const p = born === undefined || calm ? 1 : easeOutCubic(clamp01((at - born) / DRAW_MS));
          const age = to - i;
          const a = alpha * (0.8 + 0.2 * kick) * (age > 8 ? 0.72 : 1);
          const x0 = px(i - 1);
          const y0 = py(i - 1);
          g.globalAlpha = a;
          g.beginPath();
          g.moveTo(x0, y0);
          g.lineTo(x0 + (px(i) - x0) * p, y0 + (py(i) - y0) * p);
          g.stroke();
          const extra = nodes[i].extra;
          if (extra >= 0 && p > 0.6) {
            g.globalAlpha = a * 0.75 * clamp01((p - 0.6) / 0.4);
            g.beginPath();
            g.moveTo(px(i), py(i));
            g.lineTo(px(extra), py(extra));
            g.stroke();
          }
        }

        // Stars and their names.
        for (let i = from; i <= to; i++) {
          const born = arrived.get(i);
          const since = born === undefined || calm ? 1e9 : at - born;
          // A star only shows once the line has reached it.
          const reach = i === from ? 1 : clamp01(since / (DRAW_MS * 0.6));
          if (reach <= 0) continue;
          const x = px(i);
          const y = py(i);
          const isNow = i === current;
          const age = to - i;
          const twinkle = calm ? 1 : 0.82 + 0.18 * Math.sin(at * 0.0031 + nodes[i].seed * 40);
          const dim = alpha * (age > 8 ? 0.72 : 1);

          if (isNow) {
            const flare = calm ? 0 : 1 - easeOutCubic(clamp01(since / FLARE_MS));
            const grow = 1 + 1.3 * flare + 0.35 * kick;
            drawStar(
              g,
              glow,
              x,
              y,
              H * RAY_X * grow,
              H * RAY_Y * grow,
              Math.max(1.1, H * 0.0016),
              H * (0.05 + 0.02 * flare + 0.012 * kick),
              dim * reach,
            );
            // The ring: lands from a little larger, breathes with the beat.
            const ringIn = calm ? 1 : easeOutBack(clamp01(since / 300));
            const r = H * RING * (1.6 - 0.6 * ringIn) * (1 + 0.08 * kick);
            g.globalAlpha = dim * clamp01(since / 160) * 0.95;
            g.lineWidth = Math.max(1, H * 0.0013);
            g.beginPath();
            g.arc(x, y, r, 0, Math.PI * 2);
            g.stroke();
            g.lineWidth = lineW;
          } else {
            const settle = born === undefined || calm ? 0 : 1 - easeOutCubic(clamp01((since - DRAW_MS) / 600));
            const ray = H * RAY_SMALL * twinkle * (1 + 1.6 * settle);
            drawStar(g, glow, x, y, ray, ray * 0.85, Math.max(0.7, H * 0.0008), H * 0.026 * twinkle, dim * reach);
          }

          // Names: the current one big under its ring; the rest small under their stars.
          // The word just sung shrinks back from big to small as the next one arrives.
          const nextBorn = arrived.get(i + 1);
          const shrink = isNow ? 0 : i === to - 1 && nextBorn !== undefined && !calm ? 1 - easeOutCubic(clamp01((at - nextBorn) / SHRINK_MS)) : 0;
          if (isNow || shrink > 0) {
            const big = label(words[i].text, true);
            const inP = calm ? 1 : clamp01(since / 200);
            const scale = (isNow ? 1 + 0.18 * (1 - easeOutCubic(inP)) + 0.05 * kick : LABEL / BIG + (1 - LABEL / BIG) * shrink) / dpr;
            const ly = isNow ? y + H * (RING + 0.006 + BIG * 0.62) : y + H * (0.012 + (RING + 0.006 + BIG * 0.62 - 0.012) * shrink);
            const bw = big.width * scale;
            const bh = big.height * scale;
            // An echo of the name that drifts off as it lands.
            if (isNow && !calm && since < 360) {
              const e = since / 360;
              const es = scale * (1 + 0.35 * e);
              g.globalAlpha = dim * 0.38 * (1 - e);
              g.drawImage(big, x - (big.width * es) / 2, ly - H * BIG * 0.5 * e - (big.height * es) / 2, big.width * es, big.height * es);
            }
            g.globalAlpha = dim * (isNow ? inP : 1);
            g.drawImage(big, x - bw / 2, ly - bh / 2, bw, bh);
          } else {
            const small = label(words[i].text, false);
            const sw = small.width / dpr;
            const sh = small.height / dpr;
            g.globalAlpha = dim * reach * 0.9;
            g.drawImage(small, x - sw / 2, y + H * 0.014 - sh / 2 + H * LABEL * 0.35, sw, sh);
          }
        }
        g.globalAlpha = 1;
      }
    };

    stepper.reset();
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      document.fonts.removeEventListener("loadingdone", fontsIn);
    };
  }, [words, groupStart, nodes, W, H]);

  return (
    <div className="lyric-stars" aria-hidden="true">
      <canvas ref={canvasEl} className="lyric-stars__sky" />
      <span ref={anchorEl} className="lyric-stars__anchor" />
    </div>
  );
}
