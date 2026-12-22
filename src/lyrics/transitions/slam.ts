import { clamp, gold, red, rotate, seeded, type Camera, type DrawItem, type FontSpec, type FrameFn, type Stage, type StyleCtx } from "./engine";
import { fontsVersion } from "./fonts";
import { metrics } from "./measure";
import { secondsPerWord, type Timeline } from "./words";

/**
 * Slam (video 1, 5.9–8.4 s column and row modes; video 2, 10.1–12.6 s turn mode).
 * Every word is laid on one large canvas and a camera glides around it, framing the
 * newest words. The canvas is laid out once per run of Slam lines; the camera is a
 * critically damped spring solved exactly between word starts, so any time can be
 * drawn directly (pausing and seeking give the same frame).
 */

/** Canvas em: a normal word's font size in canvas units. */
const B = 100;
const FONT: FontSpec = { family: "Jost", weight: 500, ls: 0, lh: 0.98 };
const TURN_FONT: FontSpec = { family: "Jost", weight: 700, ls: 0, lh: 0.98 };
const RED = "#E8341C";
const TAPE = "#F6AE4A";
const EXTRUDE = "#F4B63A";
/** Tape label padding in em: top right bottom left. */
const PAD = { t: 0.02, r: 0.25, b: 0.1, l: 0.25 };
const ROW_GAP = 0.02 * B;
const LINE_GAP = 0.45 * B;
const TURN_GAP = 0.1 * B;
const LABEL_GAP = 0.12 * B;
const SHIFT = 0.12;
const WOBBLE = 5;
const LABEL_ROT = -3;
const HERO_SCALE = 1.6;
const HERO_MAX_LETTERS = 4;
const SHORT_LETTERS = 5;
/** A line is "mostly short words" when more than this share of its words have ≤ 5 letters. */
const MOSTLY_SHORT = 0.5;
/** Fast lines (average seconds per word below this) stay in column mode so the camera can pull back over them. */
const FAST_SPW = 0.3;
const RECENT = 0.75;
const FADE_IN = 0.06;
const SETTLE = 0.3;
const DIVE = 0.43;
const DIVE_RATIO = 1.25;
/** Critically damped spring: within 0.7% of the target (and nearly still) after T seconds when ω = 7 / T. */
const OMEGA_T = 7;
const BLUR_CAP = 8;

type Mode = "column" | "turn" | "row";

interface Rect {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** A word or a tape label on the canvas, drawn from `from` until `until`. */
interface Piece {
  key: string;
  kind: "text" | "box";
  text?: string;
  font?: FontSpec;
  size: number;
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  fill: "red" | "tape";
  hero?: boolean;
  from: number;
  until: number;
  z: number;
  fade: boolean;
}

interface Target {
  rects: Rect[];
  rot: number;
  size: number;
}

interface Run {
  pieces: Piece[];
  events: Array<{ t: number; target: Target }>;
  /** Camera solutions per stage size. */
  cams: Map<string, CamSolution>;
}

interface CamSolution {
  times: number[];
  goals: number[][];
  omegas: number[];
  states: Array<{ p: number[]; v: number[] }>;
}

const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").length;
const union = (a: Rect, b: Rect): Rect => ({ l: Math.min(a.l, b.l), t: Math.min(a.t, b.t), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) });
const rectAt = (x: number, y: number, ex: number, ey: number): Rect => ({ l: x - ex, t: y - ey, r: x + ex, b: y + ey });

// ---------- canvas layout ----------

function layoutRun(tl: Timeline, seg: number, lineStyles: readonly (string | null)[]): Run {
  const pieces: Piece[] = [];
  const events: Run["events"] = [];
  const rectOf = new Map<number, Rect>();

  // Every Slam line in the song gets an ordinal (turn mode on every second one).
  const ordinal = new Map<number, number>();
  let n = 0;
  lineStyles.forEach((st, li) => st === "slam" && tl.lines[li].count > 0 && ordinal.set(li, n++));

  const runLines: number[] = [];
  for (let li = tl.words[seg].line; li < tl.lines.length; li++) {
    const st = lineStyles[li];
    if (st === null || tl.lines[li].count === 0) continue;
    if (st !== "slam") break;
    runLines.push(li);
  }

  let chain: { rect: Rect; frame: number; tw: number; cx: number; cy: number } | null = null;
  let side: Rect | null = null;
  let prevMode: Mode | null = null;
  let lastPiece: Piece | null = null;

  const word = (key: string, text: string, font: FontSpec, size: number, x: number, y: number, rot: number, from: number, z = 2): Piece => {
    const p: Piece = { key, kind: "text", text, font, size, x, y, w: metrics(text, font).w * size, h: font.lh * size, rot, fill: "red", from, until: Infinity, z, fade: true };
    pieces.push(p);
    return p;
  };

  /** A tape label whose left-middle point is (left, cy); words are laid left to right inside it. */
  const label = (texts: string[], left: number, cy: number) => {
    const space = metrics(" ", FONT).w * B;
    const widths = texts.map((t) => metrics(t, FONT).w * B);
    const inner = widths.reduce((a, b) => a + b, 0) + space * (texts.length - 1);
    const lw = inner + (PAD.l + PAD.r) * B;
    const lh = (FONT.lh + PAD.t + PAD.b) * B;
    const at = (dx: number, dy: number) => {
      const [rx, ry] = rotate(dx, dy, LABEL_ROT);
      return [left + rx, cy + ry] as const;
    };
    const [bx, by] = at(lw / 2, 0);
    let off = PAD.l * B;
    const centres = widths.map((w) => {
      const c = at(off + w / 2, ((PAD.t - PAD.b) / 2) * B);
      off += w + space;
      return c;
    });
    return { lw, lh, box: [bx, by] as const, centres, rect: { l: left, t: cy - lh / 2, r: left + lw, b: cy + lh / 2 } };
  };

  for (const li of runLines) {
    const L = tl.lines[li];
    const first = tl.words[L.first];
    const ws = Array.from({ length: L.count }, (_, j) => tl.words[L.first + j]);
    const shortShare = ws.filter((w) => letters(w.text) <= SHORT_LETTERS).length / ws.length;
    const fast = secondsPerWord(tl, li) < FAST_SPW;
    const mode: Mode =
      prevMode === "column" && lastPiece && letters(first.text) <= HERO_MAX_LETTERS
        ? "row"
        : !fast && (shortShare > MOSTLY_SHORT || (ordinal.get(li) ?? 0) % 2 === 1)
          ? "turn"
          : "column";
    const font = mode === "turn" ? TURN_FONT : FONT;
    const rl = seeded(li * 977 + 13);
    let every = 3 + Math.floor(rl() * 3);
    let inFrame = 0;
    let frame = 0;
    let hero: Rect | null = null;
    let heroCy = 0;
    let shared: { left: number; cy: number; texts: string[] } | null = null;

    ws.forEach((wd, j) => {
      const wi = wd.i;
      const r = seeded(wi);
      const wob = (r() * 2 - 1) * WOBBLE;
      const shiftU = r() * 2 - 1;
      const next = ws[j + 1];
      let rect: Rect;

      if (mode === "row" && chain && j <= 3) {
        if (j === 0) {
          // The hero: 1.6× with a gold extrusion, under the previous word.
          const size = HERO_SCALE * B;
          const tw = metrics(wd.text, FONT).w * size;
          const th = FONT.lh * size;
          const x = chain.cx + shiftU * SHIFT * Math.min(tw, chain.tw);
          const y = chain.rect.b + LINE_GAP + th / 2;
          const p = word(`w${wi}`, wd.text, FONT, size, x, y, wob, wd.start);
          p.hero = true;
          rect = rectAt(x, y, tw / 2, th / 2);
          hero = rect;
          heroCy = y;
          // The last word of the previous line moves onto a tape label at the hero's left.
          if (lastPiece) {
            lastPiece.until = wd.start;
            const text = lastPiece.text!;
            const probe = label([text], 0, 0);
            const lb = label([text], rect.l - LABEL_GAP - probe.lw, y);
            pieces.push({ key: `mb${wi}`, kind: "box", size: B, x: lb.box[0], y: lb.box[1], w: lb.lw, h: lb.lh, rot: LABEL_ROT, fill: "tape", from: wd.start, until: Infinity, z: 4, fade: false });
            const [mx, my] = lb.centres[0];
            pieces.push({ ...lastPiece, key: `m${lastPiece.key}`, x: mx, y: my, rot: LABEL_ROT, from: wd.start, until: Infinity, z: 5, fade: false });
          }
          chain = { rect, frame: 0, tw, cx: x, cy: y };
        } else if (j <= 2) {
          // Up to two words share one tape label to the right of the hero.
          shared ??= { left: hero!.r + LABEL_GAP, cy: heroCy, texts: [] };
          shared.texts.push(wd.text);
          const lb = label(shared.texts, shared.left, shared.cy);
          const until = j === 1 && next ? next.start : Infinity;
          pieces.push({ key: `lb${wi}`, kind: "box", size: B, x: lb.box[0], y: lb.box[1], w: lb.lw, h: lb.lh, rot: LABEL_ROT, fill: "tape", from: wd.start, until, z: 4, fade: false });
          const [x, y] = lb.centres[j - 1];
          word(`w${wi}`, wd.text, FONT, B, x, y, LABEL_ROT, wd.start, 5);
          rect = lb.rect;
          chain = { rect, frame: 0, tw: lb.lw, cx: (rect.l + rect.r) / 2, cy: shared.cy };
        } else {
          // The next word gets its own label, drawn over the hero's lower-left corner:
          // its right end reaches a quarter into the hero, centred on the hero's bottom edge.
          const probe = label([wd.text], 0, 0);
          const lb = label([wd.text], hero!.l + 0.25 * (hero!.r - hero!.l) - probe.lw, hero!.b);
          pieces.push({ key: `ob${wi}`, kind: "box", size: B, x: lb.box[0], y: lb.box[1], w: lb.lw, h: lb.lh, rot: LABEL_ROT, fill: "tape", from: wd.start, until: Infinity, z: 6, fade: false });
          const [x, y] = lb.centres[0];
          word(`w${wi}`, wd.text, FONT, B, x, y, LABEL_ROT, wd.start, 7);
          rect = lb.rect;
          chain = { rect, frame: 0, tw: lb.lw, cx: (rect.l + rect.r) / 2, cy: (rect.t + rect.b) / 2 };
        }
      } else {
        const text = mode === "turn" ? wd.text.toUpperCase() : wd.text;
        const tw = metrics(text, font).w * B;
        const th = font.lh * B;
        let x: number;
        let y: number;
        let nf = frame;
        if (!chain) {
          x = 0;
          y = 0;
          nf = 0;
        } else if (j === 0) {
          // A new line starts level, under the previous one.
          nf = 0;
          inFrame = 0;
          if (chain.frame === 0) {
            x = chain.cx + shiftU * SHIFT * Math.min(tw, chain.tw);
            y = chain.rect.b + LINE_GAP + th / 2;
          } else {
            const run = side ?? chain.rect;
            x = run.l + tw / 2;
            y = run.b + LINE_GAP + th / 2;
          }
        } else if (mode === "turn" && inFrame >= every) {
          inFrame = 0;
          every = 3 + Math.floor(rl() * 3);
          if (frame === 0) {
            // Turn: up the right-hand side of the previous word, tops aligned.
            nf = -90;
            side = null;
            x = chain.rect.r + TURN_GAP + th / 2;
            y = chain.rect.t + tw / 2;
          } else {
            // Back level, under the sideways run, left edges aligned.
            nf = 0;
            const run = side ?? chain.rect;
            x = run.l + tw / 2;
            y = run.b + TURN_GAP + th / 2;
          }
        } else if (frame === 0) {
          x = chain.cx + shiftU * SHIFT * Math.min(tw, chain.tw);
          y = chain.rect.b + ROW_GAP + th / 2;
        } else {
          x = chain.rect.r + ROW_GAP + th / 2;
          y = chain.cy + shiftU * SHIFT * Math.min(tw, chain.tw);
        }
        frame = nf;
        rect = frame === 0 ? rectAt(x, y, tw / 2, th / 2) : rectAt(x, y, th / 2, tw / 2);
        if (frame !== 0) side = side ? union(side, rect) : rect;
        lastPiece = word(`w${wi}`, text, font, B, x, y, frame + wob, wd.start);
        chain = { rect, frame, tw, cx: x, cy: y };
        inFrame++;
      }
      rectOf.set(wi, rect);

      // What the camera frames when this word starts.
      let rects: Rect[];
      if (j === 0) rects = [rect];
      else if (mode === "row" && j === 3 && hero) rects = [hero, rect];
      else {
        rects = [rect, rectOf.get(wi - 1)!];
        for (let k = 0; k < j - 1; k++) if (ws[k].start > wd.start - RECENT) rects.push(rectOf.get(ws[k].i)!);
      }
      const size = mode === "row" && j === 0 ? HERO_SCALE * B : B;
      // The camera turns with the chain so the newest word reads level.
      events.push({ t: wd.start, target: { rects, rot: -frame, size } });
    });
    prevMode = mode;
    if (mode === "row") lastPiece = null;
  }

  return { pieces, events, cams: new Map() };
}

// ---------- camera ----------

/** Camera goal [x, y, log zoom, rotation] that fits the target rects inside 0.80 W × 0.70 H. */
function goal(tg: Target, s: Stage): number[] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of tg.rects) {
    for (const [x, y] of [
      [r.l, r.t],
      [r.r, r.t],
      [r.l, r.b],
      [r.r, r.b],
    ]) {
      const [rx, ry] = rotate(x, y, tg.rot);
      minX = Math.min(minX, rx);
      maxX = Math.max(maxX, rx);
      minY = Math.min(minY, ry);
      maxY = Math.max(maxY, ry);
    }
  }
  const zoom = Math.min((0.8 * s.W) / (maxX - minX), (0.7 * s.H) / (maxY - minY), (0.36 * s.H) / tg.size) * s.size;
  const [cx, cy] = rotate((minX + maxX) / 2, (minY + maxY) / 2, -tg.rot);
  return [cx, cy, Math.log(zoom), tg.rot];
}

/** Critically damped spring from (p, v) towards `to` for dt seconds. */
function spring(p: number[], v: number[], to: number[], omega: number, dt: number) {
  const e = Math.exp(-omega * dt);
  const np: number[] = [];
  const nv: number[] = [];
  for (let i = 0; i < p.length; i++) {
    const d = p[i] - to[i];
    const b = v[i] + omega * d;
    np.push(to[i] + (d + b * dt) * e);
    nv.push((v[i] - omega * b * dt) * e);
  }
  return { p: np, v: nv };
}

function solve(run: Run, s: Stage): CamSolution {
  const key = `${s.W}|${s.H}|${s.size}`;
  const hit = run.cams.get(key);
  if (hit) return hit;
  const times = run.events.map((e) => e.t);
  const goals = run.events.map((e) => goal(e.target, s));
  const omegas: number[] = [];
  const states: CamSolution["states"] = [];
  goals.forEach((g, k) => {
    const st = k === 0 ? { p: g.slice(), v: [0, 0, 0, 0] } : spring(states[k - 1].p, states[k - 1].v, goals[k - 1], omegas[k - 1], times[k] - times[k - 1]);
    states.push(st);
    // Zooming in onto a word is a slower "dive" than other moves.
    omegas.push(OMEGA_T / (Math.exp(g[2]) > Math.exp(st.p[2]) * DIVE_RATIO ? DIVE : SETTLE));
  });
  const sol = { times, goals, omegas, states };
  run.cams.set(key, sol);
  return sol;
}

function cameraAt(sol: CamSolution, t: number): Camera {
  let lo = 0;
  let hi = sol.times.length - 1;
  let k = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sol.times[mid] <= t) {
      k = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const st = spring(sol.states[k].p, sol.states[k].v, sol.goals[k], sol.omegas[k], Math.max(0, t - sol.times[k]));
  return { x: st.p[0], y: st.p[1], zoom: Math.exp(st.p[2]), rot: st.p[3] };
}

// ---------- frame ----------

const runs = new WeakMap<readonly (string | null)[], Map<string, Run>>();

function runFor(ctx: StyleCtx): Run {
  let byStyles = runs.get(ctx.lineStyles);
  if (!byStyles) runs.set(ctx.lineStyles, (byStyles = new Map()));
  // A plan's line styles belong to one timeline, so they key the cache together with the run's first word.
  const key = `${ctx.seg}|${fontsVersion()}`;
  let run = byStyles.get(key);
  if (!run) byStyles.set(key, (run = layoutRun(ctx.tl, ctx.seg, ctx.lineStyles)));
  return run;
}

const extrusion = (c: string) =>
  Array.from({ length: 6 }, (_, k) => `${(0.008 * (k + 1)).toFixed(3)}em ${(0.007 * (k + 1)).toFixed(3)}em 0 ${c}`).join(", ");

export const slam: FrameFn = (ctx) => {
  const { t, stage: s } = ctx;
  const run = runFor(ctx);
  const cam = cameraAt(solve(run, s), t);
  const items: DrawItem[] = [];
  const margin = 0.1 * Math.max(s.W, s.H);
  for (const p of run.pieces) {
    if (t < p.from || t >= p.until) continue;
    const [dx, dy] = rotate(p.x - cam.x, p.y - cam.y, cam.rot);
    const sx = s.W / 2 + dx * cam.zoom;
    const sy = s.H / 2 + dy * cam.zoom;
    const rad = (Math.max(p.w, p.h) / 2) * cam.zoom;
    if (sx + rad < -margin || sx - rad > s.W + margin || sy + rad < -margin || sy - rad > s.H + margin) continue;
    const common = { key: p.key, size: p.size, x: p.x, y: p.y, rot: p.rot, opacity: p.fade ? clamp((t - p.from) / FADE_IN) : 1, autoBlur: BLUR_CAP, cam: true, z: p.z };
    if (p.kind === "box") items.push({ ...common, kind: "box", w: p.w, h: p.h, color: gold(s, TAPE) });
    else items.push({ ...common, kind: "text", text: p.text, font: p.font, color: red(s, RED), shadow: p.hero ? extrusion(gold(s, EXTRUDE)) : undefined });
  }
  return { items, camera: cam };
};
