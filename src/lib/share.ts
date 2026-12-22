import { invoke, isTauri } from "@tauri-apps/api/core";
import { emojiFor } from "./emojiWords";
import type { LyricLineIn } from "./wordTiming";

// Sharing Wallsong: the message, the links that open WhatsApp, Telegram, X,
// Facebook or email with it, and the clipboard and save helpers. In the app
// these go through Rust (src-tauri/src/share.rs); in a plain browser
// (npm run dev) they fall back to the browser's own ways.

/** Where friends get Wallsong: the Wallsong website (big Download button,
 *  simple install steps), hosted on Vercel. Same address as website/site.json. */
export const WALLSONG_LINK = "https://wallsong.vercel.app/";

export interface ShareSong {
  title: string;
  artist: string;
  album?: string;
  /** The lyric line being sung when the sheet opened, if any. */
  line?: string;
}

export type ShareTarget = "whatsapp" | "telegram" | "x" | "facebook" | "email";

export const TARGET_NAMES: Record<ShareTarget, string> = {
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  x: "X",
  facebook: "Facebook",
  email: "Email",
};

export interface ShareMessage {
  /** The whole message, for WhatsApp, email and copying. */
  full: string;
  /** Everything before the download link, for Telegram (it adds the link itself). */
  lead: string;
  /** A short one for X. */
  short: string;
  subject: string;
}

const TAGLINE = "Wallsong turns your Windows desktop into a live music wallpaper with lyrics that move to the beat.";
const LINE_MAX = 110;

function cut(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const room = t.slice(0, max - 1);
  const space = room.lastIndexOf(" ");
  return `${(space > max * 0.6 ? room.slice(0, space) : room).trimEnd()}…`;
}

/** The first artist of "A, B & C" style credits. */
export function firstArtist(credit: string): string {
  return credit.split(/,|&| feat\.? | ft\.? | x |;|\//i)[0].trim() || credit.trim();
}

/** The emoji for the first word in the line that has one, or "". */
export function lineEmoji(line: string): string {
  for (const word of line.split(/\s+/)) {
    const e = emojiFor(word);
    if (e) return e;
  }
  return "";
}

/** The lyric line at `t` seconds (the last one that has started), without LRC word stamps. */
export function lineAt(lines: LyricLineIn[], t: number): string | undefined {
  let found: string | undefined;
  for (const l of lines) {
    if (l.time > t) break;
    const text = l.text.replace(/<\d+:\d+(?:\.\d+)?>/g, "").replace(/\s+/g, " ").trim();
    if (text) found = text;
  }
  return found;
}

/** A link anyone can open to hear the song when song.link has none: a YouTube search. */
export function searchLink(song: ShareSong): string {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(`${firstArtist(song.artist)} ${song.title}`.trim())}`;
}

/** The message, with the song (when given) and the download link. */
export function buildMessage(song: ShareSong | null, songLink: string | null, appLink = WALLSONG_LINK): ShareMessage {
  if (!song) {
    return {
      full: `${TAGLINE} 🎶\nFree for Windows, download it here: ${appLink}`,
      lead: `${TAGLINE} 🎶`,
      short: `${TAGLINE} 🎶 ${appLink}`,
      subject: "Wallsong: your desktop, singing along",
    };
  }
  const by = song.artist.trim() ? ` by ${song.artist.trim()}` : "";
  const line = song.line ? cut(song.line, LINE_MAX) : "";
  const emoji = line ? lineEmoji(line) : "";
  const parts = [`🎶 Playing on my desktop right now: ${song.title.trim()}${by}`];
  if (line) parts.push(`“${line}”${emoji ? ` ${emoji}` : ""}`);
  if (songLink) parts.push(`Listen: ${songLink}`);
  const songPart = parts.join("\n");
  const lead = `${songPart}\n\n${TAGLINE}`;
  const shortBy = song.artist.trim() ? ` by ${firstArtist(song.artist)}` : "";
  return {
    full: `${lead}\nFree for Windows, download it here: ${appLink}`,
    lead,
    short: `🎶 ${cut(song.title, 60)}${shortBy} on my desktop with Wallsong, lyrics that move to the beat ${appLink}`,
    subject: `${song.title.trim()} on Wallsong`,
  };
}

// ---------------------------------------------------------------- app side

/** Whether the WhatsApp (whatsapp:) or Telegram (tg:) desktop app is installed. */
async function hasApp(scheme: "whatsapp" | "tg"): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    return await invoke<boolean>("share_has_app", { scheme });
  } catch {
    return false;
  }
}

/** The link that opens `target` with the message: the desktop app when it's installed, the web otherwise. */
export async function linkFor(target: ShareTarget, m: ShareMessage, appLink = WALLSONG_LINK): Promise<string> {
  const e = encodeURIComponent;
  switch (target) {
    case "whatsapp":
      return (await hasApp("whatsapp")) ? `whatsapp://send?text=${e(m.full)}` : `https://wa.me/?text=${e(m.full)}`;
    case "telegram": {
      const q = `url=${e(appLink)}&text=${e(m.lead)}`;
      return (await hasApp("tg")) ? `tg://msg_url?${q}` : `https://t.me/share/url?${q}`;
    }
    case "x":
      return `https://x.com/intent/tweet?text=${e(m.short)}`;
    case "facebook":
      return `https://www.facebook.com/sharer/sharer.php?u=${e(appLink)}`;
    case "email":
      return `mailto:?subject=${e(m.subject)}&body=${e(m.full)}`;
  }
}

/** The song.link page for the song (opens it on Spotify, YouTube Music, Apple Music...), or null. */
export async function findSongLink(song: ShareSong): Promise<string | null> {
  if (!isTauri() || !song.title.trim()) return null;
  try {
    return (await invoke<string | null>("song_link", { title: song.title, artist: song.artist, album: song.album || null })) ?? null;
  } catch {
    return null;
  }
}

export async function openLink(url: string): Promise<void> {
  if (isTauri()) {
    await invoke("share_open", { url });
    return;
  }
  window.open(url, "_blank", "noopener");
}

export async function copyText(text: string): Promise<void> {
  if (isTauri()) {
    await invoke("share_copy_text", { text });
    return;
  }
  await navigator.clipboard.writeText(text);
}

/** `png` is a PNG data URL. */
export async function copyPicture(png: string): Promise<void> {
  if (isTauri()) {
    await invoke("share_copy_picture", { png });
    return;
  }
  const blob = await (await fetch(png)).blob();
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

/** Whether Windows' own share menu can be opened from this page (navigator.share). */
export function canUseShareMenu(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

/** The picture (a PNG data URL) as a file for the share menu, made without waiting. */
export function pictureFile(png: string, name: string): File | null {
  try {
    const bin = atob(png.slice(png.indexOf(",") + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const safe = name.replace(/[^\p{L}\p{N} ._-]+/gu, " ").replace(/\s+/g, " ").trim() || "Wallsong";
    return new File([bytes], `${safe}.png`, { type: "image/png" });
  } catch {
    return null;
  }
}

/** Saves the picture (Pictures\Wallsong in the app) and returns where it went. */
export async function savePicture(png: string, name: string): Promise<string> {
  if (isTauri()) return invoke<string>("share_save_picture", { png, name });
  const a = document.createElement("a");
  a.href = png;
  a.download = `${name}.png`;
  a.click();
  return `${name}.png`;
}

/**
 * The song's picture as something the share picture's canvas may read: an https picture
 * (YouTube thumbnails, some players' art) comes back as a data URL through Rust (fetch_image),
 * since pages may not read pixels of images from other sites. Anything else as it is.
 */
export async function readableArt(src: string | undefined): Promise<string | undefined> {
  if (!src || !/^https:/i.test(src) || !isTauri()) return src;
  try {
    return await invoke<string>("fetch_image", { url: src });
  } catch {
    return src;
  }
}
