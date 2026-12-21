import { clamp01, css, mix, rand, sprite, BLACK, WHITE, type Rgb } from "../../../lib/lyricCanvas";
import { archivo, block, caption, type Block, type Box, type Frame, type Painter } from "../painter";

/**
 * Thunder: the words stand in a storm, dark as iron. Lightning hits the first of them out of the
 * clouds, then jumps from word to word as they're sung, leaving each one glowing. Kicks light up
 * the clouds and send sparks crawling over the letters; it all shines back from the wet ground.
 *
 * Flashes stay small and local (no full-screen white), and the sky strikes at most about twice a
 * second, however fast the lyrics are.
 */
const STRIKE_MS = 380;
const STRIKE_GAP_MS = 450;
const DROPS = 130;

type Pt = [number, number];
interface Bolt {
  at: number;
  life: number;
  size: number;
  /** The main line first, then its branches. */
  lines: Pt[][];
  /** How far down it reaches when it hits (0 for a jump between words). */
  hit: Pt;
}
interface Face {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  iron: HTMLCanvasElement;
  lit: HTMLCanvasElement;
}

/** A jagged line from a to b: the middle is pushed aside, then the middles of the halves, and so on. */
function jag(a: Pt, b: Pt, sway: number, depth: number, seed: number): Pt[] {
  let pts: Pt[] = [a, b];
  for (let d = 0; d < depth; d++) {
    const out: Pt[] = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const len = Math.hypot(x1 - x0, y1 - y0) || 1;
      const push = (rand(seed + d * 97 + i * 13) - 0.5) * sway * len;
      out.push([(x0 + x1) / 2 - ((y1 - y0) / len) * push, (y0 + y1) / 2 + ((x1 - x0) / len) * push], pts[i]);
    }
    pts = out;
  }
  return pts;
}

export class Thunder implements Painter {
  maxChars = 34;
  fonts = [archivo(100)];
  private epoch = -1;
  private id = -1;
  private block: Block | null = null;
  private faces: Face[] = [];
  private cloud: HTMLCanvasElement[] = [];
  private bolts: Bolt[] = [];
  private struck = -1e9;
  private glow = 0;
  private seed = 1;

  private clouds(f: Frame) {
    const w = f.w * 0.5;
    const h = f.h * 0.34;
    const puff = (tint: Rgb, a: number, n: number) =>
      sprite(w, h, 0.6, (c) => {
        for (let i = 0; i < 34; i++) {
          const r = h * (0.18 + 0.2 * rand(i * 3 + n));
          const x = r + rand(i * 5 + n) * (w - r * 2);
          const y = h * 0.42 + (rand(i * 7 + n) - 0.5) * h * 0.34;
          const g = c.createRadialGradient(x, y - r * 0.2, 0, x, y, r);
          g.addColorStop(0, css(mix(tint, WHITE, 0.12 * rand(i + n)), a));
          g.addColorStop(1, css(tint, 0));
          c.fillStyle = g;
          c.fillRect(x - r, y - r, r * 2, r * 2);
        }
      });
    const dark = mix([0.12, 0.13, 0.2], f.hot[0], 0.12);
    // Two dark ones, and the same two lit from inside.
    this.cloud = [puff(dark, 0.62, 1), puff(dark, 0.62, 50), puff(mix(f.hot[0], WHITE, 0.55), 0.3, 1), puff(mix(f.hot[1 % f.hot.length], WHITE, 0.55), 0.3, 50)];
  }

  private forge(f: Frame, b: Block) {
    const { px } = b;
    this.faces = b.words.map((w) => {
      const tint = f.hot[w.id % f.hot.length];
      const pw = w.w + px * 0.7;
      const ph = px * 1.7;
      const make = (paint: (c: CanvasRenderingContext2D) => void) =>
        sprite(pw, ph, f.dpr, (c) => {
          c.font = archivo(px);
          c.textAlign = "center";
          c.textBaseline = "middle";
          c.lineJoin = "round";
          c.translate(pw / 2, ph / 2 + px * 0.02);
          paint(c);
        });
      const iron = make((c) => {
        c.strokeStyle = css(mix(tint, WHITE, 0.2), 0.55);
        c.lineWidth = px * 0.075;
        c.strokeText(w.text, 0, 0);
        c.strokeStyle = "rgb(7,8,13)";
        c.lineWidth = px * 0.05;
        c.strokeText(w.text, 0, 0);
        const g = c.createLinearGradient(0, -px * 0.4, 0, px * 0.4);
        g.addColorStop(0, "rgb(142,148,170)");
        g.addColorStop(0.48, "rgb(92,97,118)");
        g.addColorStop(0.52, "rgb(68,72,92)");
        g.addColorStop(1, "rgb(104,109,132)");
        c.fillStyle = g;
        c.fillText(w.text, 0, 0);
      });
      const lit = make((c) => {
        c.shadowColor = css(tint, 1);
        c.shadowBlur = px * 0.24 * f.dpr;
        c.strokeStyle = css(mix(tint, BLACK, 0.8), 1);
        c.lineWidth = px * 0.085;
        c.strokeText(w.text, 0, 0);
        c.shadowBlur = 0;
        const g = c.createLinearGradient(0, -px * 0.4, 0, px * 0.42);
        g.addColorStop(0, "#fff");
        g.addColorStop(0.4, css(mix(tint, WHITE, 0.72), 1));
        g.addColorStop(1, css(mix(tint, WHITE, 0.12), 1));
        c.fillStyle = g;
        c.fillText(w.text, 0, 0);
      });
      return { id: w.id, x: w.x, y: w.y, w: pw, h: ph, iron, lit };
    });
  }

  private strike(f: Frame, from: Pt, to: Pt, life: number, size: number, branches: number) {
    const seed = (this.seed += 211);
    const main = jag(from, to, 0.42, 5, seed);
    const lines = [main];
    const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
    for (let i = 0; i < branches; i++) {
      const start = main[Math.floor((0.2 + 0.55 * rand(seed + i * 3)) * main.length)];
      const side = rand(seed + i * 7) < 0.5 ? -1 : 1;
      const l = len * (0.2 + 0.25 * rand(seed + i * 5));
      lines.push(jag(start, [start[0] + side * l * 0.75, start[1] + l * 0.7], 0.5, 3, seed + i * 41));
    }
    this.bolts.push({ at: f.now, life, size, lines, hit: to });
    if (this.bolts.length > 6) this.bolts.shift();
  }

  private bolt(f: Frame, b: Bolt) {
    const { ctx } = f;
    const a = (f.now - b.at) / b.life;
    // Bright, a dip, then dying away.
    const power = a < 0.12 ? 1 : a < 0.24 ? 0.55 : (1 - a) ** 1.2;
    b.lines.forEach((pts, n) => {
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      const s = b.size * (n ? 0.45 : 1);
      for (const [wide, color] of [
        [s * 7, css(f.hot[0], 0.16 * power)],
        [s * 3, css(mix(f.hot[0], WHITE, 0.4), 0.45 * power)],
        [s, css(WHITE, power)],
      ] as Array<[number, string]>) {
        ctx.lineWidth = wide;
        ctx.strokeStyle = color;
        ctx.stroke();
      }
    });
  }

  draw(f: Frame): Box {
    const { ctx, cx, now, hot, energy, punch } = f;
    const y = f.y + f.h * 0.47;
    const ground = f.y + f.h * 0.79;
    if (this.epoch !== f.epoch) {
      this.epoch = f.epoch;
      this.block = null;
      this.bolts = [];
      this.clouds(f);
    }
    if (!this.block || this.id !== f.groupId) {
      this.id = f.groupId;
      this.block = block(f, archivo, f.w * 0.82, f.h * 0.5, f.h * 0.42 * Math.min(1.1, f.size));
      this.forge(f, this.block);
    }
    const b = this.block;
    const { px } = b;
    const sky: Pt = [cx + (rand(f.groupId * 3) - 0.5) * f.w * 0.5, f.y + f.h * 0.1];
    const place = (id: number): Pt | null => {
      const w = b.words.find((q) => q.id === id);
      return w ? [cx + w.x, y + w.y - px * 0.34] : null;
    };

    if (f.change === "step" && f.sung && !f.still) {
      const to = place(f.k);
      const from = place(f.k - 1);
      if (to && from) this.strike(f, from, to, 240, px * 0.016, 0);
      else if (to && now - this.struck > STRIKE_GAP_MS) {
        this.struck = now;
        this.glow = 1;
        this.strike(f, sky, to, STRIKE_MS, f.h * 0.0065, 3 + Math.round(3 * energy));
      }
    }
    if (f.kick) {
      this.glow = Math.max(this.glow, 0.25 + 0.4 * energy);
      // Heavy songs: a far-off bolt behind the words on some kicks.
      if (energy > 0.5 && f.kicks % 4 === 0 && now - this.struck > STRIKE_GAP_MS) {
        this.struck = now;
        const x = f.x + (0.08 + 0.84 * rand(f.kicks * 7)) * f.w;
        this.strike(f, [x, f.y + f.h * 0.08], [x + (rand(f.kicks) - 0.5) * f.w * 0.16, ground], 300, f.h * 0.003, 3);
      }
    }
    this.glow *= Math.exp(-f.dt * 5);

    // Clouds rolling over, lit from inside.
    const cw = f.w * 0.5;
    const ch = f.h * 0.34;
    for (let i = 0; i < 5; i++) {
      const x = f.x - cw * 0.3 + ((i * 0.27 * f.w + f.flow * (9 + i * 2)) % (f.w * 1.15)) - cw * 0.1;
      const cy = f.y - ch * 0.26 + (i % 2) * ch * 0.14;
      // Fades at both ends of the sky, where clouds come and go.
      const at = (x + cw / 2 - f.x) / f.w;
      const seen = clamp01(at * 5) * clamp01((1.02 - at) * 5);
      if (seen <= 0) continue;
      ctx.globalAlpha = seen * (f.onVideo ? 0.8 : 1);
      ctx.drawImage(this.cloud[i % 2], x, cy, cw, ch);
      ctx.globalAlpha = seen * this.glow * (0.4 + 0.6 * rand(i * 3 + f.kicks));
      if (ctx.globalAlpha > 0.02) ctx.drawImage(this.cloud[2 + (i % 2)], x, cy, cw, ch);
    }
    ctx.globalAlpha = 1;

    // Rain, harder in heavier songs.
    const drops = f.still ? 0 : Math.round(DROPS * (0.4 + 0.6 * energy));
    ctx.beginPath();
    for (let i = 0; i < drops; i++) {
      const fall = (rand(i * 3) + f.flow * (1.5 + rand(i * 5))) % 1;
      const x = f.x + rand(i * 7 + Math.floor(rand(i * 3) + f.flow * (1.5 + rand(i * 5)))) * f.w - fall * f.h * 0.12;
      const ry = f.y + f.h * (0.12 + fall * 0.7);
      const l = f.h * (0.03 + 0.035 * rand(i));
      ctx.moveTo(x, ry);
      ctx.lineTo(x - l * 0.17, ry + l);
    }
    ctx.strokeStyle = `rgba(190,205,235,${(0.2 + 0.2 * this.glow).toFixed(3)})`;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Wet ground, lighting up with the sky.
    const wet = ctx.createRadialGradient(cx, 0, 0, cx, 0, f.w * 0.46);
    wet.addColorStop(0, css(mix(hot[0], WHITE, 0.2), 0.16 + 0.24 * this.glow));
    wet.addColorStop(1, css(hot[0], 0));
    ctx.save();
    ctx.translate(0, ground);
    ctx.scale(1, 0.13);
    ctx.fillStyle = wet;
    ctx.fillRect(f.x, -f.w * 0.46, f.w, f.w * 0.92);
    ctx.restore();

    this.bolts = this.bolts.filter((q) => now - q.at < q.life);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const show = f.sung ? f.open : 0;
    if (show > 0.02) {
      const shake = f.still ? 0 : 9 * punch * energy * energy;
      const sx = Math.sin(now * 0.09) * shake;
      const sy = Math.cos(now * 0.11) * shake;
      const heat = (id: number) => (id > f.k ? 0 : id === f.k ? 1 : 0.78 + 0.2 * punch);
      // The reflection: upside down, squashed, broken up by ripples.
      const SLICES = 9;
      for (const w of this.faces) {
        const h = heat(w.id);
        if (!h) continue;
        const depth = f.h * 0.15;
        const sliceH = w.lit.height / SLICES;
        for (let i = 0; i < SLICES; i++) {
          ctx.globalAlpha = show * h * 0.3 * (1 - i / SLICES);
          const wave = f.still ? 0 : Math.sin(f.flow * 5 + i * 1.7) * px * 0.02 * (1 + i * 0.3);
          ctx.drawImage(w.lit, 0, w.lit.height - (i + 1) * sliceH, w.lit.width, sliceH, cx + w.x - w.w / 2 + wave, ground + (w.y / b.h) * -depth * 0.4 + (i / SLICES) * depth, w.w, depth / SLICES + 0.5);
        }
      }
      for (const w of this.faces) {
        const cur = w.id === f.k;
        const jolt = cur && !f.still ? 1 + 0.16 * Math.exp(-f.wordAge / 80) : 1;
        const rise = Math.min(1, 0.4 + f.groupAge / 160);
        const h = heat(w.id);
        ctx.save();
        ctx.translate(cx + w.x + sx, y + w.y + sy);
        ctx.scale(jolt, jolt);
        if (h < 1) {
          ctx.globalAlpha = show * rise;
          ctx.drawImage(w.iron, -w.w / 2, -w.h / 2, w.w, w.h);
        }
        if (h) {
          ctx.globalAlpha = show * h;
          ctx.drawImage(w.lit, -w.w / 2, -w.h / 2, w.w, w.h);
          if (cur && !f.still) {
            ctx.globalCompositeOperation = "lighter";
            ctx.globalAlpha = show * 0.8 * Math.exp(-f.wordAge / 130);
            ctx.drawImage(w.lit, -w.w / 2, -w.h / 2, w.w, w.h);
          }
        }
        ctx.restore();
      }
      ctx.globalAlpha = 1;
      // Sparks crawling over the word being sung; more on the kick.
      const word = b.words.find((q) => q.id === f.k);
      if (word && !f.still) {
        const tick = Math.floor(now / 70);
        const n = f.wordAge < 500 || punch > 0.25 ? 3 : 1;
        ctx.globalCompositeOperation = "lighter";
        for (let i = 0; i < n; i++) {
          const s = tick * 31 + i * 7;
          const x0 = cx + word.x + (rand(s) - 0.5) * word.w;
          const y0 = y + word.y + (rand(s + 1) < 0.5 ? -1 : 1) * px * 0.36;
          const l = px * (0.25 + 0.4 * rand(s + 2)) * (rand(s + 3) < 0.5 ? -1 : 1);
          ctx.beginPath();
          jag([x0, y0], [x0 + l, y0 + (rand(s + 4) - 0.5) * px * 0.3], 0.8, 3, s).forEach(([x, q], j) => (j ? ctx.lineTo(x, q) : ctx.moveTo(x, q)));
          ctx.strokeStyle = css(mix(hot[0], WHITE, 0.3), 0.35);
          ctx.lineWidth = px * 0.035;
          ctx.stroke();
          ctx.strokeStyle = css(WHITE, 0.9);
          ctx.lineWidth = Math.max(1.2, px * 0.009);
          ctx.stroke();
        }
        ctx.globalCompositeOperation = "source-over";
      }
    }
    ctx.globalCompositeOperation = "lighter";
    for (const q of this.bolts) this.bolt(f, q);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    caption(f, f.y + f.h * 0.95, f.h * 0.075);
    // The emoji sits clear of the whole group, above its corner.
    return { x: cx - b.w / 2, y: y - f.h * 0.27, w: b.w, h: px };
  }
}
