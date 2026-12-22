import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "@fontsource/inter/800.css";
import "./LyricRise.css";
import { buildTimedLines, type LyricLineIn } from "../lib/wordTiming";
import { BeatTracker, WordStepper } from "../lib/beat";
import { emitLyricWord } from "../lib/lyricEvents";

// The "Rise" lyric style: lines that rise as the song goes, rebuilt.
//
// The line being sung sits just above the middle, big and bright, and fills in
// word by word as it's sung. Sung lines rise away above it, getting dimmer and
// softer; the next lines wait below. When a new line starts, every line moves
// up in a wave, each a little after the one above it, with a soft spring.
// Word changes land on the beat (shared beat engine), each kick gives the
// current line a small push and the current word a little hop, and long
// instrumental gaps show three dots that fill up until the singing comes back.
//
// Cost: rows are rendered once per song. Each frame moves the few rows near the
// current one, sets the fill of one word and the kick push.

export interface LyricRiseProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Bass level 0..1, read every frame. */
  getPulse?: () => number;
  /** Optional counter from the native beat detector: increments on every beat. */
  getBeatCount?: () => number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
}

/** Type size as a share of screen height. */
const FONT_RATIO = 0.05;
/** Where the current line's middle sits (share of screen height). */
const ANCHOR_Y = 0.46;
/** Space between lines, in em. */
const LINE_GAP_EM = 0.5;
/** Widest a line gets before wrapping (share of screen width). */
const MAX_WIDTH = 0.64;
/** The wave: each line further down starts moving this much later (ms). */
const STAGGER_MS = 55;
/** Spring for the rise: stiffness (1/s^2) and damping ratio (under 1 overshoots a little). */
const SPRING_K = 170;
const SPRING_ZETA = 0.78;
/** Silence longer than this (seconds) between lines shows the three dots. */
const GAP_DOTS = 4;
/** Kick push on the current line, and hop of the current word (em). */
const KICK_SCALE = 0.028;
const KICK_HOP_EM = 0.07;
/** Rows this far from the current one are animated; the rest just sit at their spot. */
const NEAR = 7;

interface RiseWord {
  text: string;
  start: number;
  end: number;
  row: number;
}

interface RiseRow {
  kind: "line" | "dots";
  start: number;
  end: number;
  /** Global word indices for a line row. */
  words: number[];
}

function buildRows(lines: LyricLineIn[], songEnd?: number) {
  const words: RiseWord[] = [];
  const rows: RiseRow[] = [];
  let prevEnd = 0;
  for (const line of buildTimedLines(lines, songEnd)) {
    if (!line.words.length) continue;
    if (line.time - prevEnd > GAP_DOTS) {
      rows.push({ kind: "dots", start: rows.length ? prevEnd + 0.4 : 0, end: line.time - 0.25, words: [] });
    }
    const row = rows.length;
    const ids: number[] = [];
    for (const w of line.words) {
      ids.push(words.length);
      words.push({ text: w.text, start: w.start, end: w.end, row });
    }
    rows.push({ kind: "line", start: line.time, end: line.end, words: ids });
    prevEnd = line.end;
  }
  return { words, rows };
}

function useScreenSize() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return size;
}

function distKey(d: number): string {
  return d < -3 || d > 4 ? "far" : String(d);
}

export function LyricRise({ lines, getTime, getPulse, getBeatCount, songEnd }: LyricRiseProps) {
  const { w: W, h: H } = useScreenSize();
  const fontSize = Math.round(H * FONT_RATIO);
  const { words, rows } = useMemo(() => buildRows(lines, songEnd), [lines, songEnd]);

  const rowEls = useRef<Array<HTMLDivElement | null>>([]);
  const lineEls = useRef<Array<HTMLDivElement | null>>([]);
  const kickEls = useRef<Array<HTMLDivElement | null>>([]);
  const wordEls = useRef<Array<HTMLSpanElement | null>>([]);
  const dotEls = useRef<Array<Array<HTMLSpanElement | null>>>([]);
  const live = useRef({ getTime, getPulse, getBeatCount });
  live.current = { getTime, getPulse, getBeatCount };

  // Layout: row heights and where each row sits in the stack (px from the first row).
  const layout = useRef({ heights: [] as number[], pos: [] as number[], ready: false, version: 0 });
  const measure = () => {
    const heights = rows.map((_, i) => lineEls.current[i]?.offsetHeight ?? fontSize * 1.2);
    const gap = fontSize * LINE_GAP_EM;
    const pos: number[] = [];
    let y = 0;
    for (const h of heights) {
      pos.push(y);
      y += h + gap;
    }
    layout.current = { heights, pos, ready: true, version: layout.current.version + 1 };
  };
  useLayoutEffect(() => {
    measure();
    let alive = true;
    // Text wraps differently once the font has loaded.
    document.fonts?.ready.then(() => alive && measure());
    return () => {
      alive = false;
    };
    // measure reads refs and the props below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, fontSize, W]);

  useEffect(() => {
    if (!rows.length) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker();
    const stepper = new WordStepper();
    const n = rows.length;
    const y = new Float32Array(n);
    const v = new Float32Array(n);
    const target = new Float32Array(n);
    const pendingAt = new Float64Array(n).fill(-1);
    const pendingTo = new Float32Array(n);
    const css = new Array<string>(n).fill("");
    let active = -1;
    let nowWord = -1;
    let nowCss = "";
    let kickCss = "";
    let hopCss = "";
    let last = performance.now();
    let raf = 0;
    let seenLayout = -1;

    const targetFor = (i: number, a: number) => {
      const { pos, heights } = layout.current;
      return (pos[i] ?? 0) - (pos[a] ?? 0) - (heights[a] ?? 0) / 2;
    };

    const setActive = (a: number, now: number, jump: boolean) => {
      const prev = active;
      active = a;
      for (let i = 0; i < n; i++) {
        const el = lineEls.current[i];
        if (el) el.dataset.dist = distKey(i - a);
        const to = targetFor(i, a);
        if (jump || still.matches || prev < 0 || Math.abs(a - prev) > 4) {
          y[i] = to;
          v[i] = 0;
          target[i] = to;
          pendingAt[i] = -1;
        } else {
          // The wave: the line just sung goes first, the ones below follow one by one.
          const order = Math.max(0, Math.min(8, i - a + 1));
          pendingAt[i] = now + order * STAGGER_MS;
          pendingTo[i] = to;
        }
      }
      // Kick push only on the current row.
      if (prev >= 0 && prev !== a) {
        const k = kickEls.current[prev];
        if (k) k.style.transform = "";
      }
      kickCss = "";
    };

    const setWord = (k: number) => {
      // Words before k are sung, k is being sung, the rest wait.
      const row = rows[words[k]?.row ?? 0];
      if (nowWord >= 0 && nowWord !== k) {
        const old = wordEls.current[nowWord];
        if (old) {
          old.style.removeProperty("--p");
          old.style.translate = "";
        }
      }
      nowWord = k;
      nowCss = "";
      hopCss = "";
      // Mark the words of the current row and the rows next to it.
      for (const r of [words[k]?.row - 1, words[k]?.row, words[k]?.row + 1]) {
        const rr = rows[r];
        if (!rr) continue;
        for (const g of rr.words) {
          const el = wordEls.current[g];
          if (el) el.dataset.s = g < k ? "sung" : g === k ? "now" : "todo";
        }
      }
      return row;
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!layout.current.ready) return;
      const dt = Math.min(1 / 30, Math.max(0, (now - last) / 1000));
      last = now;
      const { getTime, getPulse, getBeatCount } = live.current;
      const t = getTime();
      const beat = beats.update(now, dt, getPulse, getBeatCount);

      // Which word, and which row.
      const change = words.length ? stepper.update(now, t, words, beats, beat) : null;
      const k = stepper.k;
      if (change || nowWord < 0) {
        setWord(k);
        if (change === "step") emitLyricWord(words[k].text, wordEls.current[k] ?? null, { follow: true });
      }
      let a = words.length ? words[k].row : 0;
      // A dots row takes over during long instrumental gaps.
      const prevRow = rows[a - 1];
      if (prevRow?.kind === "dots" && t >= prevRow.start && t < prevRow.end && t < words[k].start) a -= 1;
      const nextRow = rows[a + 1];
      if (nextRow?.kind === "dots" && t >= nextRow.start && t < nextRow.end) a += 1;
      if (a !== active) setActive(a, now, change === "jump" || active < 0);
      else if (seenLayout !== layout.current.version) setActive(a, now, true);
      seenLayout = layout.current.version;

      // Fill of the word being sung.
      const w = words[k];
      if (w && rows[active]?.kind === "line") {
        const dur = Math.max(0.12, w.end - w.start);
        const p = Math.min(1, Math.max(0, (t - stepper.shownAt) / dur));
        const c = p.toFixed(3);
        if (c !== nowCss) {
          nowCss = c;
          wordEls.current[k]?.style.setProperty("--p", c);
        }
      }

      // Dots fill across the gap and breathe with the kicks.
      const ar = rows[active];
      if (ar?.kind === "dots") {
        const p = Math.min(1, Math.max(0, (t - ar.start) / Math.max(0.5, ar.end - ar.start)));
        const dots = dotEls.current[active] ?? [];
        dots.forEach((d, i) => {
          if (!d) return;
          const f = Math.min(1, Math.max(0, p * 3 - i));
          d.style.opacity = (0.3 + 0.7 * f).toFixed(2);
          d.style.transform = `scale(${(0.8 + 0.2 * f + 0.25 * beats.punch).toFixed(3)})`;
        });
      }

      // Kick push on the current row, hop on the current word.
      if (!still.matches) {
        const kc = beats.punch > 0 ? `scale(${(1 + KICK_SCALE * beats.punch).toFixed(4)})` : "";
        if (kc !== kickCss) {
          kickCss = kc;
          const el = kickEls.current[active];
          if (el) el.style.transform = kc;
        }
        const hc = beats.punch > 0 && ar?.kind === "line" ? `0 ${(-KICK_HOP_EM * beats.punch).toFixed(3)}em` : "";
        if (hc !== hopCss) {
          hopCss = hc;
          const el = wordEls.current[k];
          if (el) el.style.translate = hc;
        }
      }

      // The wave and the springs.
      const omega = Math.sqrt(SPRING_K);
      const damp = 2 * SPRING_ZETA * omega;
      for (let i = 0; i < n; i++) {
        if (pendingAt[i] >= 0 && now >= pendingAt[i]) {
          target[i] = pendingTo[i];
          pendingAt[i] = -1;
        }
        if (Math.abs(i - active) > NEAR && pendingAt[i] < 0) {
          y[i] = target[i];
          v[i] = 0;
        } else if (!still.matches) {
          const acc = SPRING_K * (target[i] - y[i]) - damp * v[i];
          v[i] += acc * dt;
          y[i] += v[i] * dt;
          if (Math.abs(target[i] - y[i]) < 0.05 && Math.abs(v[i]) < 0.5) {
            y[i] = target[i];
            v[i] = 0;
          }
        } else {
          y[i] = target[i];
        }
        const c = `translate(-50%, ${y[i].toFixed(1)}px)`;
        if (c !== css[i]) {
          css[i] = c;
          const el = rowEls.current[i];
          if (el) el.style.transform = c;
        }
      }
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [rows, words]);

  if (!rows.length) return null;

  return (
    <div className="rise" style={{ fontSize: `${fontSize}px`, ["--anchor" as string]: `${ANCHOR_Y * 100}%` }}>
      {rows.map((row, i) => (
        <div
          key={i}
          className="rise__row"
          ref={(el) => {
            rowEls.current[i] = el;
          }}
          style={{ width: `${Math.round(W * MAX_WIDTH)}px` }}
        >
          <div
            className="rise__kick"
            ref={(el) => {
              kickEls.current[i] = el;
            }}
          >
            <div
              className={row.kind === "dots" ? "rise__line rise__line--dots" : "rise__line"}
              data-dist="far"
              ref={(el) => {
                lineEls.current[i] = el;
              }}
            >
              {row.kind === "dots"
                ? [0, 1, 2].map((d) => (
                    <span
                      key={d}
                      className="rise__dot"
                      ref={(el) => {
                        (dotEls.current[i] ??= [])[d] = el;
                      }}
                    />
                  ))
                : row.words.map((g, j) => (
                    <span key={g}>
                      {j > 0 ? " " : null}
                      <span
                        className="rise__word"
                        data-s="todo"
                        data-w={words[g].text}
                        ref={(el) => {
                          wordEls.current[g] = el;
                        }}
                      >
                        {words[g].text}
                      </span>
                    </span>
                  ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
