import { GHOST_FRAME, clamp, easeOutCubic, gold, lerp, red, type DrawItem, type FontSpec, type FrameFn, type Stage } from "./engine";
import { metrics } from "./measure";
import { prevVisible, type Timeline } from "./words";

/**
 * Cascade (video 1, 0.3–1.9 s fast line and 11.35–13.4 s slow line).
 * A centred column: the word being sung is biggest, at the bottom; earlier words of the
 * line sit above it, smaller and gold. The whole stack is auto-fitted to the screen.
 */

const FONT: FontSpec = { family: "Jost", weight: 800, ls: -0.01, lh: 0.92 };
const PREV = ["#DFA020", "#D9A922", "#CFB13F"];
const CUR_RED: [string, string] = ["#F0782A", "#E83A17"];
const CUR_GOLD: [string, string] = ["#E3B92F", "#DE9A22"];
const AHEAD = "#E8401C";
const REL_PREV = 0.72;
const ROW_GAP = 0.06;
const MAX_ROWS = 4;
/** A next word starting sooner than this after the current one is shown early, under it. */
const LOOK_AHEAD = 0.3;
const CHANGE = 0.1;
const GHOST = 0.05;
const RISE = 0.13;

interface Row {
  word: number;
  text: string;
  rel: number;
  color?: string;
  gradient?: [string, string];
}

interface Placed extends Row {
  x: number;
  y: number;
  size: number;
}

/** The rows shown while word c is sung, top to bottom. */
function rows(tl: Timeline, c: number, s: Stage): Row[] {
  const w = tl.words[c];
  const first = tl.lines[w.line].first;
  const out: Row[] = [];
  for (let i = Math.max(first, c - (MAX_ROWS - 1)); i < c; i++) {
    out.push({ word: i, text: tl.words[i].text, rel: REL_PREV, color: gold(s, PREV[c - i - 1]) });
  }
  const next = tl.words[c + 1];
  const ahead = !!next && next.line === w.line && next.start - w.start < LOOK_AHEAD;
  const grad = ahead ? CUR_GOLD.map((g) => gold(s, g)) : CUR_RED.map((r) => red(s, r));
  out.push({ word: c, text: w.text, rel: 1, gradient: grad as [string, string] });
  if (ahead) out.push({ word: c + 1, text: next.text, rel: REL_PREV, color: red(s, AHEAD) });
  return out;
}

/** Auto-fit: total height 0.52 H, widest row ≤ 0.60 W, current word ≤ 0.30 H; centred at (0.50 W, 0.56 H). */
function layout(rs: Row[], s: Stage): Placed[] {
  let hUnits = 0;
  let wUnits = 0;
  rs.forEach((r, k) => {
    hUnits += FONT.lh * r.rel + (k > 0 ? ROW_GAP * rs[k - 1].rel : 0);
    wUnits = Math.max(wUnits, metrics(r.text, FONT).w * r.rel);
  });
  const F = Math.min((0.52 * s.H) / hUnits, (0.6 * s.W) / Math.max(wUnits, 0.01), 0.3 * s.H) * s.size;
  let top = 0.56 * s.H - (hUnits * F) / 2;
  return rs.map((r, k) => {
    if (k > 0) top += ROW_GAP * rs[k - 1].rel * F;
    const size = r.rel * F;
    const p = { ...r, x: 0.5 * s.W, y: top + (FONT.lh * size) / 2, size };
    top += FONT.lh * size;
    return p;
  });
}

function item(p: Placed, key: string, opacity: number, blurY: number, z = 2, dy = 0): DrawItem {
  return { key, kind: "text", text: p.text, font: FONT, size: p.size, x: p.x, y: p.y + dy, color: p.color, gradient: p.gradient, opacity, blurY, z };
}

export const cascade: FrameFn = ({ tl, t, c, seg, stage: s }) => {
  const w = tl.words[c];
  const tau = t - w.start;
  const now = layout(rows(tl, c, s), s);
  const sameLine = c - 1 >= seg && tl.words[c - 1].line === w.line && prevVisible(tl, c);

  // Word change in the same line: 50 ms of ghost frames, then the new layout with its blur settling.
  if (sameLine && tau < CHANGE) {
    const old = layout(rows(tl, c - 1, s), s);
    const e = easeOutCubic(tau / CHANGE);
    const ghost = tau < GHOST;
    const blurY = ghost ? 6 : 3 * (1 - easeOutCubic((tau - GHOST) / (CHANGE - GHOST)));
    const mul = ghost ? 0.5 : 1;
    const items: DrawItem[] = now.map((p) => {
      const o = old.find((q) => q.word === p.word);
      if (!o) return item(p, `w${p.word}`, mul * clamp(tau / CHANGE), blurY);
      return item({ ...p, x: lerp(o.x, p.x, e), y: lerp(o.y, p.y, e), size: lerp(o.size, p.size, e) }, `w${p.word}`, mul, blurY);
    });
    if (ghost) for (const o of old) items.push(item(o, `g${o.word}`, 0.5, 6, 1));
    return { items };
  }

  if (!sameLine) {
    // First word after a stretch of no lyrics: rises from below the bottom edge.
    if (w.afterGap && tau < RISE) {
      const top = now[0].y - (FONT.lh * now[0].size) / 2;
      const dy = (s.H - top) * (1 - easeOutCubic(tau / RISE));
      const blurY = 10 * (1 - tau / RISE);
      return { items: now.map((p) => item(p, `w${p.word}`, 1, blurY, 2, dy)) };
    }
    // Line change: a hard cut with one ghost frame of the old line.
    if (c - 1 >= seg && prevVisible(tl, c) && tau < GHOST_FRAME) {
      const old = layout(rows(tl, c - 1, s), s);
      return { items: [...old.map((o) => item(o, `g${o.word}`, 0.5, 0, 1)), ...now.map((p) => item(p, `w${p.word}`, 0.5, 0))] };
    }
  }

  return { items: now.map((p) => item(p, `w${p.word}`, 1, 0)) };
};
