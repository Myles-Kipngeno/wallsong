import { useMemo } from "react";
import { LyricPoster } from "../../components/LyricPoster";
import type { WordInsets } from "../../lib/shelfLayout";
import type { LyricLineIn } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import { useCovered } from "../depth/DepthStage";

/**
 * The Poster lyric style on the wallpaper: LyricPoster fed like Depth (the same song clock,
 * native kicks and bass level), plus the artist for its pictures. Stops
 * drawing while the wallpaper is covered; cut-outs are kept for the session, so coming back
 * is instant.
 */
export interface PosterStageProps {
  lines: LyricLine[];
  track: NowTrack | null;
  timeMs: () => number;
  /** Space (px) taken by the clock, the player bar and the song list. */
  insets: WordInsets;
  /** Tray > Lyric emojis: the emoji showers follow it. */
  emojis: boolean;
}

const bassLevel = () => beat.level;
const kickCount = () => beat.kicks;
const noop = () => {};

export function PosterStage({ lines, track, timeMs, insets, emojis }: PosterStageProps) {
  const covered = useCovered();
  if (covered || !track) return null;
  const songEnd = track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  return (
    <PosterSong
      key={track.key}
      lines={lines}
      songEnd={songEnd}
      timeMs={timeMs}
      insets={insets}
      artist={track.artists.join(", ")}
      emojis={emojis}
    />
  );
}

function PosterSong({
  lines,
  songEnd,
  timeMs,
  insets,
  artist,
  emojis,
}: {
  lines: LyricLine[];
  songEnd: number | undefined;
  timeMs: () => number;
  insets: WordInsets;
  artist: string;
  emojis: boolean;
}) {
  const posterLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  return (
    <LyricPoster
      lines={posterLines}
      getTime={clock.read}
      getPulse={bassLevel}
      getBeatCount={kickCount}
      songEnd={songEnd}
      insets={insets}
      artist={artist}
      emojis={emojis}
    />
  );
}
