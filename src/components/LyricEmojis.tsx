import { useEffect, useRef } from "react";
import "./LyricEmojis.css";
import { onLyricWord } from "../lib/lyricEvents";
import { emojiFor } from "../lib/emojiWords";
import { BeatTracker } from "../lib/beat";

// Emojis that pop up next to the word being sung when it has one (love, hug,
// home, gun, money...). Works with every lyric style: each style announces its
// current word through lyricEvents, and this layer places the emoji just above
// and to the right of that word. The pop lands with the word change (which the
// styles already put on the beat), and every kick gives live emojis a bounce.
//
// Cost: nothing per frame except reading the beat; each emoji is one small
// element animated by the compositor.

export interface LyricEmojisProps {
  enabled?: boolean;
  /** Bass level 0..1, for the bounce on kicks. */
  getPulse?: () => number;
  /** Optional native beat counter, preferred over getPulse. */
  getBeatCount?: () => number;
}

/** At most this many on screen, and at least this long between two (ms); beside one big word they can come faster. */
const MAX_LIVE = 3;
const MIN_GAP_MS = 900;
const MIN_GAP_SIDE_MS = 350;
/** The same emoji doesn't come back within this long (ms). */
const REPEAT_MS = 5000;
/** How long one stays up (ms): next to a line of text, and beside one big word (those change fast). */
const LIFE_MS = 1800;
const LIFE_SIDE_MS = 950;
/** Emoji size against the word's height, with limits in px. */
const SIZE_RATIO = 0.62;
const SIZE_MIN = 26;
const SIZE_MAX = 140;

export function LyricEmojis({ enabled = true, getPulse, getBeatCount }: LyricEmojisProps) {
  const layer = useRef<HTMLDivElement>(null);
  const live = useRef({ getPulse, getBeatCount });
  live.current = { getPulse, getBeatCount };

  useEffect(() => {
    const box = layer.current;
    if (!box || !enabled) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    const lastUsed = new Map<string, number>();
    let lastAt = -1e9;
    /** Beside one big word, an emoji belongs to that word only and leaves when the next word comes. */
    let sideLive: HTMLElement | null = null;
    const leave = (holder: HTMLElement) => {
      const from = getComputedStyle(holder);
      const out = holder.animate(
        [
          { opacity: from.opacity, transform: from.transform === "none" ? "translate(-50%, -50%)" : from.transform },
          { opacity: 0, transform: "translate(-50%, -50%) scale(0.55)" },
        ],
        { duration: 160, easing: "ease-in", fill: "forwards" },
      );
      out.onfinish = () => holder.remove();
    };
    const timers = new Set<number>();
    /** Emojis that stay next to a moving word: holder, word, and the anchor point at spawn. */
    const followers = new Set<{ holder: HTMLElement; el: Element; side: boolean; x: number; y: number }>();
    /** The point on a word the emoji hangs from: top-right corner, or the middle of the right edge. */
    const anchorOf = (r: DOMRect, side: boolean) => [r.right, side ? r.top + r.height * 0.45 : r.top];

    const spawn = (emoji: string, el: Element, follow: boolean, place: "above" | "side") => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > window.innerHeight) return;
      const size = Math.max(SIZE_MIN, Math.min(SIZE_MAX, r.height * SIZE_RATIO));
      // Just above the word's top-right corner, or beside it; kept on screen.
      const side = place === "side";
      const x = Math.min(window.innerWidth - size * 0.6, Math.max(size * 0.6, side ? r.right + size * 0.6 : r.right - size * 0.15));
      const y = Math.max(size * 0.6, side ? r.top + r.height * 0.45 : r.top - size * 0.3);

      const holder = document.createElement("div");
      holder.className = "lyric-emoji";
      holder.style.left = `${x.toFixed(0)}px`;
      holder.style.top = `${y.toFixed(0)}px`;
      holder.style.fontSize = `${size.toFixed(0)}px`;
      const face = document.createElement("span");
      face.className = "lyric-emoji__face";
      face.textContent = emoji;
      holder.appendChild(face);
      box.appendChild(holder);
      while (box.childElementCount > MAX_LIVE) box.firstElementChild?.remove();

      const tilt = Math.random() < 0.5 ? -1 : 1;
      const frames: Keyframe[] = still.matches
        ? [{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }]
        : [
            { opacity: 0, transform: `translate(-50%, -50%) scale(0.2) rotate(${-18 * tilt}deg)` },
            { opacity: 1, transform: `translate(-50%, -50%) scale(1.25) rotate(${8 * tilt}deg)`, offset: 0.12 },
            { opacity: 1, transform: `translate(-50%, -50%) scale(0.94) rotate(${-3 * tilt}deg)`, offset: 0.2 },
            { opacity: 1, transform: "translate(-50%, -50%) scale(1) rotate(0deg)", offset: 0.28 },
            { opacity: 1, transform: "translate(-50%, -62%) scale(1) rotate(0deg)", offset: 0.75 },
            { opacity: 0, transform: "translate(-50%, -85%) scale(0.85) rotate(0deg)" },
          ];
      if (side) sideLive = holder;
      const anim = holder.animate(frames, { duration: side ? LIFE_SIDE_MS : LIFE_MS, easing: "ease-out", fill: "forwards" });
      const [ax, ay] = anchorOf(r, side);
      const tracked = follow ? { holder, el, side, x: ax, y: ay } : null;
      if (tracked) followers.add(tracked);
      anim.onfinish = () => {
        holder.remove();
        if (tracked) followers.delete(tracked);
      };
    };

    const off = onLyricWord(({ text, el, settleMs, follow, place }) => {
      if (place === "side" && sideLive) {
        if (sideLive.isConnected) leave(sideLive);
        sideLive = null;
      }
      if (!el) return;
      const emoji = emojiFor(text);
      if (!emoji) return;
      const now = performance.now();
      const gap = place === "side" ? MIN_GAP_SIDE_MS : MIN_GAP_MS;
      if (now - lastAt < gap || now - (lastUsed.get(emoji) ?? -1e9) < REPEAT_MS) return;
      lastAt = now;
      lastUsed.set(emoji, now);
      if (settleMs > 0) {
        const id = window.setTimeout(() => {
          timers.delete(id);
          spawn(emoji, el, follow, place);
        }, settleMs);
        timers.add(id);
      } else {
        spawn(emoji, el, follow, place);
      }
    });

    // Kick bounce for whatever is on screen.
    const beats = new BeatTracker();
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      if (!box.childElementCount) return;
      // Followers ride along with their word.
      for (const f of followers) {
        if (!f.holder.isConnected) {
          followers.delete(f);
          continue;
        }
        // The word left the page or was hidden (its line went away): stay where it last was.
        const r = f.el.getBoundingClientRect();
        if (!f.el.isConnected || (!r.width && !r.height)) {
          followers.delete(f);
          continue;
        }
        const [ax, ay] = anchorOf(r, f.side);
        f.holder.style.translate = `${(ax - f.x).toFixed(1)}px ${(ay - f.y).toFixed(1)}px`;
      }
      if (still.matches) return;
      const { getPulse, getBeatCount } = live.current;
      if (!beats.update(now, dt, getPulse, getBeatCount)) return;
      for (const face of box.querySelectorAll<HTMLElement>(".lyric-emoji__face")) {
        face.animate([{ transform: "scale(1)" }, { transform: "scale(1.18)", offset: 0.3 }, { transform: "scale(1)" }], {
          duration: 200,
          easing: "ease-out",
        });
      }
    };
    raf = requestAnimationFrame(frame);

    return () => {
      off();
      cancelAnimationFrame(raf);
      for (const id of timers) window.clearTimeout(id);
      box.replaceChildren();
    };
  }, [enabled]);

  return <div className="lyric-emojis" ref={layer} aria-hidden="true" />;
}
