import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { checkArt } from "./artCheck";
import type { NowTrack } from "./types";

// The picture for the song that's playing, for every place Wallsong shows one
// (backgrounds, the player bar, the now-playing card, Continue Playing rows).
//
// 1. If the player handed over real song art, use it.
// 2. If it handed over a browser's or app's own image (Brave's lion, Chrome's
//    logo, a site icon) or nothing, look the song's cover up by title and
//    artist (Rust command lookup_cover: iTunes, then Deezer).
// 3. If nothing is found, there is no picture: backgrounds go dark and small
//    covers show a plain music-note tile.

export type SongArtSource = "player" | "lookup" | "none";

export interface SongArt {
  /** Data URL or URL of the song's picture, or undefined for none. */
  art?: string;
  source: SongArtSource;
}

const NONE: SongArt = { source: "none" };
/** While a new song's picture is being decided, the previous one stays up this long at most (ms). */
const HOLD_MS = 2500;
/**
 * Players announce a new song first and send its picture a moment later (src-tauri/src/media.rs).
 * With no picture yet, wait this long (ms) for it before looking the song up, so apps that do
 * send art (the Spotify app) never trigger a lookup.
 */
const LOOKUP_WAIT_MS = 600;

const decided = new Map<string, SongArt>();
/** Decisions under way, so several places asking about the same song share one check and lookup. */
const pending = new Map<string, Promise<SongArt>>();

async function lookup(title: string, artist: string, album: string): Promise<string | undefined> {
  if (!title.trim() || !isTauri()) return undefined;
  try {
    const url = await invoke<string | null>("lookup_cover", { title, artist, album: album || null });
    return url ?? undefined;
  } catch {
    return undefined;
  }
}

async function decide(playerArt: string | undefined, title: string, artist: string, album: string): Promise<SongArt> {
  if (playerArt && (await checkArt(playerArt, artist, album)) === "art") return { art: playerArt, source: "player" };
  const found = await lookup(title, artist, album);
  return found ? { art: found, source: "lookup" } : NONE;
}

function decideOnce(key: string, playerArt: string | undefined, title: string, artist: string, album: string): Promise<SongArt> {
  let p = pending.get(key);
  if (!p) {
    p = decide(playerArt, title, artist, album)
      .then((v) => {
        if (decided.size > 200) decided.clear();
        decided.set(key, v);
        return v;
      })
      .finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

/**
 * The song's picture. `title`, `artist` and `album` are what the player reports
 * (empty strings when missing). While a new song is being decided the previous
 * picture stays up (up to HOLD_MS), so nothing flashes.
 */
export function useSongArt(playerArt: string | undefined, title: string, artist: string, album: string): SongArt {
  const key = `${title}\n${artist}\n${album}\n${playerArt ?? ""}`;
  const [shown, setShown] = useState<SongArt>(() => decided.get(key) ?? NONE);

  useEffect(() => {
    const known = decided.get(key);
    if (known) {
      setShown(known);
      return;
    }
    let alive = true;
    const giveUp = window.setTimeout(() => alive && setShown(NONE), HOLD_MS);
    const start = () =>
      decideOnce(key, playerArt, title, artist, album).then((v) => {
        window.clearTimeout(giveUp);
        if (alive) setShown(v);
      });
    const wait = playerArt ? 0 : window.setTimeout(start, LOOKUP_WAIT_MS);
    if (playerArt) start();
    return () => {
      alive = false;
      window.clearTimeout(giveUp);
      window.clearTimeout(wait);
    };
  }, [key, playerArt, title, artist, album]);

  return shown;
}

/** The playing song's picture (useSongArt with the track's own details), or undefined for none. */
export function useTrackArt(track: NowTrack | null | undefined): string | undefined {
  return useSongArt(track?.artwork ?? undefined, track?.title ?? "", track?.artists.join(", ") ?? "", track?.album ?? "").art;
}
