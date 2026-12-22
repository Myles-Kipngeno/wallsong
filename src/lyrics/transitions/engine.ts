import { colorToRgb } from "../../lib/palette";
import type { Timeline } from "./words";

/**
 * Shared engine for the time-driven lyric styles (Cascade, Tape, Orbit, Slam, Mixed).
 *
 * Every frame the scene is computed as a pure function of song time: each style
 * returns a list of draw items, and MotionStage writes them onto a pool of DOM
 * nodes. Nothing here keeps state between frames, so pausing or seeking always
 * shows exactly the same picture for the same time.
 */

export interface FontSpec {
  family: string;
  weight: number;
  italic?: boolean;
  /** Letter spacing in em. */
  ls: number;
  /** Line height (unitless). */
  lh: number;
}

/** One thing to draw. Positions are the centre of the element's box, in stage px (or canvas px when `cam`). */
export interface DrawItem {
  key: string;
  kind: "text" | "box";
  text?: string;
  font?: FontSpec;
  /** Font size in px (text). For boxes it is only the em used by `radius`. */
  size: number;
  x: number;
  y: number;
  /** Box size in px (boxes only). */
  w?: number;
  h?: number;
  rot?: number;
  rotX?: number;
  /** Perspective distance (px) for rotX, seen from the item's own centre. */
  persp?: number;
  skewX?: number;
  /** Solid text colour, or the fill of a box. */
  color?: string;
  /** Vertical gradient from the top of the glyphs to their bottom. */
  gradient?: [string, string];
  opacity: number;
  /** Explicit blur in the element's own axes (px). */
  blurX?: number;
  blurY?: number;
  /** Cap for blur derived from on-screen speed; 0 / undefined = no speed blur. */
  autoBlur?: number;
  clip?: string;
  radius?: number;
  shadow?: string;
  /** A coloured label behind the text; padding in em of the item's own size: top right bottom left. */
  label?: { bg: string; pad: [number, number, number, number] };
  z?: number;
  /** Drawn in camera (canvas) space. */
  cam?: boolean;
}

/** The canvas point shown at the centre of the screen, with zoom and rotation (deg). */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
  rot: number;
}

export interface Scene {
  items: DrawItem[];
  camera?: Camera;
}

export interface MotionOptions {
  /** Text size setting (--ly-size). */
  size: number;
  orbitLook: "flat" | "deep";
  albumColours: boolean;
  accent: string;
  secondary: string;
}

export interface Stage {
  W: number;
  H: number;
  size: number;
  orbitLook: "flat" | "deep";
  album: { accent: string; secondary: string } | null;
}

/** What a style's frame function gets. */
export interface StyleCtx {
  tl: Timeline;
  /** Song time (s). */
  t: number;
  /** The word being sung. */
  c: number;
  /** First word of this style's stretch (Mixed switches style at line starts; nothing animates across that cut). */
  seg: number;
  stage: Stage;
  /** The style drawing each line (null for empty break lines). */
  lineStyles: readonly (string | null)[];
}

export type FrameFn = (ctx: StyleCtx) => Scene;

export const EMPTY: Scene = { items: [] };

/** One frame at the 30 fps the reference videos were measured at. */
export const FRAME = 1 / 30;
/** A one-frame ghost: shown while τ < this. A hair under 1/30 s, so frames sampled exactly on the
 *  30 fps grid (where τ can land a rounding error below 1/30) show it on one frame, not two. */
export const GHOST_FRAME = FRAME - 5e-4;

// ---------- maths ----------

export const clamp = (v: number, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
export const easeOutCubic = (u: number) => 1 - (1 - clamp(u)) ** 3;
export const easeOutQuad = (u: number) => 1 - (1 - clamp(u)) ** 2;
export const rad = (deg: number) => (deg * Math.PI) / 180;

/** Rotates a vector by `deg` (screen coordinates, y down, positive = clockwise like CSS rotate). */
export function rotate(x: number, y: number, deg: number): [number, number] {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return [x * c - y * s, x * s + y * c];
}

/** Deterministic random numbers: the same seed always gives the same sequence. */
export function seeded(seed: number) {
  let a = (seed * 2654435761 + 0x6d2b79f5) | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- colour ----------

/** Mixes two colours in sRGB (u = 0 gives a, 1 gives b). */
export function mix(a: string, b: string, u: number): string {
  if (u <= 0) return a;
  if (u >= 1) return b;
  const ca = colorToRgb(a);
  const cb = colorToRgb(b);
  if (!ca || !cb) return u < 0.5 ? a : b;
  const c = ca.map((v, i) => Math.round(lerp(v, cb[i], u) * 255));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

/** The measured reds, or the album accent when "Use album colours" is on. */
export const red = (s: Stage, hex: string) => (s.album ? s.album.accent : hex);
/** The measured golds, or the album's secondary colour when "Use album colours" is on. */
export const gold = (s: Stage, hex: string) => (s.album ? s.album.secondary : hex);
