import { useCallback, useEffect, useRef, useState } from "react";
import { call, on, send } from "./bus";
import { setFramePaused } from "./frame";
import { inTauri } from "./native";
import type { WallpaperInfo } from "../ui/Curtain";

/**
 * Start-up, quit and update without a flash (src/ui/Curtain.tsx, src-tauri/src/lib.rs).
 *
 * Start: the main wallpaper window waits hidden behind the icons while its page paints the
 * curtain, a picture of your own Windows wallpaper. Once the picture, the fonts and two frames
 * are done, the page calls `frontend_ready`; the core shows the window (it looks exactly like
 * the desktop) and the curtain fades, so Wallsong fades in. The control layer fades in with it
 * ("stage-shown").
 * Quit or update: the core says "app-will-exit"; the curtain fades back in (the controls fade
 * out) and the page calls `finish_exit`. "app-stays" (an update that didn't start) undoes it.
 */

/** A frame, or 100 ms if frames don't come (a window that isn't on screen yet may not draw them). */
const frame = () => new Promise<void>((done) => {
  const id = window.setTimeout(done, 100);
  requestAnimationFrame(() => (window.clearTimeout(id), done()));
});

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, fail) => window.setTimeout(() => fail(new Error("timed out")), ms))]);
}

/**
 * Windows draws "center" and "tile" pictures at their own pixel size, which CSS only matches at
 * 100% scaling: those are drawn once at the screen's real size, so the curtain matches Windows
 * exactly. Resolves once the picture is decoded, ready to paint.
 */
async function screenPicture(info: WallpaperInfo): Promise<WallpaperInfo> {
  if (!info.image) return info;
  const img = new Image();
  img.src = info.image;
  await img.decode();
  if (info.fit !== "center" && info.fit !== "tile") return info;
  const dpr = window.devicePixelRatio || 1;
  const [w, h] = [Math.round(window.innerWidth * dpr), Math.round(window.innerHeight * dpr)];
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return info;
  ctx.fillStyle = info.color;
  ctx.fillRect(0, 0, w, h);
  const [iw, ih] = [img.naturalWidth, img.naturalHeight];
  if (info.fit === "center") ctx.drawImage(img, Math.round((w - iw) / 2), Math.round((h - ih) / 2));
  else for (let y = 0; y < h; y += ih) for (let x = 0; x < w; x += iw) ctx.drawImage(img, x, y);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.95));
  if (!blob) return info;
  const url = URL.createObjectURL(blob);
  const drawn = new Image();
  drawn.src = url;
  await drawn.decode();
  return { image: url, color: info.color, fit: "stretch" };
}

/** The main wallpaper's curtain (see above). Outside the app there's no curtain. */
export function useCurtain(): { wallpaper: WallpaperInfo | null; shown: boolean; onSettled: (shown: boolean) => void } {
  const [wallpaper, setWallpaper] = useState<WallpaperInfo | null>(null);
  const [shown, setShown] = useState(inTauri);
  const shownRef = useRef(inTauri);
  shownRef.current = shown;
  const leaving = useRef(false);
  /** Wallsong is on screen (said again to a control layer that asks). */
  const onStage = useRef(!inTauri);

  useEffect(() => {
    if (!inTauri) return;
    let disposed = false;
    const offs: Array<() => void> = [];
    const keep = (u: () => void) => (disposed ? u() : offs.push(u));

    void (async () => {
      const info = await within(call<WallpaperInfo>("get_wallpaper").then(screenPicture), 2500).catch(() => null);
      if (disposed) return;
      if (info) setWallpaper(info);
      await within(document.fonts.ready, 1500).catch(() => {});
      await frame();
      await frame();
      if (disposed) return;
      await call("frontend_ready").catch(() => {});
      if (disposed || leaving.current) return;
      setShown(false);
      onStage.current = true;
      send("stage-shown", true);
    })();

    on("app-will-exit", () => {
      leaving.current = true;
      setFramePaused(true);
      onStage.current = false;
      // Already up (quitting during start-up): nothing to fade.
      if (shownRef.current) void call("finish_exit").catch(() => {});
      else setShown(true);
    }).then(keep);
    on("app-stays", () => {
      leaving.current = false;
      setFramePaused(false);
      onStage.current = true;
      setShown(false);
    }).then(keep);
    on("stage-shown?", () => send("stage-shown", onStage.current)).then(keep);
    return () => {
      disposed = true;
      offs.forEach((o) => o());
    };
  }, []);

  const onSettled = useCallback((nowShown: boolean) => {
    if (nowShown && leaving.current) void call("finish_exit").catch(() => {});
  }, []);
  return { wallpaper, shown, onSettled };
}

/** The control layer shows a moment after start-up gets no answer from the wallpaper. */
const STAGE_FALLBACK_MS = 4000;

/**
 * Whether the control layer should be up: not before the wallpaper has faded in at start-up,
 * not while Wallsong fades out to quit or update. Outside the app, always.
 */
export function useOnStage(): boolean {
  const [shown, setShown] = useState(!inTauri);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    let disposed = false;
    const offs: Array<() => void> = [];
    const keep = (u: () => void) => (disposed ? u() : offs.push(u));
    const fallback = window.setTimeout(() => setShown(true), STAGE_FALLBACK_MS);
    on<boolean>("stage-shown", (s) => s && setShown(true)).then((u) => {
      keep(u);
      if (!disposed) send("stage-shown?", null);
    });
    on("app-will-exit", () => setLeaving(true)).then(keep);
    on("app-stays", () => setLeaving(false)).then(keep);
    return () => {
      disposed = true;
      window.clearTimeout(fallback);
      offs.forEach((o) => o());
    };
  }, []);
  return shown && !leaving;
}

/** Every way to quit from the page ("…" menu, Settings): the core's graceful quit. */
export function quitWallsong(): void {
  void call("quit_app").catch(() => {});
}
