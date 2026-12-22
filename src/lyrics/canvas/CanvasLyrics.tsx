import { useEffect, useMemo, useRef } from "react";
import "../../components/LyricRibbon.css";
import { beat, BeatTracker, WordStepper } from "../../lib/beat";
import { subscribeFrame } from "../../lib/frame";
import { bright, buildPhrases, type Rgb } from "../../lib/lyricCanvas";
import { groupFast, type Group } from "../../lib/wordGroups";
import { emitLyricWord } from "../../lib/lyricEvents";
import type { CanvasStyle } from "../../lib/settings";
import type { WordInsets } from "../../lib/shelfLayout";
import type { LyricLine, NowTrack } from "../../lib/types";
import { useCovered } from "../depth/DepthStage";
import { SongClock } from "../globe/GlobeStage";
import type { Frame, Painter } from "./painter";
import { Arena } from "./painters/arena";
import { Neon } from "./painters/neon";
import { Shatter } from "./painters/shatter";
import { Skyline } from "./painters/skyline";
import { Swarm } from "./painters/swarm";
import { Thunder } from "./painters/thunder";
import { Vinyl } from "./painters/vinyl";
import { Woofer } from "./painters/woofer";

/**
 * The engine behind eight lyric styles: Arena, Thunder, Woofer, Shatter, Skyline, Vinyl, Swarm
 * and Neon. It does what they share, and each style is a Painter (src/lyrics/canvas/painters) that draws a frame:
 * - fast words are grouped (lib/wordGroups.ts), so big words stay up long enough to read;
 * - words land on the beat (WordStepper), and every kick is passed on as it's heard;
 * - it learns how hard the song hits (`energy`), so rap and dance shake more than a ballad;
 * - it hands out only the space the clock, song list and player bar leave free, lower and
 *   smaller over a music video;
 * - paused, movement eases to a stop and then nothing is drawn; covered, nothing runs at all.
 */

const PAINTERS: Record<CanvasStyle, () => Painter> = {
  arena: () => new Arena(),
  thunder: () => new Thunder(),
  woofer: () => new Woofer(),
  shatter: () => new Shatter(),
  skyline: () => new Skyline(),
  vinyl: () => new Vinyl(),
  swarm: () => new Swarm(),
  neon: () => new Neon(),
};

/** In a gap this long (s) the style rests, from REST_AFTER_S after a word until WAKE_S before the next. */
const REST_GAP_S = 3;
const REST_AFTER_S = 1.4;
const WAKE_S = 0.6;
/** Longest group of fast words. */
const MAX_GROUP_CHARS = 22;
/** Paused this long (ms), everything has settled: stop drawing. */
const PAUSE_SETTLE_MS = 2500;
/** Enough for 60 Hz screens, and holds faster ones back. */
const MAX_FPS = 75;

export interface CanvasLyricsProps {
  style: CanvasStyle;
  lines: LyricLine[];
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
  /** Album colours. */
  colors: string[];
  onVideo: boolean;
  playing: boolean;
  insets: WordInsets;
  fontFamily: string;
  fontWeight: number;
  size: number;
}

const noop = () => {};
const kickCount = () => beat.kicks;
const bassLevel = () => beat.level;

export function CanvasLyrics({ track, ...rest }: CanvasLyricsProps) {
  const covered = useCovered();
  if (covered || !track) return null;
  return <Song key={`${track.key}|${rest.style}`} songEnd={track.durationMs > 0 ? track.durationMs / 1000 : undefined} {...rest} />;
}

function Song(props: Omit<CanvasLyricsProps, "track"> & { songEnd?: number }) {
  const { style, lines, songEnd, timeMs, fontFamily, fontWeight } = props;
  const painter = useMemo(() => PAINTERS[style](), [style, lines]);
  const { words, phrases } = useMemo(
    () => buildPhrases(lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), songEnd, painter.maxChars),
    [lines, songEnd, painter],
  );
  const { groups, groupOf } = useMemo(() => {
    const groups: Group[] = [];
    const groupOf: number[] = [];
    phrases.forEach((p, i) => {
      const next = phrases[i + 1];
      const until = next ? words[next.first].start : words[p.last].end + 2;
      for (const g of groupFast(words.slice(p.first, p.last + 1), until, MAX_GROUP_CHARS)) {
        for (let id = g.first; id <= g.last; id++) groupOf.push(groups.length);
        groups.push({ first: g.first + p.first, last: g.last + p.first });
      }
    });
    return { groups, groupOf };
  }, [words, phrases]);
  const canvasEl = useRef<HTMLCanvasElement>(null);
  const wordEl = useRef<HTMLSpanElement>(null);
  const live = useRef(props);
  live.current = props;

  useEffect(() => {
    const canvas = canvasEl.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !words.length) return;
    const clock = new SongClock(timeMs, noop, noop);
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker(7);
    const stepper = new WordStepper();
    const font = (px: number) => `${fontWeight} ${px.toFixed(1)}px ${fontFamily}`;
    let epoch = 0;
    let key = "";
    let hot: Rgb[] = [];
    let flow = 0;
    let speed = 1;
    let energy = 0.4;
    let open = 0;
    let kicks = 0;
    let wordAt = -1e9;
    let phraseAt = -1e9;
    let phrase = -1;
    let group = -1;
    let groupAt = -1e9;
    let pausedAt = 0;
    let shownKey = "";

    // Letters are measured, so start again once the fonts are really there.
    let alive = true;
    void Promise.all([font(100), ...(painter.fonts ?? [])].map((x) => document.fonts.load(x))).then(() => alive && (key = ""), noop);

    const off = subscribeFrame((now, dtMs) => {
      const p = live.current;
      const dt = Math.min(0.1, dtMs / 1000);
      const still = calm.matches;
      const t = clock.read();
      const kick = beats.update(now, dt, bassLevel, kickCount) && p.playing;
      const change = stepper.update(now, t, words, beats, kick);
      const k = stepper.k;
      if (kick) kicks++;
      if (change) wordAt = change === "jump" ? -1e9 : now;
      if (words[k].phrase !== phrase) {
        phrase = words[k].phrase;
        phraseAt = now;
      }

      if (groupOf[k] !== group) {
        group = groupOf[k];
        groupAt = change === "jump" ? -1e9 : now;
      }

      const W = window.innerWidth;
      const H = window.innerHeight;
      const { insets } = p;
      const now_key = [W, H, p.onVideo, p.size, insets.top, insets.bottom, insets.left, p.colors.join()].join("|");
      if (now_key !== key) {
        key = now_key;
        epoch++;
        hot = p.colors.map((c) => bright(c));
      }

      // Paused: let it settle, then hold the picture.
      if (p.playing || change) pausedAt = now;
      const heldKey = `${epoch}|${k}`;
      if (now - pausedAt > PAUSE_SETTLE_MS && shownKey === heldKey) return;
      shownKey = heldKey;
      speed += ((p.playing ? 1 : 0) - speed) * Math.min(1, dt * 3);
      flow += dt * speed * (still ? 0.2 : 1);

      // How hard the song hits: about 2 kicks a second with strong bass is a full 1.
      const perSecond = beats.period > 0 ? 1000 / beats.period : 0;
      const hits = Math.min(1, 0.65 * Math.min(1, perSecond / 2) + 0.6 * beat.level);
      energy += (hits - energy) * Math.min(1, dt * 0.5);

      const next = words[k + 1];
      const before = t < words[0].start;
      const resting = before
        ? words[0].start - t > WAKE_S
        : t > words[k].end + REST_AFTER_S && (!next || (next.start - words[k].end > REST_GAP_S && next.start - t > WAKE_S));
      open += ((resting ? 0 : 1) - open) * Math.min(1, dt * 6);

      const dpr = Math.min(1.5, window.devicePixelRatio || 1);
      const pw = Math.round(W * dpr);
      const ph = Math.round(H * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
        canvas.style.width = `${W}px`;
        canvas.style.height = `${H}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.clearRect(0, 0, W, H);

      const free = Math.max(160, H - insets.bottom - insets.top);
      const y = insets.top + (p.onVideo ? free * 0.4 : 0);
      const h = p.onVideo ? free * 0.6 : free;
      const x = insets.left || W * 0.04;
      const w = W * 0.97 - x;
      const f: Frame = {
        ctx, dpr, W, H, now, dt, flow, words, phrases, k, sung: !before, change,
        group: groups[group], groupId: group, groupAge: now - groupAt,
        wordAge: now - wordAt, phraseAge: now - phraseAt,
        kick: kick && !still, punch: still ? 0 : beats.punch, kickAge: still ? 1e9 : now - beats.lastBeatAt, kicks,
        level: still ? 0 : beat.level, energy, open, hot, onVideo: p.onVideo, still,
        x, y, w, h, cx: x + w / 2, cy: y + h / 2, font, size: p.size, epoch,
      };
      const box = painter.draw(f);
      // Whatever reaches behind the player bar and its buttons is dimmed, so they stay clear.
      const floor = H - insets.bottom;
      if (insets.bottom > H * 0.1) {
        const dim = ctx.createLinearGradient(0, floor - 24, 0, floor + 26);
        dim.addColorStop(0, "rgba(7,7,11,0)");
        dim.addColorStop(1, "rgba(7,7,11,0.8)");
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-atop";
        ctx.fillStyle = dim;
        ctx.fillRect(0, floor - 24, W, H - floor + 24);
        ctx.globalCompositeOperation = "source-over";
      }
      if (change && !before && box && wordEl.current) {
        const el = wordEl.current;
        el.style.width = `${box.w.toFixed(0)}px`;
        el.style.height = `${Math.min(box.h, 150).toFixed(0)}px`;
        el.style.transform = `translate(${box.x.toFixed(0)}px, ${box.y.toFixed(0)}px)`;
        emitLyricWord(words[k].text, el, { place: "above" });
      }
    }, MAX_FPS);
    return () => {
      alive = false;
      off();
    };
  }, [painter, words, phrases, groups, groupOf, timeMs, fontFamily, fontWeight]);

  return (
    <div className="ribbon" aria-hidden="true">
      <canvas ref={canvasEl} />
      <span className="ribbon__word" ref={wordEl} />
    </div>
  );
}
