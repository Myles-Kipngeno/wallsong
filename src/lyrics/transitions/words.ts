import type { TimedLine } from "../../lib/syllableTiming";

/**
 * Word timing for the motion styles. Lines come from timeWords() (src/lib/syllableTiming.ts),
 * which uses per-word times when a line has them and otherwise spreads the line across
 * its words by syllable count. Everything here is in seconds.
 */

/** After the last word of a passage stops, it stays on screen this long (s); a longer gap counts as "no lyrics". */
export const LINGER = 2;

export interface Word {
  i: number;
  text: string;
  start: number;
  end: number;
  line: number;
  /** Position in its line (0-based) and how many words the line has. */
  pos: number;
  n: number;
  isLineStart: boolean;
  isLineEnd: boolean;
  /** Starts after LINGER or more of no lyrics (or after an empty break line). */
  afterGap: boolean;
}

export interface LineInfo {
  index: number;
  start: number;
  end: number;
  /** First word index, and how many words (0 for an empty break line). */
  first: number;
  count: number;
}

export interface Timeline {
  words: Word[];
  lines: LineInfo[];
  /** Song time (s) after which nothing is drawn any more. */
  end: number;
}

export function buildTimeline(lines: TimedLine[]): Timeline {
  const words: Word[] = [];
  const infos: LineInfo[] = [];
  let breakSincePrev = false;
  lines.forEach((line, li) => {
    const lineStart = line.timeMs / 1000;
    const nextStart = lines[li + 1] ? lines[li + 1].timeMs / 1000 : Infinity;
    const lineEnd = Math.min(line.endMs / 1000, nextStart);
    const first = words.length;
    const n = line.words.length;
    if (n === 0) breakSincePrev = true;
    line.words.forEach((w, pos) => {
      const start = w.startMs / 1000;
      const end = pos + 1 < n ? line.words[pos + 1].startMs / 1000 : Math.max(lineEnd, start + 0.05);
      const prev = words[words.length - 1];
      // The song's first word counts its lead-in from 0 as the gap.
      const afterGap = prev ? breakSincePrev || start - prev.end >= LINGER : start >= LINGER;
      breakSincePrev = false;
      words.push({ i: words.length, text: w.text, start, end, line: li, pos, n, isLineStart: pos === 0, isLineEnd: pos === n - 1, afterGap });
    });
    infos.push({ index: li, start: lineStart, end: lineEnd, first, count: n });
  });
  const last = words[words.length - 1];
  return { words, lines: infos, end: last ? last.end + LINGER : 0 };
}

/** Index of the last word that has started at time t, or -1. */
export function wordAt(tl: Timeline, t: number): number {
  const w = tl.words;
  let lo = 0;
  let hi = w.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (w[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Index of the last line (including empty break lines) that has started at time t, or -1. */
export function lineAt(tl: Timeline, t: number): number {
  const l = tl.lines;
  let lo = 0;
  let hi = l.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (l[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Average seconds per word of a line. */
export function secondsPerWord(tl: Timeline, line: number): number {
  const l = tl.lines[line];
  if (!l || l.count === 0) return Infinity;
  const a = tl.words[l.first];
  const b = tl.words[l.first + l.count - 1];
  return (b.end - a.start) / l.count;
}

/** The previous word was still on screen when word c started. */
export const prevVisible = (tl: Timeline, c: number) => c > 0 && !tl.words[c].afterGap;
