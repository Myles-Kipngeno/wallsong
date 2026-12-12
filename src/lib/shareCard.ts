import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/800.css";
import { lineEmoji } from "./share";

// The picture that goes with a share: 1080 x 1350 (fits WhatsApp chats and
// Status, Instagram, X). With a song: its cover over a blurred copy of it,
// the title, the artist and the line being sung. Without one: a small
// Wallsong desktop with rising lyrics, and what Wallsong is. Both carry the
// download link at the bottom.

export const CARD_W = 1080;
export const CARD_H = 1350;

export interface CardInput {
  /** null for the Wallsong card. */
  song: { title: string; artist: string; line?: string } | null;
  /** The song's picture (data URL or URL), if it has one. */
  art?: string;
  appLink: string;
}

const PINK = "255, 45, 135";
const PURPLE = "123, 44, 255";
const BASE = "#0a050f";
const EMOJI = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"';
const font = (weight: number, size: number) => `${weight} ${size}px Inter, "Segoe UI", ${EMOJI}, sans-serif`;
/** Sample lines for the Wallsong card (original text). */
const SAMPLE = ["Every beat a little closer", "Turn it up, I can feel the", "fire", "Hold the note, don't let it go"];

/** Renders the card and returns it as a PNG data URL. */
export async function renderShareCard(input: CardInput): Promise<string> {
  await Promise.all([font(800, 64), font(600, 40), font(500, 32)].map((f) => document.fonts.load(f).catch(() => [])));
  const art = input.art ? await loadImage(input.art) : null;
  try {
    return draw(input, art);
  } catch {
    // A picture from another site without permission to read it: draw without it.
    return draw(input, null);
  }
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (/^https?:/i.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img.naturalWidth ? img : null);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function draw(input: CardInput, art: HTMLImageElement | null): string {
  const c = document.createElement("canvas");
  c.width = CARD_W;
  c.height = CARD_H;
  const g = c.getContext("2d");
  if (!g) throw new Error("no canvas");
  background(g, art);
  header(g);
  if (input.song) songPart(g, input.song, art);
  else wallsongPart(g);
  footer(g, input.appLink);
  return c.toDataURL("image/png");
}

// ---------------------------------------------------------------- pieces

function background(g: CanvasRenderingContext2D, art: HTMLImageElement | null) {
  g.fillStyle = BASE;
  g.fillRect(0, 0, CARD_W, CARD_H);
  if (art) {
    g.save();
    g.filter = "blur(70px) saturate(150%) brightness(0.85)";
    const pad = 220;
    cover(g, art, -pad, -pad, CARD_W + pad * 2, CARD_H + pad * 2);
    g.restore();
    const shade = g.createLinearGradient(0, 0, 0, CARD_H);
    shade.addColorStop(0, "rgba(10, 5, 15, 0.35)");
    shade.addColorStop(0.55, "rgba(10, 5, 15, 0.5)");
    shade.addColorStop(1, "rgba(10, 5, 15, 0.85)");
    g.fillStyle = shade;
    g.fillRect(0, 0, CARD_W, CARD_H);
  } else {
    glow(g, 170, 230, 780, PINK, 0.42);
    glow(g, 980, 1100, 880, PURPLE, 0.48);
    glow(g, 560, 700, 420, PINK, 0.08);
  }
}

function glow(g: CanvasRenderingContext2D, x: number, y: number, r: number, rgb: string, a: number) {
  const grad = g.createRadialGradient(x, y, 0, x, y, r);
  grad.addColorStop(0, `rgba(${rgb}, ${a})`);
  grad.addColorStop(0.45, `rgba(${rgb}, ${a * 0.42})`);
  grad.addColorStop(1, `rgba(${rgb}, 0)`);
  g.fillStyle = grad;
  g.fillRect(x - r, y - r, r * 2, r * 2);
}

/** Wallsong's mark (equalizer bars on a pink to purple tile) and name, top left. */
function header(g: CanvasRenderingContext2D) {
  const x = 72;
  const y = 70;
  const s = 64;
  const tile = g.createLinearGradient(x, y, x + s, y + s);
  tile.addColorStop(0, `rgb(${PINK})`);
  tile.addColorStop(1, `rgb(${PURPLE})`);
  g.fillStyle = tile;
  g.beginPath();
  g.roundRect(x, y, s, s, 18);
  g.fill();
  g.strokeStyle = "#fff";
  g.lineCap = "round";
  g.lineWidth = 6.5;
  const bars = [0.38, 0.72, 0.5, 0.86];
  bars.forEach((h, i) => {
    const bx = x + 16 + i * 10.7;
    const len = 34 * h;
    g.beginPath();
    g.moveTo(bx, y + s / 2 + len / 2);
    g.lineTo(bx, y + s / 2 - len / 2);
    g.stroke();
  });
  g.fillStyle = "#fff";
  g.font = font(800, 40);
  g.textAlign = "left";
  g.textBaseline = "middle";
  g.fillText("Wallsong", x + s + 20, y + s / 2 + 2);
}

function songPart(g: CanvasRenderingContext2D, song: { title: string; artist: string; line?: string }, art: HTMLImageElement | null) {
  // The cover.
  const size = 600;
  const cx = (CARD_W - size) / 2;
  const cy = 176;
  g.save();
  g.shadowColor = "rgba(0, 0, 0, 0.55)";
  g.shadowBlur = 80;
  g.shadowOffsetY = 34;
  g.fillStyle = "#000";
  g.beginPath();
  g.roundRect(cx, cy, size, size, 36);
  g.fill();
  g.restore();
  g.save();
  g.beginPath();
  g.roundRect(cx, cy, size, size, 36);
  g.clip();
  if (art) cover(g, art, cx, cy, size, size);
  else noArtTile(g, cx, cy, size);
  g.restore();
  g.strokeStyle = "rgba(255, 255, 255, 0.14)";
  g.lineWidth = 2;
  g.beginPath();
  g.roundRect(cx + 1, cy + 1, size - 2, size - 2, 35);
  g.stroke();

  // Title and artist.
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.fillStyle = "#fff";
  g.font = font(800, 64);
  const title = wrap(g, song.title.trim() || "Unknown song", 920, 2);
  let y = cy + size + 104;
  for (const l of title) {
    g.fillText(l, CARD_W / 2, y);
    y += 74;
  }
  if (song.artist.trim()) {
    g.font = font(600, 38);
    g.fillStyle = "rgba(255, 255, 255, 0.72)";
    g.fillText(wrap(g, song.artist.trim(), 900, 1)[0], CARD_W / 2, y - 16);
    y += 42;
  }

  // The line being sung, in a glass pill.
  if (song.line) {
    const emoji = lineEmoji(song.line);
    g.font = font(800, 38);
    const lines = wrap(g, `“${song.line.trim()}”${emoji ? ` ${emoji}` : ""}`, 840, 2);
    const lh = 50;
    const w = Math.min(940, Math.max(...lines.map((l) => g.measureText(l).width)) + 72);
    const h = lines.length * lh + 40;
    const top = y + 4;
    g.fillStyle = "rgba(255, 255, 255, 0.12)";
    g.strokeStyle = "rgba(255, 255, 255, 0.2)";
    g.lineWidth = 2;
    g.beginPath();
    g.roundRect((CARD_W - w) / 2, top, w, h, Math.min(h / 2, 34));
    g.fill();
    g.stroke();
    g.fillStyle = "#fff";
    lines.forEach((l, i) => g.fillText(l, CARD_W / 2, top + 20 + 38 + i * lh));
  }
}

/** No cover: the dark pink and purple glow with a music note. */
function noArtTile(g: CanvasRenderingContext2D, x: number, y: number, s: number) {
  g.fillStyle = "#140a1f";
  g.fillRect(x, y, s, s);
  glow(g, x + s * 0.25, y + s * 0.25, s * 0.9, PINK, 0.55);
  glow(g, x + s * 0.85, y + s * 0.9, s * 0.9, PURPLE, 0.6);
  g.save();
  g.translate(x + s / 2 - 120, y + s / 2 - 120);
  g.scale(10, 10);
  g.strokeStyle = "rgba(255, 255, 255, 0.85)";
  g.fillStyle = "rgba(255, 255, 255, 0.85)";
  g.lineWidth = 1.7;
  g.lineCap = "round";
  g.lineJoin = "round";
  g.stroke(new Path2D("M9 17.5V6.2l10-2.2v11.3"));
  g.fill(new Path2D("M9 17.5a2.8 2.3 0 1 1-5.6 0 2.8 2.3 0 0 1 5.6 0zM19 15.3a2.8 2.3 0 1 1-5.6 0 2.8 2.3 0 0 1 5.6 0z"));
  g.restore();
}

/** No song: a small Wallsong desktop with rising lyrics, then what Wallsong is. */
function wallsongPart(g: CanvasRenderingContext2D) {
  const x = 110;
  const y = 186;
  const w = CARD_W - x * 2;
  const h = 520;
  g.save();
  g.shadowColor = "rgba(0, 0, 0, 0.5)";
  g.shadowBlur = 70;
  g.shadowOffsetY = 28;
  g.fillStyle = "#120a1c";
  g.beginPath();
  g.roundRect(x, y, w, h, 30);
  g.fill();
  g.restore();
  g.save();
  g.beginPath();
  g.roundRect(x, y, w, h, 30);
  g.clip();
  glow(g, x + 120, y + 80, 520, PINK, 0.4);
  glow(g, x + w - 60, y + h, 560, PURPLE, 0.5);
  // Edge glow, like the beat glow along the screen's edges.
  const edge = g.createLinearGradient(x, 0, x + w, 0);
  edge.addColorStop(0, `rgba(${PINK}, 0.9)`);
  edge.addColorStop(1, `rgba(${PURPLE}, 0.9)`);
  g.strokeStyle = edge;
  g.lineWidth = 6;
  g.shadowColor = `rgba(${PINK}, 0.9)`;
  g.shadowBlur = 30;
  g.beginPath();
  g.roundRect(x + 3, y + 3, w - 6, h - 6, 28);
  g.stroke();
  g.shadowBlur = 0;

  // Rising lyrics: one dim line above, the sung line, one waiting below.
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  const mid = x + w / 2;
  g.font = font(800, 30);
  g.fillStyle = "rgba(255, 255, 255, 0.3)";
  g.fillText(SAMPLE[0], mid, y + 120);
  g.font = font(800, 46);
  const sung = `${SAMPLE[1]} `;
  const wSung = g.measureText(sung).width;
  const wLast = g.measureText(SAMPLE[2]).width;
  const left = mid - (wSung + wLast) / 2;
  g.textAlign = "left";
  g.fillStyle = "#fff";
  g.fillText(sung, left, y + 196);
  g.fillStyle = "rgba(255, 255, 255, 0.36)";
  g.fillText(SAMPLE[2], left + wSung, y + 196);
  g.save();
  g.beginPath();
  g.rect(left + wSung, y + 140, wLast * 0.55, 80);
  g.clip();
  g.fillStyle = "#fff";
  g.fillText(SAMPLE[2], left + wSung, y + 196);
  g.restore();
  g.font = `48px ${EMOJI}, sans-serif`;
  g.fillStyle = "#fff";
  g.fillText("🔥", left + wSung + wLast - 4, y + 148);
  g.textAlign = "center";
  g.font = font(800, 30);
  g.fillStyle = "rgba(255, 255, 255, 0.22)";
  g.fillText(SAMPLE[3], mid, y + 262);

  // A small player bar.
  const pw = 440;
  const ph = 76;
  const px = mid - pw / 2;
  const py = y + h - ph - 46;
  g.fillStyle = "rgba(255, 255, 255, 0.1)";
  g.strokeStyle = "rgba(255, 255, 255, 0.18)";
  g.lineWidth = 1.5;
  g.beginPath();
  g.roundRect(px, py, pw, ph, ph / 2);
  g.fill();
  g.stroke();
  const tile = g.createLinearGradient(px + 14, py + 14, px + 62, py + 62);
  tile.addColorStop(0, `rgb(${PINK})`);
  tile.addColorStop(1, `rgb(${PURPLE})`);
  g.fillStyle = tile;
  g.beginPath();
  g.roundRect(px + 14, py + 14, 48, 48, 12);
  g.fill();
  g.fillStyle = "rgba(255, 255, 255, 0.85)";
  g.beginPath();
  g.roundRect(px + 80, py + 24, 170, 11, 6);
  g.fill();
  g.fillStyle = "rgba(255, 255, 255, 0.4)";
  g.beginPath();
  g.roundRect(px + 80, py + 44, 110, 9, 5);
  g.fill();
  g.fillStyle = "#fff";
  g.beginPath();
  g.moveTo(px + pw - 58, py + 24);
  g.lineTo(px + pw - 32, py + ph / 2);
  g.lineTo(px + pw - 58, py + ph - 24);
  g.closePath();
  g.fill();
  g.restore();

  // What Wallsong is.
  g.textAlign = "center";
  g.fillStyle = "#fff";
  g.font = font(800, 76);
  let ty = y + h + 128;
  for (const l of ["Your desktop,", "singing along."]) {
    g.fillText(l, CARD_W / 2, ty);
    ty += 84;
  }
  g.font = font(500, 36);
  g.fillStyle = "rgba(255, 255, 255, 0.7)";
  ty += 4;
  for (const l of wrap(g, "A live music wallpaper for Windows with lyrics that move to the beat.", 860, 2)) {
    g.fillText(l, CARD_W / 2, ty);
    ty += 48;
  }
}

/** The download link at the bottom, in a pill. */
function footer(g: CanvasRenderingContext2D, appLink: string) {
  const text = `Get Wallsong free: ${displayLink(appLink)}`;
  g.font = font(600, 30);
  g.textAlign = "center";
  g.textBaseline = "middle";
  const w = Math.min(CARD_W - 120, g.measureText(text).width + 64);
  const h = 64;
  const y = CARD_H - 70 - h;
  g.fillStyle = "rgba(0, 0, 0, 0.28)";
  g.strokeStyle = "rgba(255, 255, 255, 0.16)";
  g.lineWidth = 1.5;
  g.beginPath();
  g.roundRect((CARD_W - w) / 2, y, w, h, h / 2);
  g.fill();
  g.stroke();
  g.fillStyle = "rgba(255, 255, 255, 0.92)";
  g.fillText(wrap(g, text, w - 48, 1)[0], CARD_W / 2, y + h / 2 + 1);
}

// ---------------------------------------------------------------- helpers

/** The link as people read it: no https://, www. or /releases/latest. */
export function displayLink(link: string): string {
  return link
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/releases\/latest\/?$/i, "")
    .replace(/\/$/, "");
}

/** Draws `img` to fill the box, cropping the overflow. */
function cover(g: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const dw = img.naturalWidth * s;
  const dh = img.naturalHeight * s;
  g.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

/** Splits text into at most `max` lines that fit `width`, ending with … if cut. */
function wrap(g: CanvasRenderingContext2D, text: string, width: number, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const next = cur ? `${cur} ${words[i]}` : words[i];
    if (g.measureText(next).width <= width || !cur) {
      cur = next;
      continue;
    }
    lines.push(cur);
    cur = words[i];
    if (lines.length === max) {
      cur = "";
      lines[max - 1] = ellipsis(g, `${lines[max - 1]} ${words.slice(i).join(" ")}`, width);
      break;
    }
  }
  if (cur) lines.push(cur);
  return lines.map((l) => (g.measureText(l).width > width ? ellipsis(g, l, width) : l));
}

function ellipsis(g: CanvasRenderingContext2D, text: string, width: number): string {
  if (g.measureText(text).width <= width) return text;
  let chars = Array.from(text);
  while (chars.length > 1 && g.measureText(`${chars.join("").trimEnd()}…`).width > width) chars = chars.slice(0, -1);
  return `${chars.join("").trimEnd()}…`;
}
