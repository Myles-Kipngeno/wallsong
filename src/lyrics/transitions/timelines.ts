import type { TimedLine } from "../../lib/syllableTiming";
import type { MotionMode } from "./scene";

/**
 * Placeholder timelines with the same rhythm as the reference clips (made-up words,
 * not the songs' lyrics), for the debug view and the gallery tiles.
 */

type LineSpec = [words: string[], seconds: number[]];

function build(start: number, lines: LineSpec[], gap = 0): TimedLine[] {
  let t = start;
  return lines.map(([words, secs], li) => {
    const lineStart = t;
    const timed = words.map((text, i) => {
      const w = { text, startMs: Math.round(t * 1000) };
      t += secs[i];
      return w;
    });
    const line: TimedLine = { timeMs: Math.round(lineStart * 1000), text: words.join(" "), endMs: Math.round(t * 1000), words: timed };
    if (li < lines.length - 1) t += gap;
    return line;
  });
}

const each = (n: number, s: number) => Array.from({ length: n }, () => s);

export interface TestTimeline {
  label: string;
  style: MotionMode;
  lines: TimedLine[];
}

export const TIMELINES: Record<string, TestTimeline> = {
  "cascade-fast": {
    label: "Cascade · fast (8 × 0.22 s + held)",
    style: "cascade",
    lines: build(0.5, [[["neon", "rivers", "falling", "through", "silver", "window", "frames", "tonight", "forever"], [...each(8, 0.22), 0.5]]]),
  },
  "cascade-slow": {
    label: "Cascade · slow (3-word line, then 10 words)",
    style: "cascade",
    lines: build(0.5, [
      [["hold", "me", "closer"], [0.35, 0.35, 0.45]],
      [
        ["every", "little", "light", "is", "burning", "brighter", "than", "the", "morning", "sun"],
        [0.24, 0.22, 0.3, 0.2, 0.26, 0.28, 0.2, 0.21, 0.27, 0.3],
      ],
    ]),
  },
  tape: {
    label: "Tape · 8 words, line break after 7",
    style: "tape",
    lines: build(0.5, [
      [["paper", "hearts", "on", "a", "neon", "highway", "tonight"], [0.22, 0.13, 0.35, 0.18, 0.27, 0.31, 0.15]],
      [["running"], [0.3]],
    ]),
  },
  orbit: {
    label: "Orbit · 3 lines, 0.4–0.6 s",
    style: "orbit",
    lines: build(0.5, [
      [["chasing", "every", "silver", "echo", "home"], [0.45, 0.4, 0.55, 0.5, 0.6]],
      [["under", "a", "copper", "moon"], [0.5, 0.4, 0.55, 0.6]],
      [["we", "keep", "turning", "in", "the", "dark"], [0.4, 0.45, 0.6, 0.4, 0.42, 0.55]],
    ]),
  },
  slam: {
    label: "Slam · column, fast run, row, turn",
    style: "slam",
    lines: build(
      0.5,
      [
        [["glowing", "streets", "beneath", "electric", "thunder", "tonight"], each(6, 0.35)],
        [["running", "faster", "through", "endless", "shining", "silver", "corridors"], each(7, 0.15)],
        [["hey", "where", "you", "going"], each(4, 0.45)],
        [["we", "run", "the", "city", "down", "to", "the", "sea"], each(8, 0.35)],
      ],
      0.1,
    ),
  },
  mixed: {
    label: "Mixed · five lines",
    style: "mixed",
    lines: build(
      2.4,
      [
        [["sparks", "fly", "over", "the", "city", "lights"], each(6, 0.2)],
        [["somewhere", "out", "there", "a", "radio", "is", "playing", "loud"], each(8, 0.4)],
        [["only", "the", "night", "knows"], each(4, 0.5)],
        [["turn", "it", "up", "and", "let", "it", "go"], each(7, 0.2)],
        [["dancing", "on", "the", "edge", "again"], each(5, 0.45)],
      ],
      0.15,
    ),
  },
};

/** Song time (s) a timeline has finished by. */
export const timelineEnd = (lines: TimedLine[]) => (lines.length ? lines[lines.length - 1].endMs / 1000 : 0);
