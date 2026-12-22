import { useEffect, useMemo, useRef, useState } from "react";
import "@fontsource/inter/800.css";
import "./LyricDepth.css";
import { buildTimedLines, type LyricLineIn } from "../lib/wordTiming";
import { groupFast } from "../lib/wordGroups";
import { emitLyricWord } from "../lib/lyricEvents";

// The "Depth" lyric style: a tunnel of words, one word at a time.
//
// The word being sung sits big and sharp just below the middle of the screen.
// The next few words wait behind it, smaller, higher and staggered left and
// right. On each new word the camera moves forward one step: the current word
// rushes past the viewer (growing, blurring and dropping off the bottom) and
// the next word steps up into its place.
//
// Beats: word changes snap to the nearest detected beat when one falls just
// before or after the word's estimated start, so the motion locks to the music
// even though LRCLIB only times whole lines. Every beat also gives the scene a
// small push forward.
//
// Words are positioned once in 3D; each frame writes one camera transform, the
// beat push, and the fade/blur of the handful of words in view.

export interface LyricDepthProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  /** Bass level 0..1, read every frame. Used to find beats if getBeatCount is missing. */
  getPulse?: () => number;
  /** Optional counter from the native beat detector: increments on every beat. */
  getBeatCount?: () => number;
  /** Track length in seconds, so the last line knows when to stop. */
  songEnd?: number;
}

/** Current word's type size as a share of screen height. */
const FONT_RATIO = 0.13;
/** Where the current word sits on screen (share of width / height). */
const ANCHOR_X = 0.5;
const ANCHOR_Y = 0.56;
/** Perspective distance as a share of screen height; words are one step deep each. */
const PERSPECTIVE_RATIO = 0.85;
/** How far each upcoming word sits above the last, in em at depth 0 (about 1 em on screen for the next word). */
const RISE_EM = 2.3;
/** Sideways zig-zag of words, in em at depth 0. */
const STAGGER_MIN = 0.9;
const STAGGER_MAX = 2.4;
/** The camera follows most of each word's sideways offset, so words land in slightly different spots. */
const FOLLOW_X = 0.75;
/** Step forward to the next word: fast start, soft landing. Matched to the clip,
 *  where the new word is about 0.75x, 0.85x, 0.9x, 1x on the frames after a change. */
const STEP_MS = 220;
/** The word that was just sung flies past on its own, slower clock: about 1.2x, 1.6x,
 *  2.2x, 3.5x on the frames after a change, smearing and gone by the fifth frame. */
const FLY_MS = 185;
/** While a word is held the camera creeps this far toward the next one, so it never stops dead. */
const CREEP = 0.07;
/** Beat snap window around a word's estimated start (seconds): a word may move this much
 *  earlier or later to land on a beat or half-beat. */
const SNAP_EARLY = 0.1;
const SNAP_LATE = 0.14;
/** Every word stays put at least this long (ms) so quick words still land. */
const MIN_HOLD_MS = 130;
/** Brightness of upcoming words by how many steps away they are. */
const AHEAD_FADE = [1, 0.72, 0.45, 0.2, 0];
/** Words drawn behind and ahead of the current one. */
const BEHIND = 2;
const AHEAD = 4;
/** Beat push: extra scale at the moment of a beat, and how fast it settles (per second). */
const PUNCH_SCALE = 0.045;
const PUNCH_DECAY = 9;

interface DepthWord {
  text: string;
  start: number;
  /** Sideways offset in px at depth 0. */
  x: number;
}

/** Longest run of fast words shown as one. */
const MAX_GROUP_CHARS = 15;

/** Small deterministic hash so each word keeps its spot between renders. */
function rand(i: number): number {
  let h = Math.imul(i + 1, 2654435761) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

function smoothstep(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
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

/** Index of the last word that has started by `t`, or -1. */
function wordAt(words: DepthWord[], t: number): number {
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

export function LyricDepth({ lines, getTime, getPulse, getBeatCount, songEnd }: LyricDepthProps) {
  const { h: H } = useScreenSize();
  const fontSize = Math.round(H * FONT_RATIO);
  const P = H * PERSPECTIVE_RATIO;
  const D = P; // one step back halves a word's size
  const rise = RISE_EM * fontSize;

  const words = useMemo<DepthWord[]>(() => {
    const out: DepthWord[] = [];
    const timed = buildTimedLines(lines, songEnd);
    for (const [n, line] of timed.entries()) {
      // Fast words travel together, so each stop lasts long enough to read.
      const groups = groupFast(line.words, timed[n + 1]?.time ?? line.end + 2, MAX_GROUP_CHARS, 4);
      for (const g of groups) {
        const w = { text: line.words.slice(g.first, g.last + 1).map((x) => x.text).join(" "), start: line.words[g.first].start };
        const i = out.length;
        // Alternate sides, with the odd repeat, so the stream zig-zags.
        const side = (i % 2 === 0 ? 1 : -1) * (rand(i * 7 + 3) < 0.22 ? -1 : 1);
        const amount = STAGGER_MIN + (STAGGER_MAX - STAGGER_MIN) * rand(i);
        out.push({ text: w.text, start: w.start, x: side * amount * fontSize });
      }
    }
    return out;
  }, [lines, songEnd, fontSize]);

  const [current, setCurrent] = useState(0);
  const currentRef = useRef(0);
  const stageEl = useRef<HTMLDivElement>(null);
  const spaceEl = useRef<HTMLDivElement>(null);
  const wordEls = useRef(new Map<number, HTMLSpanElement>());

  const motion = useRef({
    k: 0,
    kf: 0,
    creep: 0,
    from: 0,
    stepStart: -1,
    last: performance.now(),
    punch: 0,
    pulseAvg: 0,
    pulsePeak: 0,
    pulseArmed: true,
    lastBeatAt: -1e9,
    beatCount: -1,
    /** Recent gaps between beats (ms), to learn the tempo. */
    gaps: [] as number[],
    period: 0,
    css: "",
    stageCss: "",
    fresh: true,
    view: new Map<number, string>(),
    /** When each recently sung word started flying past (performance.now ms). */
    departed: new Map<number, number>(),
  });

  // New song: start at the word being sung now, with no step animation.
  useEffect(() => {
    const m = motion.current;
    m.fresh = true;
    m.view.clear();
    m.departed.clear();
  }, [words]);

  useEffect(() => {
    let raf = 0;
    const m = motion.current;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const space = spaceEl.current;
      const stage = stageEl.current;
      if (!space || !stage || !words.length) return;
      const dt = Math.min(0.1, Math.max(0, (now - m.last) / 1000));
      m.last = now;
      const t = getTime();

      // ---- Beat detection: the native detector's counter if we have it,
      // otherwise a rising edge in the bass level.
      let beat = false;
      if (getBeatCount) {
        const c = getBeatCount();
        if (m.beatCount >= 0 && c !== m.beatCount) beat = true;
        m.beatCount = c;
      } else if (getPulse) {
        // A beat is a sharp rise well above the running level, scaled to how loud
        // the bass has been lately, so it works at any volume.
        const p = Math.min(1, Math.max(0, getPulse()));
        m.pulseAvg += (p - m.pulseAvg) * (1 - Math.exp(-dt * 3));
        m.pulsePeak = Math.max(p, m.pulsePeak * Math.exp(-dt * 0.5));
        const swing = m.pulsePeak - m.pulseAvg;
        if (m.pulseArmed && p - m.pulseAvg > Math.max(0.06, 0.4 * swing) && now - m.lastBeatAt > 180) {
          beat = true;
          m.pulseArmed = false;
        }
        if (p < m.pulseAvg + 0.2 * swing) m.pulseArmed = true;
      }
      if (beat) {
        const gap = now - m.lastBeatAt;
        if (gap > 220 && gap < 1300) {
          m.gaps.push(gap);
          if (m.gaps.length > 8) m.gaps.shift();
          const sorted = [...m.gaps].sort((a, b) => a - b);
          m.period = m.gaps.length >= 3 ? sorted[sorted.length >> 1] : 0;
        }
        m.lastBeatAt = now;
        if (!still.matches) m.punch = 1;
      }
      // Music with no pulse for a while: forget the tempo and just follow the words.
      if (now - m.lastBeatAt > 1500) {
        m.period = 0;
        m.gaps.length = 0;
      }
      m.punch *= Math.exp(-dt * PUNCH_DECAY);

      // ---- Which word to show. Seeks and song changes jump; otherwise step
      // one word at a time, on a beat if one lands near the word's start.
      const due = Math.max(0, wordAt(words, t));
      if (m.fresh || due > m.k + 2 || due < m.k - 1) {
        m.k = due;
        m.kf = due;
        m.creep = 0;
        m.stepStart = -1;
        m.fresh = false;
        m.departed.clear();
      } else if (m.k + 1 < words.length && (m.stepStart < 0 || now - m.stepStart >= MIN_HOLD_MS)) {
        // When the next word is due, on this page's clock.
        const nextAt = now + (words[m.k + 1].start - t) * 1000;
        let go = now >= nextAt;
        if (m.period > 0) {
          // Land on the beat grid: the beat or half-beat nearest to when the word is due,
          // if one is close enough; a kick heard just before that also counts.
          const half = m.period / 2;
          const grid = m.lastBeatAt + Math.round((nextAt - m.lastBeatAt) / half) * half;
          const shift = grid - nextAt;
          const target = shift >= -SNAP_EARLY * 1000 && shift <= SNAP_LATE * 1000 ? grid : nextAt;
          go = now >= target || (beat && now >= nextAt - SNAP_EARLY * 1000 && target - now < 70);
        }
        if (go) {
          m.from = m.kf + m.creep;
          m.creep = 0;
          m.departed.set(m.k, now);
          m.k += 1;
          m.stepStart = now;
          emitLyricWord(words[m.k].text, wordEls.current.get(m.k) ?? null, { settleMs: 120, place: "side" });
        }
      }
      // Creep: how far into the current word we are, eased, as a small push toward the next.
      const cur = words[m.k];
      const nxt = words[m.k + 1];
      const held = cur && nxt ? Math.min(1, Math.max(0, (t - cur.start) / Math.max(0.15, nxt.start - cur.start))) : 0;
      m.creep += (CREEP * held - m.creep) * (1 - Math.exp(-dt * 6));
      if (still.matches) {
        // Reduced motion: words swap in place, no flight or creep.
        m.kf = m.k;
        m.creep = 0;
        m.stepStart = -1;
        m.departed.clear();
      } else if (m.stepStart >= 0) {
        const p = Math.min(1, (now - m.stepStart) / STEP_MS);
        m.kf = m.from + (m.k - m.from) * easeOutCubic(p);
        if (p >= 1) m.stepStart = -1;
      } else {
        m.kf = m.k;
      }
      if (m.k !== currentRef.current) {
        currentRef.current = m.k;
        setCurrent(m.k);
      }
      const kf = m.kf + m.creep;

      // ---- Camera: forward one step per word, following part of each word's sideways offset.
      const i0 = Math.floor(kf);
      const f = kf - i0;
      const xa = words[i0]?.x ?? 0;
      const xb = words[Math.min(words.length - 1, i0 + 1)]?.x ?? xa;
      const camX = (xa + (xb - xa) * f) * FOLLOW_X;
      const css = `translate3d(${(-camX).toFixed(1)}px, ${(kf * rise).toFixed(1)}px, ${(kf * D).toFixed(1)}px)`;
      if (css !== m.css) {
        m.css = css;
        space.style.transform = css;
      }
      const punch = m.punch < 0.01 ? 0 : m.punch;
      const stageCss = `scale(${(1 + PUNCH_SCALE * punch).toFixed(4)})`;
      if (stageCss !== m.stageCss) {
        m.stageCss = stageCss;
        stage.style.transform = stageCss;
        stage.style.setProperty("--punch", punch.toFixed(2));
      }

      // ---- Words: upcoming ones fade with distance; the one rushing past
      // grows, smears downward and fades out before it reaches the camera.
      for (const [i, el] of wordEls.current) {
        const rel = i - kf;
        let opacity: number;
        let blur = 0;
        let streak = 0;
        const flewAt = m.departed.get(i);
        if (rel >= 0 || i === m.k) {
          const a = Math.min(AHEAD_FADE.length - 2, Math.floor(Math.max(0, rel)));
          opacity = AHEAD_FADE[a] + (AHEAD_FADE[a + 1] - AHEAD_FADE[a]) * Math.min(1, Math.max(0, rel) - a);
          // Back in the tunnel (after a seek): put a word that was flying past back in its spot.
          if (el.dataset.fly === "1") {
            el.dataset.fly = "0";
            el.style.transform = baseTransform(i);
          }
        } else if (flewAt !== undefined) {
          // Its own flight: r is how far it has come toward the camera (1 = at the camera).
          const r = Math.min(0.92, (now - flewAt) / FLY_MS);
          opacity = 1 - smoothstep(0.42, 0.86, r);
          // Blur is in the word's own space, so perspective scales it up as it nears.
          blur = Math.min(8, r * 12);
          streak = Math.min(1, r * 2.4);
          // Place it r steps in front of the camera, whatever the camera is doing.
          const push = r - (kf - i);
          el.style.transform = baseTransform(i, push);
          el.dataset.fly = "1";
          if (opacity < 0.01) m.departed.delete(i);
        } else {
          opacity = 0;
        }
        const v = `${opacity.toFixed(2)}|${blur.toFixed(1)}|${streak.toFixed(2)}`;
        if (m.view.get(i) !== v) {
          m.view.set(i, v);
          el.style.opacity = opacity.toFixed(2);
          // Fully faded words are hidden so nothing is drawn at or behind the camera.
          el.style.visibility = opacity < 0.01 ? "hidden" : "visible";
          el.style.filter = blur > 0.3 ? `blur(${blur.toFixed(1)}px)` : "none";
          // Motion streak: faint copies trailing above the word as it drops past.
          el.style.textShadow =
            streak > 0.02
              ? [0.08, 0.16, 0.26, 0.38]
                  .map((o, n) => `0 ${(-o * streak).toFixed(3)}em 0 rgba(255,255,255,${(0.42 - n * 0.09).toFixed(2)})`)
                  .join(", ")
              : "";
          el.dataset.now = i === m.k && Math.abs(rel) < 0.5 ? "1" : "0";
        }
      }
    };

    /** A word's resting spot in the tunnel, optionally pushed `push` steps toward the camera. */
    const baseTransform = (i: number, push = 0) =>
      `translate(-50%, -50%) translate3d(${words[i].x.toFixed(1)}px, ${((-i + push) * rise).toFixed(1)}px, ${((-i + push) * D).toFixed(1)}px)`;

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [words, getTime, getPulse, getBeatCount, rise, D]);

  if (!words.length) return null;

  const visible: number[] = [];
  for (let i = Math.max(0, current - BEHIND); i <= Math.min(words.length - 1, current + AHEAD); i++) visible.push(i);

  return (
    <div
      className="lyric-depth"
      style={{ perspective: `${P}px`, perspectiveOrigin: `${ANCHOR_X * 100}% ${ANCHOR_Y * 100}%` }}
    >
      <div className="lyric-depth__stage" ref={stageEl} style={{ transformOrigin: `${ANCHOR_X * 100}% ${ANCHOR_Y * 100}%` }}>
        <div className="lyric-depth__space" ref={spaceEl}>
          {visible.map((i) => (
            <span
              key={i}
              className="lyric-depth__word"
              data-now="0"
              ref={(el) => {
                if (el) wordEls.current.set(i, el);
                else {
                  wordEls.current.delete(i);
                  motion.current.view.delete(i);
                }
              }}
              style={{
                left: `${ANCHOR_X * 100}%`,
                top: `${ANCHOR_Y * 100}%`,
                fontSize: `${fontSize}px`,
                transform: `translate(-50%, -50%) translate3d(${words[i].x.toFixed(1)}px, ${(-i * rise).toFixed(1)}px, ${(-i * D).toFixed(1)}px)`,
              }}
            >
              {words[i].text}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
