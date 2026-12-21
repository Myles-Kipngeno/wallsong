import { clamp01, css, measureGlyphs, mix, rand, smooth, sprite, BLACK, WHITE, type Glyphs, type Rgb } from "../../../lib/lyricCanvas";
import { archivo, Letters, type Box, type Frame, type Painter } from "../painter";

/**
 * Skyline: the lyrics are rooftop signs on a night city that bounces like an equaliser. Each
 * letter has its own tower. Singing a word switches on its windows and its sign; a kick makes
 * its towers jump, and the jump runs down the street both ways.
 */
interface Tower {
  ch: string;
  /** Centre and width, px from the middle of the street. */
  x: number;
  w: number;
  id: number;
  seed: number;
}
const TILE_W = 180;
const TILE_H = 620;

export class Skyline implements Painter {
  maxChars = 22;
  fonts = [archivo(100)];
  private epoch = -1;
  private phrase = -1;
  private px = 0;
  private towers: Tower[] = [];
  private dark: HTMLCanvasElement | null = null;
  private lit: HTMLCanvasElement[] = [];
  private far: HTMLCanvasElement | null = null;
  private letters = new Letters();
  private litAt = new Map<number, number>();

  /** A wall of windows: all off, or most of them on. */
  private wall(f: Frame, on: number): HTMLCanvasElement {
    const tint = f.hot[Math.max(0, on)];
    return sprite(TILE_W, TILE_H, f.dpr, (c) => {
      c.fillStyle = on < 0 ? "rgb(17,18,28)" : css(mix(tint, BLACK, 0.74), 1);
      c.fillRect(0, 0, TILE_W, TILE_H);
      for (let i = 0; i * 15 < TILE_W; i++)
        for (let j = 0; j * 19 < TILE_H; j++) {
          const r = rand(i * 131 + j * 17 + 5);
          const bright = on < 0 ? r > 0.9 : r > 0.28;
          c.fillStyle = bright ? css(on < 0 ? [0.85, 0.72, 0.45] : mix(tint, WHITE, r > 0.8 ? 0.75 : 0.25), on < 0 ? 0.4 : 0.92) : "rgba(255,255,255,0.05)";
          c.fillRect(i * 15 + 4, j * 19 + 6, 8, 11);
        }
    });
  }

  private build(f: Frame, phrase: number) {
    const p = f.phrases[phrase];
    const parts: Array<{ g: Glyphs; id: number }> = [];
    for (let id = p.first; id <= p.last; id++) parts.push({ g: measureGlyphs(f.ctx, archivo, f.words[id].text.toUpperCase()), id });
    const alley = 34;
    const slot = (w: number) => Math.max(34, w) + 5;
    const total = parts.reduce((a, q) => a + q.g.list.reduce((b, l) => b + slot(l.w), 0) + alley, -alley);
    this.px = Math.min((f.w * 0.95 * 100) / total, f.h * 0.3 * f.size);
    const k = this.px / 100;
    let x = (-total * k) / 2;
    this.letters.clear();
    this.towers = [];
    for (const { g, id } of parts) {
      for (const l of g.list) {
        const w = slot(l.w) * k;
        this.towers.push({ ch: l.ch, x: x + w / 2, w, id, seed: rand(id * 53 + this.towers.length * 7) });
        x += w;
      }
      x += alley * k;
    }
  }

  draw(f: Frame): Box | null {
    const { ctx, cx, now, hot, punch } = f;
    const phrase = f.words[f.k].phrase;
    if (this.epoch !== f.epoch) {
      this.epoch = f.epoch;
      this.phrase = -1;
      this.dark = this.wall(f, -1);
      this.lit = hot.map((_, i) => this.wall(f, i));
      // The rest of the city, far off.
      this.far = sprite(f.w, f.h * 0.5, 1, (c) => {
        for (let x = 0, i = 0; x < f.w; i++) {
          const w = 34 + rand(i * 3) * 70;
          const h = f.h * (0.12 + 0.34 * rand(i * 7) ** 1.5);
          c.fillStyle = "rgba(20,21,36,0.92)";
          c.fillRect(x, f.h * 0.5 - h, w - 3, h);
          for (let n = 0; n < 9; n++) {
            c.fillStyle = `rgba(255,214,140,${(0.2 + 0.4 * rand(i * 11 + n)).toFixed(2)})`;
            c.fillRect(x + 5 + Math.floor(rand(i * 13 + n) * (w - 14)), f.h * 0.5 - h + 8 + Math.floor(rand(i * 17 + n) * (h - 12)), 3, 4);
          }
          x += w;
        }
      });
    }
    if (this.phrase !== phrase) {
      this.phrase = phrase;
      this.litAt.clear();
      this.build(f, phrase);
    }
    if (f.change === "step") this.litAt.set(f.k, now);

    const ground = f.y + f.h * 0.99;
    // Searchlights, swinging, flaring on kicks.
    for (let i = 0; i < 2; i++) {
      const side = i ? 1 : -1;
      const a = side * (0.25 + 0.3 * Math.sin(f.flow * 0.7 + i * 2));
      const len = f.h * 1.05;
      ctx.save();
      ctx.translate(cx + side * f.w * 0.3, ground);
      ctx.rotate(a);
      const g = ctx.createLinearGradient(0, 0, 0, -len);
      g.addColorStop(0, css(mix(hot[i % hot.length], WHITE, 0.3), 0.2 + 0.35 * punch));
      g.addColorStop(1, css(hot[i % hot.length], 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(-6, 0);
      ctx.lineTo(-len * 0.12, -len);
      ctx.lineTo(len * 0.12, -len);
      ctx.lineTo(6, 0);
      ctx.fill();
      ctx.restore();
    }
    if (this.far && !f.onVideo) ctx.drawImage(this.far, f.x, ground - f.h * 0.5 - 3 * punch);

    let box: Box | null = null;
    const here = this.towers.filter((t) => t.id === f.k);
    const hereX = here.length ? (here[0].x + here[here.length - 1].x) / 2 : 0;
    const px = this.px;
    const side = Math.min(16, px * 0.09);
    this.towers.forEach((t, i) => {
      const on = f.sung && t.id <= f.k;
      const lit = on ? smooth((now - (this.litAt.get(t.id) ?? -1e9)) / 160) : 0;
      const rise = f.still ? 1 : 1 - (1 - clamp01((f.phraseAge - i * 8) / 300)) ** 3;
      // The kick leaves from the sung word and runs along the street.
      const wait = (Math.abs(t.x - hereX) / f.w) * 420;
      const hop = f.kickAge > wait ? Math.sin(Math.PI * clamp01((f.kickAge - wait) / 300)) * (1 - 0.6 * clamp01(wait / 420)) : 0;
      const up = f.still ? 0 : Math.sin(Math.PI * clamp01((now - (this.litAt.get(t.id) ?? -1e9)) / 280));
      const base = f.h * (0.3 + 0.13 * t.seed);
      const h = (base + px * (0.3 * f.level * (0.4 + t.seed) + 0.42 * hop * (0.35 + f.energy) + 0.2 * up)) * (0.3 + 0.7 * rise) * (0.45 + 0.55 * f.open);
      const x = cx + t.x - t.w / 2;
      const top = ground - h;
      const bw = t.w - 2;
      const tint = hot[t.id % hot.length];
      const crop = Math.min(TILE_H, h) * f.dpr;
      const cropW = Math.min(TILE_W, bw) * f.dpr;
      ctx.globalAlpha = f.onVideo ? 0.93 : 1;
      if (this.dark && lit < 1) ctx.drawImage(this.dark, 0, 0, cropW, crop, x, top, bw, h);
      if (lit > 0) {
        ctx.globalAlpha *= lit;
        ctx.drawImage(this.lit[t.id % this.lit.length], 0, 0, cropW, crop, x, top, bw, h);
      }
      ctx.globalAlpha = 1;
      // Side wall and roof edge give it depth.
      ctx.fillStyle = "rgba(4,4,10,0.72)";
      ctx.fillRect(x + bw - side, top, side, h);
      ctx.fillStyle = css(on ? mix(tint, WHITE, 0.4) : [0.35, 0.36, 0.46], 1);
      ctx.fillRect(x - 1, top - 3, bw + 2, 4);
      // The sign.
      const s = 1 + 0.12 * up + (t.id === f.k && on ? 0.05 * punch : 0);
      const y = top - 4;
      ctx.globalAlpha = 0.25 + 0.75 * f.open;
      const face = on ? (t.id === f.k ? WHITE : mix(tint, WHITE, 0.35)) : ([0.5, 0.52, 0.62] as Rgb);
      const pic = this.letters.get(f, archivo, px, t.ch, on ? `${t.id === f.k ? "now" : "sung"}${t.id % hot.length}` : "off", (c) => {
        c.fillStyle = css(on ? mix(tint, BLACK, 0.62) : BLACK, 0.95);
        for (let d = 3; d > 0; d--) c.fillText(t.ch, d * px * 0.017, d * px * 0.004);
        c.lineWidth = px * 0.05;
        c.strokeStyle = "rgba(5,5,12,0.9)";
        c.strokeText(t.ch, 0, 0);
        c.fillStyle = css(face, 1);
        c.fillText(t.ch, 0, 0);
      });
      // Letters stand on the roof: capitals reach about 0.36 of their size below the middle.
      ctx.drawImage(pic.pic, cx + t.x - (pic.w / 2) * s, y - px * 0.36 * s - (pic.h / 2) * s, pic.w * s, pic.h * s);
      ctx.globalAlpha = 1;
      if (t.id === f.k) {
        const bx = cx + t.x - t.w / 2;
        if (!box) box = { x: bx, y: y - px * 0.8, w: t.w, h: px * 0.8 };
        else {
          box.w = bx + t.w - box.x;
          box.y = Math.min(box.y, y - px * 0.8);
        }
      }
    });

    // The street: mist at the towers' feet, and traffic that speeds up with the song.
    const mist = ctx.createLinearGradient(0, ground - f.h * 0.16, 0, ground + 4);
    mist.addColorStop(0, "rgba(6,6,14,0)");
    mist.addColorStop(1, "rgba(6,6,14,0.88)");
    ctx.fillStyle = mist;
    // Only over what's been drawn, so no box of mist shows on a video.
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillRect(f.x, ground - f.h * 0.16, f.w, f.h * 0.16 + 4);
    ctx.globalCompositeOperation = "source-over";
    for (let i = 0; i < 8; i++) {
      const dir = i % 2 ? 1 : -1;
      const u = (rand(i * 9) + f.flow * (0.06 + 0.1 * rand(i * 5)) * (0.7 + f.energy)) % 1;
      const x = f.x + (dir > 0 ? u : 1 - u) * f.w;
      const len = 34 + 50 * f.energy;
      const c = dir > 0 ? "255,240,210" : "255,60,50";
      const edge = Math.min(1, u * 8, (1 - u) * 8);
      const g = ctx.createLinearGradient(x - dir * len, 0, x, 0);
      g.addColorStop(0, `rgba(${c},0)`);
      g.addColorStop(1, `rgba(${c},${(0.9 * edge).toFixed(2)})`);
      ctx.fillStyle = g;
      ctx.fillRect(Math.min(x, x - dir * len), ground - 6 + (i % 2) * 6, len, 3);
    }
    return box;
  }
}
