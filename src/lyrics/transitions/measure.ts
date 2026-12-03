import type { FontSpec } from "./engine";

/** Text metrics per 1 px of font size. */
export interface Metrics {
  /** Advance width including letter-spacing (as the DOM lays it out). */
  w: number;
  /** Ink above / below the baseline for this text. */
  asc: number;
  desc: number;
}

const cache = new Map<string, Metrics>();
let ctx: CanvasRenderingContext2D | null = null;

export const fontCss = (f: FontSpec, px: number) => `${f.italic ? "italic " : ""}${f.weight} ${px}px "${f.family}", sans-serif`;

export function metrics(text: string, f: FontSpec): Metrics {
  const key = `${f.family}|${f.weight}|${f.italic ? 1 : 0}|${f.ls}|${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  ctx ??= document.createElement("canvas").getContext("2d");
  let m: Metrics;
  if (!ctx) {
    m = { w: text.length * 0.6, asc: 0.72, desc: 0.02 };
  } else {
    ctx.font = fontCss(f, 100);
    const t = ctx.measureText(text);
    m = {
      w: t.width / 100 + f.ls * [...text].length,
      asc: t.actualBoundingBoxAscent / 100,
      desc: t.actualBoundingBoxDescent / 100,
    };
  }
  cache.set(key, m);
  return m;
}

const baselines = new Map<string, number>();

export function clearMetrics() {
  cache.clear();
  baselines.clear();
}

/**
 * Where the browser puts the baseline, below the centre of the line box, per px of font size.
 * Measured in the DOM (a zero-height inline block sits on the baseline), because canvas font
 * metrics don't always match the ascent/descent layout uses.
 */
function baselineRatio(f: FontSpec): number {
  const key = `${f.family}|${f.weight}|${f.italic ? 1 : 0}|${f.lh}`;
  const hit = baselines.get(key);
  if (hit !== undefined) return hit;
  const PX = 200;
  const box = document.createElement("div");
  box.style.cssText = `position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font:${f.italic ? "italic " : ""}${f.weight} ${PX}px/${f.lh} "${f.family}", sans-serif;`;
  box.textContent = "H";
  const mark = document.createElement("span");
  mark.style.cssText = "display:inline-block;width:1px;height:0;vertical-align:baseline;";
  box.appendChild(mark);
  document.body.appendChild(box);
  const b = box.getBoundingClientRect();
  const r = (mark.getBoundingClientRect().top - b.top - b.height / 2) / PX;
  box.remove();
  baselines.set(key, r);
  return r;
}

/** How far the baseline sits below the centre of a text element's line box, in px. */
export function baselineBelowCentre(_text: string, f: FontSpec, size: number): number {
  return baselineRatio(f) * size;
}
