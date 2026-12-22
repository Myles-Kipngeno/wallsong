import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import "@fontsource/inter/800.css";
import "@fontsource/inter/300.css";
import "./LyricGlobe.css";
import { buildTimedLines, type LyricLineIn, type TimedLine } from "../lib/wordTiming";
import { emitLyricWord } from "../lib/lyricEvents";

// The lyric globe.
//
// The whole song is one ribbon of words wrapped round a glass sphere, about
// one lap per band: when a band is full the ribbon carries on one band lower,
// starting right below where the last band ended. The sphere turns as one
// solid ball, always the same way, snapping to each word as it is sung, and
// rolls up a band when the singing moves onto the next band. On top of that
// the ball tumbles: its axis slowly tips and leans (never repeating), so the
// bands slant, curve into the glass and curl round the rim, and the ball keeps
// drifting a little even on a held note.
//
// Words are placed with CSS 3D transforms written straight to the DOM, one
// letter at a time so each word bends round the ball and its letters go over
// the edge one by one. The spin is a single rotation on the container, so
// while a band is being sung the only per-frame writes are that rotation and
// the fades of letters passing the rim. React re-renders only when the singing
// moves to another band.

export interface LyricGlobeProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Ghost text in the core of the globe, such as the album name. */
  label?: string;
  /** Optional bass level 0..1, read every frame, brightens the rim. */
  getPulse?: () => number;
  /** Sphere radius in px. Defaults to 38% of the shorter screen side. */
  radius?: number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
}

/** Angle between bands, in radians (about 20 degrees). */
const BAND = 0.35;
/** Bands drawn above and below the one being sung. */
const REACH = 3;
const FONT_RATIO = 0.155;
const PERSPECTIVE_RATIO = 3.2;
const FONT_FAMILY = "Inter, system-ui, sans-serif";
/** Gaps, in em: between words, and the wider one between lyric lines. */
const WORD_GAP = 0.36;
const LINE_GAP = 1.25;
/** How much of a full lap a band may fill before the ribbon drops a band. */
const LAP_FILL = 0.94;
/** Spring rates (per second): sideways snap to each word, and band roll. */
const SPIN_RATE = 11;
const ROLL_RATE = 6;
/** Spin speed, in radii per second, above which words start to smear. */
const SMEAR_FROM = 1.2;
/** Brightness of a band by how many bands it is from the sung one. */
const FADE_STEPS = [1, 0.55, 0.25, 0.1, 0];
/**
 * The tumble, measured from the reference video: the ball's axis leans
 * (bands slant up to the right by up to ~20 degrees, then level out) and tips
 * toward the viewer (bands curve into a U and curl up round the rim). Each is a
 * sum of slow sines with unrelated periods so the motion never visibly loops.
 * Values are radians; periods are seconds.
 */
const LEAN = { base: -0.13, waves: [[0.17, 13.7, 1.3], [0.07, 7.1, 0.2]] } as const;
const TIP = { base: -0.17, waves: [[0.2, 11.3, 0.6], [0.08, 5.9, 2.1]] } as const;
/** Small drift that is not compensated, so the sung word wanders a little. */
const WANDER_X = [[0.09, 6.7, 0.9], [0.04, 3.1, 0]] as const;
const WANDER_Y = [[0.05, 4.3, 0.4]] as const;

/**
 * Each word is drawn as a row of flat pieces, each set against the ball at its
 * own longitude, so the word bends round the sphere instead of sticking out
 * past the rim as one flat card. This is the widest a piece may be, in
 * radians; 0 means one piece per letter.
 */
const PIECE_MAX = 0.2;
/** The words' letter-spacing in the CSS, in em, so pieces land where the letters would. */
const TRACKING = -0.015;

type WordState = "idle" | "past" | "now" | "next";

interface RibbonPiece {
  text: string;
  /** Longitude of the piece's centre, radians. */
  theta: number;
}

interface RibbonWord {
  text: string;
  start: number;
  end: number;
  band: number;
  /** Longitude of the word's centre on the ribbon, radians, never wraps. */
  theta: number;
  pieces: RibbonPiece[];
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measure(text: string, fontSize: number): number {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx) return text.length * fontSize * 0.6;
  measureCtx.font = `800 ${fontSize}px ${FONT_FAMILY}`;
  return measureCtx.measureText(text).width;
}

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
function letters(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text);
}

/**
 * Cut a word centred at longitude `centre` into pieces no wider than
 * PIECE_MAX. Positions come from measuring the text before each piece, so
 * kerning and tracking match the word drawn whole.
 */
function cutWord(text: string, centre: number, fontSize: number, R: number): RibbonPiece[] {
  const marks = letters(text);
  if (marks.length < 2) return [{ text, theta: centre }];
  const track = TRACKING * fontSize;
  const widthOf = (from: number, to: number) =>
    measure(marks.slice(from, to).join(""), fontSize) + (to - from - 1) * track;
  const full = widthOf(0, marks.length);
  const pieces: RibbonPiece[] = [];
  let from = 0;
  for (let to = 1; to <= marks.length; to++) {
    const last = to === marks.length;
    if (!last && widthOf(from, to + 1) / R <= PIECE_MAX) continue;
    const left = from ? widthOf(0, from) + track : 0;
    const mid = left + widthOf(from, to) / 2 - full / 2;
    pieces.push({ text: marks.slice(from, to).join(""), theta: centre + mid / R });
    from = to;
  }
  return pieces;
}

/** Lay the whole song out as one ribbon and cut it into bands. */
function buildRibbon(lines: TimedLine[], fontSize: number, R: number): RibbonWord[] {
  const lap = 2 * Math.PI * R * LAP_FILL;
  const out: RibbonWord[] = [];
  let s = 0; // px along the ribbon
  let bandStart = 0;
  let band = 0;
  for (const line of lines) {
    if (!line.words.length) {
      // Instrumental marker in the LRC: leave a little breathing room.
      if (out.length) s += LINE_GAP * fontSize;
      continue;
    }
    line.words.forEach((word, wi) => {
      const w = measure(word.text, fontSize);
      const gap = out.length === 0 ? 0 : (wi === 0 ? LINE_GAP : WORD_GAP) * fontSize;
      if (s + gap + w - bandStart > lap && s > bandStart) {
        band += 1;
        bandStart = s + gap;
      }
      const theta = (s + gap + w / 2) / R;
      out.push({ text: word.text, start: word.start, end: word.end, band, theta, pieces: cutWord(word.text, theta, fontSize, R) });
      s += gap + w;
    });
  }
  return out;
}

/** Index of the last word that has started by `t`, or -1. */
function wordAt(words: RibbonWord[], t: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].start <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function smoothstep(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function wave(waves: readonly (readonly [number, number, number])[], t: number): number {
  let v = 0;
  for (const [amp, period, phase] of waves) v += amp * Math.sin((2 * Math.PI * t) / period + phase);
  return v;
}

function fadeByDistance(d: number): number {
  const i = Math.min(FADE_STEPS.length - 2, Math.floor(d));
  const f = Math.min(1, d - i);
  return FADE_STEPS[i] + (FADE_STEPS[i + 1] - FADE_STEPS[i]) * f;
}

function useScreenRadius(fixed?: number): number {
  const pick = () => Math.round(Math.min(window.innerWidth, window.innerHeight) * 0.38);
  const [r, setR] = useState(fixed ?? pick());
  useEffect(() => {
    if (fixed) {
      setR(fixed);
      return;
    }
    const onResize = () => setR(pick());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fixed]);
  return r;
}

function useFontReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true;
    document.fonts
      .load(`800 40px Inter`)
      .catch(() => undefined)
      .then(() => alive && setReady(true));
    return () => {
      alive = false;
    };
  }, []);
  return ready;
}

export function LyricGlobe({ lines, getTime, label, getPulse, radius, songEnd }: LyricGlobeProps) {
  const R = useScreenRadius(radius);
  const fontReady = useFontReady();
  const fontSize = Math.round(R * FONT_RATIO);
  const perspective = R * PERSPECTIVE_RATIO;
  // A sphere seen in perspective looks slightly bigger than its radius.
  const rimRadius = (R * perspective) / Math.sqrt(perspective * perspective - R * R);

  const timed = useMemo(() => buildTimedLines(lines, songEnd), [lines, songEnd]);
  // fontReady is a dependency so widths are measured again once Inter loads.
  const ribbon = useMemo(() => buildRibbon(timed, fontSize, R), [timed, fontSize, R, fontReady]);

  const bandOf = (k: number) => (k < 0 ? 0 : ribbon[k]?.band ?? 0);
  // The band being sung; decides which bands are mounted.
  const [center, setCenter] = useState(() => bandOf(wordAt(ribbon, getTime())));

  const reducedMotion = useRef(false);
  useEffect(() => {
    const q = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => (reducedMotion.current = q.matches);
    update();
    q.addEventListener("change", update);
    return () => q.removeEventListener("change", update);
  }, []);

  const spaceEl = useRef<HTMLDivElement>(null);
  const glowEl = useRef<HTMLDivElement>(null);
  const wordEls = useRef(new Map<number, HTMLSpanElement>());

  const motion = useRef({
    announced: -1,
    spin: 0,
    roll: center,
    fresh: true,
    last: performance.now(),
    spinCss: "",
    tip: NaN,
    smear: -1,
    pulse: -1,
    states: new Map<number, WordState>(),
    /** Last opacity written to each piece of a word. */
    opacity: new Map<number, string[]>(),
    transform: new Map<number, string>(),
  });

  // New song or new layout: jump straight to where playback is.
  useEffect(() => {
    const m = motion.current;
    m.fresh = true;
    m.spinCss = "";
    m.tip = NaN;
    m.smear = -1;
    m.states.clear();
    m.opacity.clear();
    m.transform.clear();
    setCenter(bandOf(wordAt(ribbon, getTime())));
  }, [ribbon, getTime]);

  // A freshly mounted span has no inline styles, so forget what was last
  // written for it and let the next frame write everything.
  const setWordRef = useCallback((i: number) => (el: HTMLSpanElement | null) => {
    const m = motion.current;
    m.states.delete(i);
    m.opacity.delete(i);
    m.transform.delete(i);
    if (el) wordEls.current.set(i, el);
    else wordEls.current.delete(i);
  }, []);

  useEffect(() => {
    let raf = 0;
    const m = motion.current;

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!ribbon.length) return;
      const dt = Math.min(0.1, Math.max(0, (now - m.last) / 1000));
      m.last = now;
      const t = getTime();

      const k = wordAt(ribbon, t);
      const focus = ribbon[Math.max(0, k)];
      const active = k >= 0 && t < ribbon[k].end ? k : -1;
      if (active >= 0 && active !== m.announced) {
        m.announced = active;
        // The word's own span has no box (display: contents): its last piece marks its top-right corner.
        emitLyricWord(ribbon[active].text, wordEls.current.get(active)?.lastElementChild ?? null, { settleMs: 140 });
      }
      const band = focus.band;

      // Snap sideways to the word being sung; roll to its band. Seeks and
      // song changes jump instead of spinning through half the song.
      if (m.fresh || Math.abs(focus.theta - m.spin) > Math.PI || Math.abs(band - m.roll) > REACH) {
        m.spin = focus.theta;
        m.roll = band;
        m.fresh = false;
      }
      const spinBefore = m.spin;
      m.spin += (focus.theta - m.spin) * (1 - Math.exp(-dt * SPIN_RATE));
      m.roll += (band - m.roll) * (1 - Math.exp(-dt * ROLL_RATE));
      if (Math.abs(focus.theta - m.spin) < 0.0005) m.spin = focus.theta;
      if (Math.abs(band - m.roll) < 0.002) m.roll = band;

      const mid = Math.round(m.roll);
      if (mid !== center) setCenter(mid);

      // The tumble. `tip` is folded into every word's latitude AND undone by
      // the ball's pitch, so the band being sung stays at the front while the
      // bands around it curve; `lean` rolls the whole ball about the view axis.
      const secs = now / 1000;
      const still = reducedMotion.current;
      const tip = still ? 0 : Math.round((TIP.base + wave(TIP.waves, secs)) / 0.002) * 0.002;
      const lean = still ? 0 : LEAN.base + wave(LEAN.waves, secs);
      const wanderX = still ? 0 : wave(WANDER_X, secs);
      const pitch = tip + (still ? 0 : wave(WANDER_Y, secs));
      const view = m.spin + wanderX;

      const space = spaceEl.current;
      if (space) {
        if (tip !== m.tip) {
          m.tip = tip;
          space.style.setProperty("--tip", `${tip.toFixed(3)}rad`);
        }
        const spinCss =
          `rotateZ(${lean.toFixed(4)}rad) rotateX(${pitch.toFixed(4)}rad) rotateY(${(-view).toFixed(4)}rad)`;
        if (spinCss !== m.spinCss) {
          m.spinCss = spinCss;
          space.style.transform = spinCss;
        }
        // Fast snaps smear the words sideways, like the blur in the video.
        const speed = dt > 0 ? (Math.abs(m.spin - spinBefore) / dt) : 0; // radii per second
        const smear = Math.min(12, Math.round(Math.max(0, speed - SMEAR_FROM) / 0.35) * 2);
        if (smear !== m.smear) {
          m.smear = smear;
          space.style.setProperty("--smear", `${smear}px`);
          space.style.setProperty("--smear-a", smear ? "0.24" : "0");
        }
      }

      for (const [i, el] of wordEls.current) {
        const word = ribbon[i];
        if (!word) continue;
        const lat = (word.band - m.roll) * BAND;
        const b = lat + tip;
        const poleFade = 1 - smoothstep(0.5, 1.15, Math.abs(lat));
        const bandFade = fadeByDistance(Math.abs(word.band - m.roll));

        let state: WordState = "idle";
        if (word.band === band) state = i === active ? "now" : i <= k ? "past" : "next";
        if (m.states.get(i) !== state) {
          m.states.set(i, state);
          el.dataset.state = state;
        }

        // Each piece fades on its own, so a word half way over the edge keeps
        // the letters still in front and loses the ones that have gone round.
        let written = m.opacity.get(i);
        if (!written) m.opacity.set(i, (written = []));
        let shown = false;
        const kids = el.children;
        for (let j = 0; j < word.pieces.length && j < kids.length; j++) {
          // Which way the piece faces after the tumble: 1 straight at us, -1 away.
          const facing =
            Math.sin(b) * Math.sin(pitch) + Math.cos(b) * Math.cos(word.pieces[j].theta - view) * Math.cos(pitch);
          // Letters stay readable until they are almost edge-on, then sink into
          // the rim (the shade overlay in the CSS darkens them on the way out).
          const front = smoothstep(-0.04, 0.2, facing);
          const back = facing < 0 ? 0.03 * smoothstep(0, 0.6, -facing) : 0;
          // Only touch the DOM when something visibly changed.
          const opacity = (Math.max(front, back) * bandFade * poleFade).toFixed(2);
          if (opacity !== "0.00") shown = true;
          if (written[j] !== opacity) {
            written[j] = opacity;
            (kids[j] as HTMLElement).style.opacity = opacity;
          }
        }
        if (!shown) continue;
        const lift = state === "now" ? R * 0.03 : 0;
        // The word's latitude and height go in custom properties its pieces
        // inherit (each piece has its own longitude); the CSS transform adds the
        // shared --tip (and shrinks each piece by the cosine of its true
        // latitude, like lettering painted on a real globe), so the tumble
        // costs one write on the container.
        const place = `${(-lat).toFixed(4)}|${(R + lift).toFixed(1)}`;
        if (m.transform.get(i) !== place) {
          m.transform.set(i, place);
          el.style.setProperty("--wx", `${(-lat).toFixed(4)}rad`);
          el.style.setProperty("--wz", `${(R + lift).toFixed(1)}px`);
        }
      }

      if (glowEl.current) {
        const p = getPulse ? Math.round(Math.min(1, Math.max(0, getPulse())) * 20) / 20 : 0;
        if (p !== m.pulse) {
          m.pulse = p;
          glowEl.current.style.opacity = String(0.25 + p * 0.75);
        }
      }
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [ribbon, R, center, getTime, getPulse]);

  if (!ribbon.length) return null;

  const visible: number[] = [];
  ribbon.forEach((word, i) => {
    if (Math.abs(word.band - center) <= REACH) visible.push(i);
  });

  return (
    <div
      className="lyric-globe"
      style={{
        width: rimRadius * 2,
        height: rimRadius * 2,
        perspective: `${perspective}px`,
        fontSize: `${fontSize}px`,
      }}
    >
      <div className="lyric-globe__glass" />
      <div className="lyric-globe__glow" ref={glowEl} />
      {label ? (
        <div className="lyric-globe__label" style={{ fontSize: `${Math.round(R * 0.07)}px` }}>
          {label}
        </div>
      ) : null}
      <div className="lyric-globe__space" ref={spaceEl}>
        {visible.map((i) => (
          <span className="lyric-globe__word" key={i} data-state="idle" ref={setWordRef(i)}>
            {ribbon[i].pieces.map((piece, j) => (
              <span className="lyric-globe__piece" key={j} style={{ "--wy": `${piece.theta.toFixed(4)}rad` } as CSSProperties}>
                {piece.text}
              </span>
            ))}
          </span>
        ))}
      </div>
      <div className="lyric-globe__shade" />
      <div className="lyric-globe__rim" />
    </div>
  );
}
