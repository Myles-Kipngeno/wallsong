import { css, mix, rand, sprite, BLACK, WHITE, type Rgb } from "../../../lib/lyricCanvas";
import { type Box, type Frame, type Painter } from "../painter";

/**
 * Neon: a hanging night sign. The phrase is bent in glass tubes, dark until each word is sung,
 * when it stutters on and hums. Bulbs chase round the frame, one step a kick, and the light
 * surges with the bass. Between phrases the power cuts and the next sign drops in.
 */
interface Tube {
  id: number;
  x: number;
  y: number;
  w: number;
  off: HTMLCanvasElement;
  on: HTMLCanvasElement;
}
interface Sign {
  px: number;
  w: number;
  h: number;
  board: HTMLCanvasElement;
  tubes: Tube[];
  bulbs: Array<[number, number]>;
}
const ROW_CHARS = 13;

/** How lit a tube is `age` ms after it's switched on: stutter, stutter, on. */
function strike(age: number): number {
  if (age < 40) return 0.9;
  if (age < 80) return 0.1;
  if (age < 130) return 0.75;
  if (age < 170) return 0.25;
  return 1;
}

export class Neon implements Painter {
  maxChars = 30;
  private epoch = -1;
  private phrase = -1;
  private sign: Sign | null = null;
  private litAt = new Map<number, number>();
  private swing = 0;
  private swingV = 0;

  private build(f: Frame, phrase: number): Sign {
    const p = f.phrases[phrase];
    const rows: number[][] = [[]];
    let chars = 0;
    for (let id = p.first; id <= p.last; id++) {
      const n = f.words[id].text.length;
      if (chars && chars + n > ROW_CHARS) {
        rows.push([]);
        chars = 0;
      }
      rows[rows.length - 1].push(id);
      chars += n + 1;
    }
    const { ctx } = f;
    ctx.font = f.font(100);
    const space = ctx.measureText(" ").width * 1.25;
    const width = (id: number) => ctx.measureText(f.words[id].text).width;
    const rowW = rows.map((r) => r.reduce((a, id) => a + width(id) + space, -space));
    const widest = Math.max(...rowW);
    const px = Math.min((f.w * 0.76 * 100) / widest, (f.h * 0.72) / (rows.length * 1.16), f.h * 0.34) * Math.min(1.1, f.size);
    const k = px / 100;
    const w = Math.min(f.w * 0.96, widest * k + px * 1.3);
    const h = rows.length * px * 1.16 + px * 0.75;
    const pad = px * 0.42;
    const line = Math.max(2.5, px * 0.05);

    const tubes: Tube[] = [];
    rows.forEach((row, r) => {
      const tint: Rgb = f.hot[(phrase + r) % f.hot.length];
      let x = (-rowW[r] * k) / 2;
      const y = (r - (rows.length - 1) / 2) * px * 1.16;
      ctx.font = f.font(100);
      const widths = row.map(width);
      row.forEach((id, i) => {
        const tw = widths[i] * k;
        const text = f.words[id].text;
        const draw = (paint: (c: CanvasRenderingContext2D) => void) =>
          sprite(tw + pad * 2, px * 1.3 + pad * 2, f.dpr, (c) => {
            c.font = f.font(px);
            c.textAlign = "center";
            c.textBaseline = "middle";
            c.lineJoin = "round";
            c.lineCap = "round";
            c.translate(tw / 2 + pad, px * 0.67 + pad);
            paint(c);
          });
        const off = draw((c) => {
          c.lineWidth = line * 1.5;
          c.strokeStyle = "rgba(0,0,0,0.6)";
          c.strokeText(text, 2, 4);
          c.lineWidth = line;
          c.strokeStyle = css(mix(tint, [0.42, 0.42, 0.5], 0.72), 0.85);
          c.strokeText(text, 0, 0);
        });
        // The glow is blurred here, once, and only drawn as a picture after that.
        const on = draw((c) => {
          c.fillStyle = css(tint, 0.2);
          c.fillText(text, 0, 0);
          c.strokeStyle = css(tint, 1);
          c.shadowColor = css(tint, 1);
          c.lineWidth = line * 1.5;
          for (const blur of [0.32, 0.14]) {
            c.shadowBlur = px * blur * f.dpr;
            c.strokeText(text, 0, 0);
          }
          c.shadowBlur = 0;
          c.lineWidth = line * 0.62;
          c.strokeStyle = css(mix(tint, WHITE, 0.86), 1);
          c.strokeText(text, 0, 0);
        });
        tubes.push({ id, x: x + tw / 2, y, w: tw, off, on });
        x += tw + space * k;
      });
    });

    const tint = f.hot[phrase % f.hot.length];
    const board = sprite(w + 40, h + 40, f.dpr, (c) => {
      c.translate(20, 20);
      const round = (inset: number) => {
        c.beginPath();
        c.roundRect(inset, inset, w - inset * 2, h - inset * 2, px * 0.3);
      };
      round(0);
      c.fillStyle = f.onVideo ? "rgba(9,8,15,0.8)" : "rgba(11,10,18,0.9)";
      c.fill();
      c.save();
      c.clip();
      // Brick, barely there.
      c.strokeStyle = "rgba(255,255,255,0.035)";
      c.lineWidth = 1.5;
      for (let y = 0, r = 0; y < h; y += 24, r++) {
        c.beginPath();
        c.moveTo(0, y);
        c.lineTo(w, y);
        for (let x = r % 2 ? 30 : 0; x < w; x += 60) {
          c.moveTo(x, y);
          c.lineTo(x, y + 24);
        }
        c.stroke();
      }
      c.restore();
      round(px * 0.13);
      c.strokeStyle = css(mix(tint, BLACK, 0.45), 0.9);
      c.lineWidth = 3;
      c.stroke();
    });
    // Bulbs along the frame.
    const bulbs: Array<[number, number]> = [];
    const m = px * 0.13;
    const iw = w - m * 2;
    const ih = h - m * 2;
    const n = Math.round((iw + ih) / 26);
    for (let i = 0; i < n * 2; i++) {
      let d = (i / (n * 2)) * (iw + ih) * 2;
      if (d < iw) bulbs.push([-iw / 2 + d, -ih / 2]);
      else if ((d -= iw) < ih) bulbs.push([iw / 2, -ih / 2 + d]);
      else if ((d -= ih) < iw) bulbs.push([iw / 2 - d, ih / 2]);
      else bulbs.push([-iw / 2, ih / 2 - (d - iw)]);
    }
    return { px, w, h, board, tubes, bulbs };
  }

  draw(f: Frame): Box | null {
    const { ctx, now, hot, punch } = f;
    const phrase = f.words[f.k].phrase;
    if (this.epoch !== f.epoch || this.phrase !== phrase || !this.sign) {
      this.epoch = f.epoch;
      this.phrase = phrase;
      this.litAt.clear();
      this.sign = this.build(f, phrase);
      if (!f.still) this.swingV += (phrase % 2 ? 1 : -1) * 0.35;
    }
    if (f.change === "step") this.litAt.set(f.k, now);
    const s = this.sign;

    // It hangs from two chains: new signs drop in and swing, kicks nudge them.
    if (f.kick) this.swingV += (f.kicks % 2 ? 1 : -1) * 0.12 * f.energy;
    this.swingV += (-this.swing * 38 - this.swingV * 3.2) * f.dt;
    this.swing += this.swingV * f.dt;
    const fall = f.still ? 0 : -f.h * 0.28 * Math.exp(-f.phraseAge / 75);
    ctx.save();
    ctx.translate(f.cx, f.cy + fall - s.h / 2);
    ctx.rotate(this.swing * 0.22);
    ctx.globalAlpha = Math.min(1, 0.2 + f.phraseAge / 160);

    ctx.strokeStyle = "rgba(170,172,186,0.75)";
    ctx.lineWidth = 3;
    ctx.setLineDash([9, 5]);
    ctx.beginPath();
    for (const side of [-1, 1]) {
      ctx.moveTo(side * s.w * 0.36, 2);
      ctx.lineTo(side * s.w * 0.36, -f.h * 0.09);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.translate(0, s.h / 2);

    // The wash of light on whatever is behind.
    const tint = hot[phrase % hot.length];
    const power = f.open * (0.72 + 0.28 * Math.min(1, f.level + punch));
    const wash = ctx.createRadialGradient(0, 0, s.h * 0.2, 0, 0, s.w * 0.62);
    wash.addColorStop(0, css(tint, 0.34 * power));
    wash.addColorStop(1, css(tint, 0));
    ctx.fillStyle = wash;
    ctx.save();
    ctx.scale(1, 0.72);
    ctx.fillRect(-s.w * 0.65, -s.w * 0.65, s.w * 1.3, s.w * 1.3);
    ctx.restore();
    ctx.drawImage(s.board, -s.w / 2 - 20, -s.h / 2 - 20, s.w + 40, s.h + 40);

    // Bulbs: every third is lit, and the lit ones move on with each kick.
    const r = Math.max(2.4, s.px * 0.028);
    for (let c = 0; c < 2; c++) {
      ctx.beginPath();
      s.bulbs.forEach(([x, y], i) => {
        if (((i + f.kicks) % 3 === 0) !== (c === 1)) return;
        const rr = c ? r * (1.15 + 0.7 * punch) : r * 0.8;
        ctx.moveTo(x + rr, y);
        ctx.arc(x, y, rr, 0, Math.PI * 2);
      });
      ctx.fillStyle = c ? css(mix(hot[(phrase + 1) % hot.length], WHITE, 0.6), 0.4 + 0.6 * f.open) : "rgba(120,110,120,0.5)";
      ctx.fill();
    }

    const pad = s.px * 0.42;
    for (const t of s.tubes) {
      const x = t.x - t.w / 2 - pad;
      const y = t.y - s.px * 0.67 - pad;
      const w = t.w + pad * 2;
      const h = s.px * 1.3 + pad * 2;
      const alpha = ctx.globalAlpha;
      ctx.drawImage(t.off, x, y, w, h);
      if (f.sung && t.id <= f.k) {
        const age = now - (this.litAt.get(t.id) ?? -1e9);
        // Old tubes hum, and now and then one drops out for a moment.
        const fault = !f.still && rand(Math.floor(now / 70) * 3 + t.id) > 0.985 ? 0.35 : 1;
        const hum = t.id === f.k ? 0.86 + 0.14 * punch : 0.72 + 0.28 * Math.min(1, f.level * 0.7 + punch);
        ctx.globalAlpha = alpha * f.open * (f.still ? 1 : strike(age)) * fault * hum;
        ctx.drawImage(t.on, x, y, w, h);
        // The surge: the same light again, added on top.
        if (t.id === f.k || punch > 0.05) {
          ctx.globalCompositeOperation = "lighter";
          ctx.globalAlpha *= t.id === f.k ? 0.35 + 0.5 * punch : 0.5 * punch;
          ctx.drawImage(t.on, x, y, w, h);
          ctx.globalCompositeOperation = "source-over";
        }
        ctx.globalAlpha = alpha;
      }
    }
    ctx.restore();
    // The emoji hangs on the sign's top corner, clear of the letters.
    return { x: f.cx - s.w / 2, y: f.cy - s.h / 2, w: s.w * 0.97, h: s.px };
  }
}
