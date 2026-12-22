import { css, measureGlyphs, mix, sprite, BLACK, WHITE, type Glyphs } from "../../../lib/lyricCanvas";
import { barlow, Letters, type Box, type Frame, type Painter } from "../painter";

/**
 * Vinyl: a record as wide as the stage, half risen from the bottom, with the lyrics pressed into
 * its groove. It turns each word up under the needle; kicks scratch it back and forth, and the
 * bass stands up in bars all round the rim.
 */
const BARS = 96;

export class Vinyl implements Painter {
  maxChars = 40;
  fonts = [barlow(100)];
  private epoch = -1;
  private glyphs = new Map<string, Glyphs>();
  private letters = new Letters();
  /** Middle of each word along the groove, at 100 px. */
  private at: number[] = [];
  private pos = 0;
  private disc: HTMLCanvasElement | null = null;
  private bars = new Float32Array(BARS);
  private scratchDir = 1;

  private word(f: Frame, id: number): Glyphs {
    const text = f.words[id].text.toUpperCase();
    let g = this.glyphs.get(text);
    if (!g) this.glyphs.set(text, (g = measureGlyphs(f.ctx, barlow, text)));
    return g;
  }

  draw(f: Frame): Box {
    const { ctx, cx, hot, punch } = f;
    const R = Math.min(f.h * (f.onVideo ? 1 : 0.93), f.w * 0.47);
    const cy = f.y + f.h * 0.13 + R;
    const groove = R * 0.79;
    const px = R * 0.17 * Math.min(1.15, f.size) * (f.onVideo ? 0.9 : 1);
    if (this.epoch !== f.epoch) {
      this.epoch = f.epoch;
      this.glyphs.clear();
      this.letters.clear();
      let x = 0;
      this.at = f.words.map((w, i) => {
        const g = this.word(f, i);
        // A wider gap between phrases.
        x += g.w / 2 + (i && w.phrase !== f.words[i - 1].phrase ? 75 : 34);
        const mid = x;
        x += g.w / 2;
        return mid;
      });
      this.pos = this.at[f.k];
      this.disc = sprite(R * 2, R * 2, f.dpr, (c) => {
        c.beginPath();
        c.arc(R, R, R - 1, 0, Math.PI * 2);
        c.fillStyle = f.onVideo ? "rgba(10,10,13,0.86)" : "rgb(12,12,15)";
        c.fill();
        c.save();
        c.clip();
        for (let r = R * 0.36; r < R; r += 3.2) {
          c.beginPath();
          c.arc(R, R, r, 0, Math.PI * 2);
          c.lineWidth = 1;
          c.strokeStyle = `rgba(255,255,255,${(0.025 + 0.035 * Math.abs(Math.sin(r * 0.21))).toFixed(3)})`;
          c.stroke();
        }
        // The light on the grooves stays put while the record turns.
        const sheen = c.createConicGradient(-Math.PI / 2, R, R);
        const lamp = (u: number, tint: string) => {
          sheen.addColorStop(Math.max(0, u - 0.07), "rgba(255,255,255,0)");
          sheen.addColorStop(u, tint);
          sheen.addColorStop(Math.min(1, u + 0.07), "rgba(255,255,255,0)");
        };
        lamp(0.13, css(mix(hot[0], WHITE, 0.4), 0.2));
        lamp(0.36, "rgba(255,255,255,0.05)");
        lamp(0.63, "rgba(255,255,255,0.05)");
        lamp(0.86, css(mix(hot[1 % hot.length], WHITE, 0.4), 0.2));
        c.fillStyle = sheen;
        c.fillRect(0, 0, R * 2, R * 2);
        c.restore();
        // A quiet band where the words are pressed.
        c.beginPath();
        c.arc(R, R, groove, 0, Math.PI * 2);
        c.lineWidth = px * 1.25;
        c.strokeStyle = "rgba(0,0,0,0.5)";
        c.stroke();
      });
    }

    const target = this.at[f.k];
    if (f.change === "jump" || Math.abs(target - this.pos) > 3000) this.pos = target;
    this.pos += (target - this.pos) * (1 - Math.exp(-f.dt * 12));
    if (f.kick) this.scratchDir = -this.scratchDir;
    // A DJ's hand: back, forward, and home within about a third of a second.
    const scratch = f.kickAge < 420 ? Math.sin(f.kickAge * 0.026) * Math.exp(-f.kickAge / 130) * 0.085 * f.energy * this.scratchDir : 0;
    const scale = px / 100 / groove;
    const turn = scratch;

    // Bass bars round the rim, passed along as they fade.
    if (!f.still) {
      for (let i = BARS - 1; i > 0; i--) this.bars[i] += (this.bars[i - 1] - this.bars[i]) * Math.min(1, f.dt * 26);
      this.bars[0] = f.level * 0.55 + punch * 0.6;
    }
    ctx.lineCap = "round";
    ctx.lineWidth = Math.max(3, R * 0.012);
    for (let c = 0; c < hot.length; c++) {
      ctx.beginPath();
      for (let i = c; i < BARS; i += hot.length)
        for (const s of i ? [-1, 1] : [1]) {
          const a = s * (i / BARS) * Math.PI * 0.62;
          const len = R * (0.012 + 0.15 * this.bars[i] * (1 - (i / BARS) * 0.5));
          const sx = Math.sin(a);
          const sy = -Math.cos(a);
          ctx.moveTo(cx + sx * R * 1.025, cy + sy * R * 1.025);
          ctx.lineTo(cx + sx * (R * 1.025 + len), cy + sy * (R * 1.025 + len));
        }
      ctx.strokeStyle = css(hot[c], 0.92);
      ctx.stroke();
    }

    if (this.disc) ctx.drawImage(this.disc, cx - R, cy - R, R * 2, R * 2);

    // The label turns with the record.
    const spin = -this.pos * scale + turn - f.flow * 0.25;
    const lr = R * 0.34;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(spin);
    for (let i = 0; i < 6; i++) {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, lr, (i / 6) * Math.PI * 2, ((i + 1) / 6) * Math.PI * 2 + 0.01);
      ctx.fillStyle = css(mix(hot[i % hot.length], BLACK, i % 2 ? 0.35 : 0.12), 1);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(0, 0, lr * (0.62 + 0.05 * punch), 0, Math.PI * 2);
    ctx.fillStyle = "rgba(12,12,15,0.88)";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, lr * 0.07, 0, Math.PI * 2);
    ctx.fillStyle = "#ddd";
    ctx.fill();
    ctx.restore();

    // The words under and either side of the needle.
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const reach = 1.35 / scale;
    const from = this.at.findIndex((x) => x > this.pos - reach);
    let boxW = 0;
    // The word under the needle is bigger; the rest move along to make room.
    const grow = f.sung ? 1.16 + 0.12 * punch + (f.still ? 0 : 0.2 * Math.exp(-f.wordAge / 90)) : 1;
    const room = (this.word(f, f.k).w / 2) * (grow - 1) + (f.sung ? 6 : 0);
    for (let id = Math.max(0, from); id < this.at.length && this.at[id] < this.pos + reach; id++) {
      const g = this.word(f, id);
      const mid = (this.at[id] - this.pos + Math.sign(id - f.k) * room) * scale + turn;
      const cur = id === f.k && f.sung;
      const s = cur ? grow : 1;
      if (cur) boxW = (g.w * px * s) / 100;
      const side = Math.max(0, 1 - (Math.abs(mid) / 1.35) ** 2);
      ctx.globalAlpha = Math.max(0, (cur ? 1 : id < f.k ? 0.42 : 0.68) * side * (0.35 + 0.65 * f.open));
      if (ctx.globalAlpha < 0.02) continue;
      for (const l of g.list) {
        const a = mid + l.x * scale * s;
        ctx.save();
        ctx.translate(cx + Math.sin(a) * groove, cy - Math.cos(a) * groove);
        ctx.rotate(a);
        const pic = this.letters.get(f, barlow, px * 1.2, l.ch, cur ? "now" : "rest", (c) => {
          c.fillStyle = cur ? css(mix(hot[0], WHITE, 0.3), 1) : "#fff";
          c.fillText(l.ch, 0, 0);
        });
        const z = s / 1.2;
        ctx.drawImage(pic.pic, (-pic.w / 2) * z, (-pic.h / 2) * z, pic.w * z, pic.h * z);
        ctx.restore();
      }
    }

    ctx.globalAlpha = 1;

    // The arm comes in from the right; its needle rides just outside the words and jumps on kicks.
    const tipY = cy - R * 0.915 - R * 0.014 * punch;
    const baseX = cx + R * 0.98;
    const baseY = cy - R * 1.02;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const [w, c] of [[R * 0.026, "rgba(0,0,0,0.5)"], [R * 0.017, "rgb(196,198,208)"], [R * 0.005, "rgb(250,250,255)"]] as Array<[number, string]>) {
      ctx.beginPath();
      ctx.moveTo(baseX, baseY);
      ctx.quadraticCurveTo(cx + R * 0.5, cy - R * 1.1, cx + R * 0.055, tipY - R * 0.035);
      ctx.lineWidth = w;
      ctx.strokeStyle = c;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(baseX, baseY, R * 0.055, 0, Math.PI * 2);
    ctx.fillStyle = "rgb(58,59,68)";
    ctx.fill();
    ctx.lineWidth = R * 0.01;
    ctx.strokeStyle = "rgb(196,198,208)";
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx + R * 0.075, tipY - R * 0.062);
    ctx.lineTo(cx + R * 0.085, tipY - R * 0.018);
    ctx.lineTo(cx, tipY + R * 0.012);
    ctx.lineTo(cx - R * 0.012, tipY - R * 0.034);
    ctx.closePath();
    ctx.fillStyle = css(mix(hot[0], WHITE, 0.4 * punch), 1);
    ctx.fill();
    return { x: cx - boxW / 2, y: cy - groove - px / 2, w: boxW, h: px };
  }
}
