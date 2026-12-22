import type { TimedLine } from "./syllableTiming";

// Reading time for fast lyrics.
//
// Styles that show one big word at a time used to clear it the moment the next
// one was sung. In rap that's 0.15 s a word: gone before anyone can read it. So
// words that come faster than READ_S are shown together, as one small group that
// stays up for about that long. Slow words are still shown one by one.

/** What's on screen stays at least about this long (s). */
export const READ_S = 0.6;

export interface Group {
  first: number;
  last: number;
}

/**
 * Splits one line's words into groups. `until` is when the next line takes over (s).
 * A group only holds one word when that word has the time to itself.
 */
export function groupFast(words: Array<{ text: string; start: number }>, until: number, maxChars: number, maxWords = 5): Group[] {
  const out: Group[] = [];
  const chars = (a: number, b: number) => {
    let n = b - a;
    for (let i = a; i <= b; i++) n += words[i].text.length;
    return n;
  };
  const fits = (a: number, b: number) => b - a < maxWords && chars(a, b) <= maxChars;
  words.forEach((w, i) => {
    const g = out[out.length - 1];
    if (g && w.start - words[g.first].start < READ_S && fits(g.first, i)) g.last = i;
    else out.push({ first: i, last: i });
  });
  // The last group is cut short by the next line: join it to the one before, or share that one's words.
  const end = out[out.length - 1];
  const before = out[out.length - 2];
  if (end && before && until - words[end.first].start < READ_S) {
    if (fits(before.first, end.last)) {
      before.last = end.last;
      out.pop();
    } else {
      while (before.last > before.first && until - words[end.first].start < READ_S && fits(before.last, end.last) && before.last - before.first > end.last - end.first) {
        end.first = before.last;
        before.last--;
      }
    }
  }
  return out;
}

const lineEndS = (lines: TimedLine[], i: number) => (lines[i + 1]?.timeMs ?? lines[i].endMs + 2000) / 1000;

/** Lines with their fast words joined, for styles that show one "word" at a time. */
export function joinFast(lines: TimedLine[], maxChars: number): TimedLine[] {
  return lines.map((line, i) => ({
    ...line,
    words: groupFast(line.words.map((w) => ({ text: w.text, start: w.startMs / 1000 })), lineEndS(lines, i), maxChars, 4).map((g) => ({
      text: line.words.slice(g.first, g.last + 1).map((w) => w.text).join("\u00a0"),
      startMs: line.words[g.first].startMs,
    })),
  }));
}

/** For styles that build a line up and clear it for the next: the last word comes a little early if it would only flash. */
export function holdLast(lines: TimedLine[], holdMs = 450): TimedLine[] {
  return lines.map((line, i) => {
    const n = line.words.length;
    if (n < 2) return line;
    const latest = Math.max(line.words[n - 2].startMs + 60, lineEndS(lines, i) * 1000 - holdMs);
    if (line.words[n - 1].startMs <= latest) return line;
    return { ...line, words: [...line.words.slice(0, -1), { ...line.words[n - 1], startMs: Math.round(latest) }] };
  });
}
