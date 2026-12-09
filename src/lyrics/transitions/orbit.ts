import { easeOutCubic, easeOutQuad, gold, lerp, mix, red, type DrawItem, type FontSpec, type FrameFn, type Stage } from "./engine";
import { baselineBelowCentre, metrics } from "./measure";
import { prevVisible, type Timeline } from "./words";

/**
 * Orbit (video 3, 7.3–9.9 s flat look; 1.9–4.4 s deep look). A drum of words: the previous
 * word small and gold above, the current word huge and red, the next word small gold italic
 * below. Each new word turns the drum one notch with a vertical smear.
 */

const FONT: FontSpec = { family: "Rubik", weight: 900, ls: -0.025, lh: 1 };
const ITALIC: FontSpec = { ...FONT, italic: true };
const RED = "#FF3D14";
const GOLD = "#E6C02C";
const LABEL = [244, 220, 179] as const; // #F4DCB3
const DEEP_FIRST = "#EBD3B0";
const DEEP_BROWN = "#4A2A12";
const LABEL_PAD: [number, number, number, number] = [0.02, 0.16, 0.06, 0.16];

/** Slots −2 … +2: gone over the top, previous, current, next, waiting below. */
const SLOT_Y = [-1.3, -0.75, 0, 0.65, 1.25];
const SLOT_RX = [75, 18, 0, -18, -75];
const SLOT_S = [0.3, 0.42, 1, 0.37, 0.3];
const SLOT_O = [0, 1, 1, 1, 0];
const MOVE = 0.1;
const WHIP = 0.07;
const SLASH_AT = [0.12, 0.16, 0.2];

interface Look {
  y: number;
  rx: number;
  s: number;
  o: number;
  color: string;
  italic: boolean;
  label: number;
}

/** How `word` looks while `c` is the current word. */
function look(tl: Timeline, c: number, word: number, s: Stage): Look {
  const k = word - c;
  const slot = Math.max(0, Math.min(4, k + 2));
  const wd = tl.words[word];
  const cur = tl.words[c];
  const deep = s.orbitLook === "deep";
  // The next word is shown only within the same line; words further out are hidden.
  const shown = Math.abs(k) <= 2 && (k <= 0 || wd.line === cur.line) && (k >= 0 || word >= c - 2);
  let color = k === 0 ? red(s, deep && wd.isLineStart ? DEEP_FIRST : RED) : gold(s, GOLD);
  // Deep look: the previous word is tipped back 70° and dimmed to a brown tint.
  const rx = k === -1 && deep ? 70 : SLOT_RX[slot];
  let label = 0;
  if (k === -1 && wd.isLineEnd && wd.line !== cur.line) {
    color = red(s, RED);
    label = 1;
  } else if (k === -1 && deep) {
    color = mix(gold(s, GOLD), DEEP_BROWN, 0.45);
  }
  return { y: SLOT_Y[slot], rx, s: SLOT_S[slot], o: shown ? SLOT_O[slot] : 0, color, italic: k > 0, label };
}

function text(word: number, tl: Timeline, l: Look, F: number, s: Stage, x: number, blurX = 0): DrawItem {
  const size = l.s * F;
  return {
    key: `w${word}`,
    kind: "text",
    text: tl.words[word].text,
    font: l.italic ? ITALIC : FONT,
    size,
    x,
    y: 0.57 * s.H + l.y * F,
    rotX: l.rx,
    persp: 0.6 * s.H,
    color: l.color,
    opacity: l.o,
    blurX,
    autoBlur: 10,
    label: l.label > 0.01 ? { bg: `rgba(${LABEL[0]}, ${LABEL[1]}, ${LABEL[2]}, ${l.label.toFixed(3)})`, pad: LABEL_PAD } : undefined,
    z: l.s >= 1 ? 3 : 2,
  };
}

export const orbit: FrameFn = ({ tl, t, c, seg, stage: s }) => {
  const w = tl.words[c];
  const tau = t - w.start;
  const F = 0.3 * s.H * s.size;
  const cx = 0.5 * s.W;
  const deep = s.orbitLook === "deep";
  const moving = tau < MOVE && c - 1 >= seg && prevVisible(tl, c);
  const u = easeOutQuad(tau / MOVE);
  const items: DrawItem[] = [];

  for (let word = Math.max(0, c - 3); word <= Math.min(tl.words.length - 1, c + 2); word++) {
    const now = look(tl, c, word, s);
    if (!moving) {
      if (word >= c - 2 && now.o > 0) items.push(text(word, tl, now, F, s, cx));
      continue;
    }
    // Everything turns one slot up.
    const was = look(tl, c - 1, word, s);
    const l: Look = {
      y: lerp(was.y, now.y, u),
      rx: lerp(was.rx, now.rx, u),
      s: lerp(was.s, now.s, u),
      o: lerp(was.o, now.o, u),
      color: mix(was.color, now.color, u),
      italic: u < 0.5 ? was.italic : now.italic,
      label: lerp(was.label, now.label, u),
    };
    if (l.o > 0.001) items.push(text(word, tl, l, F, s, cx));
  }

  // Deep look: the first word of each line whips in from the left.
  if (deep && w.isLineStart && tau < WHIP) {
    const i = items.findIndex((it) => it.key === `w${c}`);
    const now = look(tl, c, c, s);
    const half = (metrics(w.text, FONT).w * F) / 2;
    const x = lerp(-half, cx, easeOutCubic(tau / WHIP));
    const whip = { ...text(c, tl, now, F, s, x, 14), autoBlur: 0 };
    if (i >= 0) items[i] = whip;
    else items.push(whip);
  }

  // Three red slashes at the lower right of the current word.
  const slashes = SLASH_AT.filter((at) => tau >= at).length;
  if (slashes > 0) {
    const right = cx + (metrics(w.text, FONT).w * F) / 2;
    const baseline = 0.57 * s.H + baselineBelowCentre(w.text, FONT, F);
    for (let k = 0; k < slashes; k++) {
      items.push({
        key: `s${c}-${k}`,
        kind: "box",
        size: F,
        x: right + 0.1 * F - 0.075 * F * k,
        y: baseline - 0.1 * F + 0.075 * F * k,
        w: 0.15 * F,
        h: 0.032 * F,
        skewX: -40,
        color: red(s, RED),
        opacity: 1,
        z: 4,
      });
    }
  }

  return { items };
};
