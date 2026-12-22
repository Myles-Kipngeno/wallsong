import { colorToRgb } from "./palette";
import { buildTimedLines, type LyricLineIn } from "./wordTiming";

// Shared by the lyric styles drawn on a canvas (Ribbon, and the eight in
// src/lyrics/canvas): colours, phrases, and letters measured one by one.

export type Rgb = [number, number, number];

export interface RWord {
  text: string;
  start: number;
  end: number;
  phrase: number;
}

export interface Phrase {
  first: number;
  last: number;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
export function smooth(v: number): number {
  const c = clamp01(v);
  return c * c * (3 - 2 * c);
}
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
export function css(c: Rgb, a: number): string {
  return `rgba(${Math.round(clamp01(c[0]) * 255)},${Math.round(clamp01(c[1]) * 255)},${Math.round(clamp01(c[2]) * 255)},${a.toFixed(3)})`;
}
export function luminance(c: Rgb): number {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

export const WHITE: Rgb = [1, 1, 1];
export const BLACK: Rgb = [0.03, 0.02, 0.06];

/** The ribbon's satin and ink for an album colour: bright ones take dark print, the rest are deepened for white. */
export function satin(color: string): { base: Rgb; ink: Rgb } {
  let base = (colorToRgb(color) ?? [1, 0.24, 0.55]) as Rgb;
  if (luminance(base) > 0.42) return { base, ink: BLACK };
  while (luminance(base) > 0.17) base = mix(base, BLACK, 0.08);
  return { base, ink: [1, 0.99, 0.96] };
}

/** A phrase stays up about this long (s) at least, up to 1.6 times its usual length. */
const PHRASE_S = 1.25;

/** The song as words and phrases of at most about maxChars letters. */
export function buildPhrases(lines: LyricLineIn[], songEnd: number | undefined, maxChars: number): { words: RWord[]; phrases: Phrase[] } {
  const words: RWord[] = [];
  const phrases: Phrase[] = [];
  for (const line of buildTimedLines(lines, songEnd)) {
    if (!line.words.length) continue;
    const total = line.words.reduce((n, w) => n + w.text.length + 1, -1);
    // Fast lines get longer phrases, so each stays up long enough to read.
    const secs = Math.max(0.2, line.words[line.words.length - 1].end - line.words[0].start);
    const room = Math.min(maxChars * 1.6, Math.max(maxChars, (total / secs) * PHRASE_S));
    const target = total / Math.ceil(total / room);
    let first = words.length;
    let chars = 0;
    for (const w of line.words) {
      // Break where the phrase ends up closest to an even share of the line.
      if (chars > 0 && chars + w.text.length / 2 > target) {
        phrases.push({ first, last: words.length - 1 });
        first = words.length;
        chars = 0;
      }
      words.push({ text: w.text, start: w.start, end: w.end, phrase: phrases.length });
      chars += w.text.length + 1;
    }
    phrases.push({ first, last: words.length - 1 });
  }
  return { words, phrases };
}

const splitter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter() : null;
/** Scripts whose letters join up are drawn a word at a time. */
const JOINED = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Thai}\p{Script=Tamil}]/u;
export function lettersOf(text: string): string[] {
  if (JOINED.test(text)) return [text];
  return splitter ? Array.from(splitter.segment(text), (s) => s.segment) : Array.from(text);
}


/** An album colour made light enough to glow on a dark ground. */
export function bright(color: string, least = 0.34): Rgb {
  let c = (colorToRgb(color) ?? [1, 0.24, 0.55]) as Rgb;
  while (luminance(c) < least) c = mix(c, WHITE, 0.1);
  return c;
}

/** Small deterministic noise 0..1, so a song always looks the same. */
export function rand(i: number): number {
  let h = Math.imul((i | 0) + 1, 2654435761) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export interface Glyphs {
  /** Width of the whole text at 100 px. */
  w: number;
  /** Each letter: its centre from the middle of the text, and its width, at 100 px. */
  list: Array<{ ch: string; x: number; w: number }>;
}

/** Letters of a word measured in the font set by `font(100)`, kerning kept. */
export function measureGlyphs(ctx: CanvasRenderingContext2D, font: (px: number) => string, text: string): Glyphs {
  ctx.font = font(100);
  const w = ctx.measureText(text).width;
  let before = "";
  let from = 0;
  const list = lettersOf(text).map((ch) => {
    before += ch;
    const to = ctx.measureText(before).width;
    const g = { ch, x: (from + to) / 2 - w / 2, w: to - from };
    from = to;
    return g;
  });
  return { w, list };
}

/** An offscreen picture `w` x `h` CSS px, drawn once. */
export function sprite(w: number, h: number, scale: number, paint: (ctx: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.ceil(w * scale));
  c.height = Math.max(1, Math.ceil(h * scale));
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.scale(scale, scale);
    paint(ctx);
  }
  return c;
}
