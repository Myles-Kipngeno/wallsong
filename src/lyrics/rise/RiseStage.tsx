import { useMemo } from "react";
import { LyricRise } from "../../components/LyricRise";
import type { LyricLineIn } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import { useCovered } from "../depth/DepthStage";

/**
 * The line-by-line lyric style (Stack in the menus, the classic line view) on the wallpaper:
 * LyricRise (src/components) shows the line being sung filling word by word, with the sung
 * lines rising away above it.
 *
 * - It reads the same song clock as the globe, the book and Depth, so it never steps back on
 *   the small corrections a player's position makes.
 * - Beats come from the native kick detector (audio.rs): every kick bumps beat.kicks.
 * - Each song gets its own stack, so a new song starts clean at its own first line.
 * - Nothing is drawn while the wallpaper is covered, so its frame loop stops too.
 */

export interface RiseStageProps {
  /** The song's lines from parseLrc, word stamps kept. */
  lines: LyricLine[];
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
}

/** The bass level the globe's rim, Depth and the edge glow use (0..1). */
const bassLevel = () => beat.level;
/** How many kicks the native detector has heard. */
const kickCount = () => beat.kicks;
const noop = () => {};

export function RiseStage({ lines, track, timeMs }: RiseStageProps) {
  const covered = useCovered();
  const songEnd = track && track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  if (covered || !track) return null;
  return <RiseSong key={track.key} lines={lines} songEnd={songEnd} timeMs={timeMs} />;
}

function RiseSong({ lines, songEnd, timeMs }: { lines: LyricLine[]; songEnd?: number; timeMs: () => number }) {
  const riseLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  // One clock per song: a new song (or coming back from covered) starts from where the song is.
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  // The same element while nothing it shows changes, so the wallpaper's other updates
  // (play state, artwork, settings) don't re-render the lines.
  return useMemo(
    () => <LyricRise lines={riseLines} getTime={clock.read} getPulse={bassLevel} getBeatCount={kickCount} songEnd={songEnd} />,
    [riseLines, clock, songEnd],
  );
}
