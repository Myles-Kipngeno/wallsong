import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { cutOutPerson, type Cutout } from "./cutout";

// The picture the Poster lyric style builds its scenes around.
//
// 1. The artist: their photo from Deezer (Rust command lookup_artist_photo),
//    with the person cut out on this PC, so the lyrics can sit behind them.
// 2. If there's no photo, or no person could be cut out of it: the song's cover.
// 3. Neither: just the words.
//
// Cut-outs are kept for the session, by artist, so going back to an artist is instant.

export type PosterImageKind = "person" | "cover";

export interface PosterImage {
  kind: PosterImageKind;
  src: string;
  /** Width / height. */
  aspect: number;
}

/** Cut-outs by artist; null means we looked and there's no usable photo. */
const people = new Map<string, Cutout | null>();
const PEOPLE_MAX = 30;

function keyOf(artist: string | undefined): string {
  return (artist ?? "").trim().toLowerCase();
}

function remember(key: string, cut: Cutout | null) {
  if (people.size >= PEOPLE_MAX) {
    const oldest = people.keys().next().value;
    if (oldest !== undefined) {
      const gone = people.get(oldest);
      if (gone) URL.revokeObjectURL(gone.src);
      people.delete(oldest);
    }
  }
  people.set(key, cut);
}

/**
 * @param artist The artist as the player reports it.
 * @param cover  The song's cover (data URL or URL), if any.
 * @param photo  For previews: a photo to cut out instead of looking the artist up.
 */
export function usePosterImage(artist?: string, cover?: string, photo?: string): PosterImage | null {
  const key = photo ? `photo:${photo.slice(0, 64)}` : keyOf(artist);
  const [person, setPerson] = useState<Cutout | null>(() => people.get(key) ?? null);

  useEffect(() => {
    let alive = true;
    setPerson(people.get(key) ?? null);
    if (!key || people.has(key)) return;
    (async () => {
      let found: string | null = photo ?? null;
      if (!found) {
        if (!isTauri()) return;
        try {
          found = await invoke<string | null>("lookup_artist_photo", { artist });
        } catch {
          return; // The lookup itself failed: try again next time this artist plays.
        }
      }
      const cut = found ? await cutOutPerson(found) : null;
      remember(key, cut);
      if (alive) setPerson(cut);
    })();
    return () => {
      alive = false;
    };
  }, [key, artist, photo]);

  if (person) return { kind: "person", src: person.src, aspect: person.width / person.height };
  if (cover) return { kind: "cover", src: cover, aspect: 1 };
  return null;
}
