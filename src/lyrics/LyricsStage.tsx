import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { LyricStyle } from "../lib/settings";
import { currentLineIndex } from "../lib/lrc";
import { wordsSung, type TimedLine } from "../lib/syllableTiming";
import { iconGoesFirst, wordIcon, WORD_ICON_PATHS, type WordIconId } from "./wordIcons";
import { beat, BeatTracker, WordStepper } from "../lib/beat";
import { subscribeFrame } from "../lib/frame";
import { emitLyricWord, type LyricWordOptions } from "../lib/lyricEvents";
import { emojiFor } from "./emoji";
import { MotionStage, isMotionStyle, type MotionMode, type MotionOptions } from "./transitions";
import "./lyrics.css";

/**
 * Draws synced lyrics. The classic styles below get the lines (with estimated
 * word times), which line is being sung, how many of its words have been sung
 * so far, and the song clock (for styles that time things between words, like
 * Roll). Cascade, Tape, Orbit, Slam and Mixed are time-driven and drawn by
 * MotionStage (./transitions). The line-by-line style (Stack) is LyricRise
 * (src/lyrics/rise), drawn by the wallpaper itself.
 *
 * Both stages run the shared beat engine (src/lib/beat.ts): word changes land on
 * the nearest beat or half-beat, kicks give the word being sung a small push,
 * and each new word is announced for the emoji layer (src/lib/lyricEvents.ts).
 */

export interface StyleProps {
  lines: TimedLine[];
  index: number;
  sung: number;
  /** Song time for the lyrics (offset and reading lead applied), snapped to the beat like `index` and `sung`. */
  timeMs: () => number;
}

/** Same layout for the same line every time (positions, angles). */
function seeded(seed: number) {
  let a = seed + 0x6d2b79f5;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sungWords = (line: TimedLine | undefined, sung: number) => (line ? line.words.slice(0, sung) : []);
const clean = (w: string) => w.replace(/[.,!?;:"“”]+$/g, "");

// ---------- Drop: sung words fall in and pile up, one per row. ----------

function Drop({ lines, index, sung }: StyleProps) {
  // The pile keeps the last five words so it never runs into the player bar.
  const words = sungWords(lines[index], sung).slice(-5);
  return (
    <section className="ly ly-drop" key={index}>
      {words.map((w, i) => {
        const len = clean(w.text).length || 1;
        const size = Math.max(0.55, Math.min(1.5, 4.2 / Math.sqrt(len + 1)));
        return (
          <span key={i} className="ly-drop-word" style={{ "--s": size } as CSSProperties} data-now={i === words.length - 1 || undefined}>
            {clean(w.text)}
          </span>
        );
      })}
    </section>
  );
}

// ---------- Scrawl: marker writing on the wall, the last few lines stay up. ----------

function Scrawl({ lines, index, sung }: StyleProps) {
  const shown = [index - 2, index - 1, index].filter((i) => i >= 0 && lines[i]?.text);
  return (
    <section className="ly ly-scrawl">
      {shown.map((i) => {
        const r = seeded(i * 97);
        const words = i === index ? sungWords(lines[i], sung) : lines[i].words;
        const style = {
          "--x": `${12 + r() * 52}vw`,
          "--y": `${36 + ((i % 3) * 14 + r() * 6)}vh`,
          "--rot": `${(r() - 0.5) * 14}deg`,
          opacity: i === index ? 1 : i === index - 1 ? 0.55 : 0.25,
        } as CSSProperties;
        return (
          <p key={i} className="ly-scrawl-line" style={style}>
            {words.map((w, j) => (
              <span key={j} className="ly-scrawl-word" data-now={(i === index && j === words.length - 1) || undefined}>
                {w.text}{" "}
              </span>
            ))}
          </p>
        );
      })}
    </section>
  );
}

// ---------- Sweep: the word being sung, huge, wiping in. ----------

function Sweep({ lines, index, sung }: StyleProps) {
  const line = lines[index];
  const word = line?.words[Math.max(0, sung - 1)];
  return (
    <section className="ly ly-sweep">
      {word && sung > 0 && (
        <p key={`${index}-${sung}`} className="ly-sweep-word" data-now>
          {clean(word.text)}
        </p>
      )}
      <p className="ly-sweep-line">{line?.text}</p>
    </section>
  );
}

// ---------- Tube: an old TV, scanlines and colour fringes. ----------

function Tube({ lines, index, sung }: StyleProps) {
  const line = lines[index];
  return (
    <section className="ly ly-tube">
      <div className="ly-tube-screen">
        <p className="ly-tube-text" key={index}>
          {sungWords(line, sung).map((w, i) => (
            <span key={i} data-now={i === sung - 1 || undefined}>
              {w.text}{" "}
            </span>
          ))}
          <span className="ly-tube-cursor">▌</span>
        </p>
      </div>
    </section>
  );
}

// ---------- Lens: the sung word bulges as if seen through a fisheye. ----------

function Lens({ lines, index, sung }: StyleProps) {
  const word = clean(lines[index]?.words[Math.max(0, sung - 1)]?.text ?? "");
  const letters = [...word];
  const mid = (letters.length - 1) / 2;
  return (
    <section className="ly ly-lens">
      {sung > 0 && (
        <p className="ly-lens-word" key={`${index}-${sung}`} data-now>
          {letters.map((ch, i) => {
            const d = mid === 0 ? 0 : Math.abs(i - mid) / (mid + 0.5);
            const bulge = 1.55 - d * d * 0.85;
            return (
              <span key={i} style={{ "--b": bulge.toFixed(3), "--sk": `${((i - mid) / (mid + 1)) * -8}deg` } as CSSProperties}>
                {ch}
              </span>
            );
          })}
        </p>
      )}
    </section>
  );
}

// ---------- Stretch: tall, warped letters that keep wobbling. ----------

function Stretch({ lines, index, sung }: StyleProps) {
  const words = sungWords(lines[index], sung).slice(-2);
  return (
    <section className="ly ly-stretch" key={index}>
      {words.map((w, i) => (
        <p key={`${sung}-${i}`} className="ly-stretch-word" data-now={i === words.length - 1 || undefined}>
          {[...clean(w.text)].map((ch, j) => (
            <span key={j} style={{ "--d": `${j * 90}ms` } as CSSProperties}>
              {ch}
            </span>
          ))}
        </p>
      ))}
    </section>
  );
}

// ---------- Stars: each word a star, joined in order; a reticle on the word being sung. ----------

function Stars({ lines, index, sung }: StyleProps) {
  const nodes = useMemo(() => {
    const out: Array<{ text: string; x: number; y: number; line: number; word: number; big: boolean }> = [];
    for (let li = Math.max(0, index - 1); li <= index; li++) {
      const line = lines[li];
      if (!line) continue;
      const r = seeded(li * 131 + 7);
      line.words.forEach((w, wi) => {
        const big = clean(w.text).length >= 6 && r() > 0.55;
        out.push({ text: clean(w.text), x: 16 + r() * 68, y: 40 + r() * 34, line: li, word: wi, big });
      });
    }
    return out;
  }, [lines, index]);
  const visible = nodes.filter((n) => n.line < index || n.word < sung);
  const active = visible[visible.length - 1];
  return (
    <section className="ly ly-stars">
      <svg className="ly-stars-lines" viewBox="0 0 100 100" preserveAspectRatio="none">
        {visible.slice(1).map((n, i) => {
          const a = visible[i];
          return <line key={i} x1={a.x} y1={a.y} x2={n.x} y2={n.y} className={n.line < index ? "old" : ""} />;
        })}
      </svg>
      {visible.map((n, i) => (
        <span
          key={`${n.line}-${n.word}`}
          className={`ly-star${n === active ? " active" : ""}${n.line < index ? " old" : ""}${n.big ? " big" : ""}`}
          style={{ left: `${n.x}vw`, top: `${n.y}vh` }}
          data-now={n === active || undefined}
        >
          <i className="ly-star-dot" />
          {n.text}
          {n === active && <i className="ly-star-reticle" aria-hidden="true" key={i} />}
        </span>
      ))}
    </section>
  );
}

// ---------- Chat: lines arrive as messages, alternating sides. ----------

function Chat({ lines, index, sung }: StyleProps) {
  const first = Math.max(0, index - 4);
  const shown = lines.slice(first, index + 1).map((l, k) => ({ line: l, i: first + k })).filter((x) => x.line.text);
  const typing = sung === 0 && lines[index]?.text;
  return (
    <section className="ly ly-chat">
      {shown.map(({ line, i }) => {
        const mine = i % 2 === 1;
        const words = i === index ? sungWords(line, sung) : line.words;
        if (i === index && !words.length) return null;
        return (
          <div key={i} className={`ly-bubble${mine ? " mine" : ""}${i === index ? " now" : ""}`}>
            {i === index ? (
              <>
                {words
                  .slice(0, -1)
                  .map((w) => `${w.text} `)
                  .join("")}
                <span className="ly-bubble-word" data-now>
                  {words[words.length - 1].text}
                </span>
              </>
            ) : (
              words.map((w) => w.text).join(" ")
            )}
          </div>
        );
      })}
      {typing && (
        <div className={`ly-bubble typing${index % 2 === 1 ? " mine" : ""}`}>
          <i />
          <i />
          <i />
        </div>
      )}
    </section>
  );
}

// ---------- Icons: stacked words, some with a little picture; the sung word underlined. ----------

const iconFor = emojiFor;

function Icons({ lines, index, sung }: StyleProps) {
  const words = sungWords(lines[index], sung).slice(-6);
  return (
    <section className="ly ly-icons" key={index}>
      {words.map((w, i) => {
        const icon = iconFor(w.text);
        return (
          <span key={i} className={`ly-icon-word${i === words.length - 1 ? " active" : ""}`} data-now={i === words.length - 1 || undefined}>
            {clean(w.text)}
            {icon && <em className="ly-icon">{icon}</em>}
          </span>
        );
      })}
    </section>
  );
}

// ---------- Roll: one big word at a time, rolling up a column. ----------
//
// Three slots, centred: the previous word small above, the current word big, the
// next word below. The next word shows as a coloured block just before it's sung;
// then everything rolls up one slot. Each word element keeps its key (its place
// in the song) while it moves from slot to slot, so CSS transitions do the motion.

/** The next word shows as a block this long before it's sung. */
const ROLL_BLOCK_LEAD_MS = 220;
/** A word that comes this soon after the previous one skips the block and rolls twice as fast. */
const ROLL_FAST_MS = 160;
/** No new word for this long: the current word dims until the next one shows up. */
const ROLL_IDLE_MS = 3000;
/** How many recent block indices to remember (enough to cover every slot on screen). */
const ROLL_BLOCK_MEMORY = 4;

interface RollWord {
  text: string;
  startMs: number;
  icon: WordIconId | null;
  /** Starts less than ROLL_FAST_MS after the word before it. */
  fast: boolean;
}

/** The word as shown: without the brackets, quotes and punctuation around it. */
const rollText = (w: string) => w.replace(/^[(["“‘]+/, "").replace(/[)\]"”.,!?;:…]+$/, "");

/** Every word of the song in order, so line changes roll through like any other word. */
function rollWords(lines: TimedLine[]): RollWord[] {
  const out: RollWord[] = [];
  for (const line of lines) {
    for (const w of line.words) {
      const text = rollText(w.text);
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      const before = out[out.length - 1];
      out.push({ text, startMs: w.startMs, icon: wordIcon(text), fast: !!before && w.startMs - before.startMs < ROLL_FAST_MS });
    }
  }
  return out;
}

/** Index of the last word with startMs <= t, or -1 before the first. */
function rollWordAt(words: RollWord[], t: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].startMs <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

interface RollState {
  /** Word being sung (global index), -1 before the first. */
  cur: number;
  /** The next word is close enough to show. */
  next: boolean;
  /** Nothing new for a while: dim the current word. */
  idle: boolean;
  /** Words that were shown as a block in the next slot (they wipe it away as they land). */
  blocks: number[];
}

const ROLL_START: RollState = { cur: -1, next: false, idle: false, blocks: [] };

type RollSlot = "leaving" | "prev" | "current" | "next";

function RollGlyph({ word, slot, block, out, now }: { word: RollWord; slot: RollSlot; block: boolean; out?: boolean; now?: boolean }) {
  const icon = word.icon && (
    <svg className="roll-icon" viewBox="0 0 24 24" aria-hidden="true">
      {WORD_ICON_PATHS[word.icon].map((d, i) => (
        <path key={i} d={d} fillRule="evenodd" />
      ))}
    </svg>
  );
  const first = !!word.icon && iconGoesFirst(word.icon);
  return (
    <span className={`roll-word roll-${slot}${block ? "" : " noblock"}${out ? " out" : ""}`} data-now={now || undefined}>
      {first && icon}
      <span className="roll-core">
        <span className="roll-glyphs">{word.text}</span>
        <span className="roll-block" aria-hidden="true">
          {word.text}
        </span>
      </span>
      {!first && icon}
    </span>
  );
}

function Roll({ lines, timeMs }: StyleProps) {
  const words = useMemo(() => rollWords(lines), [lines]);
  const reduced = usePrefersReducedMotion();
  const [state, setState] = useState<RollState>(ROLL_START);
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    setState(ROLL_START);
  }, [words]);

  // Every frame, from the beat-snapped clock (ClassicStage), so each roll lands on the beat.
  // Nothing re-renders unless the word, the block or the idle dimming changes.
  useEffect(() => {
    const update = () => {
      const t = timeMs();
      const cur = rollWordAt(words, t);
      const upcoming = words[cur + 1];
      const next = !!upcoming && t >= upcoming.startMs - ROLL_BLOCK_LEAD_MS;
      const idle = cur >= 0 && !next && t - words[cur].startMs >= ROLL_IDLE_MS;
      const showsBlock = next && !upcoming.fast && !reduced;
      setState((s) => {
        const blocks = showsBlock && !s.blocks.includes(cur + 1) ? [...s.blocks.slice(1 - ROLL_BLOCK_MEMORY), cur + 1] : s.blocks;
        return s.cur === cur && s.next === next && s.idle === idle && s.blocks === blocks ? s : { cur, next, idle, blocks };
      });
    };
    update();
    return subscribeFrame(update);
  }, [words, timeMs, reduced]);

  // Announce each word that rolls in (not seeks) for the emoji layer; words that carry their
  // own little picture here don't get a second one.
  const said = useRef(-1);
  useLayoutEffect(() => {
    const cur = state.cur;
    const before = said.current;
    said.current = cur;
    const word = words[cur];
    if (!word || cur !== before + 1 || word.icon) return;
    // Read most of the way through the roll, then ride along for the rest of it.
    emitLyricWord(word.text, section.current?.querySelector("[data-now]") ?? null, { settleMs: 150, follow: true, place: "side" });
  }, [state.cur, words]);

  const { cur, next, idle, blocks } = state;
  const fast = cur >= 0 && words[cur]?.fast;
  const className = `ly ly-roll${fast ? " fast" : ""}${idle ? " idle" : ""}`;
  const at = (i: number) => (i >= 0 && i < words.length ? words[i] : null);

  if (reduced) {
    // No motion: each slot cross-fades from its old word to its new one.
    const items: Array<{ slot: RollSlot; i: number; out: boolean }> = [
      { slot: "prev", i: cur - 2, out: true },
      { slot: "prev", i: cur - 1, out: false },
      { slot: "current", i: cur - 1, out: true },
      { slot: "current", i: cur, out: false },
      { slot: "next", i: next ? cur + 1 : -1, out: false },
    ];
    return (
      <section className={className} ref={section}>
        {items.map(({ slot, i, out }) => {
          const word = at(i);
          return word && <RollGlyph key={`${slot}-${i}-${out ? "o" : "i"}`} word={word} slot={slot} block={false} out={out} now={slot === "current" && !out} />;
        })}
      </section>
    );
  }

  const slots: Array<[RollSlot, number]> = [
    ["leaving", cur - 2],
    ["prev", cur - 1],
    ["current", cur],
    ["next", next ? cur + 1 : -1],
  ];
  return (
    <section className={className} ref={section}>
      {slots.map(([slot, i]) => {
        const word = at(i);
        return word && <RollGlyph key={i} word={word} slot={slot} block={blocks.includes(i)} now={slot === "current"} />;
      })}
    </section>
  );
}

// The globe (src/lyrics/globe), the book (src/lyrics/book), depth (src/lyrics/depth) and the
// line-by-line style, Stack (LyricRise, src/lyrics/rise), are drawn by the wallpaper itself:
// they need the song, not these lines.
type ClassicStyle = Exclude<LyricStyle, MotionMode | "globe" | "book" | "depth" | "stack">;

const STYLES: Record<ClassicStyle, (p: StyleProps) => React.ReactElement> = {
  drop: Drop,
  scrawl: Scrawl,
  sweep: Sweep,
  tube: Tube,
  lens: Lens,
  stretch: Stretch,
  stars: Stars,
  chat: Chat,
  icons: Icons,
  roll: Roll,
};

/**
 * Where each style's emoji goes next to the sung word (src/components/LyricEmojis.tsx): beside
 * it for styles that show one big word at a time, riding along for words that move after they
 * land, and a little later for words that fly or wipe in. Roll announces its own words.
 */
const EMOJI_AT: Record<Exclude<ClassicStyle, "roll">, LyricWordOptions> = {
  drop: { settleMs: 260, follow: true },
  scrawl: { settleMs: 120 },
  sweep: { settleMs: 120, place: "side" },
  tube: {},
  lens: { settleMs: 120, place: "side" },
  // Both words are rebuilt on every word, so there's no waiting for this one to settle.
  stretch: { place: "side" },
  stars: { settleMs: 80 },
  chat: { follow: true },
  icons: { follow: true },
};

const DEFAULT_MOTION: MotionOptions = { size: 1, orbitLook: "flat", albumColours: false, accent: "#ff3d14", secondary: "#e6c02c" };

interface StageProps {
  lines: TimedLine[];
  style: Exclude<LyricStyle, "globe" | "book" | "depth" | "stack">;
  /** Song time for the lyrics (offset and reading lead already applied). */
  timeMs: () => number;
  className?: string;
  /** Text size, Orbit look and colours for the motion styles. */
  motion?: MotionOptions;
  /** Bass level 0..1, read every frame (kicks are found in it when there's no beat counter). */
  getPulse?: () => number;
  /** The native beat detector's counter: goes up by one on every kick. */
  getBeatCount?: () => number;
}

export function LyricsStage({ motion = DEFAULT_MOTION, ...props }: StageProps) {
  if (isMotionStyle(props.style)) {
    return (
      <div className={`lyrics-stage ${props.className ?? ""}`}>
        <MotionStage lines={props.lines} mode={props.style} timeMs={props.timeMs} options={motion} getPulse={props.getPulse} getBeatCount={props.getBeatCount} />
      </div>
    );
  }
  // Each style gets its own beat engine and word clock.
  return <ClassicStage key={props.style} {...props} style={props.style} />;
}

/** A word of the song for the beat engine, in seconds. */
interface StageWord {
  text: string;
  start: number;
  /** When the next word of its line starts, or the line ends. */
  end: number;
}

function stageWords(lines: TimedLine[]): StageWord[] {
  const out: StageWord[] = [];
  for (const line of lines) {
    line.words.forEach((w, i) => {
      const start = w.startMs / 1000;
      const end = Math.max(start + 0.12, (line.words[i + 1]?.startMs ?? line.endMs) / 1000);
      out.push({ text: w.text, start, end });
    });
  }
  return out;
}

/** The word being shown and how its clock runs: see `snapped`. */
interface SnapClock {
  /** A seek or a new song: the song's own time is shown as it is. */
  jump: boolean;
  /** Start of the word being shown, the song time it started showing at, and the next word's start (s). */
  start: number;
  shownAt: number;
  next: number;
}

/**
 * Song time (s) as the styles see it: the word being shown starts when the beat engine moved
 * on to it (on a beat, up to 0.1 s early or 0.14 s late), runs at the song's pace from there,
 * and never reaches the next word before the engine does. Lines start with their first word,
 * so they change on the beat too.
 */
function snapped(c: SnapClock, t: number): number {
  const tv = c.jump ? t : c.start + (t - c.shownAt);
  return Math.min(tv, c.next - 0.001);
}

/** Line styles' frame loop: the beat engine, the word being sung, the kick push and the word's progress. */
function ClassicStage({ lines, style, timeMs, getPulse, getBeatCount, className = "" }: Omit<StageProps, "style" | "motion"> & { style: ClassicStyle }) {
  const [pos, setPos] = useState({ index: -1, sung: 0 });
  const stageRef = useRef<HTMLDivElement>(null);
  const words = useMemo(() => stageWords(lines), [lines]);
  const live = useRef({ getPulse, getBeatCount });
  live.current = { getPulse, getBeatCount };
  const clock = useRef<SnapClock>({ jump: true, start: 0, shownAt: 0, next: Infinity });
  /** What the last change of word was, for the emoji announcement. */
  const change = useRef<"step" | "jump" | null>(null);
  /** The beat-snapped clock in ms, for styles that time things between words (Roll). */
  const beatTimeMs = useCallback(() => snapped(clock.current, timeMs() / 1000) * 1000, [timeMs]);

  useEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker();
    const stepper = new WordStepper();
    clock.current = { jump: true, start: 0, shownAt: 0, next: Infinity };
    let last = performance.now();
    const css = { level: "", flash: "", punch: "", p: "" };
    let nowEl: HTMLElement | null = null;
    const put = (el: HTMLElement, prop: keyof typeof css, v: string) => {
      if (css[prop] === v) return;
      css[prop] = v;
      el.style.setProperty(`--${prop}`, v);
    };

    return subscribeFrame((now) => {
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const t = timeMs() / 1000;
      const { getPulse, getBeatCount } = live.current;
      const beatNow = beats.update(now, dt, getPulse, getBeatCount);
      const changed = words.length ? stepper.update(now, t, words, beats, beatNow) : null;
      if (changed) change.current = changed;
      const w = words[stepper.k];
      if (w) clock.current = { jump: stepper.stepAt < 0, start: w.start, shownAt: stepper.shownAt, next: words[stepper.k + 1]?.start ?? Infinity };
      const tv = snapped(clock.current, t);
      const index = currentLineIndex(lines, tv * 1000);
      const sung = index >= 0 ? wordsSung(lines[index], tv * 1000) : 0;
      setPos((p) => (p.index === index && p.sung === sung ? p : { index, sung }));

      const el = stageRef.current;
      if (!el) return;
      put(el, "level", beat.level.toFixed(2));
      put(el, "flash", beat.flash.toFixed(2));
      put(el, "punch", still.matches ? "0" : beats.punch.toFixed(3));
      // How far through the word being sung (0..1), on that word's own element.
      if (!nowEl?.isConnected || !nowEl.hasAttribute("data-now")) {
        nowEl = el.querySelector<HTMLElement>("[data-now]");
        css.p = "";
      }
      if (nowEl && w) {
        const p = Math.min(1, Math.max(0, (tv - w.start) / Math.min(1.6, w.end - w.start)));
        const v = p.toFixed(2);
        if (v !== css.p) {
          css.p = v;
          nowEl.style.setProperty("--p", v);
        }
      }
    });
  }, [lines, words, timeMs]);

  // A new word was stepped to (not a seek): announce it for the emoji layer. Icons already
  // shows a little picture next to some words; those don't get a second one.
  useLayoutEffect(() => {
    const was = change.current;
    change.current = null;
    if (was !== "step" || style === "roll") return;
    const word = lines[pos.index]?.words[pos.sung - 1];
    if (!word || (style === "icons" && iconFor(word.text))) return;
    emitLyricWord(word.text, stageRef.current?.querySelector("[data-now]") ?? null, EMOJI_AT[style]);
  }, [pos, style, lines]);

  // Roll runs its own clock, so it can show the first word's block before the first line starts.
  if (pos.index < 0 && style !== "roll") return null;
  const Style = STYLES[style] ?? Drop;
  return (
    <div ref={stageRef} className={`lyrics-stage ${className}`} aria-live="polite">
      <Style lines={lines} index={pos.index} sung={pos.sung} timeMs={beatTimeMs} />
    </div>
  );
}
