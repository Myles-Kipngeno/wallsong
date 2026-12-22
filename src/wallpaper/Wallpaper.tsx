import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connectDemo, connectNative, inTauri, type NativeHandlers } from "../lib/native";
import { call, on, send } from "../lib/bus";
import { beat } from "../lib/beat";
import { setFramePaused, subscribeFrame } from "../lib/frame";
import { currentLineIndex, parseLrc, stripWordStamps } from "../lib/lrc";
import { posterBase, usePalette } from "../lib/palette";
import { LYRIC_FONTS, fontById } from "../lib/fonts";
import { BACKGROUNDS, isCanvasStyle, LYRIC_STYLES, lyricStyleToggle, saveSettings, useSettings, type Background, type DisplayRole, type LyricStyle, type Settings } from "../lib/settings";
import { useSongArt } from "../lib/songArt";
import { timeWords, type TimedLine } from "../lib/syllableTiming";
import type { LyricLine, LyricLineNow, Lyrics, NowTrack, Position, TrackInfo, WsCmd, WsState } from "../lib/types";
import { Clock } from "../components/Clock";
import { GlowCanvas } from "../components/GlowCanvas";
import { Backdrop } from "../components/Backdrop";
import { Shine } from "../components/Shine";
import { LyricsStage } from "../lyrics/LyricsStage";
import { GlobeStage } from "../lyrics/globe/GlobeStage";
import { BookStage } from "../lyrics/book/BookStage";
import { CanvasLyrics } from "../lyrics/canvas/CanvasLyrics";
import { RibbonStage } from "../lyrics/ribbon/RibbonStage";
import { DepthStage, useCovered } from "../lyrics/depth/DepthStage";
import { StarsStage } from "../lyrics/stars/StarsStage";
import { PosterStage } from "../lyrics/poster/PosterStage";
import { RiseStage } from "../lyrics/rise/RiseStage";
import { LyricEmojis } from "../components/LyricEmojis";
import { DEBUG_CLEAN, LYRICS_DEBUG, LyricsDebug, type MotionOptions } from "../lyrics/transitions";
import { setDesktopDebug } from "../lib/desktopDebug";
import { contentHeight, type WordInsets } from "../lib/shelfLayout";
import { GlassPatches } from "../lib/glass";
import { useCleanView, useFadeGate } from "../lib/cleanView";
import { useCurtain } from "../lib/lifecycle";
import { Curtain } from "../ui/Curtain";
import { Controller } from "./controller";
import { YtPlayer } from "./ytPlayer";

/** Show each word this many ms early: reading takes a moment. */
const LYRIC_LEAD_MS = 150;
const NO_LINES: TimedLine[] = [];

type LyricsState =
  | { kind: "loading" }
  /** `lines` for the line styles (clean text); `raw` keeps enhanced word stamps for the globe. */
  | { kind: "synced"; lines: TimedLine[]; raw: LyricLine[] }
  | { kind: "plain" }
  | { kind: "instrumental" }
  | { kind: "none" };

function lyricsState(l: Lyrics): LyricsState {
  if (l.instrumental) return { kind: "instrumental" };
  if (l.synced) {
    const raw = parseLrc(l.synced);
    return { kind: "synced", lines: timeWords(stripWordStamps(raw)), raw };
  }
  return l.plain ? { kind: "plain" } : { kind: "none" };
}

/** Browser demo (`npm run dev`): ?style=globe, ?style=rise (the classic line view) or any style's id. */
const URL_STYLE: LyricStyle | null = (() => {
  if (inTauri || typeof location === "undefined") return null;
  const asked = new URLSearchParams(location.search).get("style");
  if (asked === "rise") return "stack";
  return LYRIC_STYLES.find((s) => s.id === asked)?.id ?? null;
})();

/** Browser demo: ?bg=blur or ?bg=shine. */
const URL_BACKGROUND: Background | null = (() => {
  if (inTauri || typeof location === "undefined") return null;
  const asked = new URLSearchParams(location.search).get("bg");
  return BACKGROUNDS.find((b) => b.id === asked)?.id ?? null;
})();

/** The bass level the globe's rim, Depth and the edge glow use (0..1), for Shine's kick lift. */
const bassLevel = () => beat.level;
/** How many kicks the native detector has heard (Depth lands its words on them). */
const kickCount = () => beat.kicks;

/** Bass level and kick flash for JS beat object and the glow. */
function useBeatLoop() {
  useEffect(() => {
    return subscribeFrame((_now, dt) => {
      beat.flash = Math.max(0, beat.flash - dt / 220); // kick flash fades in ~220 ms
      beat.angle = (beat.angle + dt * (0.006 + beat.level * 0.03)) % 360;
    }, 30);
  }, []);
}

/** How often the line being sung is checked for the player card (it only sends when it changes). */
const LYRIC_LINE_CHECK_MS = 120;

/** Tells the player card which lyric line is being sung, whenever it changes ("ws-lyric-line"). */
function useLyricLineBroadcast(lyrics: LyricsState, timeMs: () => number, playing: boolean) {
  useEffect(() => {
    let last: LyricLineNow = { index: -2, text: "" };
    const lines = lyrics.kind === "synced" ? lyrics.lines : [];
    const tick = () => {
      const index = lines.length ? currentLineIndex(lines, timeMs()) : -1;
      if (index === last.index) return;
      last = { index, text: index >= 0 ? lines[index].text : "" };
      send<LyricLineNow>("ws-lyric-line", last);
    };
    tick();
    const id = lines.length > 0 && playing ? setInterval(tick, LYRIC_LINE_CHECK_MS) : null;
    // A window that opens mid-line asks with "hello": tell it straight away.
    let off: (() => void) | undefined;
    let disposed = false;
    on<WsCmd>("ws-cmd", (cmd) => cmd.type === "hello" && send<LyricLineNow>("ws-lyric-line", last)).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      if (id !== null) clearInterval(id);
      off?.();
    };
  }, [lyrics, timeMs, playing]);
}

/**
 * Tells the control layer whether Book's paper page is up, so its player bar and list turn
 * light with it (src/overlay/Overlay.tsx). It's said again whenever the control layer asks,
 * since that window can start after this one.
 */
function usePaperAnnounce(paper: boolean, enabled: boolean) {
  const now = useRef(paper);
  now.current = paper;
  useEffect(() => {
    if (enabled) send("stage-paper", paper);
  }, [paper, enabled]);
  useEffect(() => {
    if (!enabled) return;
    let off: (() => void) | undefined;
    let disposed = false;
    on("stage-paper?", () => send("stage-paper", now.current)).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, [enabled]);
}

/** Everything drawn on the wallpaper, the same on the main screen and mirrors. */
function Scene({
  settings,
  role,
  track,
  lyrics,
  showVideo,
  videoHost,
  timeMs,
  playing,
  audioError,
  glass = false,
  cleanView,
}: {
  settings: Settings;
  role: DisplayRole;
  track: NowTrack | null;
  lyrics: LyricsState;
  showVideo: boolean;
  videoHost: React.RefObject<HTMLDivElement | null>;
  timeMs: () => number;
  playing: boolean;
  audioError: string | null;
  /** Blur under the overlay's glass pieces (the screen the overlay is on). */
  glass?: boolean;
  /** Clean view: only the lyrics (or the video and its backdrop); the clock, glow and glass fade away. */
  cleanView: boolean;
}) {
  // The song's picture for the backgrounds and the album colours: the player's art when it is
  // real song art, otherwise the cover looked up by title and artist, otherwise none. A browser's
  // own logo or a site's icon is never used (lib/songArt.ts).
  const songArt = useSongArt(track?.artwork ?? undefined, track?.title ?? "", track?.artists.join(", ") ?? "", track?.album ?? "");
  const palette = usePalette(songArt.art);
  const [c1, c2, c3] = palette;
  const background = URL_BACKGROUND ?? settings.background;
  const covered = useCovered();
  const ly = settings.lyrics;
  const lyricStyle = URL_STYLE ?? ly.style;
  const font = fontById(LYRIC_FONTS, ly.font);
  const auto = ly.colorMode === "auto";
  const style = {
    "--c1": c1,
    "--c2": c2,
    "--c3": c3,
    "--poster-base": posterBase(c1),
    "--ly-font": font.family,
    "--ly-weight": font.weight,
    "--ly-size": ly.size,
    "--ly-text": auto ? "#ffffff" : ly.text,
    "--ly-hi": auto ? `color-mix(in srgb, ${c1} 75%, white)` : ly.highlight,
    "--ly-sec": auto ? "rgba(255,255,255,0.85)" : ly.secondary,
    "--video-dim": settings.video.dim,
    // The content area ends above the desktop shelf: the clock and lyrics are placed in it.
    "--content-h": `${contentHeight(settings)}px`,
  } as React.CSSProperties;

  const withWords = role !== "video";
  const withVideo = role !== "lyrics" && showVideo;
  // Book style: the screen is a page of a novel. On its own it's a paper page: it replaces
  // the album art, the glow is off, and the clock and notes are printed in dark ink
  // (.stage.paper). Over a music video the page goes clear, so the video shows through.
  const book = withWords && ly.visible && !LYRICS_DEBUG && !DEBUG_CLEAN && lyricStyle === "book";
  const paper = book && !withVideo;
  // Poster style: draws its own page in a deep album colour (and its own emoji showers) while it has a song's
  // synced lyrics to show, so the background and the emoji layer step aside.
  const poster = withWords && ly.visible && !LYRICS_DEBUG && lyricStyle === "poster" && lyrics.kind === "synced" && !!track;
  // Poster's and Ribbon's words stay clear of what's on screen: the clock, the song list, the player bar or Dock.
  const contentH = contentHeight(settings);
  const wordsTop = settings.clock.visible && !cleanView ? Math.round(contentH * Math.min(0.42, 0.11 + 0.2 * settings.clock.size)) : Math.round(contentH * 0.05);
  const wordsFloor = !glass || cleanView ? contentH * 0.95 : settings.controls.bottom === "dock" ? Math.min(contentH, window.innerHeight) * 0.76 : contentH * 0.83;
  const wordsBottom = Math.max(0, Math.round(window.innerHeight - wordsFloor));
  const wordsLeft = glass && !cleanView && !settings.controls.listCollapsed ? Math.round(window.innerWidth * 0.32) : 0;
  const wordInsets = useMemo<WordInsets>(() => ({ top: wordsTop, bottom: wordsBottom, left: wordsLeft }), [wordsTop, wordsBottom, wordsLeft]);
  usePaperAnnounce(paper, glass);
  // A hidden player still streams and decodes its video: shrink it so YouTube drops to its smallest version.
  useEffect(() => {
    videoHost.current?.classList.toggle("hidden", !withVideo);
  }, [withVideo, videoHost]);
  // Cascade, Tape, Orbit, Slam and Mixed: text size, Orbit look and (optionally) album colours.
  const motion = useMemo<MotionOptions>(
    () => ({ size: ly.size, orbitLook: ly.orbitLook, albumColours: ly.albumColours, accent: c1, secondary: c2 }),
    [ly.size, ly.orbitLook, ly.albumColours, c1, c2],
  );
  // ?lyricsDebug=1&clean=1: only the lyrics, on black (for frame captures).
  const clean = DEBUG_CLEAN;
  // Settings > General > Desktop debug log: the page reports visibility, frame gaps and the player.
  const desktopDebug = settings.general.desktopDebugLog;
  useEffect(() => setDesktopDebug(desktopDebug, videoHost.current), [desktopDebug, videoHost]);
  // Clean view: the pieces fade out, then stop drawing (and come back faded, then fade in).
  const extras = useFadeGate(cleanView);

  return (
    <main className={`stage${paper ? " paper" : ""}${poster ? " poster-page" : ""}${extras.faded ? " clean-view" : ""}`} style={clean ? { ...style, background: "#000" } : style}>
      {/* The base layer, always drawn under the video: the blurred album art, or black (Blur), or
          light streaks over the cover or a dark glow (Shine). Not under Book's paper page, which
          covers it. Shine adds no streaks while they can't be seen (covered, or under a video). */}
      {!clean &&
        !paper &&
        !poster &&
        (background === "shine" ? (
          <Shine art={songArt.art} colors={palette} getPulse={bassLevel} getBeatCount={kickCount} playing={playing} active={!covered && !withVideo} />
        ) : (
          <Backdrop artwork={songArt.art ?? null} />
        ))}
      <div className={`video-layer${withVideo && !clean ? " on" : ""}`} aria-hidden="true">
        <div ref={videoHost} className="video-host" />
        <div className="video-shade" />
      </div>
      {/* Book style: the paper page, or the clear page over the video. */}
      {book && <BookStage lines={lyrics.kind === "synced" ? lyrics.raw : null} track={track} timeMs={timeMs} onVideo={!paper} />}
      {/* Drawn before the clock, so the clock sits over the globe's top edge. */}
      {withWords && ly.visible && !LYRICS_DEBUG && lyricStyle === "globe" && (
        <GlobeStage lines={lyrics.kind === "synced" ? lyrics.raw : null} track={track} timeMs={timeMs} playing={playing} size={ly.size} />
      )}
      {/* Depth style: the word tunnel, in the same layer as the globe. */}
      {withWords && ly.visible && !LYRICS_DEBUG && lyricStyle === "depth" && (
        <DepthStage lines={lyrics.kind === "synced" ? lyrics.raw : null} track={track} timeMs={timeMs} />
      )}
      {/* Stars style: the lyrics draw a constellation, fed like Depth. */}
      {withWords && ly.visible && !LYRICS_DEBUG && lyricStyle === "stars" && (
        <StarsStage lines={lyrics.kind === "synced" ? lyrics.raw : null} track={track} timeMs={timeMs} />
      )}
      {/* Poster style: a kinetic lyric video around the artist, fed like Depth. */}
      {poster && lyrics.kind === "synced" && (
        <PosterStage lines={lyrics.raw} track={track} timeMs={timeMs} insets={wordInsets} emojis={ly.emojis} />
      )}
      {/* Ribbon style: the words ride a satin ribbon; big and centred, or slim and low over a video. */}
      {withWords && ly.visible && !LYRICS_DEBUG && lyricStyle === "ribbon" && lyrics.kind === "synced" && (
        <RibbonStage
          lines={lyrics.raw}
          track={track}
          timeMs={timeMs}
          colors={palette}
          onVideo={withVideo}
          playing={playing}
          insets={wordInsets}
          fontFamily={font.family}
          fontWeight={font.weight}
          size={ly.size}
        />
      )}
      {/* Arena, Thunder, Woofer, Shatter, Skyline, Vinyl, Swarm and Neon: one engine, eight pictures. */}
      {withWords && ly.visible && !LYRICS_DEBUG && isCanvasStyle(lyricStyle) && lyrics.kind === "synced" && (
        <CanvasLyrics
          style={lyricStyle}
          lines={lyrics.raw}
          track={track}
          timeMs={timeMs}
          colors={palette}
          onVideo={withVideo}
          playing={playing}
          insets={wordInsets}
          fontFamily={font.family}
          fontWeight={font.weight}
          size={ly.size}
        />
      )}
      {withWords && settings.clock.visible && !clean && extras.mounted && <Clock settings={settings.clock} />}
      {withWords && ly.visible && LYRICS_DEBUG && (
        <LyricsDebug songLines={lyrics.kind === "synced" ? lyrics.lines : NO_LINES} songTimeMs={timeMs} style={ly.style} options={motion} />
      )}
      {withWords && ly.visible && !LYRICS_DEBUG && (
        <>
          {/* The line-by-line style (Stack): lines rising in a wave, the current one filling word by word. */}
          {lyrics.kind === "synced" && lyricStyle === "stack" && <RiseStage lines={lyrics.raw} track={track} timeMs={timeMs} />}
          {lyrics.kind === "synced" && lyricStyle !== "globe" && lyricStyle !== "book" && lyricStyle !== "depth" && lyricStyle !== "stars" && lyricStyle !== "poster" && lyricStyle !== "ribbon" && !isCanvasStyle(lyricStyle) && lyricStyle !== "stack" && (
            <LyricsStage lines={lyrics.lines} style={lyricStyle} timeMs={timeMs} motion={motion} getPulse={bassLevel} getBeatCount={kickCount} />
          )}
          {lyrics.kind === "instrumental" && <p className="lyrics-note">♪</p>}
          {track && lyrics.kind === "none" && <p className="lyrics-note small">No lyrics for this song</p>}
          {track && lyrics.kind === "plain" && <p className="lyrics-note small">Only unsynced lyrics found</p>}
          {/* Emojis next to sung words (love, home, fire...), for every style: above the lyrics,
              under the controls (their own window). Tray > Lyric emojis turns them off. */}
          {lyrics.kind === "synced" && !poster && <LyricEmojis enabled={ly.emojis} getPulse={bassLevel} getBeatCount={kickCount} />}
        </>
      )}
      {settings.glow.visible && !clean && !paper && extras.mounted && <GlowCanvas settings={settings.glow} palette={palette} playing={playing} />}
      {audioError && extras.mounted && <p className="status">Glow can't hear the music: {audioError}</p>}
      {glass && !clean && extras.mounted && <GlassPatches artwork={poster ? null : (songArt.art ?? null)} />}
    </main>
  );
}

/** Main screen: hosts the player and the brain, shows its own role from Settings > Displays. */
export function Wallpaper() {
  const settings = useSettings();
  const cleanView = useCleanView();
  // Start-up, quit and update fade over a picture of your own wallpaper (src/lib/lifecycle.ts).
  const curtain = useCurtain();
  const [displayKey, setDisplayKey] = useState<string | null>(null);
  const [track, setTrack] = useState<NowTrack | null>(null);
  const [showVideo, setShowVideo] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [lyrics, setLyrics] = useState<LyricsState>({ kind: "none" });
  const [audioError, setAudioError] = useState<string | null>(null);

  const videoHost = useRef<HTMLDivElement>(null);
  const controller = useRef<Controller | null>(null);
  const trackKey = useRef<string | null>(null);
  /** Lyrics can arrive before or after the song they belong to shows up; keep the last few. */
  const lyricsCache = useRef(new Map<string, Lyrics>());

  useBeatLoop();

  useEffect(() => {
    if (inTauri) void call<string | null>("my_display").then(setDisplayKey).catch(() => {});
  }, []);

  useEffect(() => {
    const show = (l: Lyrics) => {
      const cache = lyricsCache.current;
      cache.set(l.trackKey, l);
      if (cache.size > 8) cache.delete(cache.keys().next().value!);
      if (l.trackKey === trackKey.current) setLyrics(lyricsState(l));
    };

    const c = new Controller(videoHost.current!, show);
    controller.current = c;

    const sync = () => {
      // Between songs (the next one's picture not decided yet) the video stays up: the player
      // keeps the old frame until the new video has painted, then crossfades.
      const betweenSongs = c.mode === "wallsong" && c.visual === null;
      setShowVideo((was) => (c.mode === "wallsong" && c.visual === "video") || (betweenSongs && was));
      setTrack(c.track);
      setPlaying(c.isPlaying());
      const key = c.track?.key ?? null;
      if (key === trackKey.current) return;
      trackKey.current = key;
      const cached = key ? lyricsCache.current.get(key) : undefined;
      if (cached) c.onLyrics(cached);
      else setLyrics(key ? { kind: "loading" } : { kind: "none" });
    };
    const unsubscribe = c.subscribe(sync);

    const handlers: NativeHandlers = {
      onTrack: (t) => c.onNativeTrack(t),
      onPosition: (p) => c.onNativePosition(p),
      onLyrics: (l) => c.onLyrics(l),
      onBeat: (b) => {
        beat.level = b.level;
        if (b.kick) {
          beat.flash = 1;
          beat.kicks += 1;
        }
      },
      onAudioError: (msg) => setAudioError(msg || null),
    };

    let disposed = false;
    const offs: Array<() => void> = [];
    const keep = (off: () => void) => (disposed ? off() : offs.push(off));
    if (inTauri) {
      connectNative(handlers).then((off) => {
        keep(off);
        if (disposed) return;
        // Pull the latest cached SMTC track/position/lyrics immediately so songs already
        // playing before WebView2 finished booting appear without waiting for the next change.
        void call<{ track: TrackInfo | null; position: Position | null; lyrics: Lyrics | null }>("media_snapshot")
          .then((snap) => {
            if (disposed || !snap) return;
            if (snap.track) c.onNativeTrack(snap.track);
            if (snap.position) c.onNativePosition(snap.position);
            if (snap.lyrics) c.onLyrics(snap.lyrics);
          })
          .catch(() => {});
      });
    } else keep(connectDemo(handlers));
    on<WsCmd>("ws-cmd", (cmd) => c.command(cmd)).then(keep);
    on<{ covered: boolean }>("visibility", (v) => setFramePaused(v.covered)).then(keep);

    return () => {
      disposed = true;
      offs.forEach((off) => off());
      unsubscribe();
      c.dispose();
      controller.current = null;
    };
  }, []);

  useEffect(() => {
    controller.current?.setWallsongOnly(settings.source === "wallsong");
  }, [settings.source]);

  // The tray's "Lyric style" item (sent to this window only, so it switches once, not per screen).
  const lyricsNow = useRef(settings.lyrics);
  useEffect(() => {
    lyricsNow.current = settings.lyrics;
  }, [settings.lyrics]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on("lyric-style-toggle", () => void saveSettings(lyricStyleToggle(lyricsNow.current))).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  const timeMs = useCallback(() => {
    const c = controller.current;
    return c ? c.positionMs() + c.offsetMs() + LYRIC_LEAD_MS : 0;
  }, []);

  useLyricLineBroadcast(lyrics, timeMs, playing);

  const role = (displayKey && settings.displays[displayKey]) || "all";
  return (
    <>
      <Scene
        settings={settings}
        role={role === "off" ? "all" : role}
        track={track}
        lyrics={lyrics}
        showVideo={showVideo && settings.video.enabled}
        videoHost={videoHost}
        timeMs={timeMs}
        playing={playing}
        audioError={audioError}
        glass
        cleanView={cleanView}
      />
      {inTauri && <Curtain wallpaper={curtain.wallpaper} shown={curtain.shown} onSettled={curtain.onSettled} />}
    </>
  );
}

/** Drift allowed between the main screen's video and a mirror before it re-seeks. */
const MIRROR_TOLERANCE_MS = 450;

/** Another screen: mirrors the main one from its broadcasts; its video plays muted and follows. */
export function Mirror({ displayKey }: { displayKey: string }) {
  const settings = useSettings();
  const cleanView = useCleanView();
  const [state, setState] = useState<WsState | null>(null);
  const [lyrics, setLyrics] = useState<LyricsState>({ kind: "none" });
  const videoHost = useRef<HTMLDivElement>(null);
  const latest = useRef<WsState | null>(null);
  const lyricsFor = useRef<string | null>(null);
  const role = settings.displays[displayKey] ?? "all";
  const effectiveRole = role === "off" ? "all" : role;
  const wantVideo = effectiveRole !== "lyrics" && settings.video.enabled;

  useBeatLoop();

  useEffect(() => {
    const offs: Array<() => void> = [];
    let disposed = false;
    const keep = (off: () => void) => (disposed ? off() : offs.push(off));
    on<WsState>("ws-state", (s) => {
      latest.current = s;
      setState(s);
    }).then(keep);
    on<Lyrics>("ws-lyrics", (l) => {
      lyricsFor.current = l.trackKey;
      setLyrics(lyricsState(l));
    }).then(keep);
    on<{ covered: boolean }>("visibility", (v) => setFramePaused(v.covered)).then(keep);
    if (inTauri) {
      connectNative({
        onTrack: () => {},
        onPosition: () => {},
        onLyrics: () => {},
        onBeat: (b) => {
          beat.level = b.level;
          if (b.kick) {
            beat.flash = 1;
            beat.kicks += 1;
          }
        },
        onAudioError: () => {},
      }).then(keep);
    }
    // Ask the main screen to send what it has.
    send<WsCmd>("ws-cmd", { type: "hello" });
    return () => {
      disposed = true;
      offs.forEach((o) => o());
    };
  }, []);

  // Muted copy of the video, kept in step with the main screen (skipped when this display hides video).
  const player = useMemo(() => ({ current: null as YtPlayer | null, id: null as string | null }), []);
  const syncMirror = useCallback(() => {
    const s = latest.current;
    const host = videoHost.current;
    if (!wantVideo) {
      player.current?.stop();
      player.id = null;
      return;
    }
    if (!s || !host) return;
    const target = s.positionMs + (s.playing ? Date.now() - s.sampledAtMs : 0);
    if (!s.videoId || s.visual !== "video") {
      player.current?.stop();
      player.id = null;
      return;
    }
    player.current ??= new YtPlayer(host, { onState: () => {}, onError: () => {} }, true);
    if (player.id !== s.videoId) {
      player.id = s.videoId;
      void player.current.load(s.videoId, target / 1000).catch(() => {});
      return;
    }
    if (Math.abs(player.current.positionMs() - target) > MIRROR_TOLERANCE_MS) player.current.seekMs(target);
    if (s.playing && !player.current.isPlaying()) player.current.play();
    if (!s.playing && player.current.isPlaying()) player.current.pause();
  }, [player, wantVideo]);

  useEffect(() => {
    syncMirror();
  }, [state?.videoId, state?.playing, state?.visual, wantVideo, syncMirror]);

  useEffect(() => {
    if (!wantVideo) return;
    const id = setInterval(syncMirror, 1000);
    return () => clearInterval(id);
  }, [wantVideo, syncMirror]);

  const timeMs = useCallback(() => {
    const s = latest.current;
    if (!s) return 0;
    return s.positionMs + (s.playing ? Date.now() - s.sampledAtMs : 0) + s.offsetMs + LYRIC_LEAD_MS;
  }, []);

  const track = state?.track ?? null;
  const shownLyrics: LyricsState = track && lyricsFor.current === track.key ? lyrics : { kind: track ? "loading" : "none" };
  return (
    <Scene
      settings={settings}
      role={effectiveRole}
      track={track}
      lyrics={shownLyrics}
      showVideo={wantVideo && !!state?.videoId && state.visual === "video"}
      videoHost={videoHost}
      timeMs={timeMs}
      playing={state?.playing ?? false}
      audioError={null}
      cleanView={cleanView}
    />
  );
}
