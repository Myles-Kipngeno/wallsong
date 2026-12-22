import { clamp01, css, mix, rand, sprite, BLACK, WHITE } from "../../../lib/lyricCanvas";
import { anton, block, caption, type Box, type Frame, type Painter } from "../painter";

/**
 * Shatter: one huge word at a time (a few together when they're sung fast). It slams in, every
 * kick cracks it a little further apart, and when the next one lands it bursts into pieces that fly past you.
 */
interface Piece {
  /** Corners, and the middle, in the word's own px (0,0 is the word's centre). */
  pts: Array<[number, number]>;
  cx: number;
  cy: number;
  /** Which way it goes, how it spins, how much it comes at the camera. */
  dx: number;
  dy: number;
  spin: number;
  z: number;
}
interface Slab {
  pic: HTMLCanvasElement;
  print: (k: number) => void;
  w: number;
  h: number;
  pieces: Piece[];
  /** Where the first kick struck; cracks run from there. */
  hitX: number;
  hitY: number;
}
interface Burst {
  slab: Slab;
  at: number;
}
const BURST_MS = 650;
const MAX_CRACKS = 4;

export class Shatter implements Painter {
  maxChars = 34;
  fonts = [anton(100)];
  private slab: Slab | null = null;
  private id = -1;
  private epoch = -1;
  private cracks = 0;
  private bursts: Burst[] = [];

  private make(f: Frame): Slab {
    const k = f.groupId;
    const b = block(f, anton, f.w * 0.86, f.h * 0.68, f.h * 0.64 * Math.min(1.1, f.size));
    const { px } = b;
    const pad = px * 0.12;
    const w = b.w + pad * 2;
    const h = b.h + px * 0.14;
    const tint = f.hot[f.words[f.k].phrase % f.hot.length];
    const pic = sprite(w, h, f.dpr, () => {});
    /** Prints the words sung up to `k` as lit glass; the ones to come are smoked, but readable. */
    const print = (k: number) => {
      const c = pic.getContext("2d");
      if (!c) return;
      c.clearRect(0, 0, w, h);
      c.font = anton(px);
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.lineJoin = "round";
      for (const t of b.words) {
        const x = w / 2 + t.x;
        const y = h / 2 + t.y + px * 0.035;
        const lit = t.id <= k;
        c.strokeStyle = css(mix(tint, BLACK, 0.8), 0.95);
        c.lineWidth = px * 0.075;
        c.strokeText(t.text, x, y);
        if (lit) {
          // Cut glass: bands of light at an angle.
          const g = c.createLinearGradient(x - t.w / 2, y - px / 2, x - t.w / 2 + t.w * 0.35 + px * 0.58, y + px / 2);
          g.addColorStop(0, "#fff");
          g.addColorStop(0.42, css(mix(tint, WHITE, 0.55), 1));
          g.addColorStop(0.43, css(tint, 1));
          g.addColorStop(0.7, css(mix(tint, WHITE, 0.3), 1));
          g.addColorStop(0.71, css(mix(tint, BLACK, 0.18), 1));
          g.addColorStop(1, css(mix(tint, WHITE, 0.15), 1));
          c.fillStyle = g;
        } else c.fillStyle = css(mix(tint, [0.3, 0.3, 0.36], 0.72), 1);
        c.fillText(t.text, x, y);
      }
    };
    print(f.sung ? f.k : -1);
    // A grid with its inner corners pushed about: pieces that fit together exactly.
    const nx = Math.max(3, Math.min(10, Math.round((w / h) * 3.4)));
    const ny = 3;
    const at = (i: number, j: number): [number, number] => [
      ((i + (i > 0 && i < nx ? (rand(k * 37 + i * 7 + j * 13) - 0.5) * 0.85 : 0)) / nx - 0.5) * w,
      ((j + (j > 0 && j < ny ? (rand(k * 41 + i * 11 + j * 5) - 0.5) * 0.85 : 0)) / ny - 0.5) * h,
    ];
    const hitX = (rand(k * 3) - 0.5) * w * 0.5;
    const hitY = (rand(k * 5) - 0.5) * h * 0.3;
    const pieces: Piece[] = [];
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < ny; j++) {
        const q = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        const tris = rand(k + i * 17 + j) < 0.5 ? [[q[0], q[1], q[2]], [q[0], q[2], q[3]]] : [[q[0], q[1], q[3]], [q[1], q[2], q[3]]];
        tris.forEach((pts, n) => {
          const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
          const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
          const r = rand(k * 19 + i * 23 + j * 29 + n);
          const len = Math.hypot(cx - hitX, cy - hitY) || 1;
          pieces.push({ pts, cx, cy, dx: (cx - hitX) / len + (r - 0.5) * 0.7, dy: (cy - hitY) / len + (r - 0.7) * 0.6, spin: (r - 0.5) * 7, z: r > 0.75 ? 2.2 : r * 0.7 });
        });
      }
    return { pic, print, w, h, pieces, hitX, hitY };
  }

  /** The word in pieces: `gap` px apart, or (burst) flown for `a` 0..1. */
  private shards(f: Frame, s: Slab, gap: number, a: number) {
    const { ctx } = f;
    const go = f.h * (0.7 + 0.7 * f.energy) * (1 - (1 - a) ** 2.2);
    for (const p of s.pieces) {
      ctx.save();
      ctx.translate(p.cx + p.dx * (gap + go), p.cy + p.dy * (gap + go * 0.8) + a * a * f.h * 0.7);
      if (a || gap > 1) ctx.rotate(p.spin * (a + gap * 0.002));
      if (a) ctx.scale(1 + p.z * a, 1 + p.z * a);
      ctx.beginPath();
      ctx.moveTo(p.pts[0][0] - p.cx, p.pts[0][1] - p.cy);
      ctx.lineTo(p.pts[1][0] - p.cx, p.pts[1][1] - p.cy);
      ctx.lineTo(p.pts[2][0] - p.cx, p.pts[2][1] - p.cy);
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(s.pic, -s.w / 2 - p.cx, -s.h / 2 - p.cy, s.w, s.h);
      ctx.restore();
    }
  }

  draw(f: Frame): Box {
    const { ctx, cx, now } = f;
    if (this.epoch !== f.epoch) {
      this.epoch = f.epoch;
      this.slab = null;
      this.bursts = [];
    }
    if (!this.slab || this.id !== f.groupId) {
      if (this.slab && f.change === "step" && !f.still) this.bursts = [...this.bursts.slice(-1), { slab: this.slab, at: now }];
      this.slab = this.make(f);
      this.id = f.groupId;
      this.cracks = 0;
    } else if (f.change) this.slab.print(f.k);
    if (f.kick && f.groupAge > 90) this.cracks = Math.min(MAX_CRACKS, this.cracks + 1);
    const s = this.slab;
    const y = f.y + f.h * 0.42;

    // Heavy songs shake the whole frame.
    const shake = 13 * f.punch * f.energy * f.energy;
    ctx.save();
    ctx.translate(cx + Math.sin(now * 0.09) * shake, y + Math.cos(now * 0.11) * shake);

    // The last word, bursting, behind the new one.
    this.bursts = this.bursts.filter((b) => now - b.at < BURST_MS);
    for (const b of this.bursts) {
      const a = (now - b.at) / BURST_MS;
      ctx.globalAlpha = (1 - a) ** 1.3 * f.open;
      this.shards(f, b.slab, 6, a);
    }
    ctx.globalAlpha = 1;

    // Nobody singing: the pieces hang apart in the air, stirred by the kicks, and close up again.
    const apart = 1 - (f.sung ? f.open : 0);
    if (apart > 0.03) {
      ctx.globalAlpha = 0.75 - 0.35 * apart;
      ctx.rotate(Math.sin(f.flow * 0.4) * 0.05 * apart);
      this.shards(f, s, apart * f.h * (0.3 + 0.03 * Math.sin(f.flow * 0.9) + 0.05 * f.punch), 0);
      ctx.globalAlpha = 1;
    } else {
      const land = f.still ? 1 : clamp01(f.groupAge / 130);
      const zoom = 1 + 0.75 * (1 - land) ** 2 + 0.05 * f.punch;
      ctx.save();
      ctx.globalAlpha = Math.min(1, 0.25 + land);
      ctx.scale(zoom, zoom);
      const gap = this.cracks * (1.5 + 2.2 * f.energy) + (this.cracks ? 12 * f.punch * f.energy : 0);
      if (this.cracks) this.shards(f, s, gap, 0);
      else ctx.drawImage(s.pic, -s.w / 2, -s.h / 2, s.w, s.h);
      // A dust line as it lands.
      if (land >= 1 && f.groupAge < 420 && !f.still) {
        const a = (f.groupAge - 130) / 290;
        ctx.strokeStyle = css(WHITE, 0.6 * (1 - a));
        ctx.lineWidth = 3 * (1 - a);
        ctx.beginPath();
        ctx.ellipse(0, s.h * 0.46, (s.w / 2) * (1 + 0.35 * a), s.h * 0.07 * (1 + a), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
    ctx.globalAlpha = 1;
    caption(f, f.y + f.h * 0.92, f.h * 0.085);
    // The emoji sits clear of the whole group, above its corner.
    return { x: cx - s.w / 2, y: y - f.h * 0.36, w: s.w, h: s.h };
  }
}
