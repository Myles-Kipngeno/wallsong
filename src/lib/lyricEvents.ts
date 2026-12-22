// A tiny channel between the lyric styles and anything that reacts to the word
// being sung (the emoji layer). Each style calls emitLyricWord when its current
// word changes, passing the word's element so listeners know where it is.

export interface LyricWordOptions {
  /** Wait this long (ms) before reading the position, for styles whose words fly into place. */
  settleMs?: number;
  /** Keep the emoji next to the word while it moves (styles whose lines scroll). */
  follow?: boolean;
  /** "above": over the word's top-right corner (lines of text). "side": beside it (one big word at a time). */
  place?: "above" | "side";
}

export interface LyricWordEvent extends Required<LyricWordOptions> {
  text: string;
  /** The element showing the word, for its position on screen. */
  el: Element | null;
}

type Listener = (e: LyricWordEvent) => void;
const listeners = new Set<Listener>();

export function emitLyricWord(text: string, el: Element | null, options: LyricWordOptions = {}) {
  if (!listeners.size) return;
  const e: LyricWordEvent = { text, el, settleMs: options.settleMs ?? 0, follow: options.follow ?? false, place: options.place ?? "above" };
  for (const l of listeners) l(e);
}

export function onLyricWord(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
