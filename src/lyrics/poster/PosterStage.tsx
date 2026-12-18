import { useMemo } from "react";
import { LyricPoster } from "../../components/LyricPoster";
import type { LyricLineIn } from "../../lib/wordTiming";
import { beat } from "../../lib/beat";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import { useCovered } from "../depth/DepthStage";

/**
 * The Poster lyric style on the wallpaper: LyricPoster fed like Depth (the same song clock,
 * native kicks and bass level), plus the song's cover and artist for its pictures. Stops
 * drawing while the wallpaper is covered; cut-outs are kept for the session, so coming back
 * is instant.
 */
export interface PosterStageProps {
  lines: LyricLine[];
  track: NowTrack | null;
  timeMs: () => number;
  /** The song's picture the background and the player bar use (useSongArt). */
  cover?: string;
  /** Tray > Lyric emojis: the emoji showers follow it. */
  emojis: boolean;
}

const bassLevel = () => beat.level;
const kickCount = () => beat.kicks;
const noop = () => {};

export function PosterStage({ lines, track, timeMs, cover, emojis }: PosterStageProps) {
  const covered = useCovered();
  if (covered || !track) return null;
  const songEnd = track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  return (
    <PosterSong
      key={track.key}
      lines={lines}
      songEnd={songEnd}
      timeMs={timeMs}
      cover={cover}
      artist={track.artists.join(", ")}
      emojis={emojis}
    />
  );
}

function PosterSong({
  lines,
  songEnd,
  timeMs,
  cover,
  artist,
  emojis,
}: {
  lines: LyricLine[];
  songEnd: number | undefined;
  timeMs: () => number;
  cover: string | undefined;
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
      cover={cover}
      artist={artist}
      emojis={emojis}
    />
  );
}
