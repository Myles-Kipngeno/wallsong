import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { call, on } from "../lib/bus";
import { frameScheduler } from "../lib/frame";
import { inTauri } from "../lib/native";
import { saveSettings, type Settings } from "../lib/settings";
import type { MusicItem, WsState } from "../lib/types";
import { command, getWsState, livePosition } from "./shared";

/**
 * What the seek bars, the like buttons and the volume controls do, for every layout
 * (player bar, Dock tiles, floating player). Wallsong's own songs are handled by the
 * wallpaper's player; songs playing in another app (YouTube Music in a browser, Spotify...)
 * go through Windows: seeking by its media controls, volume by the app's own slider in
 * Windows' mixer. Like works for Wallsong's songs and, once connected, for Spotify.
 */

// ---------- like ----------

/** The song playing is in your liked songs. */
export function isLiked(settings: Settings, item: MusicItem | null): boolean {
  return !!item?.videoId && settings.liked.some((l) => l.videoId === item.videoId);
}

/** Adds the song to your liked songs, or takes it out. Only Wallsong's own songs can be liked. */
export function toggleLike(settings: Settings, item: MusicItem | null): void {
  if (!item?.videoId) return;
  const next = isLiked(settings, item)
    ? settings.liked.filter((l) => l.videoId !== item.videoId)
    : [{ videoId: item.videoId, title: item.title, artists: item.artists, thumbnail: item.thumbnail }, ...settings.liked].slice(0, 200);
  void saveSettings({ liked: next });
}

interface SpotifyStatus {
  connected: boolean;
  hasClientId: boolean;
  signingIn: boolean;
}

let spotify: SpotifyStatus = { connected: false, hasClientId: false, signingIn: false };
const spotifyListeners = new Set<() => void>();
let spotifyStarted = false;

function setSpotify(next: SpotifyStatus): void {
  spotify = next;
  likeCache.clear();
  spotifyListeners.forEach((l) => l());
}

function subscribeSpotify(listener: () => void): () => void {
  if (!spotifyStarted && inTauri) {
    spotifyStarted = true;
    void call<SpotifyStatus>("spotify_status").then(setSpotify).catch(() => {});
    void on<SpotifyStatus>("spotify-status", setSpotify);
  }
  spotifyListeners.add(listener);
  return () => spotifyListeners.delete(listener);
}

/** Tray > Connect Spotify... (sign-in state). */
export function useSpotifyStatus(): SpotifyStatus {
  return useSyncExternalStore(subscribeSpotify, () => spotify);
}

interface SpotifyLike {
  /** spotify:track:... when Spotify is playing the song Windows shows, else null. */
  uri: string | null;
  liked: boolean;
}

/** One answer per song for every like button on screen (track key -> answer). */
const likeCache = new Map<string, Promise<SpotifyLike>>();
/** Spotify errors already shown, so a new song doesn't repeat them. */
const reported = new Set<string>();
/** Spotify's "currently playing" can trail Windows by a moment on a new song: ask after this, and once more later. */
const SPOTIFY_ASK_MS = [700, 3500];

function spotifyLike(key: string, title: string, artist: string, attempt: number): Promise<SpotifyLike> {
  const cacheKey = `${key}#${attempt}`;
  let found = likeCache.get(cacheKey);
  if (!found) {
    found = call<SpotifyLike>("spotify_liked", { title, artist });
    likeCache.set(cacheKey, found);
    // A failed answer (offline, rate limit) is asked again next time.
    found.catch(() => likeCache.delete(cacheKey));
    if (likeCache.size > 40) likeCache.delete(likeCache.keys().next().value!);
  }
  return found;
}

function report(message: string): void {
  if (reported.has(message)) return;
  reported.add(message);
  command({ type: "notice", text: message });
}

export interface LikeControl {
  /** Hidden when liking can't work (another app's song, Spotify not connected or not playing it). */
  show: boolean;
  liked: boolean;
  disabled: boolean;
  title: string;
  toggle: () => void;
}

export function useLike(settings: Settings, ws: WsState | null): LikeControl {
  const sp = useSpotifyStatus();
  const track = ws?.track ?? null;
  const own = ws?.mode === "wallsong";
  const item = own ? (ws?.item ?? null) : null;
  const askSpotify = ws?.mode === "follow" && sp.connected && !!track;
  const [answer, setAnswer] = useState<(SpotifyLike & { key: string }) | null>(null);
  const [busy, setBusy] = useState(false);

  const key = track?.key ?? "";
  const title = track?.title ?? "";
  const artist = track?.artists[0] ?? "";
  useEffect(() => {
    if (!askSpotify || !key) return;
    let stale = false;
    const timers: number[] = [];
    const ask = (attempt: number) =>
      spotifyLike(key, title, artist, attempt)
        .then((r) => {
          if (stale) return;
          setAnswer({ key, ...r });
          if (!r.uri && attempt + 1 < SPOTIFY_ASK_MS.length) timers.push(window.setTimeout(() => ask(attempt + 1), SPOTIFY_ASK_MS[attempt + 1] - SPOTIFY_ASK_MS[attempt]));
        })
        .catch((e) => {
          if (stale) return;
          setAnswer({ key, uri: null, liked: false });
          report(String(e));
        });
    timers.push(window.setTimeout(() => ask(0), SPOTIFY_ASK_MS[0]));
    return () => {
      stale = true;
      timers.forEach(clearTimeout);
    };
  }, [askSpotify, key, title, artist]);

  if (own) {
    const liked = isLiked(settings, item);
    return { show: true, liked, disabled: !item?.videoId, title: liked ? "Remove from liked" : "Like", toggle: () => toggleLike(settings, item) };
  }
  const match = askSpotify && answer?.key === key && answer.uri ? answer : null;
  if (!match) return { show: false, liked: false, disabled: true, title: "", toggle: () => {} };
  return {
    show: true,
    liked: match.liked,
    disabled: busy,
    title: match.liked ? "Remove from your Spotify library" : "Save to your Spotify library",
    toggle: () => {
      const next = !match.liked;
      setBusy(true);
      setAnswer({ ...match, liked: next });
      call<void>("spotify_set_liked", { uri: match.uri, liked: next })
        .then(() => SPOTIFY_ASK_MS.forEach((_, a) => likeCache.set(`${key}#${a}`, Promise.resolve({ uri: match.uri, liked: next }))))
        .catch((e) => {
          setAnswer({ ...match, liked: !next });
          command({ type: "notice", text: String(e) });
        })
        .finally(() => setBusy(false));
    },
  };
}

// ---------- volume ----------

interface AppVolume {
  /** 0..1 */
  volume: number;
  muted: boolean;
  scope: "app" | "system";
  label: string;
}

/** How often another app's volume is read back while a control shows it (it can change in Windows' mixer too). */
const VOLUME_REFRESH_MS = 1000;
/** Mouse wheel over a volume control: this much a notch. */
const WHEEL_STEP = 5;
/** While dragging, at most one change to Windows per this many ms (the last one always goes). */
const VOLUME_SEND_MS = 50;
/** After a change, ignore read-backs this long (they could be from before it). */
const VOLUME_SETTLE_MS = 600;

const vol = {
  value: null as AppVolume | null,
  listeners: new Set<() => void>(),
  users: 0,
  timer: 0,
  seq: 0,
  changedAt: 0,
  pending: null as number | null,
  sendTimer: 0,
};

function subscribeVolume(listener: () => void): () => void {
  vol.listeners.add(listener);
  return () => vol.listeners.delete(listener);
}

function setVol(next: AppVolume | null): void {
  vol.value = next;
  vol.listeners.forEach((l) => l());
}

function readVolume(): void {
  // Nothing to show while the desktop is covered or the controls are hidden.
  if (document.hidden || frameScheduler.isPaused()) return;
  const at = vol.seq;
  void call<AppVolume>("get_player_volume")
    .then((v) => {
      if (at === vol.seq && Date.now() - vol.changedAt > VOLUME_SETTLE_MS) setVol(v);
    })
    .catch(() => {});
}

/** Keeps another app's volume fresh while at least one control shows it. */
function watchVolume(): () => void {
  if (vol.users++ === 0) {
    readVolume();
    vol.timer = window.setInterval(readVolume, VOLUME_REFRESH_MS);
  }
  return () => {
    if (--vol.users === 0) clearInterval(vol.timer);
  };
}

function pushVolume(run: () => Promise<AppVolume>): void {
  const at = ++vol.seq;
  vol.changedAt = Date.now();
  run()
    .then((v) => {
      if (at === vol.seq) setVol(v);
    })
    .catch((e) => command({ type: "notice", text: `Couldn't change the volume: ${e}` }));
}

function sendVolume(value: number): void {
  vol.pending = value;
  if (vol.sendTimer) return;
  const flush = () => {
    const v = vol.pending;
    vol.pending = null;
    if (v === null) {
      vol.sendTimer = 0;
      return;
    }
    pushVolume(() => call<AppVolume>("set_player_volume", { value: v / 100 }));
    vol.sendTimer = window.setTimeout(flush, VOLUME_SEND_MS);
  };
  flush();
}

export interface VolumeControl {
  /** 0..100 */
  value: number;
  muted: boolean;
  enabled: boolean;
  title: string;
  set: (value: number) => void;
  toggleMute: () => void;
  /** Mouse wheel over the control. */
  onWheel: (e: React.WheelEvent) => void;
}

/**
 * Wallsong's own songs: the wallpaper player's volume. Another app's song: that app's volume
 * in Windows' mixer (only the player changes), or the system volume if Windows has no
 * separate slider for it. `active`: a control showing it is on screen.
 */
export function useVolume(ws: WsState | null, active = true): VolumeControl {
  const follow = inTauri && ws?.mode === "follow";
  const own = ws?.mode === "wallsong";
  const remote = useSyncExternalStore(subscribeVolume, () => vol.value);
  useEffect(() => (follow && active ? watchVolume() : undefined), [follow, active]);
  // A different app: read its volume now rather than at the next refresh.
  const source = ws?.source ?? null;
  useEffect(() => {
    if (follow && source) readVolume();
  }, [follow, source]);

  const lastOwn = useRef(80);
  const lastApp = useRef(50);

  if (own) {
    const value = ws?.volume ?? 80;
    const set = (v: number) => {
      const next = Math.round(Math.max(0, Math.min(100, v)));
      if (next > 0) lastOwn.current = next;
      command({ type: "volume", value: next });
    };
    return {
      value,
      muted: value === 0,
      enabled: true,
      title: `Volume ${value}%`,
      set,
      toggleMute: () => set(value > 0 ? 0 : lastOwn.current || 80),
      onWheel: (e) => Math.abs(e.deltaY) >= 1 && set(value + (e.deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP)),
    };
  }
  if (follow && remote) {
    const value = Math.round(remote.volume * 100);
    const set = (v: number) => {
      const next = Math.round(Math.max(0, Math.min(100, v)));
      if (next > 0) lastApp.current = next;
      setVol({ ...remote, volume: next / 100, muted: next > 0 ? false : remote.muted });
      sendVolume(next);
    };
    const where = remote.scope === "app" ? `${remote.label} volume` : "System volume";
    return {
      value,
      muted: remote.muted,
      enabled: true,
      title: `${where} ${remote.muted ? "(muted)" : `${value}%`}${remote.scope === "app" ? " in Windows' mixer" : ""}`,
      set,
      toggleMute: () => {
        setVol({ ...remote, muted: !remote.muted });
        pushVolume(() => call<AppVolume>("set_player_mute", { muted: !remote.muted }));
      },
      onWheel: (e) => Math.abs(e.deltaY) >= 1 && set((remote.muted ? 0 : value) + (e.deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP)),
    };
  }
  return {
    value: own ? 80 : 0,
    muted: false,
    enabled: false,
    title: follow ? "Reading the volume..." : "Nothing is playing",
    set: () => {},
    toggleMute: () => {},
    onWheel: () => {},
  };
}

// ---------- seeking ----------

export const NO_SEEK_HINT = "This player doesn't allow seeking from Wallsong";
/** After letting go, the bar stays where you dropped it until the song is there (or this long). */
const PREVIEW_HOLD_MS = 900;

interface Preview {
  fraction: number;
  releasedAt: number | null;
}

export interface SeekBar {
  seekable: boolean;
  /** "Seek", or why it can't. */
  title: string;
  /** " seekable" or " readonly", for the bar's class. */
  className: string;
  /** Pointer handlers for the bar element. */
  bind: {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerCancel: () => void;
    onClick: (e: React.MouseEvent<HTMLElement>) => void;
  };
  /** 0..1 to draw now: where you're dragging, else where the song is. For frame callbacks. */
  fraction: () => number;
  /** The time to show now (ms), following the drag. */
  positionMs: () => number;
}

/**
 * Drag to seek: the bar follows the pointer, and the song moves once you let go (one seek,
 * not one per pixel). Bars that can't seek stay read-only and say why.
 */
export function useSeekBar(
  ws: WsState | null,
  /** The pointer over the bar (x in px from its left, null when it leaves), for a time tooltip. */
  onHover?: (x: number | null, fraction: number) => void,
  /** While dragging: redraw now (for bars that only animate while the song plays). */
  onDrag?: () => void,
): SeekBar {
  const durationMs = ws?.track?.durationMs ?? 0;
  const seekable = !!ws?.canSeek && durationMs > 0;
  const preview = useRef<Preview | null>(null);
  const dragging = useRef(false);

  const at = (e: React.PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const fraction = box.width > 0 ? Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) : 0;
    return { x: e.clientX - box.left, fraction };
  };

  // Stable, so frame callbacks can hold on to it.
  const fraction = useCallback(() => {
    const state = getWsState();
    const dur = state?.track?.durationMs ?? 0;
    const p = preview.current;
    if (p) {
      const live = livePosition(state);
      const landed = p.releasedAt !== null && (Date.now() - p.releasedAt > PREVIEW_HOLD_MS || Math.abs(live - p.fraction * dur) < 1500);
      if (!landed) return p.fraction;
      preview.current = null;
    }
    return dur > 0 ? Math.min(1, livePosition(state) / dur) : 0;
  }, []);
  const positionMs = useCallback(() => fraction() * (getWsState()?.track?.durationMs ?? 0), [fraction]);

  return {
    seekable,
    title: seekable ? "Drag to seek" : ws?.track ? NO_SEEK_HINT : "",
    className: seekable ? " seekable" : " readonly",
    bind: {
      onPointerDown: (e) => {
        e.stopPropagation();
        if (!seekable || e.button !== 0) return;
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        const { x, fraction: f } = at(e);
        preview.current = { fraction: f, releasedAt: null };
        onHover?.(x, f);
        onDrag?.();
      },
      onPointerMove: (e) => {
        const { x, fraction: f } = at(e);
        if (dragging.current) {
          preview.current = { fraction: f, releasedAt: null };
          onDrag?.();
        }
        onHover?.(x, f);
      },
      onPointerUp: (e) => {
        if (!dragging.current) return;
        dragging.current = false;
        const { fraction: f } = at(e);
        preview.current = { fraction: f, releasedAt: Date.now() };
        command({ type: "seek", ms: f * durationMs });
        onDrag?.();
      },
      onPointerCancel: () => {
        dragging.current = false;
        preview.current = null;
        onHover?.(null, 0);
        onDrag?.();
      },
      onClick: (e) => {
        e.stopPropagation();
        if (!seekable && ws?.track) command({ type: "notice", text: NO_SEEK_HINT });
      },
    },
    fraction,
    positionMs,
  };
}
