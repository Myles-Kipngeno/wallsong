import { useEffect, useState } from "react";
import { call, on } from "./bus";
import { inTauri } from "./native";

/** Every lyric style Wallsong can draw. */
export const LYRIC_STYLES = [
  { id: "stack", label: "Stack", hint: "Line builds word by word" },
  { id: "drop", label: "Drop", hint: "Words fall and pile up" },
  { id: "scrawl", label: "Scrawl", hint: "Marker on a wall" },
  { id: "sweep", label: "Sweep", hint: "Huge words wipe across" },
  { id: "tube", label: "Tube", hint: "Old TV glow" },
  { id: "lens", label: "Lens", hint: "Bulging fisheye word" },
  { id: "stretch", label: "Stretch", hint: "Tall warped letters" },
  { id: "stars", label: "Stars", hint: "Words joined like stars" },
  { id: "chat", label: "Chat", hint: "Lines as messages" },
  { id: "icons", label: "Icons", hint: "Words with little pictures" },
  { id: "roll", label: "Roll", hint: "One big word at a time, rolling up" },
  { id: "orbit", label: "Orbit", hint: "A drum of words that turns one notch per word" },
  { id: "tape", label: "Tape", hint: "Each word on a tilted strip of orange tape" },
  { id: "cascade", label: "Cascade", hint: "The line stacks up, the sung word biggest at the bottom" },
  { id: "slam", label: "Slam", hint: "A camera glides over a canvas of words" },
  { id: "mixed", label: "Mixed", hint: "Cascade, Tape, Orbit or Slam, picked line by line" },
  { id: "depth", label: "Depth", hint: "Fly through the words, one at a time" },
  { id: "globe", label: "Globe", hint: "The song wrapped round a glass ball that turns word by word" },
  { id: "book", label: "Book", hint: "Lyrics printed in a page of a novel, highlighted as they're sung" },
  { id: "poster", label: "Poster", hint: "A kinetic lyric video around the artist, on the album's colour" },
  { id: "ribbon", label: "Ribbon", hint: "The words ride a satin ribbon that ripples with the beat" },
  { id: "arena", label: "Arena", hint: "A live show: giant LED screen, lasers and a crowd jumping to the beat" },
  { id: "thunder", label: "Thunder", hint: "Lightning strikes each word as it's sung" },
  { id: "woofer", label: "Woofer", hint: "A giant speaker punches the words out at you. Made for heavy bass" },
  { id: "shatter", label: "Shatter", hint: "Kicks crack each word until it bursts into pieces" },
  { id: "skyline", label: "Skyline", hint: "Rooftop letters on a city that bounces like an equaliser" },
  { id: "vinyl", label: "Vinyl", hint: "Lyrics in a record's groove, scratched by the kicks" },
  { id: "swarm", label: "Swarm", hint: "Thousands of sparks rush together into every word" },
  { id: "neon", label: "Neon", hint: "A hanging sign that flickers on word by word" },
] as const;

export type LyricStyle = (typeof LYRIC_STYLES)[number]["id"];

/** The styles drawn by the shared canvas engine (src/lyrics/canvas). */
export const CANVAS_STYLES = ["arena", "thunder", "woofer", "shatter", "skyline", "vinyl", "swarm", "neon"] as const;
export type CanvasStyle = (typeof CANVAS_STYLES)[number];
export const isCanvasStyle = (style: LyricStyle): style is CanvasStyle => (CANVAS_STYLES as readonly string[]).includes(style);

/** What's behind the lyrics when there's no music video. */
export const BACKGROUNDS = [
  { id: "blur", label: "Blur", hint: "The song's cover, blurred" },
  { id: "shine", label: "Shine", hint: "Light streaks flying out over the song's cover" },
] as const;

export type Background = (typeof BACKGROUNDS)[number]["id"];
export type DisplayRole = "all" | "video" | "lyrics" | "off";

/** One tile in the Dock. Order in `dock.items` is the order on screen. */
export type DockItem =
  | { type: "clock" }
  | { type: "nowPlaying" }
  /** Every player control from the v0.3 bar (v0.5.1). Added after Now Playing to older settings by the core. */
  | { type: "controls" }
  | { type: "calendar" }
  | { type: "weather" }
  | { type: "battery" }
  | { type: "desktop" }
  | { type: "recycle" }
  | { type: "pin"; path: string; name: string };

export type DockTileType = DockItem["type"];

export const DEFAULT_DOCK_ITEMS: DockItem[] = [
  { type: "clock" },
  { type: "nowPlaying" },
  { type: "controls" },
  { type: "weather" },
  { type: "calendar" },
  { type: "battery" },
  { type: "desktop" },
  { type: "recycle" },
];

/** The floating player card's layouts. */
export const CARD_LAYOUTS = [
  { id: "compact", label: "Compact" },
  { id: "squared", label: "Squared" },
  { id: "fullCover", label: "Full Cover" },
  { id: "halfCover", label: "Half Cover" },
  { id: "minimal", label: "Minimal" },
  { id: "vinyl", label: "Vinyl" },
  { id: "minimalArt", label: "Minimal Art Color" },
  { id: "vinylArt", label: "Vinyl Art Color" },
] as const;

export type CardLayout = (typeof CARD_LAYOUTS)[number]["id"];

export interface Settings {
  /** "auto", "wallsong", or a Windows app id to follow. */
  source: string;
  lyrics: {
    visible: boolean;
    style: LyricStyle;
    font: string;
    size: number;
    colorMode: "auto" | "custom";
    text: string;
    highlight: string;
    secondary: string;
    /** Picking Roll the first time switched the clock to compact (only ever done once). */
    rollClockApplied: boolean;
    /** Orbit (and Orbit lines in Mixed): "flat", or "deep" with the previous word tipped back. */
    orbitLook: "flat" | "deep";
    /** Cascade, Tape, Orbit, Slam and Mixed: album accent for red and album secondary for gold. */
    albumColours: boolean;
    /** The line style used before Globe, Book or Depth, for the tray's "Lyric style" item to come back to. */
    previousStyle: LyricStyle;
    /** Emojis pop up next to sung words like love, home or fire, in every style (tray > Lyric emojis). */
    emojis: boolean;
  };
  clock: {
    visible: boolean;
    /** "tall": the big narrow clock. "compact": small and light, made for Roll. */
    layout: "tall" | "compact";
    font: string;
    size: number;
    hours: "12" | "24";
    showDate: boolean;
  };
  glow: {
    visible: boolean;
    style: "flame" | "smooth" | "chase";
    /** Chase: how many lights travel around the edge (1 to 3). */
    comets: number;
    thickness: number;
    intensity: number;
    motion: number;
    sparks: boolean;
    colors: "album" | "custom";
    primary: string;
    secondary: string;
  };
  video: { enabled: boolean; dim: number };
  /** Behind the lyrics when there's no music video: "blur" (the blurred cover) or "shine". */
  background: Background;
  displays: Record<string, DisplayRole>;
  controlsDisplay: string | null;
  keepAwake: boolean;
  controls: {
    tilt: boolean;
    listCollapsed: boolean;
    /** "dock": the Dock of tiles. "bar": the v0.3 player bar. */
    /** "bar": the player bar (video) layout, the default. "dock": the Dock of tiles. */
    bottom: "dock" | "bar";
  };
  general: {
    /**
     * "shelf": Wallsong's desktop shelf along the bottom, Windows' icons hidden (default).
     * "desktop": Windows' own icons in your layout. "dock": hidden (in the Dock's Desktop tile).
     */
    desktopIcons: "shelf" | "desktop" | "dock";
    /** "auto": download & install on startup; "notify": download & prompt; "off": manual only. */
    autoUpdate: "auto" | "notify" | "off";
    /** Writes %LOCALAPPDATA%\Wallsong\desktop.log (how the wallpaper sits on the desktop). */
    desktopDebugLog: boolean;
  };
  /** The desktop shelf. Items are named by their parsing name (full path, or ::{CLSID}). */
  shelf: {
    /** Pinned items in order (at most 8). null until you pin or unpin something: then the 8 most-opened, topped up with apps A–Z. */
    pinned: string[] | null;
    /** How often each item was opened from the shelf. */
    opens: Record<string, number>;
    /** Items you moved to another stack: the stack's name. */
    stacks: Record<string, string>;
  };
  dock: {
    /** Folded down to just the song (the chevron). */
    folded: boolean;
    items: DockItem[];
    weatherCity: string;
    weatherLat: number | null;
    weatherLon: number | null;
    weatherUnit: "c" | "f";
    clockStyle: "analog" | "digital";
  };
  /** The floating player card. */
  card: {
    open: boolean;
    layout: CardLayout;
    /** Top-left corner as a share of the screen; null = next to the Now Playing tile. */
    x: number | null;
    y: number | null;
    tilt: boolean;
    /** Lives in its own always-on-top window instead of on the desktop. */
    onTop: boolean;
    /** Shows the current lyric line. */
    lyrics: boolean;
  };
  liked: Array<{ videoId: string; title: string; artists: string[]; thumbnail: string | null }>;
}

export const DEFAULT_SETTINGS: Settings = {
  source: "auto",
  lyrics: {
    visible: true,
    style: "globe",
    font: "nunito",
    size: 1,
    colorMode: "auto",
    text: "#ffffff",
    highlight: "#ff9a3d",
    secondary: "#c9c9d6",
    rollClockApplied: false,
    orbitLook: "flat",
    albumColours: false,
    previousStyle: "stack",
    emojis: true,
  },
  clock: { visible: true, layout: "tall", font: "antonio", size: 1, hours: "12", showDate: true },
  glow: {
    visible: true,
    style: "flame",
    comets: 2,
    thickness: 1,
    intensity: 1,
    motion: 1,
    sparks: true,
    colors: "album",
    primary: "#ff3d8b",
    secondary: "#ff9a3d",
  },
  video: { enabled: true, dim: 0.3 },
  background: "shine",
  displays: {},
  controlsDisplay: null,
  keepAwake: true,
  controls: { tilt: true, listCollapsed: false, bottom: "bar" },
  general: { desktopIcons: "shelf", autoUpdate: "auto", desktopDebugLog: false },
  shelf: { pinned: null, opens: {}, stacks: {} },
  dock: {
    folded: false,
    items: DEFAULT_DOCK_ITEMS,
    weatherCity: "",
    weatherLat: null,
    weatherLon: null,
    weatherUnit: "c",
    clockStyle: "analog",
  },
  card: { open: false, layout: "fullCover", x: null, y: null, tilt: true, onTop: false, lyrics: true },
  liked: [],
};

/** Globe, Book and Depth draw the whole screen; every other style is a line style. */
export const isSceneStyle = (style: LyricStyle): boolean => style === "globe" || style === "book" || style === "depth";

/**
 * The tray's "Lyric style" item cycles Globe -> Book -> Depth -> the line style used before
 * them (the classic line view, Stack, if there wasn't one) -> Globe.
 */
export function lyricStyleToggle(lyrics: Settings["lyrics"]): SettingsPatch {
  if (lyrics.style === "globe") return { lyrics: { style: "book" } };
  if (lyrics.style === "book") return { lyrics: { style: "depth" } };
  if (lyrics.style === "depth") return { lyrics: { style: isSceneStyle(lyrics.previousStyle) ? "stack" : lyrics.previousStyle } };
  return { lyrics: { style: "globe", previousStyle: lyrics.style } };
}

type Plain = Record<string, unknown>;

function isPlain(v: unknown): v is Plain {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Stored values over defaults, key by key, so new settings get their default. */
export function withDefaults<T>(defaults: T, stored: unknown): T {
  if (!isPlain(defaults) || !isPlain(stored)) return (stored ?? defaults) as T;
  const out: Plain = { ...defaults };
  for (const [key, value] of Object.entries(stored)) {
    out[key] = key in defaults && isPlain((defaults as Plain)[key]) ? withDefaults((defaults as Plain)[key], value) : value;
  }
  return out as T;
}

export type SettingsPatch = { [K in keyof Settings]?: Settings[K] extends object ? Partial<Settings[K]> | Settings[K] : Settings[K] };

const LOCAL_KEY = "wallsong.settings";
const local = typeof BroadcastChannel !== "undefined" && !inTauri ? new BroadcastChannel("wallsong-settings") : null;

function mergeDeep(base: Plain, patch: Plain): Plain {
  const out: Plain = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = isPlain(v) && isPlain(base[k]) ? mergeDeep(base[k] as Plain, v) : v;
  }
  return out;
}

export async function loadSettings(): Promise<Settings> {
  if (inTauri) return withDefaults(DEFAULT_SETTINGS, await call<unknown>("settings_get"));
  try {
    return withDefaults(DEFAULT_SETTINGS, JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "{}"));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Saves a partial change; every window hears about it. */
export async function saveSettings(patch: SettingsPatch): Promise<void> {
  if (inTauri) {
    await call("settings_set", { patch });
    return;
  }
  let stored: Plain = {};
  try {
    stored = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "{}");
  } catch {
    /* start fresh */
  }
  const next = mergeDeep(stored, patch as Plain);
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: still broadcast */
  }
  const full = withDefaults(DEFAULT_SETTINGS, next);
  local?.postMessage(full);
  listeners.forEach((l) => l(full));
}

const listeners = new Set<(s: Settings) => void>();

export function useSettings(): Settings {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  useEffect(() => {
    let live = true;
    loadSettings().then((s) => live && setSettings(s));
    const apply = (s: Settings) => live && setSettings(s);
    listeners.add(apply);
    let off: (() => void) | undefined;
    if (inTauri) {
      on<unknown>("settings", (raw) => apply(withDefaults(DEFAULT_SETTINGS, raw))).then((u) => (live ? (off = u) : u()));
    } else {
      const handler = (m: MessageEvent) => apply(m.data as Settings);
      local?.addEventListener("message", handler);
      off = () => local?.removeEventListener("message", handler);
    }
    return () => {
      live = false;
      listeners.delete(apply);
      off?.();
    };
  }, []);
  return settings;
}
