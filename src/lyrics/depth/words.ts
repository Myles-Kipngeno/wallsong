/* Word timing shared by the four transition styles (Cascade, Tape, Orbit, Slam).

   The styles take the same props as every other Wallsong lyric style:
     { lines, index, sung }
   - lines: the song's timed lines
   - index: the line being sung
   - sung:  how many words of that line have been sung so far

   LRCLIB only gives a time per line, so word times are spread across the line
   by syllable count. If a line already carries word times (`words`), those win. */

export type LineLike = {
  text: string;
  /** Line start. Seconds or milliseconds; the unit is detected per song. */
  time?: number;
  start?: number;
  startMs?: number;
  words?: { text: string; time?: number; start?: number }[];
};

export type FlatWord = {
  text: string;
  /** Index of the line this word belongs to. */
  line: number;
  /** Position inside its line. */
  pos: number;
  /** Start and end in seconds. */
  start: number;
  end: number;
};

const lineStart = (l: LineLike) => l.time ?? l.start ?? l.startMs ?? 0;

function syllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z']/g, "");
  if (!w) return 1;
  const groups = w.replace(/e$/, "").match(/[aeiouy]+/g);
  return Math.max(1, groups ? groups.length : 1);
}

/** Splits every line into words with estimated start/end times (seconds). */
export function flattenWords(lines: LineLike[]): { words: FlatWord[]; firstOfLine: number[] } {
  const starts = lines.map(lineStart);
  // Detect the unit: songs in ms have gaps of thousands, in seconds of single digits.
  const gaps = starts.slice(1).map((s, i) => s - starts[i]).filter((g) => g > 0).sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const scale = median > 60 ? 1 / 1000 : 1;

  const words: FlatWord[] = [];
  const firstOfLine: number[] = [];
  lines.forEach((line, li) => {
    firstOfLine.push(words.length);
    const t0 = starts[li] * scale;
    const parts = line.words?.length
      ? line.words.map((w) => w.text.trim()).filter(Boolean)
      : line.text.split(/\s+/).filter(Boolean);
    if (!parts.length) return;

    const next = li + 1 < lines.length ? starts[li + 1] * scale : t0 + parts.length * 0.45;
    // Singers rarely fill the whole gap before the next line: cap at ~0.6 s a syllable.
    const syl = parts.map(syllables);
    const totalSyl = syl.reduce((a, b) => a + b, 0);
    const span = Math.max(0.2, Math.min(next - t0, totalSyl * 0.6 + 0.4));

    const given = line.words;
    let acc = t0;
    parts.forEach((text, pos) => {
      const g = given?.[pos];
      const gt = g ? (g.time ?? g.start) : undefined;
      const start = gt !== undefined ? gt * scale : acc;
      const dur = (span * syl[pos]) / totalSyl;
      words.push({ text, line: li, pos, start, end: start + dur });
      acc += dur;
    });
    // Close word ends on the following word's start when word times were given.
    for (let i = firstOfLine[li]; i < words.length - 1; i++) {
      words[i].end = Math.min(words[i].end, words[i + 1].start);
    }
  });
  return { words, firstOfLine };
}

/** Global index of the word being sung, or -1 before the first word. */
export function currentWord(
  flat: { words: FlatWord[]; firstOfLine: number[] },
  index: number,
  sung: number,
): number {
  if (index < 0 || index >= flat.firstOfLine.length) return -1;
  const first = flat.firstOfLine[index];
  const nextFirst = index + 1 < flat.firstOfLine.length ? flat.firstOfLine[index + 1] : flat.words.length;
  const count = nextFirst - first;
  if (count <= 0) return first - 1; // empty line (instrumental): hold the previous word
  return first + Math.min(Math.max(sung, 1), count) - 1;
}

/** Average word length (seconds) of a line: used to tell fast runs from slow ones. */
export function lineWordPace(flat: { words: FlatWord[] }, line: number): number {
  const ws = flat.words.filter((w) => w.line === line);
  if (!ws.length) return 1;
  return (ws[ws.length - 1].end - ws[0].start) / ws.length;
}

/** Stable pseudo-random number in [0, 1) for a word index (same word, same look). */
export function hash01(n: number, salt = 0): number {
  let x = (n + 1) * 374761393 + salt * 668265263;
  x = (x ^ (x >>> 13)) * 1274126177;
  x = x ^ (x >>> 16);
  return (x >>> 0) / 4294967296;
}
