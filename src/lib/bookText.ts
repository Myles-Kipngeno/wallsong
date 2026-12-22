// Text for the "book" lyric style.
//
// The lyrics are set inside a page of ordinary prose, as if printed in a
// novel. The prose below was written for Wallsong; it is deliberately quiet
// and plot-free so it never competes with the lyrics. Each song gets its own
// stable arrangement of it, seeded from the song title.

const PROSE: string[] = [
  "The lamps along the harbour came on one by one, and the water took each of them and broke it into pieces.",
  "Nobody on the street seemed to be in a hurry, though the clocks in the square had all agreed it was late.",
  "She folded the letter twice and put it back in the drawer with the others.",
  "By the time the rain eased, the gutters were running clear and the cobbles shone like the backs of beetles.",
  "A boy was selling oranges from a cart near the bridge, calling out a price that nobody ever paid.",
  "The old ferry made its last crossing of the evening with only three passengers and a dog asleep on a coil of rope.",
  "From the upper window it was possible to see most of the town, and on clear nights the lights of the next one.",
  "He kept the radio low so that it would not wake anyone, and listened mostly to the spaces between the songs.",
  "The bakery on the corner was the first building to light up each morning and the last to go dark.",
  "Somewhere a door closed, and then another, and then the house settled into the particular silence of after midnight.",
  "There were notes pencilled in the margins of every page, most of them questions nobody had answered.",
  "The wind came off the hills in the afternoon and moved through the market like a slow hand looking for something.",
  "They walked as far as the end of the pier and stood there without speaking, watching the tide decide.",
  "On the shelf above the stove sat a row of jars, each one labelled in a handwriting that had faded to brown.",
  "The train was late again, and the platform filled with people pretending not to mind.",
  "It had been a dry summer, and the river had pulled back from its banks to show stones that no one had seen in years.",
  "In the morning the fog lay so thick over the fields that the fence posts seemed to float.",
  "She counted the steps up to the attic out of habit, though she had known the number since she was six.",
  "The café kept one table by the window free for whoever arrived first, and that was usually the man with the newspaper.",
  "Every so often a gull would land on the railing, consider the crowd, and leave again unimpressed.",
  "When the power went out, the whole street seemed to lean closer together in the dark.",
  "The bells rang the quarter hour, and the sound rolled down the hill and out across the water.",
  "A single light burned in the workshop long after the rest of the yard had gone quiet.",
  "He wrote the date at the top of the page and then sat for a long time without adding anything below it.",
  "The trees along the avenue had been planted the year the bridge was finished, and they were taller than anyone expected.",
  "Through the thin wall came the sound of someone practising the same four bars of a song, over and over.",
  "The postman knew every dog on his route by name, and most of them knew his.",
  "By evening the clouds had gathered over the bay, low and heavy, and the boats came in early.",
  "Nobody could remember who had first painted the steps blue, but everyone agreed they should stay that way.",
  "The library smelled of dust and rain and the warm metal of the old radiators.",
  "She left the window open a hand's width so the room would fill with the sound of the street.",
  "At the far end of the field a tractor turned slowly, its headlights sweeping the hedge like a searchlight.",
  "The map on the wall had been drawn before the new road, and so it showed a town that no longer quite existed.",
  "They kept the photographs in a biscuit tin under the bed, sorted by no system anyone else could follow.",
  "It was the kind of quiet that made a person aware of their own breathing.",
  "Down by the station a band was setting up, testing each drum with a single careful strike.",
];

export type BookPiece =
  | { kind: "prose"; text: string; italic: boolean }
  | { kind: "lyric"; line: number };

/** Small seeded random generator so a song always gets the same page. */
function seeded(seedText: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Interleave prose and lyric lines: a run of prose, then a lyric line
 * set straight after the last sentence, then more prose, and so on. Runs vary
 * in length so the next lyric lands well off screen, several lines further down
 * the page at a different spot along the line, which is what makes the camera
 * whip. Only one lyric line is ever on screen, as in the reference.
 */
export function buildManuscript(lyricLineCount: number, seedText: string): BookPiece[] {
  const rand = seeded(seedText || "wallsong");
  let cursor = Math.floor(rand() * PROSE.length);
  const run = (min: number, max: number): string => {
    const n = min + Math.floor(rand() * (max - min + 1));
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      out.push(PROSE[cursor % PROSE.length]);
      cursor += 1 + Math.floor(rand() * 3);
    }
    return out.join(" ");
  };

  const pieces: BookPiece[] = [{ kind: "prose", text: run(4, 6), italic: false }];
  for (let line = 0; line < lyricLineCount; line++) {
    pieces.push({ kind: "lyric", line });
    pieces.push({ kind: "prose", text: run(6, 10), italic: rand() < 0.28 });
  }
  pieces.push({ kind: "prose", text: run(4, 6), italic: false });
  return pieces;
}
