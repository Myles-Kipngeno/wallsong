/* Depth: the fly-through lyric look from the reference videos (needlemacb clips 3 and 4).
   - Every word sits at its own depth in 3D space, one step behind the previous word,
     with a small random left/right offset and a slight tilt.
   - The camera flies forward one step per word. The word being sung is big and white
     (about 17.5% of the screen height), centred a little below the middle.
   - The next two words wait further away: smaller, dimmer, slightly soft, higher up the
     screen, near the vanishing point (about 25% from the top).
   - The word you just passed flies past the camera and off the screen edge with motion blur.
   - Some words get a small icon after them ("pay ●", "up ↑"), as in the video.

   Measured from the videos (30 fps): main word font 0.175 H; next word 0.40x, 78% opacity;
   the word after 0.25x, 55% opacity; camera move 260 ms, ease-in-out. */

import { useEffect, useMemo, useRef } from "react";
import { currentWord, flattenWords, hash01, type LineLike } from "./words";

type Props = { lines: LineLike[]; index: number; sung: number };

const VP_X = 0.47; // vanishing point, fraction of width
const VP_Y = 0.25; // vanishing point, fraction of height
const DROP = 0.31; // how far below the vanishing point words sit, in H at the main depth
const SPREAD = 0.3; // max left/right offset in H at the main depth
const STEP = 1.5; // depth between words, in units of the main depth
const LINE_GAP = 0.5; // extra depth before a new line, in units of the main depth
const MOVE_MS = 260;
const AHEAD = 3; // words drawn ahead of the current one
const BEHIND = 2; // words kept while they fly past

const ICONS: [RegExp, string][] = [
  [/^(pay|paid|money|cash|coins?|bands|racks)\W*$/i, "●"],
  [/^up\W*$/i, "↑"],
  [/^down\W*$/i, "↓"],
  [/^(love|heart)\W*$/i, "♥"],
  [/^(star|stars)\W*$/i, "★"],
];
const iconFor = (w: string) => ICONS.find(([re]) => re.test(w))?.[1];

// Slow start, as in the video: the passed word lingers ~6 frames, the next word starts growing ~2 frames in.
const ease = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidthEm(text: string): number {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx) return text.length * 0.55;
  measureCtx.font = '800 100px Inter, "SF Pro Display", "Segoe UI", sans-serif';
  return measureCtx.measureText(text).width / 100;
}

export function Depth({ lines, index, sung }: Props) {
  const flat = useMemo(() => flattenWords(lines), [lines]);
  const cur = currentWord(flat, index, sung);
  const words = flat.words;

  // Depth of every word (units of the main depth), with an extra gap at line breaks.
  const depth = useMemo(() => {
    const z: number[] = [];
    let acc = 0;
    words.forEach((w, i) => {
      if (i > 0) acc += STEP + (w.line !== words[i - 1].line ? LINE_GAP : 0);
      z.push(acc);
    });
    return z;
  }, [words]);

  const nodes = useRef(new Map<number, HTMLSpanElement>());
  const blurs = useRef(new Map<number, SVGFEGaussianBlurElement>());
  const last = useRef(new Map<number, { x: number; y: number; t: number }>());
  const cam = useRef({ from: 0, to: 0, t0: 0, ready: false });
  const frame = useRef(0);

  // Start a camera move whenever the current word changes.
  useEffect(() => {
    if (cur < 0) return;
    const target = depth[cur] - 1; // camera sits one main-depth in front of the current word
    const c = cam.current;
    const now = performance.now();
    const p = clamp((now - c.t0) / MOVE_MS);
    const at = c.ready ? c.from + (c.to - c.from) * ease(p) : target;
    const jump = Math.abs(target - at) > STEP * 3.5; // seeking: no fly-through
    cam.current = { from: jump ? target : at, to: target, t0: now, ready: true };

    const tick = () => {
      const W = window.innerWidth;
      const H = window.innerHeight;
      const k = cam.current;
      const t = clamp((performance.now() - k.t0) / MOVE_MS);
      const z = k.from + (k.to - k.from) * ease(t);
      let moving = t < 1;

      nodes.current.forEach((el, i) => {
        const d = depth[i] - z; // distance from the camera, in main depths
        const blurEl = blurs.current.get(i);
        if (d <= 0.12 || d > 6) {
          el.style.opacity = "0";
          last.current.delete(i);
          return;
        }
        const s = 1 / d;
        // Keep the main-depth position on screen for wide words.
        const wEm = textWidthEm(words[i].text) * 0.175 * H;
        const maxX = Math.max(0, (0.5 * W - 0.04 * W - wEm / 2) / H);
        const xOff = clamp((hash01(i, 21) - 0.5) * 2 * SPREAD, -maxX, maxX);
        const x = VP_X * W + xOff * H * s;
        const y = VP_Y * H + DROP * H * s;
        const roll = (hash01(i, 22) - 0.5) * 10;

        // Opacity: fades in far away, dims with distance, fades out as it passes the camera.
        let o = d >= 1 ? 1 - 0.15 * (d - 1) : clamp((d - 0.1) / 0.45);
        o *= clamp((5.5 - d) / 1);
        // Depth of field for far words + motion blur from on-screen speed.
        // Speed in px per 60 Hz frame, from real elapsed time (same blur on any refresh rate).
        const now = performance.now();
        const prev = last.current.get(i);
        const dt = prev ? Math.max(1, now - prev.t) : 16.7;
        const vx = prev ? (Math.abs(x - prev.x) / dt) * 16.7 : 0;
        const vy = prev ? (Math.abs(y - prev.y) / dt) * 16.7 : 0;
        last.current.set(i, { x, y, t: now });
        const dof = d > 1 ? Math.min(2, 0.5 * (d - 1)) : 0;
        const bx = Math.min(26, dof + vx * 0.3);
        const by = Math.min(26, dof + vy * 0.3);
        if (vx + vy > 0.5) moving = true;

        el.style.opacity = String(clamp(o));
        el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${roll}deg) scale(${s})`;
        blurEl?.setAttribute("stdDeviation", `${(bx / s).toFixed(2)} ${(by / s).toFixed(2)}`);
      });

      if (moving) frame.current = requestAnimationFrame(tick);
    };
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame.current);
  }, [cur, depth, words]);

  if (cur < 0) return null;
  const from = Math.max(0, cur - BEHIND);
  const to = Math.min(words.length - 1, cur + AHEAD);
  const items = [];
  for (let i = from; i <= to; i++) {
    const icon = iconFor(words[i].text);
    items.push(
      <span
        key={i}
        className="lt-dp-word"
        style={{ filter: `url(#lt-dp-blur-${i})`, opacity: 0 }}
        ref={(el) => {
          if (el) nodes.current.set(i, el);
          else nodes.current.delete(i);
        }}
      >
        {words[i].text}
        {icon && <span className="lt-dp-icon">{icon}</span>}
      </span>,
    );
  }

  return (
    <div className="lt-depth">
      <svg className="lt-dp-defs" aria-hidden="true">
        {Array.from({ length: to - from + 1 }, (_, n) => from + n).map((i) => (
          <filter key={i} id={`lt-dp-blur-${i}`} x="-50%" y="-100%" width="200%" height="300%">
            <feGaussianBlur
              stdDeviation="0 0"
              ref={(el) => {
                if (el) blurs.current.set(i, el);
                else blurs.current.delete(i);
              }}
            />
          </filter>
        ))}
      </svg>
      {items}
    </div>
  );
}
