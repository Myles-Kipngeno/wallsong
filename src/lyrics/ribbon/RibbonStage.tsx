import { useMemo } from "react";
import { LyricRibbon, type LyricRibbonProps } from "../../components/LyricRibbon";
import { beat } from "../../lib/beat";
import type { LyricLine, NowTrack } from "../../lib/types";
import type { LyricLineIn } from "../../lib/wordTiming";
import { useCovered } from "../depth/DepthStage";
import { SongClock } from "../globe/GlobeStage";

/**
 * The Ribbon lyric style on the wallpaper: LyricRibbon fed like Depth (the same song clock,
 * native kicks and bass level), plus the album colours, the lyric font and whether a music
 * video is showing. Each song starts clean; nothing is drawn while the wallpaper is covered.
 */
export interface RibbonStageProps
  extends Pick<LyricRibbonProps, "colors" | "onVideo" | "playing" | "insets" | "fontFamily" | "fontWeight" | "size"> {
  lines: LyricLine[];
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
}

const bassLevel = () => beat.level;
const kickCount = () => beat.kicks;
const noop = () => {};

export function RibbonStage({ track, ...rest }: RibbonStageProps) {
  const covered = useCovered();
  if (covered || !track) return null;
  return <RibbonSong key={track.key} songEnd={track.durationMs > 0 ? track.durationMs / 1000 : undefined} {...rest} />;
}

function RibbonSong({ lines, timeMs, ...rest }: Omit<RibbonStageProps, "track"> & { songEnd?: number }) {
  const ribbonLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  return <LyricRibbon lines={ribbonLines} getTime={clock.read} getPulse={bassLevel} getBeatCount={kickCount} {...rest} />;
}
