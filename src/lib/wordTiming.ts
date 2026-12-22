// Word-level timing for synced lyrics.
//
// LRCLIB mostly gives one timestamp per line. The globe needs to know which
// word is being sung, so this spreads each line's words across the time it is
// likely sung for, weighted by word length. If a line carries enhanced LRC
// word stamps (<mm:ss.xx>), those are used instead.

export interface LyricLineIn {
  /** Line start in seconds. */
  time: number;
  /** Line text. May contain enhanced LRC word stamps like <01:02.30>. */
  text: string;
}

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

export interface TimedLine {
  time: number;
  end: number;
  words: TimedWord[];
}

const HAS_STAMP = /<\d+:\d+(?:\.\d+)?>/;
const STAMP = /<(\d+):(\d+(?:\.\d+)?)>/g;

/** Seconds per word when we have to guess, plus a little lead-in and tail. */
const SECS_PER_WORD = 0.42;
const LINE_PAD = 0.6;

function weight(word: string): number {
  // Letters drive how long a word takes to sing; the constant stands in for
  // the gap between words so short words don't flash past.
  const letters = word.replace(/[^\p{L}\p{N}]/gu, "").length;
  return Math.max(1, letters) + 1.6;
}

function spread(words: string[], from: number, to: number): TimedWord[] {
  const total = words.reduce((sum, w) => sum + weight(w), 0);
  const span = Math.max(0.05, to - from);
  let at = from;
  return words.map((text) => {
    const dur = (span * weight(text)) / total;
    const word = { text, start: at, end: at + dur };
    at += dur;
    return word;
  });
}

function splitWords(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function fromStamps(line: LyricLineIn, next: number): TimedWord[] {
  const chunks: { at: number; text: string }[] = [];
  let cursor = 0;
  let at = line.time;
  for (const m of line.text.matchAll(STAMP)) {
    const before = line.text.slice(cursor, m.index);
    if (before.trim()) chunks.push({ at, text: before });
    at = Number(m[1]) * 60 + Number(m[2]);
    cursor = (m.index ?? 0) + m[0].length;
  }
  const tail = line.text.slice(cursor);
  if (tail.trim()) chunks.push({ at, text: tail });

  const out: TimedWord[] = [];
  chunks.forEach((chunk, i) => {
    const until = chunks[i + 1]?.at ?? Math.min(next, chunk.at + 1.5);
    out.push(...spread(splitWords(chunk.text), chunk.at, until));
  });
  return out;
}

/**
 * Turn timed lines into timed words. `songEnd` (seconds) lets the last line
 * know when the track finishes; without it the last line gets a guess.
 */
export function buildTimedLines(lines: LyricLineIn[], songEnd?: number): TimedLine[] {
  const sorted = [...lines].sort((a, b) => a.time - b.time);
  return sorted.map((line, i) => {
    const next = sorted[i + 1]?.time ?? songEnd ?? line.time + 8;
    const gap = Math.max(0.25, next - line.time);

    let words: TimedWord[];
    if (HAS_STAMP.test(line.text)) {
      words = fromStamps(line, next);
    } else {
      const tokens = splitWords(line.text);
      // Cap the guess so a line before a long instrumental doesn't crawl.
      const sung = Math.min(gap * 0.92, tokens.length * SECS_PER_WORD + LINE_PAD);
      words = tokens.length ? spread(tokens, line.time, line.time + sung) : [];
    }
    const end = words.length ? words[words.length - 1].end : line.time;
    return { time: line.time, end, words };
  });
}

/** Index of the line playing at `t`, or -1 before the first line. */
export function lineAt(lines: TimedLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}
