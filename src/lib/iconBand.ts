import { useEffect, useState } from "react";
import { call, on } from "./bus";
import { inTauri } from "./native";

/** The desktop icon band along the bottom of the screen, in physical pixels (height 0: none). */
export interface IconBand {
  top: number;
  height: number;
  rows: number;
  perRow: number;
}

export function useIconBand(): IconBand {
  const [band, setBand] = useState<IconBand>({ top: 0, height: 0, rows: 0, perRow: 0 });
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    let disposed = false;
    void call<IconBand>("icon_band_state").then(setBand).catch(() => {});
    on<IconBand>("icon-band", setBand).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return band;
}

/**
 * Height of the content area in CSS px: the screen's work area (minus the taskbar) down to
 * where the icon band starts.
 */
export function contentHeight(band: IconBand): number {
  const work = window.screen.availHeight || window.innerHeight;
  const top = band.height > 0 ? band.top / (window.devicePixelRatio || 1) : work;
  return Math.max(160, Math.min(work, top));
}
