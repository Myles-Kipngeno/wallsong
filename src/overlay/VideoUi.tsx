import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { subscribeFrame } from "../lib/frame";
import { saveSettings, type Settings } from "../lib/settings";
import type { AlbumPage, MusicItem, SearchResults, SessionInfo, WsState } from "../lib/types";
import { Icon } from "./icons";
import type { Open } from "./Overlay";
import { useLike, useSeekBar, useVolume } from "./playerControls";
import { activeService, SERVICES, ServiceIcon, serviceById, type ServiceId } from "./services";
import { api, Art, byline, command, formatTime, TrackArt } from "./shared";
import { useTrackArt } from "../lib/songArt";
import "./videoUi.css";

/**
 * The "Player bar (video)" layout (Settings > Controls > Bottom layout): the tilted song list,
 * the glass player bar with its icon row, the source menu, search with its results card,
 * the "Starting on" card and the album cover flow. Sizes follow the content area (the work
 * area minus the desktop icon band): --W and --H on .overlay, see videoUi.css.
 */

type ListKind = "next" | "history" | "liked";

/** How often the progress line is redrawn while the song plays. */
const PROGRESS_FPS = 8;
const LIST_LABEL: Record<ListKind, string> = { next: "Continue Playing", history: "Recently played", liked: "Liked" };
const MENU_LABEL: Record<ListKind, string> = { next: "Up next", history: "Recently played", liked: "Liked" };

function likedItems(settings: Settings): MusicItem[] {
  return settings.liked.map((l) => ({
    kind: "song",
    title: l.title,
    artists: l.artists,
    album: null,
    duration: null,
    durationMs: null,
    videoId: l.videoId,
    browseId: null,
    videoType: null,
    thumbnail: l.thumbnail,
  }));
}

// ---------- song list ----------

/** Fade of the last visible rows: 25% at the very end; the last two slightly blurred. */
const FADE = [0.25, 0.45, 0.65, 0.85];
const BLUR = [1.6, 0.8];

export const SongList = memo(function SongList({
  ws,
  settings,
  open,
  setOpen,
}: {
  ws: WsState | null;
  settings: Settings;
  open: Open;
  setOpen: React.Dispatch<React.SetStateAction<Open>>;
}) {
  const [list, setList] = useState<ListKind>("next");
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 0, pitch: 1, scroll: 0, total: 1 });
  const [scrolling, setScrolling] = useState(false);
  const scrollTimer = useRef<number | undefined>(undefined);
  const track = ws?.track ?? null;
  const trackArt = useTrackArt(track);
  const items: MusicItem[] = list === "next" ? (ws?.queue ?? []) : list === "history" ? [...(ws?.history ?? [])].reverse() : likedItems(settings);
  const collage = [trackArt ?? null, ...items.map((i) => i.thumbnail)].filter(Boolean).slice(0, 4) as string[];
  const sub =
    list === "next"
      ? track
        ? `Songs like ${track.title}…`
        : "Songs like what you play…"
      : list === "history"
        ? "Played in Wallsong"
        : `${items.length} saved`;

  const measure = useCallback(() => {
    const el = scroller.current;
    const row = el?.querySelector<HTMLElement>(".vu-row-item");
    if (!el) return;
    setView({ top: el.scrollTop, height: el.clientHeight, pitch: row?.offsetHeight || 1, scroll: el.scrollTop, total: el.scrollHeight });
  }, []);
  useLayoutEffect(measure, [measure, items.length, track?.key]);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  const onScroll = () => {
    measure();
    setScrolling(true);
    window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => setScrolling(false), 900);
  };

  // Which rows are the last visible ones (the current-song card counts as the first row).
  const rowsShown = Math.max(1, Math.floor(view.height / view.pitch));
  const firstShown = Math.floor(view.top / view.pitch);
  const lastShown = firstShown + rowsShown - 1;
  const rowStyle = (row: number): CSSProperties => {
    const fromEnd = lastShown - row;
    if (fromEnd < 0 || fromEnd >= FADE.length) return {};
    return { opacity: FADE[fromEnd], filter: fromEnd < BLUR.length ? `blur(${BLUR[fromEnd]}px)` : undefined };
  };
  const thumbH = view.total > view.height ? Math.max(18, (view.height / view.total) * view.height) : 0;
  const thumbY = view.total > view.height ? (view.scroll / (view.total - view.height)) * (view.height - thumbH) : 0;

  const pick = (index: number) => {
    if (list === "next") command({ type: "jump", index });
    else if (list === "history") command({ type: "play", item: items[index] });
    else command({ type: "playList", items, start: index, shuffle: false });
  };
  const offset = track ? 1 : 0;

  return (
    <aside className="vu-list" data-hit>
      <div className="vu-list-tilt">
        <header className="vu-list-head">
          <span className="vu-collage" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (collage[i] ? <img key={i} src={collage[i]} alt="" /> : <i key={i} />))}
          </span>
          <span className="vu-list-titles">
            <button className="vu-list-title pop-trigger" onClick={() => setOpen((o) => (o === "list" ? null : "list"))}>
              {LIST_LABEL[list]}
              <Icon name="chevronDown" size={12} />
            </button>
            <span className="vu-list-sub">{sub}</span>
          </span>
          <button className="vu-round vu-glass" title="Load other songs like this one" onClick={() => command({ type: "refreshUpNext" })} disabled={list !== "next" || ws?.mode !== "wallsong"}>
            <Icon name="refresh" size={14} />
          </button>
          {open === "list" && (
            <div className="vu-menu vu-glass continue-menu">
              {(Object.keys(MENU_LABEL) as ListKind[]).map((k) => (
                <button key={k} className={k === list ? "on" : ""} onClick={() => (setList(k), setOpen(null))}>
                  {MENU_LABEL[k]}
                </button>
              ))}
            </div>
          )}
        </header>

        <div ref={scroller} className="vu-list-scroll" onScroll={onScroll}>
          {track && (
            <div className="vu-row-item vu-current" style={rowStyle(0)}>
              <TrackArt track={track} size="var(--row-art)" />
              <span className="vu-row-text">
                <span className="vu-row-title">{track.title}</span>
                <span className="vu-row-sub">{track.artists.join(", ")}</span>
              </span>
              <span className={`vu-eq${ws?.playing ? " live" : ""}`} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </div>
          )}
          {items.map((item, i) => (
            <button key={`${item.videoId}-${i}`} className="vu-row-item" style={rowStyle(i + offset)} onClick={() => pick(i)} title={`Play ${item.title}`}>
              <Art src={item.thumbnail} size="var(--row-art)" />
              <span className="vu-row-text">
                <span className="vu-row-title">{item.title}</span>
                <span className="vu-row-sub">{byline(item)}</span>
              </span>
            </button>
          ))}
          {items.length === 0 && (
            <p className="vu-list-empty">
              {list === "liked" ? "Tap the heart to keep songs here." : list === "history" ? "Songs you play in Wallsong show up here." : "Up next fills in when you play a song."}
            </p>
          )}
        </div>
        {thumbH > 0 && <i className={`vu-thumb${scrolling ? " on" : ""}`} style={{ height: thumbH, transform: `translateY(${thumbY}px)` }} />}
      </div>
    </aside>
  );
});

// ---------- player bar and icon row ----------

export interface VideoBarProps {
  ws: WsState | null;
  settings: Settings;
  sessions: SessionInfo[];
  open: Open;
  setOpen: React.Dispatch<React.SetStateAction<Open>>;
  collapsed: boolean;
  onCollapse: () => void;
  searchOpen: boolean;
  query: string;
  onQuery: (q: string) => void;
  onSubmit: () => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  /** Clean view: everything but the lyrics or the video fades away. */
  onCleanView: () => void;
  /** Opens the share sheet (src/ui/ShareSheet.tsx). */
  onShare: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  /** Opens one of the shared popovers (more, sleep, timing) above a button. */
  onPopover: (name: "more" | "sleep" | "timing", at: Element) => void;
  /** Clicking the art opens the floating player card. */
  onOpenPlayer: (from: HTMLElement) => void;
}

export const VideoBar = memo(function VideoBar(p: VideoBarProps) {
  const { ws, settings, sessions, collapsed } = p;
  const track = ws?.track ?? null;
  const own = ws?.mode === "wallsong";
  const durationMs = track?.durationMs ?? 0;
  const service = activeService(settings, ws, sessions);
  const videos = (ws?.videos ?? []).slice(0, 7);
  const like = useLike(settings, ws);
  const volume = useVolume(ws);

  const fill = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; text: string } | null>(null);
  const drawFill = () => {
    if (fill.current) fill.current.style.transform = `scaleX(${seekBar.fraction().toFixed(4)})`;
  };
  const seekBar = useSeekBar(
    ws,
    (x, f) => setHover(x === null ? null : { x, text: `${formatTime(f * durationMs)} / ${formatTime(durationMs)}` }),
    () => drawFill(),
  );
  const barFraction = seekBar.fraction;
  // The line moves under a pixel a second for most songs: a few updates a second look the
  // same as 30 and spare the compositor; a drag redraws at once (above).
  useEffect(
    () =>
      subscribeFrame(() => {
        if (fill.current) fill.current.style.transform = `scaleX(${barFraction().toFixed(4)})`;
      }, PROGRESS_FPS),
    [barFraction],
  );

  return (
    <div className={`vu-dock${collapsed ? " collapsed" : ""}`}>
      <div className="vu-iconrow">
        <div className="vu-iconrow-left">
          {p.searchOpen ? (
            <label className="vu-search vu-glass search-pill" data-hit>
              <Icon name="search" size={14} />
              <input
                ref={p.inputRef}
                value={p.query}
                spellCheck={false}
                onChange={(e) => p.onQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && p.onSubmit()}
                aria-label="Search YouTube Music"
              />
            </label>
          ) : (
            own &&
            videos.length > 1 && (
              <div className="vu-dots" data-hit>
                {videos.map((v, i) => (
                  <button
                    key={v.videoId ?? i}
                    className={i === ws?.videoIndex ? "on" : ""}
                    title={`${v.title}${v.artists.length ? ` · ${v.artists.join(", ")}` : ""}`}
                    onClick={() => command({ type: "pickVideo", index: i })}
                  />
                ))}
              </div>
            )
          )}
        </div>
        {/* Collapsed, only the collapse button catches the mouse. */}
        <div className="vu-iconrow-right" data-hit={collapsed ? undefined : true}>
          <button className={`vu-ib${p.searchOpen ? " on" : ""}`} title="Search (Ctrl+Alt+Space)" onClick={p.onOpenSearch}>
            <Icon name="search" />
          </button>
          <button className="vu-ib" title="Share Wallsong" aria-label="Share Wallsong" onClick={p.onShare}>
            <Icon name="share" />
          </button>
          <button className="vu-ib" title="Settings" onClick={p.onOpenSettings}>
            <Icon name="gearCircle" />
          </button>
          <button className="vu-ib" title="Clean view (Ctrl+Alt+H)" aria-label="Clean view" onClick={p.onCleanView}>
            <Icon name="eyeOff" />
          </button>
          <button className="vu-ib vu-collapse" data-hit={collapsed ? true : undefined} title={collapsed ? "Show everything (Ctrl+Alt+Space)" : "Just the player bar"} onClick={p.onCollapse}>
            <Icon name={collapsed ? "expand" : "collapse"} />
          </button>
        </div>
      </div>

      <div className="vu-bar vu-glass" data-hit>
        <button className="vu-source pop-trigger" title="Where music comes from" onClick={() => p.setOpen((o) => (o === "source" ? null : "source"))}>
          <ServiceIcon id={service ?? "auto"} size="var(--src)" />
        </button>
        <button className="vu-ib vu-ctl" onClick={() => command({ type: "previous" })} disabled={!track} title="Previous">
          <Icon name="prev" />
        </button>
        <button className="vu-ib vu-ctl vu-play" onClick={() => command({ type: "toggle" })} disabled={!track} title={ws?.playing ? "Pause" : "Play"}>
          <Icon name={ws?.playing ? "pause" : "play"} />
        </button>
        <button className="vu-ib vu-ctl" onClick={() => command({ type: "next" })} disabled={!track} title="Next">
          <Icon name="next" />
        </button>
        <button
          className={`vu-ib${ws?.repeat && ws.repeat !== "off" ? " on" : " dim"}`}
          onClick={() => command({ type: "repeat" })}
          disabled={!own}
          title={ws?.repeat === "one" ? "Repeating this song" : ws?.repeat === "all" ? "Repeating up next" : "Repeat"}
        >
          <Icon name={ws?.repeat === "one" ? "repeatOne" : "repeat"} />
        </button>

        <button className="vu-art" onClick={(e) => track && p.onOpenPlayer(e.currentTarget)} disabled={!track} title="Open the player">
          <TrackArt track={track} size="var(--bar-art)" />
        </button>
        <span className="vu-now">
          <span className="vu-now-title">{track?.title ?? "Not Playing"}</span>
          <span className="vu-now-sub">{track ? track.artists.join(", ") : "Play something in Music"}</span>
        </span>

        {like.show && (
          <button className={`vu-ib${like.liked ? " on" : ""}`} onClick={like.toggle} disabled={like.disabled} title={like.title}>
            <Icon name={like.liked ? "heartFill" : "heart"} />
          </button>
        )}
        {/* Always on: besides the song's items, its menu has Clean view and Quit Wallsong. */}
        <button className="vu-ib pop-trigger" onClick={(e) => p.onPopover("more", e.currentTarget)} title="More">
          <Icon name="more" />
        </button>
        <button
          className={`vu-ib${settings.lyrics.visible ? " on" : " dim"}`}
          onClick={() => void saveSettings({ lyrics: { visible: !settings.lyrics.visible } })}
          title={settings.lyrics.visible ? "Hide lyrics" : "Show lyrics"}
        >
          <Icon name="lyrics" />
        </button>
        <button
          className={`vu-ib${settings.video.enabled ? " on" : " dim"}`}
          onClick={() => void saveSettings({ video: { enabled: !settings.video.enabled } })}
          title={settings.video.enabled ? "Visualiser instead of the video" : "Music video"}
        >
          <Icon name="video" />
        </button>
        <button className={`vu-ib pop-trigger${ws?.sleepAt != null ? " on" : ""}`} onClick={(e) => p.onPopover("sleep", e.currentTarget)} title="Sleep timer">
          <Icon name="moon" />
        </button>
        <span className={`vu-volume${volume.enabled ? "" : " off"}`} title={volume.title} onWheel={volume.onWheel}>
          <input
            type="range"
            min={0}
            max={100}
            value={volume.muted ? 0 : volume.value}
            disabled={!volume.enabled}
            style={{ "--v": `${volume.muted ? 0 : volume.value}%` } as CSSProperties}
            onChange={(e) => volume.set(Number(e.target.value))}
            aria-label={volume.title}
          />
          <button className="vu-ib" disabled={!volume.enabled} onClick={volume.toggleMute} title={volume.muted || volume.value === 0 ? "Unmute" : "Mute"}>
            <Icon name={volume.muted || volume.value === 0 ? "volumeOff" : "speaker"} />
          </button>
        </span>

        <div
          className={`vu-progress${seekBar.className}`}
          title={seekBar.seekable ? undefined : seekBar.title}
          {...seekBar.bind}
          onPointerLeave={(e) => !e.currentTarget.hasPointerCapture(e.pointerId) && setHover(null)}
          onLostPointerCapture={() => setHover(null)}
        >
          <i className="vu-progress-track" />
          <i ref={fill} className="vu-progress-fill" />
          {hover && durationMs > 0 && (
            <span className="vu-progress-time" style={{ left: hover.x }}>
              {hover.text}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

// ---------- source menu ----------

export function SourceMenu({
  settings,
  sessions,
  onPick,
}: {
  settings: Settings;
  sessions: SessionInfo[];
  onPick: (source: string, service: ServiceId | null) => void;
}) {
  const row = (key: string, source: string, label: string, icon: React.ReactNode, service: ServiceId | null) => (
    <button key={key} className={`vu-src-row${settings.source === source ? " on" : ""}`} onClick={() => onPick(source, service)}>
      {icon}
      <span>{label}</span>
      {settings.source === source && <Icon name="check" size={14} />}
    </button>
  );
  return (
    <div className="vu-source-menu vu-glass" data-hit role="menu">
      {SERVICES.map((s) => row(s.id, s.source, s.name, <ServiceIcon id={s.id} size="var(--src)" />, s.id))}
      {row("auto", "auto", "Automatic", <ServiceIcon id="auto" size="var(--src)" />, null)}
      <hr />
      {row("wallsong", "wallsong", "Wallsong only", <ServiceIcon id="ytmusic" size="var(--src)" />, null)}
      {sessions.map((s) =>
        row(`app-${s.id}`, s.id, s.playing && s.title ? `${s.name} · ${s.title}` : s.name, <span className="svc-icon svc-app" style={{ width: "var(--src)", height: "var(--src)" }}>{s.name.slice(0, 1)}</span>, null),
      )}
    </div>
  );
}

// ---------- search results ----------

/** "Song · Artist", "Album · Artist", "Artist"; no dot when YouTube gave no artist. */
const kindLabel = (item: MusicItem) => {
  if (item.kind === "artist") return "Artist";
  const kind = item.kind === "album" ? "Album" : item.kind === "video" ? "Video" : "Song";
  const by = byline(item);
  return by ? `${kind} · ${by}` : kind;
};

/** Rows of tiles scroll sideways with the mouse wheel. */
function SideScroll({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  return (
    <div ref={ref} className={`vu-side ${className}`}>
      {children}
    </div>
  );
}

function Tile({ item, onPick }: { item: MusicItem; onPick: (item: MusicItem, from: HTMLElement) => void }) {
  return (
    <button className="vu-tile" onClick={(e) => onPick(item, e.currentTarget.querySelector(".art") ?? e.currentTarget)} title={item.title}>
      <Art src={item.thumbnail} size="var(--tile)" round={item.kind === "artist"} />
      <span className="vu-tile-title">{item.title}</span>
      <span className="vu-tile-sub">{kindLabel(item)}</span>
    </button>
  );
}

export function SearchCard({
  results,
  searching,
  error,
  leaving,
  onPick,
}: {
  results: SearchResults | null;
  searching: boolean;
  error: string | null;
  leaving: boolean;
  onPick: (item: MusicItem, from: HTMLElement) => void;
}) {
  if (!results && !searching && !error) return null;
  const seen = new Set<string>();
  const top = [results?.top, ...(results?.songs ?? []), ...(results?.albums ?? []), ...(results?.artists ?? [])]
    .filter((i): i is MusicItem => !!i)
    .filter((i) => {
      const key = i.videoId ?? i.browseId ?? i.title;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3);
  return (
    <section className={`vu-results vu-glass${leaving ? " leaving" : ""}`} data-hit>
      {error && <p className="vu-results-note">{error}</p>}
      {!results && searching && <p className="vu-results-note">Searching…</p>}
      {results && (
        <>
          {top.length > 0 && (
            <>
              <h3>Top Results</h3>
              <div className="vu-top">
                {top.map((i) => (
                  <Tile key={i.videoId ?? i.browseId ?? i.title} item={i} onPick={onPick} />
                ))}
              </div>
            </>
          )}
          {results.artists.length > 0 && (
            <>
              <h3>Artists</h3>
              <SideScroll>
                {results.artists.map((a) => (
                  <button key={a.browseId ?? a.title} className="vu-artist" onClick={(e) => onPick(a, e.currentTarget.querySelector(".art") ?? e.currentTarget)}>
                    <Art src={a.thumbnail} size="var(--tile)" round />
                    <span>{a.title}</span>
                  </button>
                ))}
              </SideScroll>
            </>
          )}
          {results.songs.length > 0 && (
            <>
              <h3>Songs</h3>
              <div className="vu-songs">
                {results.songs.map((s) => (
                  <button key={s.videoId ?? s.title} className="vu-song" onClick={(e) => onPick(s, e.currentTarget.querySelector(".art") ?? e.currentTarget)}>
                    <Art src={s.thumbnail} size="var(--row-art)" />
                    <span className="vu-row-text">
                      <span className="vu-row-title">{s.title}</span>
                      <span className="vu-row-sub">{byline(s)}</span>
                    </span>
                    <span className="vu-song-time">{s.duration ?? ""}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {results.albums.length > 0 && (
            <>
              <h3>Albums</h3>
              <CoverFlow albums={results.albums} onPlay={(item, from) => onPick(item, from)} />
            </>
          )}
          {results.videos.length > 0 && (
            <>
              <h3>Videos</h3>
              <SideScroll>
                {results.videos.map((v) => (
                  <Tile key={v.videoId ?? v.title} item={v} onPick={onPick} />
                ))}
              </SideScroll>
            </>
          )}
        </>
      )}
    </section>
  );
}

// ---------- album cover flow ----------

/** Five covers in view: the selected one flat in a blue glass frame, the others turned away. */
export function CoverFlow({ albums, onPlay }: { albums: MusicItem[]; onPlay: (item: MusicItem, from: HTMLElement) => void }) {
  const [index, setIndex] = useState(0);
  const [page, setPage] = useState<{ id: string; page: AlbumPage | null; error: string | null } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const move = useCallback((d: number) => setIndex((i) => Math.max(0, Math.min(albums.length - 1, i + d))), [albums.length]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      move(Math.sign(e.deltaY || e.deltaX));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [move]);

  // The selected album's tracks open below it.
  const selected = albums[index];
  useEffect(() => {
    const id = selected?.browseId;
    if (!id) return setPage(null);
    let live = true;
    setPage({ id, page: null, error: null });
    const t = window.setTimeout(() => {
      api
        .album(id)
        .then((p) => live && setPage({ id, page: p, error: null }))
        .catch((e) => live && setPage({ id, page: null, error: String(e) }));
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [selected?.browseId]);

  return (
    <div className="vu-flow-wrap">
      <div
        ref={box}
        className="vu-flow"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") move(1);
          else if (e.key === "ArrowLeft") move(-1);
        }}
      >
        {albums.map((a, i) => {
          const d = i - index;
          if (Math.abs(d) > 2) return null;
          return (
            <button
              key={a.browseId ?? a.title}
              className={`vu-cover${d === 0 ? " center" : ""}`}
              // Side covers overlap by 30%, turn 40° towards the middle, and shrink to 0.92 then 0.85.
              style={{
                transform: `translateX(${d * 70}%) rotateY(${d === 0 ? 0 : d > 0 ? 40 : -40}deg) scale(${[1, 0.92, 0.85][Math.abs(d)]})`,
                zIndex: 10 - Math.abs(d),
              }}
              onClick={() => (d === 0 ? undefined : setIndex(i))}
              title={a.title}
            >
              <Art src={a.thumbnail} size="100%" />
              <span className="vu-cover-strip">
                <b>{a.title}</b>
                <span>{[a.year, a.subtitle?.split(" • ")[0] ?? "Album"].filter(Boolean).join(" · ")}</span>
              </span>
            </button>
          );
        })}
      </div>
      {page?.page && (
        <div className="vu-songs vu-flow-tracks">
          {page.page.tracks.map((t, i) => (
            <button key={t.videoId ?? i} className="vu-song" onClick={(e) => onPlay(t, e.currentTarget)}>
              <span className="vu-track-no">{i + 1}</span>
              <span className="vu-row-text">
                <span className="vu-row-title">{t.title}</span>
                <span className="vu-row-sub">{byline(t)}</span>
              </span>
              <span className="vu-song-time">{t.duration ?? ""}</span>
            </button>
          ))}
        </div>
      )}
      {page?.error && <p className="vu-results-note">{page.error}</p>}
    </div>
  );
}

// ---------- "Starting on" card ----------

export interface Starting {
  key: number;
  title: string;
  artist: string;
  art: string | null;
  service: ServiceId | null;
  serviceName: string;
}

/** Slides in when a song is picked or starts, fades out once it's playing. */
export function StartingCard({ starting, ws, onDone }: { starting: Starting; ws: WsState | null; onDone: () => void }) {
  const [out, setOut] = useState(false);
  const started = useRef(Date.now());
  const playingNow = !!ws?.playing && !!ws.track && ws.track.title === starting.title;
  useEffect(() => {
    // Gone once playback starts (after at least a beat on screen), or after 8 s whatever happens.
    const wait = playingNow ? Math.max(0, 1200 - (Date.now() - started.current)) : 8000;
    const t = window.setTimeout(() => setOut(true), wait);
    return () => window.clearTimeout(t);
  }, [playingNow]);
  useEffect(() => {
    if (!out) return;
    const t = window.setTimeout(onDone, 300);
    return () => window.clearTimeout(t);
  }, [out, onDone]);
  return (
    <div className={`vu-starting${out ? " out" : ""}`} key={starting.key}>
      <Art src={starting.art} size="var(--start-art)" className="vu-starting-art" />
      <span className="vu-starting-title">{starting.title}</span>
      <span className="vu-starting-sub">{starting.artist}</span>
      <span className="vu-starting-pill">
        {starting.service ? <ServiceIcon id={starting.service} size="1.15em" /> : <i className="live-dot" />}
        Starting on {starting.serviceName}
      </span>
    </div>
  );
}

export { serviceById };
