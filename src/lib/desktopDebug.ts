import { call } from "./bus";
import { inTauri } from "./native";

/**
 * The page's side of the desktop debug log (Settings > General > Desktop debug log):
 * document visibility changes, animation-frame gaps over 300 ms, the video player's
 * states, and player iframes being added or removed. Lines go to
 * %LOCALAPPDATA%\Wallsong\desktop.log through the core. Nothing runs while it's off.
 */

let enabled = false;
let stop: (() => void) | null = null;
let videoReport: (() => string) | null = null;

/** What the video player reports for the 10-second frame line (quality, buffer). */
export function setVideoReport(report: (() => string) | null): void {
  videoReport = report;
}

export function desktopLog(line: string): void {
  if (!enabled || !inTauri) return;
  void call("desktop_log", { line }).catch(() => {});
}

/** Turns the page's logging on or off; `videoHost` is watched for player iframes. */
export function setDesktopDebug(on: boolean, videoHost: HTMLElement | null): void {
  if (on === enabled) return;
  enabled = on;
  stop?.();
  stop = null;
  if (!on) return;

  const onVisibility = () => desktopLog(`visibilitychange: ${document.visibilityState}`);
  document.addEventListener("visibilitychange", onVisibility);
  desktopLog(`page logging on (visibility ${document.visibilityState})`);

  // Its own frame loop (the shared one pauses when the wallpaper is covered).
  // Every 10 s: frames painted, the slowest frame, and what the video player reports.
  let last = performance.now();
  let frames = 0;
  let worst = 0;
  let windowStart = last;
  let raf = requestAnimationFrame(function tick(now) {
    const gap = now - last;
    if (gap > 300) desktopLog(`requestAnimationFrame gap ${Math.round(gap)} ms`);
    frames++;
    worst = Math.max(worst, gap);
    last = now;
    if (now - windowStart >= 10_000) {
      const fps = (frames * 1000) / (now - windowStart);
      desktopLog(`frames: ${fps.toFixed(1)} fps, slowest ${Math.round(worst)} ms${videoReport ? `; ${videoReport()}` : ""}`);
      frames = 0;
      worst = 0;
      windowStart = now;
    }
    raf = requestAnimationFrame(tick);
  });

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => n instanceof HTMLIFrameElement && desktopLog(`player iframe added (${n.id || "no id"})`));
      r.removedNodes.forEach((n) => n instanceof HTMLIFrameElement && desktopLog(`player iframe removed (${n.id || "no id"})`));
    }
  });
  if (videoHost) observer.observe(videoHost, { childList: true, subtree: true });

  stop = () => {
    document.removeEventListener("visibilitychange", onVisibility);
    cancelAnimationFrame(raf);
    observer.disconnect();
  };
}
