import { useEffect, useState } from "react";

// Tells real song artwork apart from an image a browser or app puts in its
// place. When a site doesn't give the browser the song's artwork, Windows'
// media session hands Wallsong the browser's own logo or the site's icon
// instead, and that should never become the background or the album colours.
//
// An image is NOT song art when:
// - it is tiny (an icon), or
// - a real part of it is see-through (logos are; album covers never are), or
// - the exact same picture has already turned up for other songs and this
//   song shares neither the artist nor the album with any of them (a browser
//   shows the same logo for every song; a cover belongs to one artist or
//   album). Remembered between runs, so it can only slip through once.

/** Shorter side below this (px) is an icon, not artwork. */
const MIN_SIDE = 96;
/** Share of see-through pixels above which it's a logo. */
const MAX_SEE_THROUGH = 0.06;
const STORE_KEY = "wallsong.artSeen.v1";
const STORE_MAX = 300;

export type ArtVerdict = "art" | "missing" | "icon" | "see-through" | "repeated";

const verdicts = new Map<string, ArtVerdict>();

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Share of see-through pixels and a 64-bit picture fingerprint, or null if
 *  the pixels can't be read (art from another site without CORS). */
function inspect(img: HTMLImageElement): { seeThrough: number; hash: string } | null {
  try {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 32;
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    g.drawImage(img, 0, 0, 32, 32);
    const px = g.getImageData(0, 0, 32, 32).data;
    let clear = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 200) clear++;

    // Difference hash on a 9x8 grey copy laid on white, so it doesn't care about
    // size, format or small compression changes.
    const h = document.createElement("canvas");
    h.width = 9;
    h.height = 8;
    const hg = h.getContext("2d", { willReadFrequently: true });
    if (!hg) return null;
    hg.fillStyle = "#fff";
    hg.fillRect(0, 0, 9, 8);
    hg.drawImage(img, 0, 0, 9, 8);
    const d = hg.getImageData(0, 0, 9, 8).data;
    const grey = (x: number, y: number) => {
      const i = (y * 9 + x) * 4;
      return d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    };
    let bits = "";
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += grey(x, y) > grey(x + 1, y) ? "1" : "0";
    let hash = "";
    for (let i = 0; i < 64; i += 4) hash += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return { seeThrough: clear / 1024, hash };
  } catch {
    return null;
  }
}

/** Two songs belong to the same owner when they share the artist or the album. */
function sameOwner(a: string, b: string): boolean {
  const [artistA, albumA] = a.split("\u0001");
  const [artistB, albumB] = b.split("\u0001");
  return (!!artistA && artistA === artistB) || (!!albumA && albumA === albumB);
}

function readSeen(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Record<string, string[]>;
  } catch {
    return {};
  }
}

function writeSeen(seen: Record<string, string[]>) {
  try {
    const keys = Object.keys(seen);
    for (const k of keys.slice(0, Math.max(0, keys.length - STORE_MAX))) delete seen[k];
    localStorage.setItem(STORE_KEY, JSON.stringify(seen));
  } catch {
    // Storage full or blocked: the other checks still work.
  }
}

/**
 * Decide whether `src` is real artwork for the current song, by `artist` and
 * `album` (empty string if the player gives none).
 */
export async function checkArt(src: string | undefined, artist: string, album: string): Promise<ArtVerdict> {
  if (!src) return "missing";
  const img = await loadImage(src);
  if (!img || !img.naturalWidth) return "missing";
  if (Math.min(img.naturalWidth, img.naturalHeight) < MIN_SIDE) return "icon";
  const look = inspect(img);
  if (!look) return "art";
  if (look.seeThrough > MAX_SEE_THROUGH) return "see-through";

  const seen = readSeen();
  const owners = seen[look.hash] ?? [];
  const who = `${artist.trim().toLowerCase()}\u0001${album.trim().toLowerCase()}`;
  if (who !== "\u0001" && !owners.includes(who)) {
    owners.push(who);
    seen[look.hash] = owners.slice(-6);
    writeSeen(seen);
  }
  // An app image: the same picture showed up for other songs, and this song
  // shares neither artist nor album with any of them.
  const others = owners.filter((o) => o !== who);
  return others.length > 0 && !others.some((o) => sameOwner(o, who)) ? "repeated" : "art";
}

/**
 * React hook: the artwork URL if it is real song art, otherwise undefined.
 * Treat undefined exactly like a song with no artwork at all (backgrounds and
 * album colours fall back to their defaults).
 */
export function useRealArt(src: string | undefined, artist: string, album: string): string | undefined {
  const key = `${artist}\n${album}\n${src ?? ""}`;
  const [result, setResult] = useState<{ key: string; ok: boolean }>(() => ({
    key,
    ok: verdicts.get(key) === "art",
  }));

  useEffect(() => {
    let alive = true;
    const known = verdicts.get(key);
    if (known) {
      setResult({ key, ok: known === "art" });
      return;
    }
    checkArt(src, artist, album).then((v) => {
      if (verdicts.size > 200) verdicts.clear();
      verdicts.set(key, v);
      if (alive) setResult({ key, ok: v === "art" });
    });
    return () => {
      alive = false;
    };
  }, [key, src, artist, album]);

  return result.key === key && result.ok ? src : undefined;
}
