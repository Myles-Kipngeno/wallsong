import { clamp01, css, mix, rand, sprite, BLACK, WHITE, type Rgb } from "../../../lib/lyricCanvas";
import { barlow, block, caption, type Block, type Box, type Frame, type Painter } from "../painter";

/**
 * Arena: front row at the show. The words fill a giant LED screen over the stage, lasers fan out
 * from behind it and swing to a new place on every kick, and the crowd jumps to the beat. A new
 * line sets off the smoke jets in heavy songs; in calm ones the phones come out instead.
 */
const PEOPLE = 8;
const ROWS = [
  { n: 32, size: 0.2, lift: 0.1, tint: 0.34 },
  { n: 21, size: 0.28, lift: 0.045, tint: 0.17 },
  { n: 14, size: 0.37, lift: 0, tint: 0.04 },
];
const JUMP_MS = 400;
const JET_MS = 900;
const BARS = 26;

export class Arena implements Painter {
  maxChars = 34;
  fonts = [barlow(100)];
  private epoch = -1;
  private id = -1;
  private block: Block | null = null;
  /** Black lines between the screen's lamps. */
  private grid: HTMLCanvasElement | null = null;
  /** People seen from behind, by row and shape. */
  private people: HTMLCanvasElement[][] = [];
  private jet: HTMLCanvasElement | null = null;
  private bars = new Float32Array(BARS);
  /** Where the lasers point, easing to a new spot on each kick. */
  private aim = 0;

  private person(f: Frame, size: number, i: number, tint: number): HTMLCanvasElement {
    const color = css(mix(BLACK, f.hot[i % f.hot.length], tint), 1);
    const rim = css(mix(f.hot[(i + 1) % f.hot.length], WHITE, 0.25), 0.55);
    // In units of the picture's height; the arms need the top half.
    return sprite(size, size * 1.6, f.dpr, (c) => {
      const u = size;
      const r = u * 0.115;
      const hy = u * 0.7;
      const both = i % 4 === 0;
      const none = i % 4 === 3;
      c.lineCap = "round";
      c.lineJoin = "round";
      const shape = (dy: number) => {
        c.beginPath();
        c.arc(u / 2, hy + dy, r, 0, Math.PI * 2);
        c.fill();
        c.beginPath();
        c.moveTo(u * 0.22, u * 1.7);
        c.quadraticCurveTo(u * 0.2, hy + r * 1.7 + dy, u * 0.42, hy + r * 1.25 + dy);
        c.lineTo(u * 0.58, hy + r * 1.25 + dy);
        c.quadraticCurveTo(u * 0.8, hy + r * 1.7 + dy, u * 0.78, u * 1.7);
        c.fill();
        c.lineWidth = u * 0.085;
        for (const side of none ? [] : both ? [-1, 1] : [i % 2 ? 1 : -1]) {
          const lean = 0.2 + 0.12 * rand(i * 5 + side);
          c.beginPath();
          c.moveTo(u * (0.5 + side * 0.22), hy + r * 2.1 + dy);
          c.lineTo(u * (0.5 + side * 0.31), hy - r * 0.2 + dy);
          c.lineTo(u * (0.5 + side * lean), u * (0.12 + 0.14 * rand(i * 9 + side)) + dy);
          c.stroke();
        }
      };
      // Stage light catches the top edges.
      c.fillStyle = c.strokeStyle = rim;
      shape(-Math.max(1, u * 0.012));
      c.fillStyle = c.strokeStyle = color;
      shape(0);
      // Fades out below, so there's no hard edge behind the player bar.
      c.globalCompositeOperation = "destination-in";
      const g = c.createLinearGradient(0, u * 1.05, 0, u * 1.6);
      g.addColorStop(0, "#000");
      g.addColorStop(1, "transparent");
      c.fillStyle = g;
      c.fillRect(0, 0, u, u * 1.6);
    });
  }

  private prepare(f: Frame, sw: number, sh: number) {
    const cell = Math.max(3, Math.round(f.H / 240));
    this.grid = sprite(sw, sh, f.dpr, (c) => {
      c.fillStyle = "rgba(4,4,9,0.2)";
      for (let x = 0; x < sw; x += cell) c.fillRect(x, 0, 1, sh);
      for (let y = 0; y < sh; y += cell) c.fillRect(0, y, sw, 1);
    });
    this.people = ROWS.map((row) => Array.from({ length: PEOPLE }, (_, i) => this.person(f, f.h * row.size, i, row.tint)));
    const jw = f.h * 0.22;
    const jh = f.h * 0.62;
    this.jet = sprite(jw, jh, 1, (c) => {
      for (let i = 0; i < 46; i++) {
        const a = i / 45;
        const r = jw * (0.05 + 0.24 * a);
        const x = jw / 2 + (rand(i * 3) - 0.5) * jw * 0.42 * a;
        const y = jh - r - a * (jh - r * 2);
        const g = c.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, `rgba(255,255,255,${(0.34 * (1 - a * 0.75)).toFixed(3)})`);
        g.addColorStop(1, "rgba(255,255,255,0)");
        c.fillStyle = g;
        c.fillRect(x - r, y - r, r * 2, r * 2);
      }
    });
  }

  private lasers(f: Frame, x: number, y: number, reach: number, side: number) {
    const { ctx, hot, energy, punch } = f;
    const n = 5;
    for (let i = 0; i < n; i++) {
      const spread = (i / (n - 1) - 0.5) * (0.9 + 0.35 * Math.sin(f.flow * 0.6 + side));
      const a = -Math.PI / 2 + side * (0.62 + 0.38 * Math.sin(this.aim * 1.9 + side)) + spread;
      const c: Rgb = hot[(i + (side > 0 ? 1 : 0) + Math.floor(f.kicks / 4)) % hot.length];
      const ex = x + Math.cos(a) * reach;
      const ey = y + Math.sin(a) * reach;
      const strong = 0.42 + 0.25 * energy + 0.33 * punch * energy;
      const g = ctx.createLinearGradient(x, y, ex, ey);
      g.addColorStop(0, css(mix(c, WHITE, 0.45), strong));
      g.addColorStop(1, css(c, 0));
      ctx.strokeStyle = g;
      ctx.lineWidth = f.h * 0.02;
      ctx.globalAlpha = 0.4;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.lineWidth = Math.max(1.5, f.h * 0.0055);
      ctx.globalAlpha = 1;
      ctx.stroke();
    }
  }

  draw(f: Frame): Box {
    const { ctx, cx, hot, energy, punch } = f;
    // Over a video there's less height, so the screen goes wide, and starts a little higher.
    const sh = f.h * (f.onVideo ? 0.74 : 0.56);
    const sw = Math.min(f.w * 0.88, sh * (f.onVideo ? 3.8 : 2.7));
    const top = f.y + f.h * (f.onVideo ? -0.12 : 0.06);
    const mid = top + sh / 2;
    const left = cx - sw / 2;
    const bottom = top + sh;
    if (this.epoch !== f.epoch || !this.grid) {
      this.epoch = f.epoch;
      this.block = null;
      this.prepare(f, sw, sh);
    }
    if (!this.block || this.id !== f.groupId) {
      this.id = f.groupId;
      this.block = block(f, barlow, sw * 0.9, sh * 0.72, sh * 0.74 * Math.min(1.1, f.size));
    }
    this.aim += (f.kicks * 0.8 + f.flow * 0.25 - this.aim) * Math.min(1, f.dt * 7);
    const main = hot[f.words[f.k].phrase % hot.length];

    // Light spilling from behind the screen, and the lasers.
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const halo = ctx.createRadialGradient(cx, mid, sh * 0.3, cx, mid, sw * 0.72);
    halo.addColorStop(0, css(main, (f.onVideo ? 0.18 : 0.36) + 0.24 * punch * energy));
    halo.addColorStop(1, css(main, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(cx - sw * 0.72, mid - sw * 0.72, sw * 1.44, sw * 1.44);
    for (const side of [-1, 1]) this.lasers(f, cx + side * sw * 0.47, bottom, f.h * 1.05, side);
    ctx.restore();

    // The screen, hanging from its rig.
    const kick = 1 + 0.018 * punch * energy;
    ctx.save();
    ctx.translate(cx, mid);
    ctx.scale(kick, kick);
    ctx.translate(-cx, -mid);
    ctx.strokeStyle = "rgba(150,155,175,0.5)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const s of [-0.36, 0.36]) {
      ctx.moveTo(cx + s * sw, top - f.h * 0.05);
      ctx.lineTo(cx + s * sw, top);
    }
    ctx.stroke();
    const edge = Math.max(4, sh * 0.02);
    ctx.fillStyle = "rgb(22,22,30)";
    ctx.fillRect(left - edge, top - edge, sw + edge * 2, sh + edge * 2);
    ctx.strokeStyle = css(mix(main, WHITE, 0.25), 0.55 + 0.45 * punch);
    ctx.lineWidth = Math.max(2, sh * 0.009);
    ctx.strokeRect(left - edge, top - edge, sw + edge * 2, sh + edge * 2);
    ctx.fillStyle = css(mix(BLACK, main, 0.16), 1);
    ctx.fillRect(left, top, sw, sh);
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, sw, sh);
    ctx.clip();

    // Behind the words: an equaliser, one bar of lamps per column.
    const bw = sw / BARS;
    const step = sh / 14;
    for (let i = 0; i < BARS; i++) {
      const edgeward = Math.abs(i / (BARS - 1) - 0.5) * 2;
      const want = f.still ? 0.3 : (0.1 + 0.75 * f.level * (0.45 + 0.55 * rand(i * 7 + f.kicks * 31)) + 0.25 * punch) * (0.55 + 0.45 * edgeward);
      this.bars[i] += (want - this.bars[i]) * Math.min(1, f.dt * (want > this.bars[i] ? 22 : 5));
      ctx.fillStyle = css(hot[Math.floor((i / BARS) * hot.length)], 0.42);
      const n = Math.round(this.bars[i] * 14);
      for (let j = 0; j < n; j++) ctx.fillRect(left + i * bw + 1.5, bottom - (j + 1) * step + 1.5, bw - 3, step - 3);
    }

    // A bar of light wipes across as new words come up.
    if (!f.still && f.groupAge < 320) {
      const a = f.groupAge / 320;
      const x = left + (a * 1.4 - 0.2) * sw;
      const g = ctx.createLinearGradient(x - sw * 0.2, 0, x + sw * 0.05, 0);
      g.addColorStop(0, css(main, 0));
      g.addColorStop(0.85, css(mix(main, WHITE, 0.4), 0.55 * (1 - a)));
      g.addColorStop(1, css(main, 0));
      ctx.fillStyle = g;
      ctx.fillRect(left, top, sw, sh);
    }

    const b = this.block;
    const wordsY = mid - sh * 0.05;
    if (f.sung && f.open > 0.02) {
      ctx.font = barlow(b.px);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      for (const w of b.words) {
        const cur = w.id === f.k;
        const pop = cur && !f.still ? 1 + 0.12 * Math.exp(-f.wordAge / 90) + 0.03 * punch : 1;
        ctx.save();
        ctx.translate(cx + w.x, wordsY + w.y + b.px * 0.03);
        ctx.scale(pop, pop);
        ctx.globalAlpha = f.open;
        ctx.strokeStyle = "rgb(5,5,10)";
        ctx.lineWidth = b.px * 0.12;
        ctx.strokeText(w.text, 0, 0);
        if (cur) {
          ctx.strokeStyle = css(main, 0.75);
          ctx.lineWidth = b.px * 0.05;
          ctx.strokeText(w.text, 0, 0);
        }
        ctx.fillStyle = cur ? "#fff" : w.id < f.k ? css(mix(main, WHITE, 0.3), 1) : css(mix([0.42, 0.42, 0.5], main, 0.18), 1);
        ctx.fillText(w.text, 0, 0);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
    if (this.grid) ctx.drawImage(this.grid, left, top, sw, sh);
    ctx.restore();
    // The line along the foot of the screen, over the lamps' grid so small type stays clean.
    ctx.fillStyle = "rgba(4,4,9,0.72)";
    ctx.fillRect(left, bottom - sh * 0.14, sw, sh * 0.14);
    caption({ ...f, w: sw }, bottom - sh * 0.066, sh * 0.095);
    ctx.restore();

    // Smoke jets as a new line starts, for songs that hit hard.
    if (this.jet && !f.still && energy > 0.45 && f.phraseAge < JET_MS) {
      const a = f.phraseAge / JET_MS;
      const up = 1 - (1 - clamp01(a * 2.6)) ** 3;
      const jw = f.h * 0.22 * (0.7 + 0.6 * a);
      const jh = f.h * 0.62 * up;
      ctx.globalAlpha = 0.85 * (1 - a) ** 1.4;
      for (const s of [-0.54, 0.54]) ctx.drawImage(this.jet, cx + s * sw - jw / 2, f.y + f.h * 0.98 - jh, jw, jh);
      ctx.globalAlpha = 1;
    }

    // The crowd: everyone jumps on the kick, not quite together.
    const calm = clamp01(1.3 - energy * 1.8);
    ROWS.forEach((row, r) => {
      const size = f.h * row.size;
      const gap = f.W / (row.n - 1);
      for (let i = 0; i < row.n; i++) {
        const q = rand(i * 17 + r * 101);
        const late = q * 90;
        const p = clamp01((f.kickAge - late) / JUMP_MS);
        const hop = f.still ? 0 : Math.sin(p * Math.PI) * (0.05 + 0.2 * energy) * (0.55 + 0.6 * rand(i * 5 + r));
        const sway = Math.sin(f.flow * 1.5 + q * 6) * size * 0.03;
        const x = (i + (rand(i * 3 + r * 7) - 0.5) * 0.7) * gap + sway;
        const y = f.y + f.h * (1.03 - row.lift) - size * (1 + hop) + q * size * 0.12;
        const kind = Math.floor(rand(i * 29 + r * 13) * PEOPLE);
        ctx.drawImage(this.people[r][kind], x - size / 2, y, size, size * 1.6);
        // A phone held up in calm songs.
        if (calm > 0.05 && r < 2 && kind % 4 !== 3 && q > 0.45) {
          const px = x + Math.sin(f.flow * 0.9 + 0.5) * size * 0.12;
          const py = y + size * 0.1;
          const rad = size * 0.16;
          const g = ctx.createRadialGradient(px, py, 0, px, py, rad);
          g.addColorStop(0, `rgba(255,250,235,${(0.95 * calm).toFixed(3)})`);
          g.addColorStop(0.2, `rgba(255,240,210,${(0.5 * calm).toFixed(3)})`);
          g.addColorStop(1, "rgba(255,240,210,0)");
          ctx.fillStyle = g;
          ctx.fillRect(px - rad, py - rad, rad * 2, rad * 2);
        }
      }
    });
    // The emoji hangs on the screen's top corner.
    return { x: left, y: top + sh * 0.02, w: sw * 0.98, h: b.px };
  }
}
