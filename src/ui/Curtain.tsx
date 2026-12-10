// Fades Wallsong in at start-up and out on quit/update over a picture of the
// user's real Windows wallpaper, so the desktop never flashes at the hand-over.
// Purely behind-the-scenes: it is invisible while Wallsong is running.

export interface WallpaperInfo {
  /** Data URL of the user's real Windows wallpaper, if any. */
  image?: string;
  /** Desktop background colour (solid-colour desktops and margins). */
  color: string;
  /** How Windows fits the picture. */
  fit: "fill" | "fit" | "stretch" | "tile" | "center" | "span";
}

const FIT: Record<WallpaperInfo["fit"], { size: string; repeat: string }> = {
  fill: { size: "cover", repeat: "no-repeat" },
  span: { size: "cover", repeat: "no-repeat" },
  fit: { size: "contain", repeat: "no-repeat" },
  stretch: { size: "100% 100%", repeat: "no-repeat" },
  tile: { size: "auto", repeat: "repeat" },
  center: { size: "auto", repeat: "no-repeat" },
};

/** Calls onSettled(shown) when a fade finishes. Starts at full opacity on the
 *  first paint when shown is true, with no fade. */
export function Curtain({
  wallpaper,
  shown,
  onSettled,
}: {
  wallpaper: WallpaperInfo | null;
  shown: boolean;
  onSettled?: (shown: boolean) => void;
}) {
  const fit = FIT[wallpaper?.fit ?? "fill"];
  return (
    <div
      aria-hidden="true"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        pointerEvents: "none",
        opacity: shown ? 1 : 0,
        transition: "opacity 420ms ease",
        backgroundColor: wallpaper?.color ?? "#000",
        backgroundImage: wallpaper?.image ? `url("${wallpaper.image}")` : undefined,
        backgroundSize: fit.size,
        backgroundRepeat: fit.repeat,
        backgroundPosition: "center",
      }}
      onTransitionEnd={(e) => {
        if (e.propertyName === "opacity") onSettled?.(shown);
      }}
    />
  );
}
