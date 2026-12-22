import { useEffect, useMemo, useRef } from "react";
import { BeatTracker, WordStepper } from "../../lib/beat";
import { subscribeFrame } from "../../lib/frame";
import { emitLyricWord } from "../../lib/lyricEvents";
import type { TimedLine } from "../../lib/syllableTiming";
import { FRAME, rotate, type Camera, type DrawItem, type MotionOptions, type Scene, type Stage } from "./engine";
import { ensureFonts, fontsVersion, onFontsChange } from "./fonts";
import { baselineBelowCentre, metrics } from "./measure";
import { makePlan, sceneAt, type MotionMode } from "./scene";
import { buildTimeline } from "./words";
import "./transitions.css";

const SVGNS = "http://www.w3.org/2000/svg";
/** Speed blur: 0.35 × pixels moved in the last 1/30 s, along the movement (capped per item). */
const BLUR_PER_PX = 0.35;
/** The whole stage grows this much on a kick (shared beat engine's punch), settling back. */
const KICK_SCALE = 0.02;
/** Reduced motion: each word is shown this far (s) into its own animation, already settled. */
const STILL_SETTLE = 0.45;

/** A word as compared on screen: lowercase letters and digits only. */
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
let uid = 0;

interface Node {
  el: HTMLDivElement;
  filter: SVGFilterElement;
  blur: SVGFEGaussianBlurElement;
  fid: string;
  css: Record<string, string>;
  text: string;
  inCam: boolean;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

function toScreen(cam: Camera | undefined, x: number, y: number, W: number, H: number): [number, number] {
  if (!cam) return [x, y];
  const [dx, dy] = rotate(x - cam.x, y - cam.y, cam.rot);
  return [W / 2 + dx * cam.zoom, H / 2 + dy * cam.zoom];
}

/** Writes draw items onto a pool of absolutely positioned nodes; only changed styles are touched. */
class Renderer {
  private cam: HTMLDivElement;
  private defs: SVGDefsElement;
  private nodes = new Map<string, Node>();
  private free: Node[] = [];
  private camCss = "";

  constructor(private root: HTMLDivElement) {
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("class", "lt-defs");
    svg.setAttribute("aria-hidden", "true");
    this.defs = document.createElementNS(SVGNS, "defs");
    svg.appendChild(this.defs);
    root.appendChild(svg);
    this.cam = document.createElement("div");
    this.cam.className = "lt-cam";
    root.appendChild(this.cam);
  }

  private alloc(): Node {
    const reused = this.free.pop();
    if (reused) return reused;
    const fid = `lt-blur-${++uid}`;
    const filter = document.createElementNS(SVGNS, "filter");
    filter.setAttribute("id", fid);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const blur = document.createElementNS(SVGNS, "feGaussianBlur");
    blur.setAttribute("stdDeviation", "0 0");
    filter.appendChild(blur);
    this.defs.appendChild(filter);
    const el = document.createElement("div");
    el.className = "lt-n";
    return { el, filter, blur, fid, css: {}, text: "", inCam: false };
  }

  private put(n: Node, prop: string, v: string) {
    if (n.css[prop] === v) return;
    n.css[prop] = v;
    n.el.style.setProperty(prop, v);
  }

  draw(scene: Scene, prev: Scene, W: number, H: number) {
    const before = new Map<string, DrawItem>();
    for (const it of prev.items) if (it.autoBlur) before.set(it.key, it);
    const seen = new Set<string>();

    for (const it of scene.items) {
      seen.add(it.key);
      let n = this.nodes.get(it.key);
      if (!n) {
        n = this.alloc();
        this.nodes.set(it.key, n);
      }
      const parent = it.cam ? this.cam : this.root;
      if (n.el.parentNode !== parent || n.inCam !== !!it.cam) {
        parent.appendChild(n.el);
        n.inCam = !!it.cam;
      }
      this.apply(n, it, before.get(it.key), scene.camera, prev.camera, W, H);
    }

    for (const [key, n] of this.nodes) {
      if (seen.has(key)) continue;
      this.nodes.delete(key);
      this.put(n, "display", "none");
      this.free.push(n);
    }

    const cam = scene.camera;
    const camCss = cam ? `translate(${r2(W / 2)}px, ${r2(H / 2)}px) rotate(${r2(cam.rot)}deg) scale(${cam.zoom.toFixed(5)}) translate(${r2(-cam.x)}px, ${r2(-cam.y)}px)` : "none";
    if (camCss !== this.camCss) {
      this.camCss = camCss;
      this.cam.style.transform = camCss;
    }
    if (this.root.dataset.stage !== `${W}x${H}`) this.root.dataset.stage = `${W}x${H}`;
  }

  private apply(n: Node, it: DrawItem, was: DrawItem | undefined, cam: Camera | undefined, prevCam: Camera | undefined, W: number, H: number) {
    const text = it.kind === "text";
    this.put(n, "display", "block");
    if (text && n.text !== it.text) {
      n.el.textContent = it.text ?? "";
      n.text = it.text ?? "";
    } else if (!text && n.text) {
      n.el.textContent = "";
      n.text = "";
    }

    let ew: number;
    let eh: number;
    if (text) {
      const f = it.font!;
      const m = metrics(it.text ?? "", f);
      const pad = it.label?.pad ?? [0, 0, 0, 0];
      ew = (m.w + pad[1] + pad[3]) * it.size;
      eh = (f.lh + pad[0] + pad[2]) * it.size;
      this.put(n, "font", `${f.italic ? "italic " : ""}${f.weight} ${r2(it.size)}px/${f.lh} "${f.family}", sans-serif`);
      this.put(n, "letter-spacing", `${f.ls}em`);
      this.put(n, "width", "auto");
      this.put(n, "height", "auto");
      this.put(n, "padding", it.label ? pad.map((p) => `${p}em`).join(" ") : "0");
      this.put(n, "background-color", it.label?.bg ?? "transparent");
      if (it.gradient) {
        // Gradient from the top of the glyphs to their bottom (not the line box).
        const baseline = pad[0] * it.size + (f.lh * it.size) / 2 + baselineBelowCentre(it.text ?? "", f, it.size);
        const top = baseline - m.asc * it.size;
        const bottom = baseline + m.desc * it.size;
        this.put(n, "background-image", `linear-gradient(180deg, ${it.gradient[0]} ${r2(top)}px, ${it.gradient[1]} ${r2(bottom)}px)`);
        this.put(n, "-webkit-background-clip", "text");
        this.put(n, "background-clip", "text");
        this.put(n, "color", "transparent");
      } else {
        this.put(n, "background-image", "none");
        this.put(n, "-webkit-background-clip", "border-box");
        this.put(n, "background-clip", "border-box");
        this.put(n, "color", it.color ?? "#fff");
      }
      this.put(n, "text-shadow", it.shadow ?? "none");
    } else {
      ew = it.w ?? 0;
      eh = it.h ?? 0;
      this.put(n, "font", "0px/1 sans-serif");
      this.put(n, "letter-spacing", "0");
      this.put(n, "width", `${r2(ew)}px`);
      this.put(n, "height", `${r2(eh)}px`);
      this.put(n, "padding", "0");
      this.put(n, "background-image", "none");
      this.put(n, "-webkit-background-clip", "border-box");
      this.put(n, "background-clip", "border-box");
      this.put(n, "background-color", it.color ?? "transparent");
      this.put(n, "color", "transparent");
      this.put(n, "text-shadow", "none");
    }
    this.put(n, "clip-path", it.clip ?? "none");
    this.put(n, "border-radius", it.radius ? `${r2(it.radius)}px` : "0");

    let tf = `translate(${r2(it.x)}px, ${r2(it.y)}px) translate(-50%, -50%)`;
    if (it.rotX) tf += `${it.persp ? ` perspective(${r2(it.persp)}px)` : ""} rotateX(${r2(it.rotX)}deg)`;
    if (it.rot) tf += ` rotate(${r2(it.rot)}deg)`;
    if (it.skewX) tf += ` skewX(${r2(it.skewX)}deg)`;
    this.put(n, "transform", tf);
    this.put(n, "opacity", it.opacity >= 0.999 ? "1" : it.opacity.toFixed(3));
    this.put(n, "z-index", String(it.z ?? 1));

    // Blur: explicit (element axes) and from on-screen speed, along the movement.
    let bx = it.blurX ?? 0;
    let by = it.blurY ?? 0;
    if (it.autoBlur && was) {
      const [x1, y1] = toScreen(cam, it.x, it.y, W, H);
      const [x0, y0] = toScreen(prevCam, was.x, was.y, W, H);
      const angle = (it.rot ?? 0) + (it.cam && cam ? cam.rot : 0);
      const [lx, ly] = rotate(x1 - x0, y1 - y0, -angle);
      const scale = it.cam && cam ? cam.zoom : 1;
      bx = Math.max(bx, Math.min(it.autoBlur, BLUR_PER_PX * Math.abs(lx)) / scale);
      by = Math.max(by, Math.min(it.autoBlur, BLUR_PER_PX * Math.abs(ly)) / scale);
    }
    if (bx < 0.05 && by < 0.05) {
      this.put(n, "filter", "none");
    } else {
      const fx = Math.min(4, (3 * bx + 2) / Math.max(ew, 1));
      const fy = Math.min(4, (3 * by + 2) / Math.max(eh, 1));
      n.blur.setAttribute("stdDeviation", `${bx.toFixed(2)} ${by.toFixed(2)}`);
      n.filter.setAttribute("x", (-fx).toFixed(3));
      n.filter.setAttribute("width", (1 + 2 * fx).toFixed(3));
      n.filter.setAttribute("y", (-fy).toFixed(3));
      n.filter.setAttribute("height", (1 + 2 * fy).toFixed(3));
      this.put(n, "filter", `url(#${n.fid})`);
    }
  }

  /** The element drawing `text` (the biggest, clearest copy), for the emoji layer. */
  elementFor(scene: Scene, text: string): HTMLElement | null {
    const want = plain(text);
    if (!want) return null;
    let best: DrawItem | null = null;
    for (const it of scene.items) {
      if (it.kind !== "text" || it.opacity < 0.3 || plain(it.text ?? "") !== want) continue;
      if (!best || it.size * it.opacity > best.size * best.opacity) best = it;
    }
    return best ? (this.nodes.get(best.key)?.el ?? null) : null;
  }

  destroy() {
    this.root.replaceChildren();
    this.nodes.clear();
    this.free = [];
  }
}

export interface MotionStageProps {
  lines: TimedLine[];
  mode: MotionMode;
  /** Song time in ms (lyric offset applied). */
  timeMs: () => number;
  options: MotionOptions;
  /** Draw once (gallery tiles) instead of every frame. */
  still?: boolean;
  className?: string;
  /**
   * Bass level 0..1 and the native kick counter (either is enough). With them (the wallpaper,
   * not the gallery tiles or the debug view) word changes land on the beat, each kick gives the
   * words a small push, and each new word is announced for the emoji layer.
   */
  getPulse?: () => number;
  getBeatCount?: () => number;
}

/** Draws a motion lyric style: every frame, the scene for the current song time. */
export function MotionStage({ lines, mode, timeMs, options, still = false, className = "", getPulse, getBeatCount }: MotionStageProps) {
  const ref = useRef<HTMLDivElement>(null);
  const tl = useMemo(() => buildTimeline(lines), [lines]);
  const plan = useMemo(() => makePlan(tl, mode), [tl, mode]);
  const opts = useRef(options);
  const redraw = useRef<() => void>(() => {});
  const live = useRef({ getPulse, getBeatCount });
  live.current = { getPulse, getBeatCount };
  const onBeat = !still && !!(getPulse || getBeatCount);

  useEffect(() => {
    opts.current = options;
    redraw.current();
  }, [options]);

  useEffect(() => {
    const host = ref.current!;
    const renderer = new Renderer(host);
    let W = host.clientWidth;
    let H = host.clientHeight;
    let last = "";
    // The beat engine (onBeat only): which word is shown, and since when.
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const beats = new BeatTracker();
    const stepper = new WordStepper();
    let beatAt = performance.now();
    let kickCss = "";
    let announce = false;
    /** Song time as the styles see it: the word being shown starts when the beat engine moved on to it. */
    const shownTime = (t: number): number => {
      if (!onBeat || !tl.words.length) return t;
      const w = tl.words[stepper.k];
      const next = tl.words[stepper.k + 1];
      let tv = stepper.stepAt < 0 ? t : w.start + (t - stepper.shownAt);
      // Reduced motion: no flying in, the word just shows up where it lands.
      if (reduce.matches && tv >= w.start) tv = Math.max(tv, w.start + STILL_SETTLE);
      return next ? Math.min(tv, next.start - 0.001) : tv;
    };
    const draw = (force: boolean) => {
      const o = opts.current;
      const t = shownTime(timeMs() / 1000);
      const key = `${t}|${W}|${H}|${o.size}|${o.orbitLook}|${o.albumColours}|${o.accent}|${o.secondary}|${fontsVersion()}`;
      if ((!force && key === last) || W === 0 || H === 0) return;
      last = key;
      const stage: Stage = { W, H, size: o.size, orbitLook: o.orbitLook, album: o.albumColours ? { accent: o.accent, secondary: o.secondary } : null };
      const scene = sceneAt(t, tl, plan, stage);
      renderer.draw(scene, sceneAt(t - FRAME, tl, plan, stage), W, H);
      if (announce) {
        announce = false;
        const word = tl.words[stepper.k];
        if (word) emitLyricWord(word.text, renderer.elementFor(scene, word.text), { settleMs: 120, follow: true });
      }
    };
    /** Every frame: the beat engine moves on to the next word on a beat, and the kick push. */
    const frame = (now: number) => {
      if (onBeat && tl.words.length) {
        const dt = Math.min(0.1, Math.max(0, (now - beatAt) / 1000));
        beatAt = now;
        const { getPulse, getBeatCount } = live.current;
        const kick = beats.update(now, dt, getPulse, getBeatCount);
        if (stepper.update(now, timeMs() / 1000, tl.words, beats, kick) === "step") announce = true;
        const k = beats.punch > 0 && !reduce.matches ? (1 + KICK_SCALE * beats.punch).toFixed(4) : "";
        if (k !== kickCss) {
          kickCss = k;
          host.style.scale = k;
        }
      }
      draw(false);
    };
    redraw.current = () => draw(true);
    const ro = new ResizeObserver(() => {
      W = host.clientWidth;
      H = host.clientHeight;
      draw(true);
    });
    ro.observe(host);
    const offFonts = onFontsChange(() => draw(true));
    void ensureFonts();
    draw(true);
    const offFrame = still ? () => {} : subscribeFrame(frame);
    return () => {
      redraw.current = () => {};
      ro.disconnect();
      offFonts();
      offFrame();
      renderer.destroy();
    };
  }, [tl, plan, timeMs, still, onBeat]);

  return <div ref={ref} className={`lt-stage ${className}`} aria-hidden="true" />;
}
