import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "@fontsource/inter/700.css";
import "./LyricBook.css";
import { buildTimedLines, lineAt, type LyricLineIn } from "../lib/wordTiming";
import { buildManuscript } from "../lib/bookText";
import { emitLyricWord } from "../lib/lyricEvents";

// The book lyric style.
//
// The lyrics are printed inside a page of prose, as if read from a novel, and
// the screen is a close-up of that page. Each lyric line sits straight after a
// sentence in bold black type; a pink highlighter sweeps behind each word as
// it is sung. While a line is sung the page drifts sideways with the singing
// and slowly zooms in, like eyes reading along. When the next line starts, the
// page whips to where that line is printed further down, with motion blur.
//
// The page is laid out once by the browser. Every frame writes one transform
// on the page, the highlight of the word being sung, and a blur only while
// whipping, so it costs almost nothing to run.

export interface LyricBookProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
  /** Anything stable per song (e.g. "artist - title"); picks the page's prose. */
  songKey?: string;
}

/** Type size as a share of screen height at full zoom (~9 lines on screen). */
const FONT_RATIO = 0.075;
/** The printed column is wider than the screen, so lines run off both sides. */
const COLUMN_RATIO = 1.55;
/** Blank paper around the column, as a share of screen width. */
const PAGE_MARGIN = 0.5;
/** Where the word being read sits on screen (share of width / height). */
const ANCHOR_X = 0.4;
const ANCHOR_Y = 0.47;
/** Slow zoom while a line is read (Ken Burns), and the dip during a whip. */
const ZOOM_FROM = 0.93;
const ZOOM_TO = 0.985;
const WHIP_DIP = 0.1;
/** How quickly the page follows the singing while a line is read (per s). */
const FOLLOW_RATE = 3.2;
/** The whip between lines. */
const WHIP_MS = 380;
const WHIP_BLUR_PX = 16;

type WordState = "next" | "now" | "past";

interface WordBox {
  x: number;
  y: number;
  w: number;
}

function easeInOutCubic(p: number): number {
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

function smooth01(p: number): number {
  const t = Math.min(1, Math.max(0, p));
  return t * t * (3 - 2 * t);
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

export function LyricBook({ lines, getTime, songEnd, songKey }: LyricBookProps) {
  const { w: W, h: H } = useScreenSize();
  const fontSize = Math.round(H * FONT_RATIO);

  // Only lines with words are printed; instrumental gaps hold on the last line.
  const sung = useMemo(
    () => buildTimedLines(lines, songEnd).filter((line) => line.words.length > 0),
    [lines, songEnd],
  );
  const pieces = useMemo(() => buildManuscript(sung.length, songKey ?? ""), [sung.length, songKey]);

  const lensEl = useRef<HTMLDivElement>(null);
  const pageEl = useRef<HTMLDivElement>(null);
  const wordEls = useRef(new Map<string, HTMLSpanElement>());
  const boxes = useRef(new Map<string, WordBox>());
  const [layoutTick, setLayoutTick] = useState(0);

  const setWordRef = useCallback((key: string) => (el: HTMLSpanElement | null) => {
    if (el) wordEls.current.set(key, el);
    else wordEls.current.delete(key);
  }, []);

  // Measure where every lyric word was printed, once per layout.
  useLayoutEffect(() => {
    let alive = true;
    const measure = () => {
      if (!alive) return;
      const map = new Map<string, WordBox>();
      for (const [key, el] of wordEls.current) {
        map.set(key, { x: el.offsetLeft, y: el.offsetTop + el.offsetHeight / 2, w: el.offsetWidth });
      }
      boxes.current = map;
      setLayoutTick((n) => n + 1);
    };
    measure();
    // Georgia is a system font on Windows; Inter loads from the bundle.
    document.fonts.ready.then(measure).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pieces, sung, fontSize, W]);

  const motion = useRef({
    announced: "",
    x: NaN,
    y: NaN,
    zoom: ZOOM_FROM,
    line: -2,
    last: performance.now(),
    whip: null as null | { start: number; fromX: number; fromY: number; fromZoom: number },
    pageCss: "",
    blur: -1,
    states: new Map<string, WordState>(),
    hl: new Map<string, string>(),
  });

  useEffect(() => {
    const m = motion.current;
    m.x = NaN;
    m.line = -2;
    m.whip = null;
    m.pageCss = "";
    m.states.clear();
    m.hl.clear();
  }, [pieces, layoutTick]);

  useEffect(() => {
    let raf = 0;
    const m = motion.current;
    const anchorX = W * ANCHOR_X;
    const anchorY = H * ANCHOR_Y;
    const colLeft = W * PAGE_MARGIN;
    const colRight = colLeft + W * COLUMN_RATIO;

    const setWord = (key: string, state: WordState, hl: number) => {
      const el = wordEls.current.get(key);
      if (!el) return;
      if (m.states.get(key) !== state) {
        m.states.set(key, state);
        el.dataset.state = state;
      }
      const v = hl.toFixed(2);
      if (m.hl.get(key) !== v) {
        m.hl.set(key, v);
        el.style.setProperty("--hl", v);
      }
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const page = pageEl.current;
      if (!page || !sung.length || !boxes.current.size) return;
      const dt = Math.min(0.1, Math.max(0, (now - m.last) / 1000));
      m.last = now;
      const t = getTime();

      // Which line and word are being sung, and how far through the word.
      const li = Math.max(0, lineAt(sung, t));
      const line = sung[li];
      let k = 0;
      while (k < line.words.length - 1 && line.words[k + 1].start <= t) k++;
      const word = line.words[k];
      const progress = t < word.start ? 0 : Math.min(1, (t - word.start) / Math.max(0.05, word.end - word.start));
      const box = boxes.current.get(`${li}:${k}`);
      if (!box) return;
      const said = `${li}:${k}`;
      if (t >= word.start && said !== m.announced) {
        const settle = m.announced.split(":")[0] === String(li) ? 0 : 260;
        m.announced = said;
        emitLyricWord(word.text, wordEls.current.get(said) ?? null, { settleMs: settle, follow: true });
      }
      const targetX = box.x + box.w * progress;
      const targetY = box.y;

      // Highlighter: earlier lines stay marked, later lines are clean. Only
      // words whose state actually changes get written.
      if (li !== m.line) {
        const jumpedFar = m.line < 0 || Math.abs(li - m.line) > 1;
        sung.forEach((l, i) => {
          if (i === li) return;
          l.words.forEach((_, wi) => setWord(`${i}:${wi}`, i < li ? "past" : "next", i < li ? 1 : 0));
        });
        // Whip to the new line (a first frame or a seek just jumps there).
        if (Number.isNaN(m.x) || jumpedFar) {
          m.x = targetX;
          m.y = targetY;
          m.zoom = ZOOM_FROM;
          m.whip = null;
        } else {
          m.whip = { start: now, fromX: m.x, fromY: m.y, fromZoom: m.zoom };
        }
        m.line = li;
      }
      line.words.forEach((w, wi) => {
        const state: WordState = wi < k || t >= w.end ? "past" : wi === k && t >= w.start ? "now" : "next";
        setWord(`${li}:${wi}`, state, state === "past" ? 1 : state === "now" ? progress : 0);
      });

      // Slow zoom across the line, like leaning in while reading.
      const lineProgress = (t - line.time) / Math.max(1, line.end - line.time + 1);
      const readZoom = ZOOM_FROM + (ZOOM_TO - ZOOM_FROM) * smooth01(lineProgress);

      let blur = 0;
      if (m.whip) {
        const p = Math.min(1, (now - m.whip.start) / WHIP_MS);
        const e = easeInOutCubic(p);
        m.x = m.whip.fromX + (targetX - m.whip.fromX) * e;
        m.y = m.whip.fromY + (targetY - m.whip.fromY) * e;
        m.zoom = m.whip.fromZoom + (readZoom - m.whip.fromZoom) * e - WHIP_DIP * Math.sin(Math.PI * p);
        blur = WHIP_BLUR_PX * Math.sin(Math.PI * p);
        if (p >= 1) m.whip = null;
      } else {
        const f = 1 - Math.exp(-dt * FOLLOW_RATE);
        m.x += (targetX - m.x) * f;
        m.y += (targetY - m.y) * f;
        m.zoom += (readZoom - m.zoom) * f;
      }

      // Keep the view inside the printed column so lines always run off both
      // edges of the screen and the page margin never shows.
      const z = m.zoom;
      const lo = colLeft + anchorX / z;
      const hi = colRight - (W - anchorX) / z;
      const viewX = lo < hi ? Math.min(hi, Math.max(lo, m.x)) : m.x;
      const css = `translate3d(${(anchorX - z * viewX).toFixed(1)}px, ${(anchorY - z * m.y).toFixed(1)}px, 0) scale(${z.toFixed(4)})`;
      if (css !== m.pageCss) {
        m.pageCss = css;
        page.style.transform = css;
      }
      const b = Math.round(blur);
      if (b !== m.blur && lensEl.current) {
        m.blur = b;
        lensEl.current.style.filter = b > 0 ? `blur(${b}px)` : "none";
      }
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [sung, W, H, getTime, layoutTick]);

  if (!sung.length) return null;

  const columnWidth = W * COLUMN_RATIO;

  return (
    <div className="lyric-book">
      <div className="lyric-book__lens" ref={lensEl}>
        <div
          className="lyric-book__page"
          ref={pageEl}
          lang="en"
          style={{ fontSize: `${fontSize}px`, width: `${columnWidth}px`, padding: `${H}px ${W * PAGE_MARGIN}px` }}
        >
          <p className="lyric-book__text">
            {pieces.map((piece, pi) =>
              piece.kind === "prose" ? (
                <span key={pi} className={piece.italic ? "lyric-book__prose is-italic" : "lyric-book__prose"}>
                  {piece.text}{" "}
                </span>
              ) : (
                <span key={pi} className="lyric-book__lyric">
                  {sung[piece.line].words.map((w, wi) => (
                    <span key={wi}>
                      <span
                        className="lyric-book__word"
                        data-state="next"
                        data-last={wi === sung[piece.line].words.length - 1 ? "" : undefined}
                        ref={setWordRef(`${piece.line}:${wi}`)}
                      >
                        {w.text}
                      </span>{" "}
                    </span>
                  ))}
                </span>
              ),
            )}
          </p>
        </div>
      </div>
      <div className="lyric-book__fade" />
    </div>
  );
}
