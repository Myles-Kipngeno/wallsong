import { useEffect, useRef } from "react";

/**
 * Size of the pre-blurred art. Stretched full-screen, a 64 px canvas already looks
 * heavily blurred, so the blur is computed once per song instead of every frame.
 */
const ART_PX = 64;
const BAKED_FILTER = "blur(1.6px) saturate(1.35) brightness(0.5)";

/**
 * Shown when there's no music video on screen: the album art, huge and
 * pre-blurred into a lightweight canvas. Falls back to a dark gradient.
 */
export function Backdrop({ artwork }: { artwork: string | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!artwork || !ctx) return;
    let live = true;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!live) return;
      const m = 4;
      ctx.clearRect(0, 0, ART_PX, ART_PX);
      ctx.filter = BAKED_FILTER;
      ctx.drawImage(img, -m, -m, ART_PX + 2 * m, ART_PX + 2 * m);
    };
    img.src = artwork;
    return () => {
      live = false;
    };
  }, [artwork]);

  return (
    <div className="backdrop" aria-hidden="true">
      {artwork && <canvas key={artwork} ref={canvas} className="backdrop-art" width={ART_PX} height={ART_PX} />}
      <div className="backdrop-shade" />
    </div>
  );
}
