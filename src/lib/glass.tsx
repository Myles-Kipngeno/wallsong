import { useEffect, useState } from "react";
import { on } from "./bus";

/**
 * Frosted glass across two windows. The controls live in the overlay window, but the video and
 * lyrics they sit on are drawn by the wallpaper window, so the overlay's own backdrop-filter
 * only sees its transparent pixels. The overlay sends where its glass pieces are, and the
 * wallpaper blurs that spot of itself; the overlay's tinted glass then sits on the blur.
 * Both windows cover the same monitor, so their CSS px line up.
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
}

/** Blur patches under the overlay's glass pieces; for the wallpaper on the overlay's screen. */
export function GlassPatches() {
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
  if (!pieces.length) return null;
  return (
    <div className="glass-patches" aria-hidden="true">
      {pieces.map((p, i) => (
        <i
          key={i}
          style={{
            left: p.x,
            top: p.y,
            width: p.w,
            height: p.h,
            borderRadius: p.radius,
            backdropFilter: `blur(${p.blur}px) saturate(140%)`,
            WebkitBackdropFilter: `blur(${p.blur}px) saturate(140%)`,
          }}
        />
      ))}
    </div>
  );
}
