import { useEffect, useState } from "react";
import { on } from "./bus";

/**
 * Frosted glass across two windows. The controls live in the overlay window, but the video and
 * lyrics they sit on are drawn by the wallpaper window, so the overlay's own backdrop-filter
 * only sees its transparent pixels. The overlay sends where its glass pieces are, and the
 * wallpaper puts frosted glass in those spots; the overlay's tinted glass then sits on it.
 * Both windows cover the same monitor, so their CSS px line up.
 *
 * The frost is the song's artwork, blurred once per song and lined up with the backdrop, not
 * a live backdrop-filter: a live blur had to be redone every frame the lyrics or the glow
 * moved under the bar, which cost about a CPU core and a tenth of the graphics card.
 */
export interface GlassPiece {
  x: number;
  y: number;
  w: number;
  h: number;
  /** CSS border-radius of the piece, as computed. */
  radius: string;
  /** Blur in px (24 for the glass, 30 for the "Starting on" card). */
  blur: number;
  /** Book style's light glass: plain paper under it, not frosted art. */
  light?: boolean;
}

/** Size of the pre-blurred art: stretched over the screen, 64 px already reads as heavy blur. */
const ART_PX = 64;
const BAKED_FILTER = "blur(1.6px) saturate(1.4) brightness(0.5)";

/** The artwork, blurred once into a small image (null while loading, or if it can't be read). */
function useFrost(artwork: string | null): string | null {
  const [frost, setFrost] = useState<{ art: string; url: string } | null>(null);
  useEffect(() => {
    if (!artwork) return;
    let live = true;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!live) return;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = ART_PX;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const m = 4;
        ctx.filter = BAKED_FILTER;
        ctx.drawImage(img, -m, -m, ART_PX + 2 * m, ART_PX + 2 * m);
        setFrost({ art: artwork, url: canvas.toDataURL("image/png") });
      } catch {
        // Artwork from a site that doesn't allow reading it back: plain tinted glass.
      }
    };
    img.src = artwork;
    return () => {
      live = false;
    };
  }, [artwork]);
  return frost && frost.art === artwork ? frost.url : null;
}

/** Frosted glass under the overlay's glass pieces; for the wallpaper on the overlay's screen. */
export function GlassPatches({ artwork }: { artwork: string | null }) {
  const [pieces, setPieces] = useState<GlassPiece[]>([]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on<GlassPiece[]>("glass", setPieces).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  const frost = useFrost(artwork);
  if (!pieces.length) return null;
  // Line the art up with the backdrop's (styles.css .backdrop-art: 108% of the screen, centred, cover).
  const W = window.innerWidth;
  const H = window.innerHeight;
  const side = Math.max(1.08 * W, 1.08 * H);
  const artX = -0.04 * W + (1.08 * W - side) / 2;
  const artY = -0.04 * H + (1.08 * H - side) / 2;
  return (
    <div className="glass-patches" aria-hidden="true">
      {pieces.map((p, i) => (
        <i
          key={i}
          className={p.light ? "light" : undefined}
          style={{
            left: p.x,
            top: p.y,
            width: p.w,
            height: p.h,
            borderRadius: p.radius,
            backgroundImage: frost && !p.light ? `linear-gradient(rgba(0, 0, 0, 0.3), rgba(0, 0, 0, 0.3)), url(${frost})` : undefined,
            backgroundSize: frost && !p.light ? `100% 100%, ${side}px ${side}px` : undefined,
            backgroundPosition: frost && !p.light ? `0 0, ${artX - p.x}px ${artY - p.y}px` : undefined,
          }}
        />
      ))}
    </div>
  );
}
