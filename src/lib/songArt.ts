import { useEffect, useState } from "react";
import { useRealArt } from "./artCheck";

/**
 * Longest the last song's art stays up while the next song's art is being checked or hasn't
 * come yet. Players announce a new song first and send its artwork a moment later
 * (src-tauri/src/media.rs), so without this every song change would flash the no-art look
 * (Shine's dark glow, Blur's black, the brand colours) for a moment in between.
 */
const HOLD_MS = 1500;

/**
 * The artwork the backgrounds and the album colours use: the song's artwork when it is real
 * song art (useRealArt in lib/artCheck.ts), otherwise undefined, which counts exactly like a
 * song with no artwork. Between songs, the last art that was decided stays until the new
 * song's is confirmed, for at most HOLD_MS.
 */
export function useSongArt(src: string | null | undefined, artist: string, album: string): string | undefined {
  const real = useRealArt(src ?? undefined, artist, album);
  const [last, setLast] = useState(real);
  useEffect(() => {
    if (real) {
      setLast(real);
      return;
    }
    // Checking, or not song art: let the last art go once the hold is over.
    const id = window.setTimeout(() => setLast(undefined), HOLD_MS);
    return () => window.clearTimeout(id);
  }, [real, src, artist, album]);
  return real ?? last;
}
