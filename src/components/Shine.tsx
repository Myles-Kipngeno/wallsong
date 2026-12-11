import { useEffect, useRef, useState } from "react";
import "./Shine.css";

// The "Shine" background: thin white light streaks flying out from the middle
// of the screen as if moving forward. Behind them is the song's cover when
// there is real song art, glowing where it is brightest. When there isn't (the
// browser gave no cover, or only its own logo), a dark pink and purple glow
// shows instead.
//
// Cost: the cover or glow and the shading are baked into one still image per
// song (and on resize), so the compositor only copies it. The light
// streaks are small elements the compositor animates on its own; the main
// thread only adds about two dozen a second.

export interface ShineProps {
  /** Album art URL (data:, blob: or http). Pass only real song art, never a browser's or app's
   *  own image (see lib/artCheck.ts). Without it the dark pink and purple glow shows. */
  art?: string;
  /** Album colours, most vivid first (from palette.ts). Any CSS colour. Only used if HAZE_OVER_COVER > 0. */
  colors?: string[];
  /** Bass level 0..1, read every frame. Gives the streaks a small lift on kicks. */
  getPulse?: () => number;
  /** Optional counter from the native beat detector: increments on every beat. */
  getBeatCount?: () => number;
  /** False while the music is paused: the streaks slow to a trickle. */
  playing?: boolean;
  /** False while Wallsong is covered or idle: no new streaks at all. */
  active?: boolean;
}

/** Draw the song's cover behind the streaks when there is real song art. */
const SHOW_COVER = true;
/** The dark glow shown when there is no cover: hot pink, violet, warm orange. */
const DEFAULT_COLORS = ["#ff4f8b", "#8a3ffc", "#ff7a59"];
/** Base colour under the dark glow. */
const DARK_BASE = "#0a050f";
/** Where the streaks fly out from (share of width / height). */
const CENTER_X = 0.5;
const CENTER_Y = 0.5;
/** New streaks per second while playing, and while paused. */
const SPAWN_RATE = 24;
const SPAWN_PAUSED = 4;
/** How fast a streak flies outward: its distance from the centre grows by this factor per second (e^k). */
const STREAK_SPEED = 4;
/** Streak length as a share of its distance from the centre. */
const STREAK_LENGTH = 0.2;
/** Brightest a streak gets (0..1). */
const STREAK_ALPHA = 0.8;
/** How much a kick speeds up and adds streaks. 0 keeps them steady, like the clip. */
const BEAT_LIFT = 0.6;
/** Art: a slight zoom so the edges never show, and the colour grade. */
const ART_ZOOM = 1.06;
const ART_GRADE = "saturate(1.12) brightness(0.78) contrast(0.95)";
/** Glow over the bright parts of the art (0..1). */
const GLOW = 0.5;
/** Colour haze over a cover (0 keeps the cover clean), and strength of the dark glow with no cover. */
const HAZE_OVER_COVER = 0;
const HAZE_ALONE = 0.55;
/** Cross-fade between songs (ms). */
const ART_FADE_MS = 800;

/** Any CSS colour as [r, g, b], via the canvas colour parser. */
function rgbOf(color: string, fallback: string): [number, number, number] {
  const c = document.createElement("canvas").getContext("2d");
  if (!c) return [255, 255, 255];
  c.fillStyle = fallback;
  c.fillStyle = color;
  const v = String(c.fillStyle);
  if (v.startsWith("#")) {
    const n = parseInt(v.slice(1, 7), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = v.match(/[\d.]+/g)?.map(Number) ?? [255, 255, 255];
  return [m[0], m[1], m[2]];
}

/** Average brightness of an image, 0..1, or 0.3 if its pixels can't be read
 *  (art from another site without CORS). */
function brightnessOf(img: HTMLImageElement): number {
  try {
    const c = document.createElement("canvas");
    c.width = 16;
    c.height = 16;
    const g = c.getContext("2d", { willReadFrequently: true });
    if (!g) return 0.3;
    g.drawImage(img, 0, 0, 16, 16);
    const d = g.getImageData(0, 0, 16, 16).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (d.length / 4) / 255;
  } catch {
    return 0.3;
  }
}

/** Soft elliptical spot of colour, centre (x, y) and radii (rx, ry) in px. */
function spot(g: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, rgb: [number, number, number], a: number) {
  g.save();
  g.translate(x, y);
  g.scale(rx, ry);
  const grad = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`);
  grad.addColorStop(0.7, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
  g.fillStyle = grad;
  g.fillRect(-1, -1, 2, 2);
  g.restore();
}

/** Bake art, glow, haze and shading into `out`, sized to the screen in device pixels. */
function bake(out: HTMLCanvasElement, img: HTMLImageElement | null, colors: string[]) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(window.innerWidth * dpr));
  const H = Math.max(1, Math.round(window.innerHeight * dpr));
  out.width = W;
  out.height = H;
  const g = out.getContext("2d");
  if (!g) return;
  g.fillStyle = DARK_BASE;
  g.fillRect(0, 0, W, H);

  // With a cover: light covers get darker and glow less, so white lyrics stay readable.
  // Without one: the dark pink and purple glow.
  let haze = HAZE_ALONE;
  let palette = DEFAULT_COLORS;
  if (SHOW_COVER && img && img.naturalWidth > 0) {
    const lum = brightnessOf(img);
    const tame = lum <= 0.35 ? 1 : Math.max(0.25, 1 - (lum - 0.35) * 1.5);
    haze = HAZE_OVER_COVER * Math.max(0.4, tame);
    palette = colors;
    const s = Math.max(W / img.naturalWidth, H / img.naturalHeight) * ART_ZOOM;
    const dw = img.naturalWidth * s;
    const dh = img.naturalHeight * s;
    g.filter = `${ART_GRADE} brightness(${Math.max(0.55, tame).toFixed(2)})`;
    g.imageSmoothingQuality = "high";
    g.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    g.filter = "none";

    // Glow: crush the darks of a small copy so only the bright, coloured parts
    // remain, blur it, and add it back over the art. Scaling the small copy up
    // spreads the light like a bloom.
    const gw = 240;
    const gh = Math.max(1, Math.round((gw * H) / W));
    const small = document.createElement("canvas");
    small.width = gw;
    small.height = gh;
    const sg = small.getContext("2d");
    const blurred = document.createElement("canvas");
    blurred.width = gw;
    blurred.height = gh;
    const bg = blurred.getContext("2d");
    if (sg && bg) {
      const ss = Math.max(gw / img.naturalWidth, gh / img.naturalHeight) * ART_ZOOM;
      sg.filter = "brightness(0.9) contrast(2.4) saturate(1.9)";
      sg.drawImage(img, (gw - img.naturalWidth * ss) / 2, (gh - img.naturalHeight * ss) / 2, img.naturalWidth * ss, img.naturalHeight * ss);
      bg.filter = "blur(3px)";
      bg.drawImage(small, 0, 0);
      g.globalCompositeOperation = "screen";
      g.globalAlpha = GLOW * tame;
      g.imageSmoothingQuality = "high";
      g.drawImage(blurred, 0, 0, W, H);
      g.globalAlpha = 1;
    }
  }

  // Glow: soft colour light from the top right, left and bottom, like fog lit by neon.
  if (haze > 0) {
    const [c0, c1, c2] = [0, 1, 2].map((i) => rgbOf(palette[i] ?? DEFAULT_COLORS[i], DEFAULT_COLORS[i]));
    g.globalCompositeOperation = "screen";
    spot(g, W * 0.8, H * 0.14, W * 0.6, H * 0.55, c0, 0.6 * haze);
    spot(g, W * 0.1, H * 0.42, W * 0.55, H * 0.65, c1, 0.5 * haze);
    spot(g, W * 0.62, H * 1.0, W * 0.75, H * 0.5, c2, 0.28 * haze);
  }

  // Shading so the lyrics stay readable: a little darker in the middle and at the bottom.
  g.globalCompositeOperation = "source-over";
  spot(g, W * 0.5, H * 0.56, W * 0.7, H * 0.55, [0, 0, 0], 0.32);
  const fade = g.createLinearGradient(0, H * 0.55, 0, H);
  fade.addColorStop(0, "rgba(0,0,0,0)");
  fade.addColorStop(1, "rgba(0,0,0,0.42)");
  g.fillStyle = fade;
  g.fillRect(0, H * 0.55, W, H * 0.45);
}

/** One song's baked background, turned into a plain image once baked: a still
 *  image is drawn once and reused, while a canvas element would be handed to
 *  the compositor again every frame. Fades in over the previous one when ready. */
function Layer({ src, colors }: { src?: string; colors: string[] }) {
  const [url, setUrl] = useState<string>();
  const [ready, setReady] = useState(false);
  const colorKey = colors.join("|");

  useEffect(() => {
    let cancelled = false;
    let made: string | undefined;
    let img: HTMLImageElement | null = null;
    const draw = () => {
      if (cancelled) return;
      const c = document.createElement("canvas");
      bake(c, img, colorKey.split("|"));
      try {
        c.toBlob(
          (blob) => {
            if (cancelled || !blob) return;
            const next = URL.createObjectURL(blob);
            if (made) URL.revokeObjectURL(made);
            made = next;
            setUrl(next);
          },
          "image/jpeg",
          0.94,
        );
      } catch {
        // Art from a site that doesn't let its pixels be read back can't be baked: the glow instead.
        img = null;
        draw();
      }
    };
    window.addEventListener("resize", draw);
    if (SHOW_COVER && src) {
      img = new Image();
      img.decoding = "async";
      // Art from the web must allow being read back, or the baked image can't be made.
      if (/^https?:/i.test(src)) img.crossOrigin = "anonymous";
      img.onload = draw;
      img.onerror = () => {
        img = null;
        draw();
      };
      img.src = src;
    } else {
      draw();
    }
    return () => {
      cancelled = true;
      window.removeEventListener("resize", draw);
      if (made) URL.revokeObjectURL(made);
    };
  }, [src, colorKey]);

  if (!url) return null;
  return (
    <img
      className="shine__layer"
      src={url}
      alt=""
      draggable={false}
      onLoad={() => setReady(true)}
      data-on={ready ? "1" : "0"}
      style={{ transitionDuration: `${ART_FADE_MS}ms` }}
    />
  );
}

export function Shine({ art, colors, getPulse, getBeatCount, playing = true, active = true }: ShineProps) {
  const streaksEl = useRef<HTMLDivElement>(null);
  // Read through refs so new function props never restart the streaks.
  const live = useRef({ playing, active, getPulse, getBeatCount });
  live.current = { playing, active, getPulse, getBeatCount };
  const c0 = colors?.[0] ?? DEFAULT_COLORS[0];
  const c1 = colors?.[1] ?? DEFAULT_COLORS[1];
  const c2 = colors?.[2] ?? DEFAULT_COLORS[2];
  // The colours only change the picture when they tint a cover. Otherwise they stay out of
  // the layer's key: album colours arrive a moment after the art, and a second layer for the
  // same picture would push the old song's out before the new one had faded in.
  const tint = SHOW_COVER && !!art && HAZE_OVER_COVER > 0;
  const layerColors = tint ? [c0, c1, c2] : DEFAULT_COLORS;
  const key = `${SHOW_COVER ? (art ?? "") : ""}#${layerColors.join("|")}`;

  // Songs cross-fade: the old background stays until the new one has faded in.
  const [layers, setLayers] = useState<Array<{ key: string; src?: string; colors: string[]; id: number }>>([]);
  const nextId = useRef(0);
  useEffect(() => {
    const id = ++nextId.current;
    setLayers((old) => [...old.filter((l) => l.key !== key).slice(-1), { key, src: art, colors: layerColors, id }]);
    const t = window.setTimeout(() => setLayers((old) => old.filter((l) => l.id === id)), ART_FADE_MS + 150);
    return () => window.clearTimeout(t);
    // `key` covers the art and the colours that change the picture.
  }, [key]);

  useEffect(() => {
    const box = streaksEl.current;
    if (!box) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let spawnDebt = 0;
    let last = performance.now();
    let avg = 0;
    let peak = 0;
    let lift = 0;
    let beats = -1;

    // Each streak is a small element the compositor flies outward on its own,
    // so nothing is redrawn per frame. Its path follows d(t) = d0 * e^(k t),
    // sampled into a few keyframes.
    const spawn = (boost: number) => {
      const W = window.innerWidth;
      const H = window.innerHeight;
      const R = Math.hypot(W, H) / 2;
      const cx = W * CENTER_X;
      const cy = H * CENTER_Y;
      const angle = Math.random() * 360;
      const d0 = 0.12 + Math.random() * 0.35;
      const k = STREAK_SPEED * (0.75 + 0.5 * Math.random()) * (live.current.playing ? 1 : 0.35) * (1 + boost);
      const alpha = STREAK_ALPHA * (0.45 + 0.55 * Math.random());
      const T = Math.log(1.15 / d0) / k;
      const len = STREAK_LENGTH * (1 + 0.6 * boost) * R;
      const el = document.createElement("div");
      el.className = "shine__streak";
      el.style.width = `${len.toFixed(0)}px`;
      const frames: Keyframe[] = [];
      const STEPS = 6;
      for (let n = 0; n <= STEPS; n++) {
        const t = (T * n) / STEPS;
        const d = d0 * Math.exp(k * t);
        const tail = d * R * (1 - STREAK_LENGTH * (1 + 0.6 * boost));
        const fadeIn = Math.min(1, t / 0.06);
        const near = Math.min(1, Math.max(0, (d - 0.12) / 0.18));
        frames.push({
          offset: n / STEPS,
          opacity: n === STEPS ? 0 : alpha * fadeIn * near,
          transform: `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px) rotate(${angle.toFixed(1)}deg) translateX(${tail.toFixed(1)}px) scale(${d.toFixed(3)}, ${(0.5 + d).toFixed(3)})`,
        });
      }
      box.appendChild(el);
      const anim = el.animate(frames, { duration: T * 1000, easing: "linear" });
      anim.onfinish = () => el.remove();
      anim.oncancel = () => el.remove();
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      if (still.matches || !live.current.active) return;
      const { getPulse, getBeatCount } = live.current;

      // Kick lift: a native beat counter if there is one, else how far the bass
      // jumps above its recent level (scaled to how loud it has been lately).
      let kick = 0;
      if (getBeatCount) {
        const c = getBeatCount();
        if (beats >= 0 && c !== beats) kick = 1;
        beats = c;
      } else if (getPulse) {
        const p = Math.min(1, Math.max(0, getPulse()));
        avg += (p - avg) * (1 - Math.exp(-dt * 3));
        peak = Math.max(p, peak * Math.exp(-dt * 0.5));
        kick = Math.min(1, Math.max(0, (p - avg) / Math.max(0.08, peak - avg)));
      }
      lift = Math.max(lift * Math.exp(-dt * 7), kick);
      const boost = BEAT_LIFT * lift;

      const rate = (live.current.playing ? SPAWN_RATE : SPAWN_PAUSED) * (1 + 1.5 * boost);
      spawnDebt += rate * dt;
      while (spawnDebt >= 1) {
        spawnDebt -= 1;
        spawn(boost);
      }
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      box.replaceChildren();
    };
  }, []);

  return (
    <div className="shine" aria-hidden="true">
      {layers.map((l) => (
        <Layer key={l.id} src={l.src} colors={l.colors} />
      ))}
      <div className="shine__streaks" ref={streaksEl} />
    </div>
  );
}
