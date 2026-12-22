import { css, mix, rand, WHITE } from "../../../lib/lyricCanvas";
import { anton, block, caption, type Block, type Box, type Frame, type Painter } from "../painter";

/**
 * Swarm: thousands of sparks that rush together into each word as it's sung. A kick blasts them
 * out of shape and they fight their way back; when nobody sings they wheel round like a galaxy.
 */
const COUNT = 2400;

export class Swarm implements Painter {
  maxChars = 34;
  fonts = [anton(100)];
  private x = new Float32Array(COUNT);
  private y = new Float32Array(COUNT);
  private vx = new Float32Array(COUNT);
  private vy = new Float32Array(COUNT);
  private tx = new Float32Array(COUNT);
  private ty = new Float32Array(COUNT);
  private epoch = -1;
  private id = -1;
  private seeded = false;
  private block: Block = { px: 1, w: 1, h: 1, words: [] };
  private plate = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

  /** Gives every spark a place in the word, or the few words sung fast together. */
  private aim(f: Frame, cy: number) {
    const c = this.plate;
    const b = block(f, anton, f.w * 0.84, f.h * 0.66, f.h * 0.62 * Math.min(1.1, f.size));
    this.block = b;
    if (!c) return;
    const PLATE_H = 84 * Math.max(1, Math.round(b.h / b.px));
    const k = PLATE_H / (b.h * 1.16);
    const pw = Math.max(1, Math.min(1400, Math.ceil(b.w * k) + 4));
    c.canvas.width = pw;
    c.canvas.height = PLATE_H;
    c.font = anton(b.px * k);
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillStyle = "#fff";
    for (const w of b.words) c.fillText(w.text, pw / 2 + w.x * k, PLATE_H / 2 + (w.y + b.px * 0.036) * k);
    const { data } = c.getImageData(0, 0, pw, PLATE_H);
    const spots: number[] = [];
    for (let i = 3; i < data.length; i += 4) if (data[i] > 120) spots.push((i - 3) / 4);
    if (!spots.length) return;
    // Left-hand sparks take left-hand places, near enough, so the swarm flows instead of crossing itself.
    for (let i = 0; i < COUNT; i++) {
      const s = spots[Math.floor(rand(i * 7 + f.groupId * 1301) * spots.length)];
      this.tx[i] = f.cx + ((s % pw) + rand(i) - pw / 2) / k;
      this.ty[i] = cy + (Math.floor(s / pw) + rand(i + 9) - PLATE_H / 2) / k;
    }
  }

  draw(f: Frame): Box {
    const { ctx, cx, hot, dt } = f;
    const cy = f.y + f.h * 0.42;
    if (!this.seeded) {
      this.seeded = true;
      for (let i = 0; i < COUNT; i++) {
        this.x[i] = f.x + rand(i * 3) * f.w;
        this.y[i] = f.y + rand(i * 5) * f.h;
      }
    }
    if (this.epoch !== f.epoch || this.id !== f.groupId) {
      this.epoch = f.epoch;
      this.id = f.groupId;
      this.aim(f, cy);
    }
    const formed = f.sung && f.open > 0.5;
    const blast = f.kick ? (260 + 900 * f.energy) * (formed ? 1 : 0.13) : 0;
    const pull = formed ? 210 : 9;
    const drag = Math.exp(-dt * (formed ? 15 : 1.7));
    for (let i = 0; i < COUNT; i++) {
      let tx = this.tx[i];
      let ty = this.ty[i];
      const r = rand(i);
      if (!formed) {
        // A galaxy: inner sparks go round faster.
        const d = 0.12 + 0.88 * rand(i * 11);
        const a = rand(i * 13) * Math.PI * 2 + f.flow * (0.25 + 0.5 / (0.3 + d)) + d * 3;
        tx = cx + Math.cos(a) * d * f.w * 0.42;
        ty = f.cy + Math.sin(a) * d * f.h * 0.34 + Math.cos(a) * d * f.h * 0.1;
      }
      const dx = this.x[i] - cx;
      const dy = this.y[i] - cy;
      if (blast) {
        const len = Math.hypot(dx, dy) + 40;
        const b = blast * (r > 0.8 ? 2.4 : 0.35 + r);
        this.vx[i] += (dx / len) * b + (rand(i + f.kicks * 7) - 0.5) * blast * 0.7;
        this.vy[i] += (dy / len) * b + (rand(i + f.kicks * 11) - 0.5) * blast * 0.7;
      }
      const p = pull * (0.6 + 0.8 * r) * (formed ? 2.4 : 1);
      this.vx[i] = (this.vx[i] + (tx - this.x[i]) * p * dt) * drag;
      this.vy[i] = (this.vy[i] + (ty - this.y[i]) * p * dt) * drag;
      this.x[i] += this.vx[i] * dt;
      this.y[i] += this.vy[i] * dt;
    }

    // The words themselves glow up through the sparks, so they read even mid-blast: dim until
    // sung, brightest while they are.
    const { px, w: wide, words } = this.block;
    if (f.sung) {
      ctx.font = anton(px);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      const show = f.open * Math.min(1, 0.35 + f.groupAge / 180);
      const g = ctx.createLinearGradient(cx - wide / 2, 0, cx + wide / 2, 0);
      g.addColorStop(0, css(hot[0], 1));
      g.addColorStop(1, css(hot[1 % hot.length], 1));
      ctx.strokeStyle = "rgb(5,5,10)";
      ctx.lineWidth = px * 0.09;
      for (const w of words) {
        const x = cx + w.x;
        const y = cy + w.y + px * 0.036;
        const cur = w.id === f.k;
        ctx.globalAlpha = show * (f.onVideo ? 0.92 : 0.6);
        ctx.strokeText(w.text, x, y);
        ctx.globalAlpha = show * (w.id > f.k ? (f.onVideo ? 0.5 : 0.34) : cur ? 0.92 : 0.66);
        ctx.fillStyle = g;
        ctx.fillText(w.text, x, y);
        if (cur) {
          ctx.globalAlpha = show * (0.25 + 0.5 * Math.exp(-f.wordAge / 160));
          ctx.fillStyle = "#fff";
          ctx.fillText(w.text, x, y);
        }
      }
      ctx.globalAlpha = 1;
    }
    // Sparks: one path per colour. Fast ones stretch into streaks.
    const kinds = hot.length + 1;
    const s = Math.max(2, f.H / 420);
    for (let c = 0; c < kinds; c++) {
      ctx.beginPath();
      for (let i = c; i < COUNT; i += kinds) {
        const w = Math.min(16, Math.abs(this.vx[i]) * 0.012);
        const h = Math.min(16, Math.abs(this.vy[i]) * 0.012);
        ctx.rect(this.x[i] - w / 2, this.y[i] - h / 2, s + w * 0.7, s + h * 0.7);
      }
      ctx.fillStyle = c < hot.length ? css(mix(hot[c], WHITE, 0.25 + 0.4 * f.punch), 0.95) : "rgba(255,255,255,0.95)";
      ctx.fill();
    }
    caption(f, f.y + f.h * 0.92, f.h * 0.085);
    // The emoji sits clear of the whole group, above its corner.
    return { x: cx - wide / 2, y: cy - f.h * 0.36, w: wide, h: px };
  }
}
