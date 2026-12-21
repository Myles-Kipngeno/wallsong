import { clamp01, css, measureGlyphs, mix, rand, BLACK, WHITE, type Glyphs } from "../../../lib/lyricCanvas";
import { archivo, block, type Block, type Box, type Frame, type Painter } from "../painter";

/**
 * Woofer: a giant speaker. Kicks throw the cone out at you, the word being sung punches out of
 * its middle, dust jumps off it and pressure rings roll away. The phrase runs round the rim and
 * lights up as it's sung.
 */
const RIBS = 6;
const DUST = 34;

export class Woofer implements Painter {
  maxChars = 30;
  fonts = [archivo(100)];
  private cone = 0;
  private speed = 0;
  private rings: number[] = [];
  private dust: Array<{ a: number; r: number; v: number; at: number; s: number }> = [];
  private glyphs = new Map<string, Glyphs>();
  private epoch = -1;
  private shown = -1;
  private block: Block | null = null;

  draw(f: Frame): Box {
    const { ctx, cx, now, hot, punch } = f;
    if (this.epoch !== f.epoch) {
      this.epoch = f.epoch;
      this.glyphs.clear();
      this.block = null;
    }
    // The cone is a stiff spring: a kick shoves it, the bass level leans on it.
    if (f.kick) {
      this.speed += 9 + 12 * f.energy;
      this.rings.push(now);
      if (this.rings.length > 4) this.rings.shift();
      for (let i = 0; i < DUST * (0.4 + 0.6 * f.energy); i++)
        this.dust.push({ a: rand(f.kicks * 97 + i) * Math.PI * 2, r: 0.2 + 0.65 * rand(f.kicks * 31 + i), v: 0.35 + 0.8 * rand(f.kicks * 53 + i), at: now, s: 1.5 + 3 * rand(f.kicks * 71 + i) });
      if (this.dust.length > 120) this.dust.splice(0, this.dust.length - 120);
    }
    const steps = 3;
    for (let i = 0; i < steps; i++) {
      this.speed += ((f.level * 0.3 - this.cone) * 420 - this.speed * 17) * (f.dt / steps);
      this.cone += this.speed * (f.dt / steps);
    }
    const out = Math.max(-0.3, Math.min(1, this.cone));

    // As big as the space allows; its lower edge may slip behind the player bar.
    const R = Math.min(f.h * (f.onVideo ? 0.78 : 0.6), f.w * 0.36);
    const cy = f.y + (f.onVideo ? f.h * 0.52 : R * 1.02);
    const ground = f.onVideo ? 0.72 : 1;

    // Pressure rings rolling away.
    this.rings = this.rings.filter((at) => now - at < 900);
    for (const at of this.rings) {
      const a = (now - at) / 900;
      ctx.beginPath();
      ctx.arc(cx, cy, R * (1.05 + 1.5 * (1 - (1 - a) ** 2)), 0, Math.PI * 2);
      ctx.lineWidth = 1 + 12 * (1 - a) * (0.4 + f.energy);
      ctx.strokeStyle = css(hot[1 % hot.length], 0.5 * (1 - a) ** 1.6);
      ctx.stroke();
    }

    const disc = (r: number, fill: string | CanvasGradient) => {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
    };
    // Metal frame with bolts.
    const metal = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    metal.addColorStop(0, `rgba(150,150,164,${ground})`);
    metal.addColorStop(0.45, `rgba(48,48,56,${ground})`);
    metal.addColorStop(1, `rgba(108,108,120,${ground})`);
    disc(R, metal);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * R * 0.965, cy + Math.sin(a) * R * 0.965, R * 0.013, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(200,200,212,0.75)";
      ctx.fill();
    }
    // Rubber surround: a soft tube that swells with the cone.
    const tube = ctx.createRadialGradient(cx, cy, R * 0.7, cx, cy, R * 0.78);
    tube.addColorStop(0, `rgba(6,6,9,${ground})`);
    tube.addColorStop(0.5, css(mix([0.13, 0.13, 0.16], hot[0], 0.12 + 0.4 * punch), ground));
    tube.addColorStop(1, `rgba(6,6,9,${ground})`);
    disc(R * 0.78, tube);
    // The cone: lit deeper when it's in, brighter when it's out.
    const coneR = R * (0.69 + 0.035 * out);
    const paper = ctx.createRadialGradient(cx, cy - R * 0.12, R * 0.08, cx, cy, coneR);
    paper.addColorStop(0, css(mix([0.08, 0.08, 0.1], hot[0], 0.34 + 0.35 * clamp01(out)), ground + 0.1));
    paper.addColorStop(0.6, css(mix([0.13, 0.13, 0.16], hot[0], 0.16 + 0.22 * clamp01(out)), ground + 0.05));
    paper.addColorStop(1, css(mix([0.25, 0.25, 0.29], hot[0], 0.08), ground));
    disc(coneR, paper);
    // Ribs pressed into the paper; the kick runs through them from the middle.
    for (let i = 0; i < RIBS; i++) {
      const u = (i + 1) / (RIBS + 0.6);
      const lag = clamp01(1 - Math.abs(f.kickAge / 260 - u) * 3.2);
      ctx.beginPath();
      ctx.arc(cx, cy, coneR * (0.32 + 0.66 * u) * (1 + 0.045 * lag * (0.4 + f.energy)), 0, Math.PI * 2);
      ctx.lineWidth = 1.5 + 3.5 * lag;
      ctx.strokeStyle = css(mix([0.3, 0.3, 0.35], hot[i % hot.length], 0.25 + 0.75 * lag), 0.35 + 0.6 * lag);
      ctx.stroke();
    }
    // Dust cap.
    const capR = R * 0.27 * (1 + 0.28 * out);
    const cap = ctx.createRadialGradient(cx - capR * 0.35, cy - capR * 0.4, capR * 0.05, cx, cy, capR);
    cap.addColorStop(0, css(mix(hot[0], WHITE, 0.25), 1));
    cap.addColorStop(0.55, css(mix(hot[0], BLACK, 0.45), 1));
    cap.addColorStop(1, css(mix(hot[0], BLACK, 0.82), 1));
    disc(capR, cap);

    // Dust thrown off the cone.
    this.dust = this.dust.filter((d) => now - d.at < 700);
    for (const d of this.dust) {
      const a = (now - d.at) / 700;
      const r = R * (d.r + d.v * (1 - (1 - a) ** 2));
      ctx.fillStyle = css(mix(hot[2 % hot.length], WHITE, 0.4), 0.9 * (1 - a));
      ctx.fillRect(cx + Math.cos(d.a) * r, cy + Math.sin(d.a) * r + a * a * 40, d.s * (1 + a), d.s * (1 + a));
    }

    // The phrase, round the top of the rim.
    const p = f.phrases[f.words[f.k].phrase];
    const rr = R * 0.865;
    const parts = f.words.slice(p.first, p.last + 1).map((w) => {
      const text = w.text.toUpperCase();
      let g = this.glyphs.get(text);
      if (!g) this.glyphs.set(text, (g = measureGlyphs(ctx, archivo, text)));
      return g;
    });
    const total = parts.reduce((a, g) => a + g.w * 1.12 + 40, -40);
    const rim = Math.min(R * 0.115, (rr * Math.PI * 1.35 * 100) / total);
    let at = -(total * rim) / 200;
    ctx.font = archivo(rim);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    parts.forEach((g, i) => {
      const id = p.first + i;
      const now_ = id === f.k && f.sung;
      ctx.fillStyle = css(now_ ? hot[0] : WHITE, (f.sung && id <= f.k ? 1 : 0.4) * f.open);
      const mid = at + (g.w * 1.12 * rim) / 200;
      for (const l of g.list) {
        const a = (mid + (l.x * 1.12 * rim) / 100) / rr;
        ctx.save();
        ctx.translate(cx + Math.sin(a) * rr, cy - Math.cos(a) * rr);
        ctx.rotate(a);
        ctx.fillText(l.ch, 0, 0);
        ctx.restore();
      }
      at += ((g.w * 1.12 + 40) * rim) / 100;
    });

    // The word (or a few, sung fast), thrown out of the middle: a hard shadow, then the face.
    if (this.shown !== f.groupId || !this.block) {
      this.shown = f.groupId;
      this.block = block(f, archivo, Math.min(f.w * 0.8, R * 1.66), R * 0.98, R * 0.5 * f.size ** 0.5);
    }
    const b = this.block;
    const shown = f.open * (f.sung ? 1 : 0);
    const px = b.px;
    const deep = (3 + 7 * clamp01(out + punch * 0.5)) * (px / 420);
    ctx.lineJoin = "round";
    if (shown > 0.02) {
      ctx.save();
      ctx.translate(cx, cy + px * 0.03);
      if (!f.still) ctx.rotate((rand(f.groupId) - 0.5) * 0.1 * f.energy);
      const land = f.still ? 1 : 1 + 0.35 * Math.exp(-f.groupAge / 70) + 0.1 * out;
      ctx.scale(land, land);
      ctx.font = archivo(px);
      // The word being sung is drawn last, over its neighbours.
      for (const w of [...b.words.filter((w) => w.id !== f.k), ...b.words.filter((w) => w.id === f.k)]) {
        const cur = w.id === f.k;
        const pop = cur && !f.still ? 1 + (b.words.length > 1 ? 0.2 : 0.3) * Math.exp(-f.wordAge / 80) + 0.07 * punch : 1;
        ctx.save();
        ctx.translate(w.x, w.y);
        ctx.scale(pop, pop);
        ctx.globalAlpha = shown;
        ctx.fillStyle = css(mix(hot[0], BLACK, 0.55), 1);
        for (let i = 5; i > 0; i--) ctx.fillText(w.text, 0, i * deep);
        ctx.lineWidth = px * 0.11;
        ctx.strokeStyle = "rgb(8,8,12)";
        ctx.strokeText(w.text, 0, 0);
        // Not sung yet: there to read, but not lit.
        ctx.fillStyle = w.id > f.k ? "rgb(128,130,144)" : cur || b.words.length === 1 ? "#fff" : css(mix(hot[0], WHITE, 0.45), 1);
        ctx.fillText(w.text, 0, 0);
        ctx.restore();
      }
      ctx.restore();
    }
    // The emoji sits clear of the words, on the speaker's shoulder.
    return { x: cx, y: cy - R * 0.62, w: R * 0.95, h: px };
  }
}
