import { useEffect, useMemo, useRef } from "react";
import "./LyricRibbon.css";
import { BeatTracker, WordStepper } from "../lib/beat";
import { subscribeFrame } from "../lib/frame";
import { emitLyricWord } from "../lib/lyricEvents";
import { BLACK, WHITE, buildPhrases, clamp01, css, lettersOf, mix, satin, smooth } from "../lib/lyricCanvas";
import type { WordInsets } from "../lib/shelfLayout";
import type { LyricLineIn } from "../lib/wordTiming";

// The "Ribbon" lyric style: a satin ribbon in the album's colours crosses the
// screen with the lyrics printed on it.
//
// Each phrase gets its own ribbon. It sweeps in from the left while the last
// one is pulled away to the right. Its words wait faintly printed; as each is
// sung it lights up and lifts, and the satin catches the light there. Every
// kick starts a ripple at that word which runs out along the ribbon. Past the
// words the ribbon twists over, showing its darker back. When nobody sings it
// curls up into a thin thread, and unfurls for the next phrase.
//
// Two settings of the same thing: with no video the ribbon is big, centred and
// kept company by thin ribbons; over a music video it is slimmer and sits low,
// so the picture stays clear. The satin backs the words, so they read over any
// footage.
//
// Cost: one canvas, only as tall as the space the ribbon can reach, a few
// filled shapes a frame (no blur, no shadows), and no drawing while paused.

export interface LyricRibbonProps {
  lines: LyricLineIn[];
  /** Playback position in seconds. Read every animation frame. */
  getTime: () => number;
  getPulse?: () => number;
  getBeatCount?: () => number;
  songEnd?: number;
  /** Album colours; phrases take turns wearing them. */
  colors: string[];
  /** Over a music video: slimmer, and low on the screen. */
  onVideo: boolean;
  /** The music is playing; paused, the ribbon comes to rest. */
  playing: boolean;
  /** Space (px) the clock, the player bar and the song list take. */
  insets: WordInsets;
  /** Lyric font settings. */
  fontFamily: string;
  fontWeight: number;
  size: number;
}

/** Longest phrase on one ribbon (characters); longer lines take several. */
const MAX_CHARS = 26;
/** No words for this long (s): the ribbon curls up until this long before the next ones. */
const REST_AFTER_S = 1.4;
const REST_GAP_S = 3;
const WAKE_S = 0.7;
/** A phrase's ribbon sweeps in, and the last one leaves (ms). */
const IN_MS = 620;
const OUT_MS = 520;
/** A sung word lifts and settles (ms). */
const LIFT_MS = 420;
const RIPPLE_MS = 1100;
/** Enough for 60 Hz screens, and holds faster ones back. */
const MAX_FPS = 75;
/** Points along the ribbon, and colour stops across it. */
const STEPS = 80;
const STOPS = 24;

/** A phrase measured for the screen: font size and each letter's centre from the middle of the text. */
interface Layout {
  font: number;
  width: number;
  words: Array<{ x: number; w: number; glyphs: Array<{ ch: string; x: number }> }>;
}

/** One ribbon on screen. */
interface Strip {
  phrase: number;
  bornAt: number;
  leftAt: number | null;
}

export function LyricRibbon(props: LyricRibbonProps) {
  const { lines, songEnd, fontFamily, fontWeight } = props;
  const { words, phrases } = useMemo(() => buildPhrases(lines, songEnd, MAX_CHARS), [lines, songEnd]);
  const canvasEl = useRef<HTMLCanvasElement>(null);
  const wordEl = useRef<HTMLSpanElement>(null);
  const live = useRef(props);
  live.current = props;

  useEffect(() => {
    const canvas = canvasEl.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !words.length) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker(7);
    const stepper = new WordStepper();
    let layouts = new Map<number, Layout>();
    let layoutKey = "";
    let strips: Strip[] = [];
    let ripples: Array<{ x: number; at: number }> = [];
    let litAt = new Map<number, number>();
    let open = 0;
    let flow = 0;
    let speed = 1;
    let glintX: number | null = null;
    let idleKey = "";
    let place: { cy: number; video: boolean } | null = null;

    // Letters are measured, so start again once the font is really there.
    let alive = true;
    void document.fonts.load(`${fontWeight} 100px ${fontFamily}`).then(() => {
      if (alive) layoutKey = "";
    }, () => {});

    const measure = (p: number, maxW: number, maxFont: number): Layout => {
      const hit = layouts.get(p);
      if (hit) return hit;
      const phrase = phrases[p];
      ctx.font = `${fontWeight} 100px ${fontFamily}`;
      const space = Math.max(24, ctx.measureText(" ").width);
      let x = 0;
      const raw = words.slice(phrase.first, phrase.last + 1).map((w, i) => {
        if (i) x += space;
        const at = x;
        let before = "";
        const glyphs = lettersOf(w.text).map((ch) => {
          const from = ctx.measureText(before).width;
          before += ch;
          return { ch, x: at + (from + ctx.measureText(before).width) / 2 };
        });
        const width = ctx.measureText(w.text).width;
        x += width;
        return { x: at + width / 2, w: width, glyphs };
      });
      const font = Math.max(12, Math.min(maxFont, (maxW * 100) / Math.max(1, x)));
      const k = font / 100;
      const mid = x / 2;
      const out: Layout = {
        font,
        width: x * k,
        words: raw.map((w) => ({ x: (w.x - mid) * k, w: w.w * k, glyphs: w.glyphs.map((g) => ({ ch: g.ch, x: (g.x - mid) * k })) })),
      };
      layouts.set(p, out);
      return out;
    };

    const frame = (now: number, dtMs: number) => {
      const { getTime, getPulse, getBeatCount, colors, onVideo, playing, insets, size } = live.current;
      const dt = Math.min(0.1, dtMs / 1000);
      const W = window.innerWidth;
      const H = window.innerHeight;
      const still = calm.matches;
      const t = getTime();
      const beat = beats.update(now, dt, getPulse, getBeatCount);
      const change = stepper.update(now, t, words, beats, beat);
      const k = stepper.k;

      // Paused: the ribbon comes to rest, and then nothing is drawn until something changes.
      speed += ((playing && !still ? 1 : 0) - speed) * Math.min(1, dt * 3);
      const pictureKey = [W, H, onVideo, insets.top, insets.bottom, insets.left, size, colors.join(), layoutKey].join("|");
      const settled = speed < 0.01 && strips.length === 1 && now - strips[0].bornAt > IN_MS && !change && now - stepper.stepAt > LIFT_MS;
      if (settled && !playing && pictureKey === idleKey) return;
      idleKey = settled && !playing ? pictureKey : "";
      flow += dt * speed;

      // The space the ribbon has.
      const top = insets.top;
      const bottom = H - insets.bottom;
      const free = Math.max(140, bottom - top);
      const left = insets.left || W * 0.04;
      const right = W * 0.97;
      const maxFont = Math.min(free * (onVideo ? 0.2 : 0.32), W * 0.11) * size;
      const key = `${W}x${H}|${onVideo}|${size}|${insets.top},${insets.bottom},${insets.left}|ready`;
      if (key !== layoutKey) {
        layoutKey = key;
        layouts = new Map();
      }
      const maxHalf = Math.min(free * 0.34, maxFont * 0.8);
      const wantCy = onVideo ? bottom - maxHalf * 1.15 : top + free * 0.5;
      if (!place) place = { cy: wantCy, video: onVideo };
      // A video starting or ending: the ribbon glides to its other place.
      place.cy += (wantCy - place.cy) * (still ? 1 : Math.min(1, dt * 4));
      const cx = (left + right) / 2;

      // The canvas covers only what the ribbon can reach.
      const cTop = Math.max(0, Math.floor(top - free * 0.12));
      const cH = Math.ceil(Math.min(H, bottom + free * 0.12) - cTop);
      const dpr = Math.min(1.5, window.devicePixelRatio || 1);
      const pw = Math.round(W * dpr);
      const ph = Math.round(cH * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
        canvas.style.width = `${W}px`;
        canvas.style.height = `${cH}px`;
      }
      if (canvas.style.top !== `${cTop}px`) canvas.style.top = `${cTop}px`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pw, ph);
      ctx.setTransform(dpr, 0, 0, dpr, 0, -cTop * dpr);

      // A new phrase: its ribbon comes in and the old one is pulled away.
      const phraseNow = words[k].phrase;
      const current = strips[strips.length - 1];
      if (change === "jump" || !current) {
        strips = [{ phrase: phraseNow, bornAt: current ? now - IN_MS : now, leftAt: null }];
        ripples = [];
        litAt = new Map();
        glintX = null;
      } else if (current.phrase !== phraseNow) {
        current.leftAt = now;
        strips.push({ phrase: phraseNow, bornAt: now, leftAt: null });
        ripples = [];
        glintX = null;
      }
      strips = strips.filter((s) => s.leftAt === null || now - s.leftAt < OUT_MS).slice(-3);
      if (change === "step") litAt.set(k, now);

      // Curled up while nobody sings.
      const next = words[k + 1];
      const before = t < words[0].start;
      const resting = before ? words[0].start - t > WAKE_S : t > words[k].end + REST_AFTER_S && (!next || (next.start - words[k].end > REST_GAP_S && next.start - t > WAKE_S));
      open += ((resting ? 0 : 1) - open) * (still ? 1 : Math.min(1, dt * 6));

      const sung = !before;
      const here = measure(phraseNow, (right - left) * 0.9, maxFont);
      const sungX = cx + here.words[k - phrases[phraseNow].first].x;
      glintX = glintX === null ? sungX : glintX + (sungX - glintX) * Math.min(1, dt * 12);
      if (beat && !still && playing) {
        ripples.push({ x: sungX, at: now });
        if (ripples.length > 4) ripples.shift();
      }
      ripples = ripples.filter((r) => now - r.at < RIPPLE_MS);

      const wave = still ? 0.35 : 1;
      const midY = place.cy;

      /** Thin ribbons drifting around the main one (one, faint, over a video). */
      const threads = onVideo ? 1 : 3;
      for (let j = 0; j < threads; j++) {
        const { base } = satin(colors[(phraseNow + j + 1) % colors.length]);
        const amp = free * (onVideo ? 0.1 : 0.17 + j * 0.05) * wave;
        const width = (onVideo ? 3 : 4 + j * 2.5) * (H / 1080) * (1 + 0.6 * beats.punch);
        ctx.beginPath();
        for (let i = 0; i <= 60; i++) {
          const x = (i / 60) * W;
          const u = x / W;
          const y = midY + amp * Math.sin(u * (5 + j * 1.3) + flow * (0.5 + j * 0.13) + j * 2.1) + amp * 0.4 * Math.sin(u * 11 - flow * 0.4 + j);
          if (i) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
        ctx.lineWidth = width;
        ctx.strokeStyle = css(mix(base, WHITE, 0.3), onVideo ? 0.45 : 0.5);
        ctx.stroke();
      }

      for (const strip of strips) {
        const lay = measure(strip.phrase, (right - left) * 0.9, maxFont);
        const { base, ink } = satin(colors[strip.phrase % colors.length]);
        const far = mix(satin(colors[(strip.phrase + 1) % colors.length]).base, base, 0.25);
        const leaving = strip.leftAt === null ? 0 : clamp01((now - strip.leftAt) / OUT_MS);
        const come = still ? 1 : 1 - (1 - clamp01((now - strip.bornAt) / IN_MS)) ** 3;
        const head = -40 + (W + 80) * come;
        const tail = still ? -40 : -40 + (W + 80) * leaving * leaving;
        const fade = still && leaving ? 1 - leaving : 1;
        const lift = -leaving * maxHalf * 0.9;
        const unfurl = strip.leftAt === null ? 0.1 + 0.9 * smooth(open) : 1;
        const half = Math.max(5, lay.font * 0.8 * unfurl);
        const amp = lay.font * (onVideo ? 0.14 : 0.24) * wave * (1 + (1 - open) * 1.2);
        const slant = (strip.phrase % 2 ? 1 : -1) * (onVideo ? 0.012 : 0.03);
        const textHalf = lay.width / 2 + lay.font * 0.5;
        const phase = strip.phrase * 1.7;
        const isNow = strip.leftAt === null;

        const yAt = (x: number) => {
          let y = midY + lift + slant * (x - cx) + amp * (0.65 * Math.sin((x / W) * 7.5 - flow * 1.1 + phase) + 0.35 * Math.sin((x / W) * 13 + flow * 0.8 + phase));
          if (isNow)
            for (const r of ripples) {
              const age = (now - r.at) / RIPPLE_MS;
              const d = (Math.abs(x - r.x) - age * W * 0.6) / (W * 0.045);
              if (d > -3 && d < 3) y -= lay.font * 0.2 * (1 - age) ** 1.5 * Math.exp(-d * d);
            }
          return y;
        };
        /** How far the ribbon has turned over at x: flat behind the words, twisting past them. */
        const turnAt = (x: number) => {
          const d = Math.abs(x - cx) - textHalf;
          if (d <= 0) return 0;
          return smooth(d / (W * 0.12)) * (0.9 + (d / W) * 8 + 0.35 * Math.sin(flow * 0.9 + phase)) * (x < cx ? -1 : 1);
        };

        const from = Math.max(-40, tail);
        const to = Math.min(W + 40, head);
        if (to - from < 4) continue;
        const upper: number[] = [];
        const lower: number[] = [];
        const xs: number[] = [];
        for (let i = 0; i <= STEPS; i++) {
          const x = from + ((to - from) * i) / STEPS;
          const h = half * Math.cos(turnAt(x));
          const y = yAt(x);
          xs.push(x);
          upper.push(y - h);
          lower.push(y + h);
        }
        const outline = (dy: number, inset: number) => {
          ctx.beginPath();
          for (let i = 0; i <= STEPS; i++) {
            const m = ((lower[i] - upper[i]) / 2) * inset;
            if (i) ctx.lineTo(xs[i], upper[i] + m + dy);
            else ctx.moveTo(xs[i], upper[i] + m + dy);
          }
          // A cut end on screen is a swallowtail, like a real ribbon's.
          const notch = half * 0.6;
          if (to < W) ctx.lineTo(to - notch, (upper[STEPS] + lower[STEPS]) / 2 + dy);
          for (let i = STEPS; i >= 0; i--) ctx.lineTo(xs[i], lower[i] - ((lower[i] - upper[i]) / 2) * inset + dy);
          if (from > 0) ctx.lineTo(from + notch, (upper[0] + lower[0]) / 2 + dy);
          ctx.closePath();
        };
        ctx.globalAlpha = fade;

        // A soft edge of shade below, from two faint copies: lifts it off the art or the video.
        // Not behind the song list, where the ribbon itself is nearly clear.
        ctx.save();
        ctx.beginPath();
        ctx.rect(insets.left, cTop, W, cH);
        ctx.clip();
        ctx.fillStyle = "rgba(0,0,0,0.16)";
        outline(half * 0.1 + 3, 0);
        ctx.fill();
        outline(half * 0.2 + 6, 0.04);
        ctx.fill();
        ctx.restore();

        // The satin: album colour, lit by its slope, brightest at the sung word, dark where it turns over.
        const paint = ctx.createLinearGradient(0, 0, W, 0);
        const shimmer = ((flow * 0.16 + strip.phrase * 0.37) % 1.4) - 0.2;
        for (let i = 0; i <= STOPS; i++) {
          const u = i / STOPS;
          const x = u * W;
          const turn = Math.cos(turnAt(x));
          const away = clamp01((Math.abs(x - cx) - textHalf) / (W * 0.3));
          let c = mix(base, far, away * 0.8);
          const slope = (yAt(x + 8) - yAt(x - 8)) / 16;
          const light = -slope * 0.9 + 0.22 * Math.exp(-(((u - shimmer) / 0.07) ** 2));
          c = light > 0 ? mix(c, WHITE, Math.min(0.24, light)) : mix(c, BLACK, Math.min(0.35, -light));
          if (isNow && sung && glintX !== null) {
            const d = (x - glintX) / (lay.font * 1.5);
            c = mix(c, ink === BLACK ? WHITE : mix(base, WHITE, 0.6), (0.3 + 0.2 * beats.punch) * open * Math.exp(-d * d));
          }
          c = turn < 0 ? mix(c, BLACK, 0.45) : mix(c, BLACK, 0.4 * (1 - turn));
          // Quiet behind the song list, so its white text stays clear.
          const alpha = insets.left && x < insets.left ? 0.16 + 0.84 * smooth((x - insets.left * 0.86) / (insets.left * 0.14)) : 1;
          paint.addColorStop(u, css(c, alpha));
        }
        ctx.fillStyle = paint;
        outline(0, 0);
        ctx.fill();

        // A woven line just inside each edge.
        if (half > 14) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(insets.left || 0, cTop, W, cH);
          ctx.clip();
          outline(0, 0.13);
          ctx.lineWidth = Math.max(1, lay.font * 0.014);
          ctx.strokeStyle = css(ink, 0.4);
          ctx.stroke();
          ctx.restore();
        }

        // The print.
        const show = isNow ? smooth((open - 0.55) / 0.4) : 1;
        if (show < 0.02) continue;
        const first = phrases[strip.phrase].first;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.font = `${fontWeight} ${lay.font.toFixed(1)}px ${fontFamily}`;
        const baseline = lay.font * 0.35;
        const swell = beats.punch * 0.035;
        lay.words.forEach((w, wi) => {
          const id = first + wi;
          const on = sung && id <= k;
          const nowSung = on && id === k && isNow;
          const since = now - (litAt.get(id) ?? -1e9);
          w.glyphs.forEach((g, gi) => {
            const x = cx + g.x;
            if (x > head - lay.font * 0.4 || x < tail) return;
            // Letters light and lift one after another across the word.
            const age = still ? 1 : clamp01((since - gi * 22) / LIFT_MS);
            const up = Math.sin(Math.PI * Math.sqrt(age));
            const lit = on ? smooth(age * 5) : 0;
            const s = 1 + 0.13 * up + (nowSung ? 0.03 + swell : 0);
            const y = yAt(x);
            const a = Math.atan2(yAt(x + 6) - yAt(x - 6), 12);
            const cos = Math.cos(a) * s * dpr;
            const sin = Math.sin(a) * s * dpr;
            const spread = nowSung ? (g.x - w.x) * (0.03 + swell) : 0;
            ctx.setTransform(cos, sin, -sin, cos, (x + spread) * dpr, (y - lay.font * 0.1 * up - cTop) * dpr);
            ctx.globalAlpha = fade * show * (0.52 + 0.48 * lit);
            ctx.fillStyle = css(ink, 1);
            ctx.fillText(g.ch, 0, baseline);
          });
        });
        ctx.setTransform(dpr, 0, 0, dpr, 0, -cTop * dpr);
      }
      ctx.globalAlpha = 1;

      // Tell the emoji layer where the word is.
      if (change && sung && wordEl.current) {
        const w = here.words[k - phrases[phraseNow].first];
        const el = wordEl.current;
        el.style.width = `${w.w.toFixed(0)}px`;
        el.style.height = `${here.font.toFixed(0)}px`;
        el.style.transform = `translate(${(sungX - w.w / 2).toFixed(0)}px, ${(midY - here.font * 0.9).toFixed(0)}px)`;
        emitLyricWord(words[k].text, el, { place: "above" });
      }
    };

    const off = subscribeFrame(frame, MAX_FPS);
    return () => {
      alive = false;
      off();
    };
  }, [words, phrases, fontFamily, fontWeight]);

  return (
    <div className="ribbon" aria-hidden="true">
      <canvas ref={canvasEl} />
      <span className="ribbon__word" ref={wordEl} />
    </div>
  );
}
