import { GHOST_FRAME, easeOutQuad, gold, red, rotate, seeded, type DrawItem, type FontSpec, type FrameFn, type Stage } from "./engine";
import { baselineBelowCentre, metrics } from "./measure";
import { prevVisible, type Timeline } from "./words";

/**
 * Tape (video 1, 1.75–2.95 s). The sung word in heavy rounded type on a tilted strip of
 * orange tape; the two previous words float above the tape's left end in gold; two tick
 * marks flick out from the tape's top-right corner. Word changes are instant.
 */

const WORD: FontSpec = { family: "Nunito", weight: 900, ls: -0.01, lh: 1 };
const PREV_FONT: FontSpec = { family: "Nunito", weight: 800, ls: -0.01, lh: 1 };
const C_WORD = "#EE4A1D";
const C_TAPE = "#F6AE4A";
const C_PREV = "#E3B62E";
const C_TICK = "#E9B63A";
/** Torn ends: top-left 2% in, top-right 6% in from the right, bottom-right at full length. */
const TAPE_CLIP = "polygon(2% 0, 94% 0, 100% 100%, 0 100%)";
const PREV_ROT = -9;

interface Geo {
  text: string;
  F: number;
  cx: number;
  cy: number;
  ang: number;
  wordAng: number;
  L: number;
  h: number;
  wx: number;
  wy: number;
}

/** Tape and word placement for word c (angles and position seeded by the word index). */
function geo(tl: Timeline, c: number, s: Stage): Geo {
  const r = seeded(c);
  const ang = -(8 + 4 * r());
  const wordAng = ang + 4 + 2 * r();
  const cx = s.W * (0.5 + (r() * 2 - 1) * 0.05);
  const cy = s.H * (0.56 + (r() * 2 - 1) * 0.02);
  const F = 0.26 * s.H * s.size;
  const text = tl.words[c].text;
  const L = metrics(text, WORD).w * F + 1.6 * F;
  const h = 0.85 * F;
  // Baseline 0.15 em above the tape's bottom edge, word centred along the tape.
  const baseline = h / 2 - 0.15 * F;
  const [dx, dy] = rotate(0, baseline - baselineBelowCentre(text, WORD, F), ang);
  return { text, F, cx, cy, ang, wordAng, L, h, wx: cx + dx, wy: cy + dy };
}

function tapeItems(g: Geo, s: Stage, key: string, opacity: number, z: number): DrawItem[] {
  return [
    { key: `${key}t`, kind: "box", size: g.F, x: g.cx, y: g.cy, w: g.L, h: g.h, rot: g.ang, color: gold(s, C_TAPE), clip: TAPE_CLIP, opacity, z },
    { key: `${key}w`, kind: "text", text: g.text, font: WORD, size: g.F, x: g.wx, y: g.wy, rot: g.wordAng, color: red(s, C_WORD), opacity, z: z + 1 },
  ];
}

export const tape: FrameFn = ({ tl, t, c, seg, stage: s }) => {
  const w = tl.words[c];
  const tau = t - w.start;
  const g = geo(tl, c, s);
  const items = tapeItems(g, s, `c${c}`, 1, 1);

  // The two words before this one (even across a line break), in gold above the tape's left end.
  const before: string[] = [];
  if (prevVisible(tl, c)) {
    if (prevVisible(tl, c - 1)) before.push(tl.words[c - 2].text);
    before.push(tl.words[c - 1].text);
  }
  if (before.length) {
    const text = before.join(" ");
    const ps = 0.49 * g.F;
    const [ax, ay] = rotate(-g.L / 2 + 0.55 * g.F, -g.h / 2 - 0.05 * g.F, g.ang);
    const [ox, oy] = rotate((metrics(text, PREV_FONT).w * ps) / 2, -baselineBelowCentre(text, PREV_FONT, ps), PREV_ROT);
    items.push({ key: `p${c}`, kind: "text", text, font: PREV_FONT, size: ps, x: g.cx + ax + ox, y: g.cy + ay + oy, rot: PREV_ROT, color: gold(s, C_PREV), opacity: 1, z: 3 });
  }

  // Two tick marks flicking out of the top-right corner, 100 ms after the word lands.
  if (w.end - w.start >= 0.15 && tau > 0.1) {
    const u = easeOutQuad((tau - 0.1) / 0.07);
    const lean = 38;
    const dir: [number, number] = [Math.sin((lean * Math.PI) / 180), -Math.cos((lean * Math.PI) / 180)];
    [0.2, 0.15].forEach((len, k) => {
      const [bx, by] = rotate(0.44 * g.L + 0.03 * g.F + k * 0.12 * g.F, -g.h / 2 - 0.04 * g.F, g.ang);
      const l = len * g.F * u;
      if (l < 0.5) return;
      items.push({
        key: `k${c}-${k}`,
        kind: "box",
        size: g.F,
        x: g.cx + bx + (dir[0] * l) / 2,
        y: g.cy + by + (dir[1] * l) / 2,
        w: 0.04 * g.F,
        h: l,
        rot: lean,
        radius: 0.02 * g.F,
        color: gold(s, C_TICK),
        opacity: 1,
        z: 3,
      });
    });
  }

  // Instant change, with one ghost frame of the previous tape and word at 40% on top.
  if (c - 1 >= seg && prevVisible(tl, c) && tau < GHOST_FRAME) items.push(...tapeItems(geo(tl, c - 1, s), s, `g${c - 1}`, 0.4, 10));

  return { items };
};
