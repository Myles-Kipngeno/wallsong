import { useEffect, useMemo, useState } from "react";
import { LyricDepth } from "../../components/LyricDepth";
import type { LyricLineIn } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import { on } from "../../lib/bus";
import { frameScheduler } from "../../lib/frame";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import "./depth.css";

/**
 * The Depth lyric style on the wallpaper: LyricDepth (src/components) flies through the song
 * one word at a time, on the whole screen, over the album art or the video.
 *
 * - It reads the same song clock as the globe and the book, so it never steps back on the
 *   small corrections a player's position makes.
 * - Beats come from the native kick detector (audio.rs): every kick bumps beat.kicks.
 * - Each song gets its own tunnel, so a new song starts clean at its own first word.
 * - Nothing is drawn while the wallpaper is covered, so its frame loop stops too.
 */

export interface DepthStageProps {
  /** The song's lines from parseLrc, word stamps kept; null when it has no synced lyrics. */
  lines: LyricLine[] | null;
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
}

/** The bass level the globe's rim and the edge glow use (0..1). */
const bassLevel = () => beat.level;
/** How many kicks the native detector has heard. */
const kickCount = () => beat.kicks;
const noop = () => {};

/** True while a window covers the wallpaper (the shared frame loop is paused exactly then). */
export function useCovered(): boolean {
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
  return covered;
}

export function DepthStage({ lines, track, timeMs }: DepthStageProps) {
  const covered = useCovered();
  const songEnd = track && track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  return (
    <div className="depth-stage" aria-hidden="true">
      {!covered && lines && track && <DepthSong key={track.key} lines={lines} songEnd={songEnd} timeMs={timeMs} />}
    </div>
  );
}

function DepthSong({ lines, songEnd, timeMs }: { lines: LyricLine[]; songEnd?: number; timeMs: () => number }) {
  const depthLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  // One clock per song: a new song (or coming back from covered) starts from where the song is.
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  // The same element while nothing it shows changes, so the wallpaper's other updates
  // (play state, artwork, settings) don't re-render the tunnel.
  return useMemo(
    () => <LyricDepth lines={depthLines} getTime={clock.read} getPulse={bassLevel} getBeatCount={kickCount} songEnd={songEnd} />,
    [depthLines, clock, songEnd],
  );
}
