import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toPng } from "html-to-image";
import { subscribeFrame } from "../../lib/frame";
import type { TimedLine } from "../../lib/syllableTiming";
import { FRAME, type MotionOptions } from "./engine";
import { MotionStage } from "./MotionStage";
import { MOTION_STYLES, isMotionStyle, type MotionMode } from "./scene";
import { TIMELINES, timelineEnd } from "./timelines";

/**
 * Debug view for the motion styles: open the wallpaper with ?lyricsDebug=1.
 * URL options (for frame captures): style=cascade|tape|orbit|slam|mixed, timeline=<test timeline>,
 * t=<seconds>, paused=1, speed=0.25, look=flat|deep (Orbit), album=1 (album colours), size=1.2 (text size),
 * bar=0 (hide the bar), clean=1 (hide clock, glow and backdrop).
 */

const params = typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
export const LYRICS_DEBUG = params.get("lyricsDebug") === "1";
/** Debug captures: only the lyrics, on black. */
export const DEBUG_CLEAN = LYRICS_DEBUG && params.get("clean") === "1";

const SPEEDS = [1, 0.25, 0.1];
const NAMES: Record<MotionMode, string> = { cascade: "Cascade", tape: "Tape", orbit: "Orbit", slam: "Slam", mixed: "Mixed" };

/** The debug clock: song seconds, with play/pause and speed. */
class Clock {
  private t0 = 0;
  private at = performance.now();
  speed = 1;
  playing = true;
  now() {
    return this.playing ? this.t0 + ((performance.now() - this.at) / 1000) * this.speed : this.t0;
  }
  set(t: number) {
    this.t0 = Math.max(0, t);
    this.at = performance.now();
  }
  setPlaying(p: boolean) {
    this.set(this.now());
    this.playing = p;
  }
  setSpeed(s: number) {
    this.set(this.now());
    this.speed = s;
  }
}

export function LyricsDebug({ songLines, songTimeMs, style: settingsStyle, options }: { songLines: TimedLine[]; songTimeMs: () => number; style: string; options: MotionOptions }) {
  const initialTimeline = params.get("timeline");
  const clock = useMemo(() => {
    const c = new Clock();
    c.set(params.has("t") ? Number(params.get("t")) : initialTimeline ? 0 : songTimeMs() / 1000);
    c.speed = Number(params.get("speed")) || 1;
    c.playing = params.get("paused") !== "1";
    return c;
  }, [songTimeMs, initialTimeline]);
  const paramStyle = params.get("style");
  const [style, setStyle] = useState<MotionMode>(
    paramStyle && isMotionStyle(paramStyle) ? paramStyle : isMotionStyle(settingsStyle) ? settingsStyle : (initialTimeline && TIMELINES[initialTimeline]?.style) || "cascade",
  );
  const [timeline, setTimeline] = useState<string>(initialTimeline && TIMELINES[initialTimeline] ? initialTimeline : "song");
  const [picked, setPicked] = useState<string>(initialTimeline && TIMELINES[initialTimeline] ? initialTimeline : Object.keys(TIMELINES)[0]);
  const paramLook = params.get("look");
  const [look, setLook] = useState<MotionOptions["orbitLook"]>(paramLook === "deep" || paramLook === "flat" ? paramLook : options.orbitLook);
  const shownOptions = useMemo(
    () => ({
      ...options,
      orbitLook: look,
      albumColours: params.has("album") ? params.get("album") === "1" : options.albumColours,
      size: Number(params.get("size")) || options.size,
    }),
    [options, look],
  );
  const [playing, setPlaying] = useState(clock.playing);
  const [speed, setSpeed] = useState(clock.speed);
  const readout = useRef<HTMLSpanElement>(null);
  const seek = useRef<HTMLInputElement>(null);
  const stageHost = useRef<HTMLDivElement>(null);
  const showBar = params.get("bar") !== "0";

  const lines = timeline !== "song" ? TIMELINES[timeline].lines : songLines;
  const end = timeline !== "song" ? timelineEnd(lines) + 1.5 : Math.max(timelineEnd(lines) + 2, 1);

  const timeMs = useCallback(() => {
    let t = clock.now();
    if (timeline !== "song" && clock.playing && t > end) {
      clock.set(0);
      t = 0;
    }
    return t * 1000;
  }, [clock, timeline, end]);

  // Time readout and seek bar, updated a few times a second.
  useEffect(
    () =>
      subscribeFrame(() => {
        const t = timeMs() / 1000;
        if (readout.current) readout.current.textContent = `${t.toFixed(3)} s · frame ${Math.round(t * 30)} · ${clock.speed}×`;
        if (seek.current && document.activeElement !== seek.current) seek.current.value = String(t);
      }, 15),
    [timeMs, clock],
  );

  const togglePlay = useCallback(() => {
    clock.setPlaying(!clock.playing);
    setPlaying(clock.playing);
  }, [clock]);
  const step = useCallback(
    (dir: number) => {
      clock.setPlaying(false);
      setPlaying(false);
      // Snap to the 30 fps frame grid, then move one frame.
      clock.set((Math.round(clock.now() / FRAME) + dir) * FRAME);
    },
    [clock],
  );
  const pickSpeed = (s: number) => {
    clock.setSpeed(s);
    setSpeed(s);
  };
  const load = () => {
    const tl = TIMELINES[picked];
    setTimeline(picked);
    setStyle(tl.style);
    clock.set(0);
    clock.setPlaying(true);
    setPlaying(true);
  };
  const backToSong = () => {
    setTimeline("song");
    clock.set(songTimeMs() / 1000);
  };
  const saveFrame = async () => {
    const el = stageHost.current?.querySelector<HTMLElement>(".lt-stage");
    if (!el) return;
    clock.setPlaying(false);
    setPlaying(false);
    const t = clock.now();
    const url = await toPng(el, { pixelRatio: 1 });
    const a = document.createElement("a");
    a.href = url;
    a.download = `wallsong-${style}-${timeline}-${t.toFixed(3)}s.png`;
    a.click();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === " ") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, step]);

  return (
    <>
      <div ref={stageHost} className="lyrics-stage">
        <MotionStage lines={lines} mode={style} timeMs={timeMs} options={shownOptions} />
      </div>
      {showBar && (
        <div className="lt-debug">
          <select value={style} onChange={(e) => setStyle(e.target.value as MotionMode)} aria-label="Style">
            {MOTION_STYLES.map((s) => (
              <option key={s} value={s}>
                {NAMES[s]}
              </option>
            ))}
          </select>
          <button onClick={() => setLook(look === "flat" ? "deep" : "flat")} title="Orbit look">
            Orbit: {look === "flat" ? "Flat" : "Deep"}
          </button>
          <button onClick={togglePlay}>{playing ? "Pause" : "Play"}</button>
          {SPEEDS.map((s) => (
            <button key={s} className={speed === s ? "on" : ""} onClick={() => pickSpeed(s)}>
              {s}×
            </button>
          ))}
          <button onClick={() => step(-1)} title="Back 1/30 s (←)">
            −1/30
          </button>
          <button onClick={() => step(1)} title="Forward 1/30 s (→)">
            +1/30
          </button>
          <span ref={readout} className="lt-time" />
          <input
            ref={seek}
            type="range"
            min={0}
            max={end}
            step={FRAME}
            defaultValue={0}
            onChange={(e) => {
              clock.set(Number(e.target.value));
            }}
            aria-label="Seek"
          />
          <span className="lt-sep" />
          <select value={picked} onChange={(e) => setPicked(e.target.value)} aria-label="Test timeline">
            {Object.entries(TIMELINES).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </select>
          <button onClick={load}>Load test timeline</button>
          <button className={timeline === "song" ? "on" : ""} onClick={backToSong} disabled={songLines.length === 0}>
            Song
          </button>
          <span className="lt-sep" />
          <button onClick={() => void saveFrame()}>Save frame</button>
        </div>
      )}
    </>
  );
}
