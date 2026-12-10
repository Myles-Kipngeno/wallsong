import { useEffect, useState } from "react";
import { on } from "./bus";

/**
 * Clean view: everything but the lyrics (or the video) fades away: the player bar, its icons,
 * the shelf, the clock, the glow. The control layer owns it (src/overlay/Overlay.tsx): it's
 * switched from the "…" menu, the tray, Ctrl+Alt+H, a double-click on the bare desktop or the
 * "Show controls" pill, kept in localStorage and announced to the other windows ("clean-view").
 */

const KEY = "wallsong.cleanView";
/** How long the pieces take to fade; they're hidden (and stop drawing) after it. */
export const CLEAN_FADE_MS = 250;

export function readCleanView(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function writeCleanView(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    // Not saved; it still applies until Wallsong restarts.
  }
}

/** Follows clean view in a window that doesn't own it (the wallpapers). */
export function useCleanView(): boolean {
  const [clean, setClean] = useState(readCleanView);
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on<boolean>("clean-view", (v) => setClean(v === true)).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return clean;
}

/**
 * Keeps faded pieces mounted while they fade, then unmounts them (so they stop drawing); on the
 * way back they mount faded and fade in. `faded` drives the CSS, `mounted` the rendering.
 */
export function useFadeGate(hide: boolean, ms = CLEAN_FADE_MS): { mounted: boolean; faded: boolean } {
  const [mounted, setMounted] = useState(!hide);
  const [faded, setFaded] = useState(hide);
  useEffect(() => {
    if (hide) {
      setFaded(true);
      const id = window.setTimeout(() => setMounted(false), ms);
      return () => window.clearTimeout(id);
    }
    setMounted(true);
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => setFaded(false));
    });
    return () => cancelAnimationFrame(id);
  }, [hide, ms]);
  return { mounted, faded };
}
