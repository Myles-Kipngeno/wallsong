import { useId } from "react";

/** Wallsong's own icon set: simple 24px glyphs, filled with the current text colour. */
const PATHS = {
  play: "M8 5.5v13l11-6.5z",
  pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
  prev: "M6 5h2v14H6zM19 5.5v13L9.5 12z",
  next: "M16 5h2v14h-2zM5 5.5v13L14.5 12z",
  repeat: "M7 7h10v3l4-4-4-4v3H5v6h2zM17 17H7v-3l-4 4 4 4v-3h12v-6h-2z",
  repeatOne: "M7 7h10v3l4-4-4-4v3H5v6h2zM17 17H7v-3l-4 4 4 4v-3h12v-6h-2zM11 9.5h1.6V15H11v-3.6l-1 .4v-1.3z",
  heart: "M12 20.3 10.6 19C5.4 14.4 2 11.3 2 7.6 2 4.6 4.4 2.3 7.4 2.3c1.7 0 3.4.8 4.6 2.1 1.2-1.3 2.9-2.1 4.6-2.1 3 0 5.4 2.3 5.4 5.3 0 3.7-3.4 6.8-8.6 11.4zM7.4 4.3C5.5 4.3 4 5.8 4 7.6c0 2.8 3 5.6 8 10 5-4.4 8-7.2 8-10 0-1.8-1.5-3.3-3.4-3.3-1.5 0-2.9.9-3.6 2.2h-2c-.7-1.3-2.1-2.2-3.6-2.2z",
  heartFill: "M12 20.3 10.6 19C5.4 14.4 2 11.3 2 7.6 2 4.6 4.4 2.3 7.4 2.3c1.7 0 3.4.8 4.6 2.1 1.2-1.3 2.9-2.1 4.6-2.1 3 0 5.4 2.3 5.4 5.3 0 3.7-3.4 6.8-8.6 11.4z",
  more: "M5 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z",
  lyrics: "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-4 3.5V17H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h2v1.2L8.4 15H19V6zm2 2h10v1.6H7zm0 3h7v1.6H7z",
  timing: "M5 4h2v6H5zM5 14h2v6H5zM3 10h6v2H3zM11 4h2v10h-2zM11 18h2v2h-2zM9 14h6v2H9zM17 4h2v3h-2zM17 11h2v9h-2zM15 7h6v2h-6z",
  moon: "M14.5 3.2a8.8 8.8 0 1 0 6.3 12.3A7.3 7.3 0 0 1 14.5 3.2zm-2.4 2.1a9.3 9.3 0 0 0 6.6 11.3A6.8 6.8 0 1 1 12.1 5.3z",
  volume: "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15 8.5a5 5 0 0 1 0 7l-1.4-1.4a3 3 0 0 0 0-4.2zM17.8 5.7a9 9 0 0 1 0 12.6l-1.4-1.4a7 7 0 0 0 0-9.8z",
  volumeOff: "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.3 9.3l1.4-1.4 2 2 2-2 1.4 1.4-2 2 2 2-1.4 1.4-2-2-2 2-1.4-1.4 2-2z",
  search: "M10.5 4a6.5 6.5 0 0 1 5.2 10.4l4.2 4.2-1.4 1.4-4.2-4.2A6.5 6.5 0 1 1 10.5 4zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z",
  settings: "M10.6 2h2.8l.5 2.6 1.6.7 2.2-1.5 2 2-1.5 2.2.7 1.6 2.6.5v2.8l-2.6.5-.7 1.6 1.5 2.2-2 2-2.2-1.5-1.6.7-.5 2.6h-2.8l-.5-2.6-1.6-.7-2.2 1.5-2-2 1.5-2.2-.7-1.6L2 13.4v-2.8l2.6-.5.7-1.6-1.5-2.2 2-2 2.2 1.5 1.6-.7zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z",
  collapse: "M4 14h6v6H8v-2.6l-3.3 3.3-1.4-1.4L6.6 16H4zM20 10h-6V4h2v2.6l3.3-3.3 1.4 1.4L17.4 8H20z",
  expand: "M3 3h6v2H6.4l3.3 3.3-1.4 1.4L5 6.4V9H3zM21 21h-6v-2h2.6l-3.3-3.3 1.4-1.4 3.3 3.3V15h2z",
  close: "M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4z",
  plus: "M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z",
  playNext: "M4 6h11v2H4zM4 11h8v2H4zM4 16h8v2H4zM15 11.5v7l5-3.5z",
  queue: "M4 6h16v2H4zM4 11h16v2H4zM4 16h10v2H4z",
  chevronDown: "M6.4 8.6 12 14.2l5.6-5.6L19 10l-7 7-7-7z",
  shuffle: "M16 3h5v5l-1.8-1.8L5.4 20 4 18.6 17.8 4.8zM4 5.4 5.4 4l5.1 5.1-1.4 1.4zM13.5 14.9l1.4-1.4 4.3 4.3L21 16v5h-5l1.8-1.8z",
  check: "M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6L20.1 8.4 18.7 7z",
  back: "M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z",
  source: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0-5a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16z",
  monitor: "M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-7v2h3v2H7v-2h3v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h16V6z",
  sparkle: "M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7z",
  palette: "M12 3a9 9 0 0 0 0 18c1.1 0 1.6-.8 1.6-1.6 0-.5-.2-.8-.4-1.1-.3-.4-.5-.7-.5-1.2 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5c0-4.1-4-7.5-9-7.5zM7 12.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-4a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm4 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3 4a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z",
  clock: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1 3h2v4.6l3.3 2-1 1.7L11 12.7z",
  video: "M3 6h12a1 1 0 0 1 1 1v3l5-3v10l-5-3v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z",
  power: "M11 2h2v10h-2zM6.3 5.3l1.4 1.4A6.5 6.5 0 1 0 16.3 6.7l1.4-1.4A8.5 8.5 0 1 1 6.3 5.3z",
  dock: "M3 15h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1zm1 2v1h3v-1zm5 0v1h3v-1zm5 0v1h3v-1zM6 4h12v8H6zm2 2v4h8V6z",
  card: "M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 2v9h12V4zm1 11v1.6h10V15zm0 3v1.4h6V18z",
  bottom: "M3 4h18v2H3zM3 9h18v2H3zM3 16h18a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z",
  grid: "M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z",
  refresh: "M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4z",
  wand: "M7.5 5.6 10 7 8.6 4.5 10 2 7.5 3.4 5 2l1.4 2.5L5 7zm12 9.8L17 14l1.4 2.5L17 19l2.5-1.4L22 19l-1.4-2.5L22 14zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5zm-7.63 5.29a1 1 0 0 0-1.41 0L1.29 18.96a1 1 0 0 0 0 1.41l2.34 2.34a1 1 0 0 0 1.41 0L16.7 11.05a1 1 0 0 0 0-1.41zm-1.03 5.49-2.12-2.12 2.44-2.44 2.12 2.12z",
  gearCircle:
    "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 1.8a8.2 8.2 0 1 1 0 16.4 8.2 8.2 0 0 1 0-16.4zM11.2 6.5h1.6l.3 1.5.9.4 1.3-.9 1.1 1.1-.9 1.3.4.9 1.5.3v1.6l-1.5.3-.4.9.9 1.3-1.1 1.1-1.3-.9-.9.4-.3 1.5h-1.6l-.3-1.5-.9-.4-1.3.9-1.1-1.1.9-1.3-.4-.9-1.5-.3v-1.6l1.5-.3.4-.9-.9-1.3 1.1-1.1 1.3.9.9-.4zm.8 3.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
  speaker: "M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15 8.5a5 5 0 0 1 0 7l-1.4-1.4a3 3 0 0 0 0-4.2z",
  eye: "M12 5C7.2 5 3.4 8 2 12c1.4 4 5.2 7 10 7s8.6-3 10-7c-1.4-4-5.2-7-10-7zm0 2c-3.6 0-6.5 2.1-7.8 5 1.3 2.9 4.2 5 7.8 5s6.5-2.1 7.8-5c-1.3-2.9-4.2-5-7.8-5zm0 1.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4z",
} as const;

/** Glyphs crossed out by a slash, with a gap cut around it so it stands clear. */
const CROSSED = { eyeOff: "eye" } as const satisfies Record<string, keyof typeof PATHS>;
const SLASH = "M4.2 2.8 21.2 19.8 19.8 21.2 2.8 4.2z";
const SLASH_GAP = "M1.6-1.6 25.6 22.4 22.4 25.6-1.6 1.6z";

/** Glyphs drawn as lines (2 px, round ends) rather than filled shapes. */
const STROKED = {
  // Share: an arrow leaving a box.
  share: ["M12 14.5V3.8M8.2 7.4 12 3.6l3.8 3.8", "M8.6 10.2H7.4a2.4 2.4 0 0 0-2.4 2.4v5.6a2.4 2.4 0 0 0 2.4 2.4h9.2a2.4 2.4 0 0 0 2.4-2.4v-5.6a2.4 2.4 0 0 0-2.4-2.4h-1.2"],
} as const;

export type IconName = keyof typeof PATHS | keyof typeof CROSSED | keyof typeof STROKED;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const mask = "icon-gap" + useId().replace(/[^\w-]/g, "");
  if (name in STROKED) {
    return (
      <svg className="icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <g fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          {STROKED[name as keyof typeof STROKED].map((d) => (
            <path key={d} d={d} />
          ))}
        </g>
      </svg>
    );
  }
  if (name in CROSSED) {
    const glyph = PATHS[CROSSED[name as keyof typeof CROSSED]];
    return (
      <svg className="icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <rect width="24" height="24" fill="#fff" />
          <path d={SLASH_GAP} fill="#000" />
        </mask>
        <path d={glyph} fill="currentColor" fillRule="evenodd" mask={`url(#${mask})`} />
        <path d={SLASH} fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg className="icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={PATHS[name as keyof typeof PATHS]} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
