import { useMemo } from "react";
import { LyricStars } from "../../components/LyricStars";
import type { LyricLineIn } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import { useCovered } from "../depth/DepthStage";
import "./stars.css";

/**
 * The Stars lyric style on the wallpaper: LyricStars (src/components) draws the song as a
 * constellation, one star per word, on the whole screen, over the album art or the video.
 *
 * Fed exactly like Depth (src/lyrics/depth/DepthStage.tsx):
 * - It reads the same song clock as the globe, the book and Depth, so it never steps back on
 *   the small corrections a player's position makes.
 * - Beats come from the native kick detector (audio.rs): every kick bumps beat.kicks.
 * - Each song gets its own sky, so a new song starts clean at its own first word.
 * - Nothing is drawn while the wallpaper is covered, so its frame loop stops too.
 */

export interface StarsStageProps {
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

export function StarsStage({ lines, track, timeMs }: StarsStageProps) {
  const covered = useCovered();
  const songEnd = track && track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  return (
    <div className="stars-stage" aria-hidden="true">
      {!covered && lines && track && <StarsSong key={track.key} lines={lines} songEnd={songEnd} timeMs={timeMs} />}
    </div>
  );
}

function StarsSong({ lines, songEnd, timeMs }: { lines: LyricLine[]; songEnd?: number; timeMs: () => number }) {
  const starLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  // One clock per song: a new song (or coming back from covered) starts from where the song is.
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  // The same element while nothing it shows changes, so the wallpaper's other updates
  // (play state, artwork, settings) don't re-render the sky.
  return useMemo(
    () => <LyricStars lines={starLines} getTime={clock.read} getPulse={bassLevel} getBeatCount={kickCount} songEnd={songEnd} />,
    [starLines, clock, songEnd],
  );
}
