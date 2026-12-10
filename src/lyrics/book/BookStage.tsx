import { useEffect, useMemo, useState } from "react";
import { LyricBook } from "../../components/LyricBook";
import type { LyricLineIn } from "../../lib/wordTiming";
import { on } from "../../lib/bus";
import { frameScheduler } from "../../lib/frame";
import type { LyricLine, NowTrack } from "../../lib/types";
import { SongClock } from "../globe/GlobeStage";
import "./book.css";

/**
 * The book lyric style on the wallpaper. On its own the whole screen is paper, in place of
 * the album-art backdrop, and LyricBook (src/components) prints the song into it. Over a
 * music video the page goes clear: light print on the dimmed video.
 *
 * - Each song gets its own page (picked from "artist - title"), fading in over the paper.
 * - The page reads the same song clock as the globe, so the marker never steps back on the
 *   small corrections a player's position makes.
 * - Nothing but the paper is drawn while the wallpaper is covered, so the page's frame loop
 *   stops too. Uncovered, the page is laid out again at wherever the song has got to.
 */

export interface BookStageProps {
  /** The song's lines from parseLrc, word stamps kept; null when it has no synced lyrics. */
  lines: LyricLine[] | null;
  track: NowTrack | null;
  /** Song time for the lyrics in ms (offset and reading lead applied). Stable. */
  timeMs: () => number;
  /** Over a music video: no paper, light print on the dimmed video (book.css). */
  onVideo?: boolean;
}

/** True while a window covers the wallpaper (the shared frame loop is paused exactly then). */
function useCovered(): boolean {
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

export function BookStage({ lines, track, timeMs, onVideo = false }: BookStageProps) {
  const covered = useCovered();
  const songEnd = track && track.durationMs > 0 ? track.durationMs / 1000 : undefined;
  const songKey = track ? `${track.artists[0] ?? ""} - ${track.title}` : "";
  return (
    <div className={onVideo ? "book-stage on-video" : "book-stage"} aria-hidden="true">
      {!covered && lines && track && <BookSong key={track.key} lines={lines} songKey={songKey} songEnd={songEnd} timeMs={timeMs} />}
    </div>
  );
}

function BookSong({ lines, songKey, songEnd, timeMs }: { lines: LyricLine[]; songKey: string; songEnd?: number; timeMs: () => number }) {
  const bookLines = useMemo<LyricLineIn[]>(() => lines.map((l) => ({ time: l.timeMs / 1000, text: l.text })), [lines]);
  // One clock per page: a new song (or coming back from covered) starts from where the song is.
  const clock = useMemo(() => new SongClock(timeMs, noop, noop), [timeMs]);
  // The same element while nothing it shows changes, so the wallpaper's other updates
  // (play state, artwork, settings) don't re-render the page.
  return useMemo(
    () => (
      <div className="book-song">
        <LyricBook lines={bookLines} getTime={clock.read} songEnd={songEnd} songKey={songKey} />
      </div>
    ),
    [bookLines, clock, songEnd, songKey],
  );
}

const noop = () => {};
