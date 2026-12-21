import type { Group } from "../../lib/wordGroups";
import type { Phrase, Rgb, RWord } from "../../lib/lyricCanvas";
import { css, sprite, WHITE } from "../../lib/lyricCanvas";

/** Everything a canvas lyric style needs to draw one frame. Sizes are CSS px. */
export interface Frame {
  ctx: CanvasRenderingContext2D;
  /** Canvas pixels per CSS px (for sprites). */
  dpr: number;
  W: number;
  H: number;
  /** performance.now(), and seconds since the last frame. */
  now: number;
  dt: number;
  /** Seconds of music heard; eases to a stop when paused. For slow movement. */
  flow: number;
  words: RWord[];
  phrases: Phrase[];
  /** The word being sung. */
  k: number;
  /** False until the song's first word. */
  sung: boolean;
  /** "step": the next word just came; "jump": a seek or a new song. */
  change: "step" | "jump" | null;
  /** The words shown together as big type now: one, or a few when they're sung fast. */
  group: Group;
  groupId: number;
  groupAge: number;
  /** ms since the current word, and the current phrase, came up. */
  wordAge: number;
  phraseAge: number;
  /** A kick landed this frame; 1 on a kick, falling to 0; ms since it; how many so far. */
  kick: boolean;
  punch: number;
  kickAge: number;
  kicks: number;
  /** Bass level 0..1. */
  level: number;
  /** How hard the song hits, 0..1 (kicks a second and bass), learnt over a few seconds. */
  energy: number;
  /** 1 while someone sings, easing to 0 in long gaps. */
  open: number;
  /** Album colours light enough to glow. */
  hot: Rgb[];
  /** Over a music video: the space is lower and smaller, and grounds should be see-through. */
  onVideo: boolean;
  /** Reduced motion: no shaking, flying or flashing. */
  still: boolean;
  /** The space free of the clock, song list and player bar. */
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  /** The user's lyric font at a size, and text size setting. */
  font: (px: number) => string;
  size: number;
  /** Changes when anything measured or pre-drawn must be made again. */
  epoch: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One style. A new one is made for every song. */
export interface Painter {
  /** Longest phrase, in letters. */
  maxChars: number;
  /** Fonts to wait for, besides the user's. */
  fonts?: string[];
  /** Draws a frame; returns where the sung word is, for the emoji layer. */
  draw(f: Frame): Box | null;
}

export const anton = (px: number) => `400 ${px.toFixed(1)}px Anton, Impact, sans-serif`;
export const archivo = (px: number) => `400 ${px.toFixed(1)}px "Archivo Black", Impact, sans-serif`;
export const barlow = (px: number) => `800 ${px.toFixed(1)}px "Barlow Condensed", Impact, sans-serif`;

/** Font size at which `text` fits the box. */
export function fit(f: Frame, font: (px: number) => string, text: string, maxW: number, maxPx: number): number {
  f.ctx.font = font(100);
  return Math.min(maxPx, (maxW * 100) / Math.max(1, f.ctx.measureText(text).width));
}

export interface BlockWord {
  id: number;
  text: string;
  /** Middle of the word from the middle of the block, and its width (px). */
  x: number;
  y: number;
  w: number;
}
export interface Block {
  px: number;
  w: number;
  h: number;
  words: BlockWord[];
}

/** The current group set in capitals as big as the space allows, on one to three rows. */
export function block(f: Frame, font: (px: number) => string, maxW: number, maxH: number, maxPx: number): Block {
  const { ctx } = f;
  const list = f.words.slice(f.group.first, f.group.last + 1).map((w, i) => ({
    id: f.group.first + i,
    text: (w.text.replace(/[,.;:]+$/, "") || w.text).toUpperCase(),
  }));
  ctx.font = font(100);
  const space = ctx.measureText(" ").width * 1.1;
  const widths = list.map((w) => ctx.measureText(w.text).width);
  const total = widths.reduce((a, w) => a + w + space, -space);
  const LINE = 1.04;
  let best: { px: number; rows: number[][]; rowW: number[] } | null = null;
  for (let n = 1; n <= Math.min(3, list.length); n++) {
    const rows: number[][] = [[]];
    const rowW = [0];
    widths.forEach((w, i) => {
      const r = rows.length - 1;
      // Next row once this one has its even share.
      if (rows[r].length && rows.length < n && rowW[r] + w / 2 > total / n) {
        rows.push([i]);
        rowW.push(w);
      } else {
        rowW[r] += w + (rows[r].length ? space : 0);
        rows[r].push(i);
      }
    });
    const px = Math.min(maxPx, (maxW * 100) / Math.max(...rowW), maxH / (rows.length * LINE));
    if (!best || px > best.px * 1.04) best = { px, rows, rowW };
  }
  const { px, rows, rowW } = best!;
  const k = px / 100;
  const words: BlockWord[] = [];
  rows.forEach((row, r) => {
    let x = -rowW[r] / 2;
    for (const i of row) {
      words.push({ ...list[i], x: (x + widths[i] / 2) * k, y: (r - (rows.length - 1) / 2) * px * LINE, w: widths[i] * k });
      x += widths[i] + space;
    }
  });
  return { px, w: Math.max(...rowW) * k, h: rows.length * px * LINE, words };
}

/**
 * Letters as ready-made pictures. Drawing real text at a new size or angle makes the browser
 * shape every letter again each frame; a picture only gets moved.
 */
export class Letters {
  private pics = new Map<string, { pic: HTMLCanvasElement; w: number; h: number }>();

  /** `paint` draws the letter centred on 0,0 in a font already set to `px`. `look` names its colours. */
  get(f: Frame, font: (px: number) => string, px: number, ch: string, look: string, paint: (c: CanvasRenderingContext2D) => void) {
    const key = `${look}|${ch}`;
    let hit = this.pics.get(key);
    if (!hit) {
      f.ctx.font = font(px);
      const w = f.ctx.measureText(ch).width + px * 0.3;
      const h = px * 1.5;
      const pic = sprite(w, h, f.dpr, (c) => {
        c.font = font(px);
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.lineJoin = "round";
        c.translate(w / 2, h / 2);
        paint(c);
      });
      hit = { pic, w, h };
      this.pics.set(key, hit);
    }
    return hit;
  }

  clear() {
    this.pics.clear();
  }
}

/** The whole phrase in one small row: sung words white, the current one coloured, the rest dim. */
export function caption(f: Frame, y: number, px: number) {
  const { ctx, words, phrases, k } = f;
  const p = phrases[words[k].phrase];
  const list = words.slice(p.first, p.last + 1);
  const size = fit(f, f.font, list.map((w) => w.text).join(" "), f.w * 0.92, px);
  ctx.font = f.font(size);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const gap = ctx.measureText(" ").width;
  const widths = list.map((w) => ctx.measureText(w.text).width);
  let x = f.cx - (widths.reduce((a, w) => a + w, 0) + gap * (list.length - 1)) / 2;
  const alpha = ctx.globalAlpha;
  ctx.lineJoin = "round";
  ctx.lineWidth = size * 0.16;
  ctx.strokeStyle = "rgba(0,0,0,0.55)";
  list.forEach((w, i) => {
    const id = p.first + i;
    const on = f.sung && id <= k;
    ctx.globalAlpha = alpha * f.open * (on ? 1 : 0.6);
    ctx.strokeText(w.text, x, y);
    ctx.fillStyle = css(id === k && f.sung ? f.hot[0] : WHITE, 1);
    ctx.fillText(w.text, x, y);
    x += widths[i] + gap;
  });
  ctx.globalAlpha = alpha;
}

