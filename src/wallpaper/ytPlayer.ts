/**
 * Thin wrapper around YouTube's official IFrame Player API.
 * The player fills the wallpaper, so the music video IS the playback:
 * picture and sound can never drift apart.
 *
 * Two players take turns (double buffering): a new video loads in the hidden one while the
 * old one stays on screen, paused on its last frame. Only once the new video is really
 * playing (and has had a frame to paint) does it fade in over the old one (300 ms), and only
 * then is the old one stopped. So a song change never shows an empty or loading player.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { desktopLog, setVideoReport } from "../lib/desktopDebug";

declare global {
  interface Window {
    YT?: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

export type PlayerState = "unstarted" | "playing" | "paused" | "buffering" | "ended";

export interface PlayerEvents {
  onState: (state: PlayerState) => void;
  /** YouTube error codes: 2 bad id, 5 HTML5 error, 100 removed, 101/150 embedding blocked, 153 missing referrer. */
  onError: (code: number) => void;
}

let apiLoading: Promise<void> | null = null;

function loadApi(): Promise<void> {
  if (window.YT?.Player) return Promise.resolve();
  apiLoading ??= new Promise<void>((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve();
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => {
      apiLoading = null;
      reject(new Error("Couldn't load YouTube's player. Check your internet connection."));
    };
    document.head.appendChild(script);
  });
  return apiLoading;
}

const STATES: Record<number, PlayerState> = { [-1]: "unstarted", 0: "ended", 1: "playing", 2: "paused", 3: "buffering", 5: "unstarted" };

/** How long a new video takes to fade in over the old one. */
const CROSSFADE_MS = 300;

interface Deck {
  el: HTMLDivElement;
  player: any;
  ready: Promise<void>;
  /** Has painted a playing frame of the video it was last given. */
  painted: boolean;
}

export class YtPlayer {
  private decks: Array<Deck | null> = [null, null];
  /** The deck holding the current video: sound, position and events come from it. */
  private active = 0;
  /** The deck on screen (-1 before anything has played). */
  private shown = -1;
  private volume = 80;
  private playing = false;
  private loadSeq = 0;
  private fadeTimer: number | undefined;
  /** YouTube only reports the time a few times a second; we smooth between reports. */
  private lastRaw = -1;
  private lastRawAt = 0;

  constructor(
    private readonly host: HTMLElement,
    private readonly events: PlayerEvents,
    /** Mirrors on other screens play silently. */
    private readonly muted = false,
  ) {
    if (!muted)
      setVideoReport(() => {
        const p = this.player;
        if (!p?.getPlaybackQuality) return "no player";
        return `video ${this.playing ? "playing" : "not playing"} at ${p.getPlaybackQuality()}, loaded ${Math.round((p.getVideoLoadedFraction?.() ?? 0) * 100)}%, host ${this.host.clientWidth}x${this.host.clientHeight}${this.host.classList.contains("hidden") ? " (hidden)" : ""}`;
      });
  }

  /** Pre-downloads YouTube's IFrame API script so the first play starts without cold script wait. */
  warm(): void {
    void loadApi().catch(() => {});
  }

  private get player(): any {
    return this.decks[this.active]?.player ?? null;
  }

  /** Creates a deck's player on first use, so YouTube isn't loaded until you play something. */
  private deck(index: number): Deck {
    const existing = this.decks[index];
    if (existing) return existing;
    const el = document.createElement("div");
    el.className = "yt-deck";
    el.style.cssText = `position:absolute;inset:0;opacity:0;transition:opacity ${CROSSFADE_MS}ms linear;`;
    this.host.appendChild(el);
    const deck: Deck = { el, player: null, ready: Promise.resolve(), painted: false };
    deck.ready = loadApi().then(
      () =>
        new Promise<void>((resolve) => {
          const mount = document.createElement("div");
          el.appendChild(mount);
          deck.player = new window.YT.Player(mount, {
            width: "100%",
            height: "100%",
            playerVars: {
              autoplay: 1,
              mute: this.muted ? 1 : 0,
              controls: 0,
              disablekb: 1,
              fs: 0,
              iv_load_policy: 3,
              playsinline: 1,
              rel: 0,
              cc_load_policy: 0,
              origin: window.location.origin,
            },
            events: {
              onReady: () => {
                this.applyAudioState(deck.player);
                this.hideCaptions(deck.player);
                resolve();
              },
              onStateChange: (e: any) => this.handleState(index, STATES[e.data] ?? "unstarted"),
              onPlaybackQualityChange: (e: any) =>
                desktopLog(`player ${index} quality changed to ${e.data} (host ${this.host.clientWidth}x${this.host.clientHeight}, page ${document.visibilityState})`),
              onError: (e: any) => {
                desktopLog(`player ${index} error ${e.data}`);
                if (index === this.active) this.events.onError(Number(e.data));
              },
            },
          });
        }),
    );
    // If YouTube couldn't load (offline), try again on the next play instead of failing forever.
    deck.ready.catch(() => {
      this.decks[index] = null;
      el.remove();
    });
    this.decks[index] = deck;
    return deck;
  }

  private handleState(index: number, state: PlayerState): void {
    const p = this.decks[index]?.player;
    // Quality YouTube picked, what it offers, and the player's size (it picks quality from that).
    const quality =
      state === "playing"
        ? ` quality=${p?.getPlaybackQuality?.() ?? "?"} offered=[${(p?.getAvailableQualityLevels?.() ?? []).join(",")}] iframe=${this.host.clientWidth}x${this.host.clientHeight} css px @${window.devicePixelRatio}x`
        : "";
    desktopLog(`player ${index}${index === this.active ? "" : " (old)"} ${state} (${p?.getVideoData?.()?.video_id ?? "?"})${quality}`);
    // The old deck's own events (pausing, stopping) don't concern anyone.
    if (index !== this.active) return;
    this.playing = state === "playing";
    this.lastRaw = -1; // resync after seeks, pauses and new videos
    const deck = this.decks[index];
    if (state === "playing" && deck) {
      this.applyAudioState(deck.player);
      this.hideCaptions(deck.player);
      if (!deck.painted) {
        deck.painted = true;
        // Playing, plus one frame so the video has painted before it's shown (with a fallback
        // timer in case rAF is throttled while the wallpaper is covered).
        let revealed = false;
        const done = () => {
          if (revealed) return;
          revealed = true;
          this.reveal(index);
        };
        requestAnimationFrame(done);
        window.setTimeout(done, 50);
      }
    }
    this.events.onState(state);
  }

  /** Fades the active deck in over whatever is on screen, then stops the old one. */
  private reveal(index: number): void {
    if (index !== this.active || index === this.shown) return;
    const next = this.decks[index];
    if (!next) return;
    const old = this.shown;
    window.clearTimeout(this.fadeTimer);
    next.el.style.zIndex = "2";
    if (old >= 0 && this.decks[old]) this.decks[old]!.el.style.zIndex = "1";
    next.el.style.opacity = "1";
    this.shown = index;
    desktopLog(`player ${index} shown (crossfade ${CROSSFADE_MS} ms)`);
    this.fadeTimer = window.setTimeout(() => {
      const prev = old >= 0 ? this.decks[old] : null;
      if (!prev || old === this.shown || old === this.active) return;
      prev.el.style.opacity = "0";
      try {
        prev.player?.stopVideo();
      } catch {
        /* the old player may already be gone */
      }
    }, CROSSFADE_MS + 20);
  }

  /** YouTube's own captions ("[Music]") would show over the wallpaper; Wallsong draws its own lyrics. */
  private hideCaptions(player: any): void {
    try {
      player?.unloadModule("captions");
    } catch {
      /* not loaded, or this player has no captions module */
    }
    try {
      player?.unloadModule("cc");
    } catch {
      /* same, under its older name */
    }
  }

  /** Ensures YouTube's player mute/unmute state matches `this.muted` and `this.volume`. */
  private applyAudioState(player: any): void {
    if (!player) return;
    try {
      if (this.muted || this.volume <= 0) {
        player.mute?.();
        if (!this.muted) player.setVolume?.(0);
      } else {
        if (player.isMuted?.()) player.unMute?.();
        player.setVolume?.(this.volume);
      }
    } catch {
      /* player not ready yet */
    }
  }

  async load(videoId: string, startSeconds = 0): Promise<void> {
    const seq = ++this.loadSeq;
    window.clearTimeout(this.fadeTimer);
    // The deck on screen keeps its (paused) last frame; the new video goes into the other one.
    // If the other one is still loading an earlier video that never played, it's reused.
    const target = this.shown >= 0 && this.active === this.shown ? 1 - this.shown : this.active;
    const deck = this.deck(target);
    await deck.ready;
    if (seq !== this.loadSeq) return;
    if (this.shown >= 0 && this.shown !== target) {
      try {
        this.decks[this.shown]?.player?.pauseVideo();
      } catch {
        /* nothing to pause */
      }
    }
    this.active = target;
    this.playing = false;
    deck.painted = false;
    if (target !== this.shown) deck.el.style.opacity = "0";
    this.applyAudioState(deck.player);
    desktopLog(`player ${target} load ${videoId}`);
    deck.player.loadVideoById({ videoId, startSeconds });
  }

  play(): void {
    this.applyAudioState(this.player);
    this.player?.playVideo();
  }

  pause(): void {
    this.player?.pauseVideo();
  }

  stop(): void {
    window.clearTimeout(this.fadeTimer);
    for (const d of this.decks) d?.player?.stopVideo?.();
  }

  seekMs(ms: number): void {
    this.lastRaw = -1;
    this.player?.seekTo(ms / 1000, true);
  }

  setVolume(value: number): void {
    this.volume = Math.max(0, Math.min(100, Math.round(value)));
    this.applyAudioState(this.player);
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getVolume(): number {
    return this.volume;
  }

  positionMs(): number {
    const raw = Math.round((this.player?.getCurrentTime?.() ?? 0) * 1000);
    const now = performance.now();
    if (raw !== this.lastRaw) {
      this.lastRaw = raw;
      this.lastRawAt = now;
      return raw;
    }
    // Same report as last frame: count forward ourselves, but never more than a second.
    return this.playing ? raw + Math.min(1000, now - this.lastRawAt) : raw;
  }

  durationMs(): number {
    return Math.round((this.player?.getDuration?.() ?? 0) * 1000);
  }
}
