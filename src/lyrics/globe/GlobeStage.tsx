import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LyricGlobe } from "../../components/LyricGlobe";
import { buildTimedLines, type LyricLineIn, type TimedWord } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import { on } from "../../lib/bus";
import { frameScheduler, subscribeFrame } from "../../lib/frame";
import type { LyricLine, NowTrack } from "../../lib/types";
import "./globe.css";

/**
 * The lyric globe on the wallpaper. LyricGlobe (src/components) draws and turns the ball;
 * this gives it the song and makes the moments around the singing flow:
 *
 * - The clock never steps back on the small corrections a player's position makes, so the
 *   ball always turns the same way. A real jump (a seek, a repeat) waits a moment while the
 *   ball dips out, and lands while it's faint.
 * - A new song's ball rises in as the last one dissolves. The last one stays on its own
 *   song's last word instead of spinning to the new song's first.
 * - Before the first line, in long instrumental breaks, while paused and after the last
 *   line, the ball settles back, smaller and dimmer. It swells forward just before the
 *   singing starts again.
 * - Nothing is drawn while the wallpaper is covered, so the ball's frame loop stops too.
 */

/** Small back-steps (s) are a player correcting itself: the clock waits for them to pass. */
const HOLD_BACK_S = 1.2;
/** Forward steps (s) bigger than this are seeks, not progress from one frame to the next. */
const JUMP_AHEAD_S = 1.5;
/** A jump lands this long (ms) after it shows up, when the ball has dipped out. */
const JUMP_LAND_MS = 160;
/** The ball fades back in over this long (ms) once a jump has landed. */
const DIP_BACK_MS = 420;
/** A song's ball dissolves over this long (ms) when the next song comes; see globe.css. */
const LEAVE_MS = 750;
/** A break between words at least this long (s) is an instrumental: the ball rests. */
const REST_GAP_S = 4;
/** The ball stays forward this long (s) after a line's last word... */
const REST_TAIL_S = 1.2;
/** ...and comes forward this long (s) before the next word. */
const WAKE_LEAD_S = 0.9;
/** Paused this long (ms) before the ball settles back. */
const PAUSE_REST_MS = 600;
/** How often the ball checks whether it should rest. */
const REST_FPS = 10;
/** Longest album name (characters) that fits across the ball's core. */
const LABEL_MAX = 18;

const bassLevel = () => beat.level;
const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Song time for one ball (or one book page), in seconds. */
export class SongClock {
  private shown = Number.NaN;
  private jumpAt = 0;
  private frozen: number | null = null;

  constructor(
    private readonly source: () => number,
    /** A jump showed up: the ball starts dipping out. */
    private readonly onJump: () => void,
    /** The jump landed (or turned out to be nothing): the ball comes back. */
    private readonly onLand: () => void,
  ) {}

  /** Read every frame by the ball. */
  readonly read = (): number => {
    if (this.frozen !== null) return this.frozen;
    const raw = this.source() / 1000;
    if (Number.isNaN(this.shown)) return (this.shown = raw);
    const step = raw - this.shown;
    if (step >= 0 && step <= JUMP_AHEAD_S) {
      this.settle();
      return (this.shown = raw);
    }
    if (step < 0 && step >= -HOLD_BACK_S) {
      this.settle();
      return this.shown;
    }
    // A seek, a repeat, or the next song showing up for a frame before its own ball does.
    const now = performance.now();
    if (!this.jumpAt) {
      this.jumpAt = now;
      this.onJump();
    }
    if (now - this.jumpAt < JUMP_LAND_MS) return this.shown;
    this.settle();
    return (this.shown = raw);
  };

  private settle(): void {
    if (!this.jumpAt) return;
    this.jumpAt = 0;
    this.onLand();
  }

  /** The song changed: stay where this one got to. */
  freeze(): void {
    this.settle();
    this.frozen = Number.isNaN(this.shown) ? 0 : this.shown;
  }

  /** Coming back after the wallpaper was covered: go straight to where the song is. */
  resync(): void {
    this.settle();
    this.shown = Number.NaN;
  }
}

/** True when nothing is sung near `t`: before the first word, in a long break, after the last. */
function restingAt(words: TimedWord[], t: number): boolean {
  if (!words.length) return true;
  let lo = 0;
  let hi = words.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (words[mid].start <= t) {
      k = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const next = words[k + 1];
  if (next && next.start - t <= WAKE_LEAD_S) return false;
  if (k < 0) return true;
  const last = words[k];
  if (t <= last.end + REST_TAIL_S) return false;
  return !next || next.start - last.end >= REST_GAP_S;
}

/** The album name for the ball's core, without edition tags, short enough to fit; else the artist. */
function coreLabel(album: string, artist: string): string {
  const name =
    album
      .replace(/(\s*[([][^()[\]]*[)\]])+\s*$/, "")
      .replace(/\s+-\s+(single|ep|deluxe.*|remaster.*)$/i, "")
      .trim() || artist.trim();
  if (name.length <= LABEL_MAX) return name;
  const cut = name.slice(0, LABEL_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > LABEL_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Radius for the content box: 38% of its shorter side (times the text size), never cut off. */
function globeRadius(w: number, h: number, size: number): number {
  const scale = Math.min(1.25, Math.max(0.75, size));
  return Math.max(60, Math.round(Math.min(0.38 * Math.min(w, h) * scale, 0.43 * h)));
}

const DIPPED = { opacity: 0.08, filter: "blur(8px)" };
const CLEAR = { opacity: 1, filter: "blur(0px)" };

/**
 * Moves the dip layer from wherever it is now to `to`. The new move starts before the old
 * ones are dropped, so no frame shows the ball jumping to full strength in between.
 */
function dipTo(el: HTMLElement | null, to: Keyframe, options: KeyframeAnimationOptions): void {
  if (!el) return;
  const plain = reducedMotion();
  const now = getComputedStyle(el);
  const from: Keyframe = plain ? { opacity: Number(now.opacity) } : { opacity: Number(now.opacity), filter: now.filter === "none" ? CLEAR.filter : now.filter };
  const move = el.animate([from, plain ? { opacity: to.opacity } : to], options);
  for (const a of el.getAnimations()) if (a !== move) a.cancel();
}

/** Out to faint, and held there until the jump lands (however long the frames take). */
const dipOut = (el: HTMLElement | null) => dipTo(el, DIPPED, { duration: JUMP_LAND_MS, easing: "ease-in", fill: "forwards" });

/** Back from wherever the dip got to. */
const dipBack = (el: HTMLElement | null) => dipTo(el, CLEAR, { duration: DIP_BACK_MS, easing: "ease-out" });

interface Song {
  id: number;
  key: string;
  /** What the wallpaper passed, to tell new lyrics from the same ones. */
  source: LyricLine[];
  lines: LyricLineIn[];
  label: string;
  songEnd?: number;
  leaving: boolean;
}

const toGlobeLines = (lines: LyricLine[]): LyricLineIn[] => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text }));

export interface GlobeStageProps {
  /** The song's lines from parseLrc, word stamps kept; null when it has no synced lyrics. */
  lines: LyricLine[] | null;
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
  playing: boolean;
  /** Settings > Lyrics > Text size. */
  size: number;
}

export function GlobeStage({ lines, track, timeMs, playing, size }: GlobeStageProps) {
  const [songs, setSongs] = useState<Song[]>([]);
  const nextId = useRef(1);
  const key = track?.key ?? null;
  const label = coreLabel(track?.album ?? "", track?.artists[0] ?? "");
  const songEnd = track && track.durationMs > 0 ? track.durationMs / 1000 : undefined;

  // A layout effect, so the last ball is frozen before the next frame reads the new song's time.
  useLayoutEffect(() => {
    setSongs((list) => {
      const current = list.find((s) => !s.leaving);
      if (current && lines && current.key === key) {
        if (current.source === lines && current.label === label && current.songEnd === songEnd) return list;
        // Same song, lyrics or details sent again: swap them in, no transition.
        const lyricsChanged = current.source !== lines;
        return list.map((s) =>
          s === current ? { ...s, source: lines, lines: lyricsChanged ? toGlobeLines(lines) : s.lines, label, songEnd } : s,
        );
      }
      const kept = list.map((s) => (s === current ? { ...s, leaving: true } : s));
      if (!lines || !key) return current ? kept : list;
      return [...kept, { id: nextId.current++, key, source: lines, lines: toGlobeLines(lines), label, songEnd, leaving: false }];
    });
  }, [key, lines, label, songEnd]);

  // The wallpaper is covered by a window: draw nothing until it's seen again. The shared frame
  // loop is paused exactly while it's covered, so that's where a globe switched on mid-cover starts.
  const [covered, setCovered] = useState(() => frameScheduler.isPaused());
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on<{ covered: boolean }>("visibility", (v) => setCovered(v.covered)).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  // Same box as the other styles; the ball is sized from it.
  const box = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setArea((a) => (a && a.w === el.clientWidth && a.h === el.clientHeight ? a : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const radius = area ? globeRadius(area.w, area.h, size) : 0;

  // Stable, so a re-render doesn't restart a leaving ball's timer.
  const gone = useCallback((id: number) => setSongs((list) => list.filter((s) => s.id !== id)), []);

  return (
    <div ref={box} className="globe-stage" aria-hidden="true">
      {radius > 0 &&
        songs.map((song) => (
          <GlobeSong key={song.id} song={song} timeMs={timeMs} playing={playing} covered={covered} radius={radius} onGone={gone} />
        ))}
    </div>
  );
}

function GlobeSong({
  song,
  timeMs,
  playing,
  covered,
  radius,
  onGone,
}: {
  song: Song;
  timeMs: () => number;
  playing: boolean;
  covered: boolean;
  radius: number;
  onGone: (id: number) => void;
}) {
  const restEl = useRef<HTMLDivElement>(null);
  const dipEl = useRef<HTMLDivElement>(null);
  const clock = useMemo(
    () =>
      new SongClock(
        timeMs,
        () => dipOut(dipEl.current),
        () => dipBack(dipEl.current),
      ),
    [timeMs],
  );
  const words = useMemo(() => buildTimedLines(song.lines, song.songEnd).flatMap((l) => l.words), [song.lines, song.songEnd]);
  const [restAtStart] = useState(() => restingAt(words, clock.read()));

  useLayoutEffect(() => {
    if (song.leaving) clock.freeze();
  }, [song.leaving, clock]);

  useEffect(() => {
    if (!song.leaving) return;
    const id = setTimeout(() => onGone(song.id), LEAVE_MS);
    return () => clearTimeout(id);
  }, [song.leaving, song.id, onGone]);

  // Back after being covered: straight to where the song is, fading in.
  const wasCovered = useRef(covered);
  useLayoutEffect(() => {
    if (wasCovered.current && !covered) {
      clock.resync();
      const el = dipEl.current;
      const fadeIn = el?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 450, easing: "ease-out" });
      for (const a of el?.getAnimations() ?? []) if (a !== fadeIn) a.cancel();
    }
    wasCovered.current = covered;
  }, [covered, clock]);

  // Rest between the singing (written to the DOM: no re-render).
  useEffect(() => {
    if (song.leaving || covered) return;
    const pausedAt = playing ? 0 : performance.now();
    let shown = restEl.current?.dataset.rest === "1";
    return subscribeFrame((now) => {
      const rest = restingAt(words, clock.read()) || (!playing && now - pausedAt > PAUSE_REST_MS);
      if (rest === shown || !restEl.current) return;
      shown = rest;
      restEl.current.dataset.rest = rest ? "1" : "0";
    }, REST_FPS);
  }, [song.leaving, covered, playing, words, clock]);

  // The same element while nothing it shows changes, so the wallpaper's other updates
  // (play state, artwork, settings) don't re-render the ball.
  const ball = useMemo(
    () => <LyricGlobe lines={song.lines} getTime={clock.read} getPulse={bassLevel} label={song.label || undefined} radius={radius} songEnd={song.songEnd} />,
    [song.lines, clock, song.label, radius, song.songEnd],
  );

  return (
    <div className={`globe-song${song.leaving ? " leaving" : ""}`}>
      <div ref={restEl} className="globe-rest" data-rest={restAtStart ? "1" : "0"}>
        <div ref={dipEl} className="globe-dip">
          {!covered && ball}
        </div>
      </div>
    </div>
  );
}
