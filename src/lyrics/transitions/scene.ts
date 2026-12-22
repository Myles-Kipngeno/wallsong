import { cascade } from "./cascade";
import { EMPTY, clamp, seeded, type FrameFn, type Scene, type Stage } from "./engine";
import { orbit } from "./orbit";
import { slam } from "./slam";
import { tape } from "./tape";
import { LINGER, lineAt, secondsPerWord, wordAt, type Timeline } from "./words";

export const MOTION_STYLES = ["cascade", "tape", "orbit", "slam", "mixed"] as const;
export type MotionMode = (typeof MOTION_STYLES)[number];
export type MotionStyleId = Exclude<MotionMode, "mixed">;

export const isMotionStyle = (s: string): s is MotionMode => (MOTION_STYLES as readonly string[]).includes(s);

const FRAMES: Record<MotionStyleId, FrameFn> = { cascade, tape, orbit, slam };

/** Mixed: lines averaging less than this many seconds per word get Cascade or Tape. */
const MIXED_FAST = 0.3;
/** Mixed: lines with at least this many words get Slam. */
const MIXED_SLAM_WORDS = 7;
/** After a passage's last word stops, the words fade over this long once LINGER has passed. */
const FADE_OUT = 0.2;

export interface Plan {
  /** The style drawing each line (null for empty break lines). */
  lineStyles: (MotionStyleId | null)[];
  /** For each word, the first word of its style's stretch. */
  seg: number[];
}

/** Mixed mode: a style for the whole line, never the same twice in a row. */
function pickMixed(tl: Timeline, line: number, prev: MotionStyleId | null): MotionStyleId {
  const n = tl.lines[line].count;
  const flip = seeded(line * 31 + 7)() < 0.5;
  const order: MotionStyleId[] =
    secondsPerWord(tl, line) < MIXED_FAST ? (flip ? ["tape", "cascade"] : ["cascade", "tape"]) : n >= MIXED_SLAM_WORDS ? ["slam", "orbit"] : ["orbit", "cascade"];
  return order.find((s) => s !== prev) ?? order[0];
}

export function makePlan(tl: Timeline, mode: MotionMode): Plan {
  let prev: MotionStyleId | null = null;
  const lineStyles = tl.lines.map((l) => {
    if (l.count === 0) return null;
    const style = mode === "mixed" ? pickMixed(tl, l.index, prev) : mode;
    prev = style;
    return style;
  });
  const seg: number[] = [];
  tl.words.forEach((w, i) => {
    const prevWord = tl.words[i - 1];
    // In Mixed every line start is a hard cut; otherwise a stretch runs until the style changes.
    const cut = !prevWord || lineStyles[w.line] !== lineStyles[prevWord.line] || (mode === "mixed" && w.line !== prevWord.line);
    seg.push(cut ? i : seg[i - 1]);
  });
  return { lineStyles, seg };
}

/** The whole picture at song time t (seconds). */
export function sceneAt(t: number, tl: Timeline, plan: Plan, stage: Stage): Scene {
  const c = wordAt(tl, t);
  if (c < 0) return EMPTY;
  const w = tl.words[c];
  // An empty break line has started: nothing on screen.
  if (lineAt(tl, t) !== w.line) return EMPTY;
  const fadeFrom = w.end + LINGER;
  if (t >= fadeFrom + FADE_OUT) return EMPTY;
  const style = plan.lineStyles[w.line];
  if (!style) return EMPTY;
  const scene = FRAMES[style]({ tl, t, c, seg: plan.seg[c], stage, lineStyles: plan.lineStyles });
  const fade = 1 - clamp((t - fadeFrom) / FADE_OUT);
  // Keys carry the style, so a Mixed style switch never matches nodes (no blur across the cut).
  for (const it of scene.items) {
    it.key = `${style}:${it.key}`;
    it.opacity *= fade;
  }
  return scene;
}
