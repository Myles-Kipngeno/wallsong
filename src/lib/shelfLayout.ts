import type { Settings } from "./settings";

/** The desktop shelf's measurements (CSS px), from the "A · Shelf with Stacks" mockup. */
export const SHELF = {
  height: 68,
  /** From the shelf's bottom to the bottom of the work area. */
  gap: 26,
  /** Kept free above the shelf. */
  clear: 12,
  /** From the player bar's bottom edge to the shelf's top edge. */
  barGap: 14,
} as const;

/** Space (px) the clock, the player bar and the song list take: Poster and Ribbon keep out of it. */
export interface WordInsets {
  top: number;
  bottom: number;
  left: number;
}

/** What the shelf takes off the bottom of the work area: 68 + 26 + 12 = 106 px. */
export const SHELF_ZONE = SHELF.height + SHELF.gap + SHELF.clear;

/** The shelf shows in the player bar layout when Desktop icons is "Shelf". */
export function shelfOn(settings: Settings): boolean {
  return settings.controls.bottom !== "dock" && settings.general.desktopIcons === "shelf";
}

/**
 * Height of the content area in CSS px: the work area (the screen minus the taskbar), minus the
 * shelf zone when the shelf is on. The clock, song list, lyrics and centre cards are placed
 * as fractions of it.
 */
export function contentHeight(settings: Settings, workHeight = window.screen.availHeight || window.innerHeight): number {
  return Math.max(160, workHeight - (shelfOn(settings) ? SHELF_ZONE : 0));
}
