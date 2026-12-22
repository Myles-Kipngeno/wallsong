import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { call, on, send } from "../lib/bus";
import type { GlassPiece } from "../lib/glass";
import { setFramePaused } from "../lib/frame";
import { inTauri } from "../lib/native";
import { usePalette } from "../lib/palette";
import { useTrackArt } from "../lib/songArt";
import { saveSettings, useSettings, type DockItem } from "../lib/settings";
import { useUpdateState } from "../lib/updater";
import { CLEAN_FADE_MS, readCleanView, writeCleanView } from "../lib/cleanView";
import { quitWallsong, useOnStage } from "../lib/lifecycle";
import type { ShareSong } from "../lib/share";
import { ShareSheet } from "../ui/ShareSheet";
import type { AlbumPage, ArtistPage, MusicItem, SearchResults } from "../lib/types";
import { AlbumView, ArtistView, SearchView } from "./Browse";
import { Dock, saveDockItems, type DockPlace } from "./Dock";
import { ContinuePlaying, NowStarting } from "./Library";
import { anchorOf, ContextMenu, Floating, type Anchor, type MenuEntry } from "./menus";
import { cardSpot, FloatingPlayer, MINI_MARGIN, playerMenu, useLyricLine, type OverlayCmd } from "./PlayerCard";
import { IconRow } from "./PlayerBar";
import { MorePopover, SleepPopover, SourcePopover, TimingPopover, VolumePopover } from "./popovers";
import { SettingsPanel } from "./SettingsPanel";
import { Icon } from "./icons";
import { api, command, useSessions, useWorkArea, useWs } from "./shared";
import { SHELF, SHELF_ZONE, shelfOn } from "../lib/shelfLayout";
import { Shelf, shelfHoldsFocus } from "./Shelf";
import { SearchCard, SongList, SourceMenu, StartingCard, VideoBar, type Starting } from "./VideoUi";
import { activeService, playsInWallsong, serviceById, sourceName, type ServiceId } from "./services";
import type { ControlsPopover } from "./tiles/ControlsTile";
import "./overlay.css";

type View =
  | { kind: "search" }
  | { kind: "artist"; browseId: string; name: string }
  | { kind: "album"; browseId: string; name: string }
  | { kind: "settings"; section?: string };

/** What's open on the control layer, besides the centre card. Only one at a time. */
export type Open =
  | null
  | "source" | "more" | "timing" | "sleep" | "volume" // player popovers
  | "list" //                                             Continue Playing dropdown
  | "suggestions"
  | "desktop" //                                          the Dock's Desktop panel
  | "addTile" //                                          Edit Dock's "+" picker
  | "dockMenu" | "pinMenu" | "playerMenu" //              right-click menus
  | "shelf"; //                                           an open stack on the desktop shelf, or its item menu

const SEARCH_DEBOUNCE_MS = 250;
const SUGGEST_DEBOUNCE_MS = 100;
/** Clicks on these don't close what's open: the open piece itself, and the buttons that toggle it. */
const KEEPS_OPEN = ".popover, .pop-trigger, .continue-menu, .suggestions, .search-pill, .context-menu, .floating-pop, .dk-panel, .dk-picker, .vu-source-menu, .sh-keep";
/** The popovers that float: from the player menu, the card's buttons, or the Dock's Controls tile. */
const POPOVERS = ["source", "timing", "sleep", "volume", "more"] as const;
type PopoverName = (typeof POPOVERS)[number];
const isPopover = (o: Open): o is PopoverName => POPOVERS.includes(o as PopoverName);
/** Where a floating popover points, and whether its volume slider stands upright (the card's). */
type PopAt = Anchor & { upright: boolean };
/** A saved "card open" comes back at startup only if a song starts playing within this long. */
const CARD_RESTORE_MS = 5000;
/** Menus and popovers close by themselves after this long without a touch (the desktop has no Esc). */
const MENU_IDLE_MS = 8000;
/** How long the controls fade in at start-up and out on quit (the curtain's pace, src/ui/Curtain.tsx). */
const STAGE_FADE_MS = 420;

/**
 * Tells the core where the clickable pieces are (anything marked data-hit), so the
 * mouse passes through to the desktop everywhere else. Returns `reportNow` for
 * changes that can't wait for the next tick (opening or closing something).
 */
/**
 * Glass pieces of the player bar layout, in this window's CSS px. Pieces inside the tilted song
 * list are left out: their on-screen shape isn't a rectangle.
 */
function glassPieces(): GlassPiece[] {
  const out: GlassPiece[] = [];
  document.querySelectorAll<HTMLElement>(".vu-glass, .vu-starting, .sh-glass").forEach((el) => {
    if (el.closest(".vu-list-tilt")) return;
    const css = getComputedStyle(el);
    if (css.visibility === "hidden" || css.display === "none" || Number(css.opacity) < 0.05) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    // Book style turns the player bar's glass light (the shelf keeps its own dark glass).
    const light = !!el.closest(".overlay.paper") && !el.classList.contains("sh-glass");
    out.push({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), radius: css.borderRadius, blur: el.classList.contains("vu-starting") ? 30 : 24, light });
  });
  return out;
}

function useHitRegions(): () => void {
  const last = useRef("");
  const lastGlass = useRef("");
  const rafId = useRef<number | null>(null);

  const reportNow = useCallback(() => {
    if (!inTauri) return;
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
    // Nothing in a faded layer catches the mouse (clean view, start-up, quitting).
    const rects = [...document.querySelectorAll<HTMLElement>("[data-hit]")]
      .filter((el) => !el.closest(".ov-faded"))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => [Math.floor(r.left), Math.floor(r.top), Math.ceil(r.width), Math.ceil(r.height)]);
    const key = JSON.stringify(rects);
    if (key !== last.current) {
      last.current = key;
      void call("overlay_regions", { rects }).catch(() => {});
    }
    // The glass pieces: the wallpaper blurs what's under them (this window can't see it).
    const glass = glassPieces();
    const glassKey = JSON.stringify(glass);
    if (glassKey !== lastGlass.current) {
      lastGlass.current = glassKey;
      send<GlassPiece[]>("glass", glass);
    }
  }, []);

  const scheduleReport = useCallback(() => {
    if (rafId.current !== null) return;
    rafId.current = requestAnimationFrame(() => {
      rafId.current = null;
      reportNow();
    });
  }, [reportNow]);

  useEffect(() => {
    if (!inTauri) return;
    reportNow();

    const ro = new ResizeObserver(scheduleReport);
    const observeHits = () => {
      ro.disconnect();
      ro.observe(document.body);
      document.querySelectorAll<HTMLElement>("[data-hit]").forEach((el) => ro.observe(el));
    };
    observeHits();

    const mo = new MutationObserver((records) => {
      // Progress and slider fills restyle themselves many times a second and never move hit boxes.
      if (
        records.every(
          (r) =>
            r.type === "attributes" &&
            r.attributeName === "style" &&
            ((r.target as Element).closest?.(".vu-progress") || (r.target as Element).tagName === "INPUT"),
        )
      )
        return;
      if (records.some((r) => r.type === "childList" || r.attributeName === "data-hit")) {
        observeHits();
      }
      scheduleReport();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "data-hit"] });

    document.body.addEventListener("transitionend", scheduleReport);
    // Menus and cards rise into place; measure them where they end up.
    document.body.addEventListener("animationend", scheduleReport);
    window.addEventListener("resize", scheduleReport);

    return () => {
      if (rafId.current !== null) cancelAnimationFrame(rafId.current);
      mo.disconnect();
      ro.disconnect();
      document.body.removeEventListener("transitionend", scheduleReport);
      document.body.removeEventListener("animationend", scheduleReport);
      window.removeEventListener("resize", scheduleReport);
    };
  }, [reportNow, scheduleReport]);

  return reportNow;
}

/** Whether the wallpaper shows Book's paper page; asks once, then follows its announcements. */
function usePaperStage(): boolean {
  const [paper, setPaper] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on<boolean>("stage-paper", (p) => setPaper(p === true)).then((u) => {
      if (disposed) return u();
      off = u;
      send("stage-paper?", null);
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return paper;
}

/** The control layer: the Dock (or the player bar), song list, search and pages, settings. */
export default function Overlay() {
  const ws = useWs();
  const settings = useSettings();
  const updateState = useUpdateState();
  const sessions = useSessions();
  const workArea = useWorkArea();
  const lyric = useLyricLine();
  // Album colours only from real song art, as on the wallpaper (lib/songArt.ts).
  const trackArt = useTrackArt(ws?.track);
  const [c1, c2, c3] = usePalette(trackArt);
  /** The tile (or bar art) the player card grows out of when it opens. */
  const [playerFrom, setPlayerFrom] = useState<HTMLElement | null>(null);
  const [stack, setStack] = useState<View[]>([]);
  const [open, setOpen] = useState<Open>(null);
  /** Where a right-click menu was opened, and for which pin. */
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; pin?: Extract<DockItem, { type: "pin" }> } | null>(null);
  /** Where a floating popover points (null: inline in the player bar). */
  const [popAnchor, setPopAnchor] = useState<PopAt | null>(null);
  /** Startup: the card stays closed until a song is playing (see CARD_RESTORE_MS). */
  const [cardHeld, setCardHeld] = useState(true);
  const [editing, setEditing] = useState(false);
  const collapsed = settings.controls.listCollapsed;
  const dockMode = settings.controls.bottom === "dock";
  // Book style's paper page is up (not over a video): the player bar's pieces turn light with
  // dark ink. The wallpaper says when (usePaperAnnounce in src/wallpaper/Wallpaper.tsx).
  const paper = usePaperStage();
  // Clean view: the whole layer fades away, leaving the lyrics or the video (src/lib/cleanView.ts).
  // Everything that switches it comes here; the wallpapers follow the "clean-view" announcement.
  const [clean, setClean] = useState(readCleanView);
  const cleanRef = useRef(clean);
  cleanRef.current = clean;
  const setCleanView = useCallback((next: boolean) => {
    writeCleanView(next);
    setClean(next);
    send("clean-view", next);
    void call("clean_view_changed", { on: next }).catch(() => {});
  }, []);
  // Not before the wallpaper has faded in at start-up, nor while Wallsong fades out.
  const onStage = useOnStage();
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [artist, setArtist] = useState<{ page: ArtistPage | null; loading: boolean; error: string | null }>({ page: null, loading: false, error: null });
  const [album, setAlbum] = useState<{ page: AlbumPage | null; loading: boolean; error: string | null }>({ page: null, loading: false, error: null });
  const input = useRef<HTMLInputElement>(null);
  const searchToken = useRef(0);
  const artistToken = useRef(0);
  const albumToken = useRef(0);
  const lastSearched = useRef("");

  const reportNow = useHitRegions();
  /** The player bar (video) layout: the new glass UI. */
  const barMode = !dockMode;
  /** The "Starting on" card, the picked search result flying to it, and short notices. */
  const [starting, setStarting] = useState<Starting | null>(null);
  const [flyer, setFlyer] = useState<{ src: string | null; from: DOMRect; to: { x: number; y: number; scale: number } | null } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const showToast = useCallback((text: string) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const view = stack[stack.length - 1] ?? null;
  const searchOpen = view?.kind === "search" || (stack.some((v) => v.kind === "search") && view?.kind !== "settings");
  // Whether the open piece is actually on screen (a late reply or a vanished track can leave it with nothing to show).
  const openShown =
    open === "suggestions"
      ? searchOpen && suggestions.length > 0
      : open === "list"
        ? !collapsed
        : open === "more"
          ? true
          : open === "desktop"
            ? dockMode
            : open === "addTile"
              ? dockMode && editing
              : open === "dockMenu" || open === "pinMenu" || open === "playerMenu"
                ? menuAt !== null
                : open !== null;
  const anythingOpen = openShown || view !== null;

  // Never keep an invisible menu "open": its scrim would swallow clicks meant for the desktop.
  useEffect(() => {
    if (open !== null && !openShown) setOpen(null);
  }, [open, openShown]);

  // A popover opened from the player menu floats; once it closes, the bar's own popovers sit inline again.
  useEffect(() => {
    if (!isPopover(open)) setPopAnchor(null);
  }, [open]);

  const push = useCallback((v: View) => setStack((s) => [...s.filter((x) => x.kind !== v.kind || x.kind === "artist" || x.kind === "album"), v].slice(-6)), []);
  const close = useCallback(() => setStack([]), []);
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  /** Closes every menu, popover and card. */
  const closeAll = useCallback(() => {
    setOpen(null);
    setStack([]);
    input.current?.blur();
  }, []);

  // Re-measure as soon as something opens or closes: the scrim must catch the very
  // next click, and after closing, clicks must reach the desktop again at once.
  useLayoutEffect(() => {
    reportNow();
  }, [open, stack, anythingOpen, editing, clean, onStage, reportNow]);

  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const barModeRef = useRef(barMode);
  barModeRef.current = barMode;
  const openSearch = useCallback(() => {
    // Collapsed to just the bar, or clean view: Ctrl+Alt+Space (or search) brings everything back.
    if (collapsedRef.current) void saveSettings({ controls: { listCollapsed: false } });
    if (cleanRef.current) setCleanView(false);
    setOpen(null);
    setStack((s) => (s[s.length - 1]?.kind === "search" ? s : [{ kind: "search" }]));
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  }, [setCleanView]);
  const openSettings = useCallback(
    (section?: string) => {
      if (cleanRef.current) setCleanView(false);
      setOpen(null);
      setStack([{ kind: "settings", section }]);
    },
    [setCleanView],
  );

  // The share sheet (src/ui/ShareSheet.tsx): the song playing, and the line being sung, when it opens.
  const [share, setShare] = useState<{ open: boolean; song: ShareSong | null }>({ open: false, song: null });
  const shareFrom = useRef({ track: ws?.track ?? null, line: lyric.text });
  shareFrom.current = { track: ws?.track ?? null, line: lyric.text };
  const openShare = useCallback(() => {
    const { track, line } = shareFrom.current;
    const text = line.replace(/\s+/g, " ").trim();
    setShare({ open: true, song: track?.title ? { title: track.title, artist: track.artists.join(", "), album: track.album ?? "", line: text || undefined } : null });
  }, []);
  const closeShare = useCallback(() => setShare((s) => ({ ...s, open: false })), []);

  // Tray menu and Ctrl+Alt+Space.
  useEffect(() => {
    const offs: Array<() => void> = [];
    let disposed = false;
    const keep = (u: () => void) => (disposed ? u() : offs.push(u));
    on("open-search", openSearch).then(keep);
    on("open-settings", () => openSettings()).then(keep);
    on("wallsong-share", () => openShare()).then(keep);
    on<{ covered: boolean }>("visibility", (v) => setFramePaused(v.covered)).then(keep);
    return () => {
      disposed = true;
      offs.forEach((o) => o());
    };
  }, [openSearch, openSettings, openShare]);

  // Clean view: the tray item and Ctrl+Alt+H switch it; a double-click on the bare desktop brings
  // the controls back. The core gets the starting state (tray tick, double-click watch).
  useEffect(() => {
    void call("clean_view_changed", { on: cleanRef.current }).catch(() => {});
    const offs: Array<() => void> = [];
    let disposed = false;
    const keep = (u: () => void) => (disposed ? u() : offs.push(u));
    on("toggle-clean-view", () => setCleanView(!cleanRef.current)).then(keep);
    on("show-controls", () => setCleanView(false)).then(keep);
    return () => {
      disposed = true;
      offs.forEach((o) => o());
    };
  }, [setCleanView]);
  // Going clean folds away whatever was open.
  useEffect(() => {
    if (clean) closeAll();
  }, [clean, closeAll]);

  // Menus close on a press outside Wallsong's pieces ("wallsong:outside-press", from the scrim),
  // on any other press (onPointerDownCapture below), and after MENU_IDLE_MS untouched.
  const menuOpen = open !== null && open !== "suggestions" && open !== "desktop" && open !== "addTile" && open !== "shelf";
  useEffect(() => {
    if (!menuOpen) return;
    let idle = window.setTimeout(() => setOpen(null), MENU_IDLE_MS);
    const touched = () => {
      window.clearTimeout(idle);
      idle = window.setTimeout(() => setOpen(null), MENU_IDLE_MS);
    };
    const outside = () => setOpen(null);
    const events = ["pointermove", "pointerdown", "wheel", "keydown"] as const;
    events.forEach((e) => window.addEventListener(e, touched, { passive: true }));
    window.addEventListener("wallsong:outside-press", outside);
    return () => {
      window.clearTimeout(idle);
      events.forEach((e) => window.removeEventListener(e, touched));
      window.removeEventListener("wallsong:outside-press", outside);
    };
  }, [menuOpen, open]);

  // Esc closes a menu, then leaves Edit Dock, then goes back, then closes the card.
  // Switching to another app folds everything away.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (open) setOpen(null);
      else if (editing) setEditing(false);
      else if (stack.length > 1) back();
      else {
        close();
        input.current?.blur();
      }
    };
    // The shelf's Windows context menu takes the focus while it's up; the shelf stays open for it.
    const onBlur = () => {
      if (!shelfHoldsFocus()) closeAll();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, editing, stack.length, back, close, closeAll]);

  const runSearch = useCallback((q: string) => {
    const text = q.trim();
    if (text.length < 2) return;
    lastSearched.current = text;
    const token = ++searchToken.current;
    setSearching(true);
    setSearchError(null);
    setSuggestions([]);
    setOpen((o) => (o === "suggestions" ? null : o));
    api
      .search(text)
      .then((r) => token === searchToken.current && setResults(r))
      .catch((e) => token === searchToken.current && setSearchError(String(e)))
      .finally(() => token === searchToken.current && setSearching(false));
  }, []);

  // Search as you type, after a short pause; suggestions a little sooner.
  useEffect(() => {
    const text = query.trim();
    if (text.length < 2 || text === lastSearched.current) return;
    const s = setTimeout(() => {
      // The player bar layout goes straight to results; suggestions are the Dock's.
      if (barModeRef.current) return;
      api
        .suggest(text)
        .then((r) => {
          const list = r.queries.filter((x) => x.toLowerCase() !== text.toLowerCase());
          setSuggestions(list);
          // Show them unless another menu is open.
          setOpen((o) => (list.length > 0 ? (o ?? "suggestions") : o === "suggestions" ? null : o));
        })
        .catch(() => setSuggestions([]));
    }, SUGGEST_DEBOUNCE_MS);
    const id = setTimeout(() => runSearch(text), SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(s);
      clearTimeout(id);
    };
  }, [query, runSearch]);

  const openArtist = useCallback(
    (browseId: string, name: string) => {
      const token = ++artistToken.current;
      push({ kind: "artist", browseId, name });
      setArtist({ page: null, loading: true, error: null });
      api
        .artist(browseId)
        .then((page) => token === artistToken.current && setArtist({ page, loading: false, error: null }))
        .catch((e) => token === artistToken.current && setArtist({ page: null, loading: false, error: String(e) }));
    },
    [push],
  );

  const openAlbum = useCallback(
    (browseId: string, name: string) => {
      const token = ++albumToken.current;
      push({ kind: "album", browseId, name });
      setAlbum({ page: null, loading: true, error: null });
      api
        .album(browseId)
        .then((page) => token === albumToken.current && setAlbum({ page, loading: false, error: null }))
        .catch((e) => token === albumToken.current && setAlbum({ page: null, loading: false, error: String(e) }));
    },
    [push],
  );

  const openItem = useCallback(
    (item: MusicItem) => {
      if (item.videoId && (item.kind === "song" || item.kind === "video" || item.kind === "episode")) {
        // Get out of the way so the video and the "now starting" card show.
        command({ type: "play", item });
        close();
      } else if (item.browseId && item.kind === "artist") {
        openArtist(item.browseId, item.title);
      } else if (item.browseId) {
        openAlbum(item.browseId, item.title);
      } else if (item.videoId) {
        command({ type: "play", item });
        close();
      }
    },
    [openArtist, openAlbum, close],
  );

  // ---------- the player bar layout: picking a result, the "Starting on" card ----------

  const serviceLabel = (id: ServiceId | null) => (id ? serviceById(id).name : sourceName(settings, sessions));

  /**
   * A search result was picked. Wallsong sources (YouTube Music, Automatic, Wallsong only) play
   * it here; any other service opens its own search for "<title> <artist>" and is followed.
   * Either way the tile flies to the centre, the card fades, and the "Starting on" card shows.
   */
  const pickResult = useCallback(
    (item: MusicItem, from: HTMLElement) => {
      const playable = !!item.videoId && item.kind !== "artist" && item.kind !== "album";
      if (!playable) return openItem(item);
      const inWallsong = playsInWallsong(settings.source);
      const service: ServiceId | null = inWallsong ? "ytmusic" : activeService(settings, ws, sessions);
      if (inWallsong) command({ type: "play", item });
      else if (service) {
        const query = `${item.title} ${item.artists[0] ?? ""}`.trim();
        void call("open_service", { service, query, ifClosed: false }).catch(() => {});
        showToast(`Opening in ${serviceById(service).name}`);
      }
      const r = from.getBoundingClientRect();
      const stage = document.querySelector(".overlay")?.getBoundingClientRect();
      const css = getComputedStyle(document.querySelector(".overlay") ?? document.body);
      const sx = parseFloat(css.getPropertyValue("--X")) + 0.55 * parseFloat(css.getPropertyValue("--W"));
      const sy = parseFloat(css.getPropertyValue("--Y")) + 0.58 * parseFloat(css.getPropertyValue("--H"));
      setFlyer({ src: item.thumbnail, from: r, to: stage ? { x: sx - (r.left + r.width / 2), y: sy - (r.top + r.height / 2), scale: 2 } : null });
      setLeaving(true);
      window.setTimeout(() => {
        setFlyer(null);
        setLeaving(false);
        close();
        setStarting({ key: Date.now(), title: item.title, artist: item.artists.join(", "), art: item.thumbnail, service, serviceName: serviceLabel(service) });
      }, 250);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings, ws, sessions, openItem, close, showToast],
  );

  const pickSource = (source: string, service: ServiceId | null) => {
    void saveSettings({ source });
    setOpen(null);
    // Not running yet: open its app, or its site.
    if (service && service !== "ytmusic") void call("open_service", { service, query: null, ifClosed: true }).catch(() => {});
  };

  const goToArtist = useCallback(
    (name: string) => {
      api
        .search(name)
        .then((r) => {
          const hit = r.top?.kind === "artist" ? r.top : r.artists[0];
          if (hit?.browseId) openArtist(hit.browseId, hit.title);
        })
        .catch(() => {});
    },
    [openArtist],
  );

  const goToAlbum = useCallback(
    (name: string, artistName: string) => {
      api
        .search(`${name} ${artistName}`)
        .then((r) => {
          const hit = r.top?.kind === "album" ? r.top : r.albums[0];
          if (hit?.browseId) openAlbum(hit.browseId, hit.title);
        })
        .catch(() => {});
    },
    [openAlbum],
  );

  // ---------- the floating player card ----------

  const openPlayer = useCallback((from: HTMLElement) => {
    setPlayerFrom(from);
    setCardHeld(false);
    void saveSettings({ card: { open: true } });
  }, []);

  // Wallsong starts with the card closed. If it was open last time, it comes back
  // once a song is playing (Spotify already going, say); if nothing plays within
  // a few seconds, it's saved as closed. Opening it yourself ends the wait.
  const cardSaved = settings.card.open;
  const anythingPlaying = !!ws?.playing && !!ws.track;
  useEffect(() => {
    if (cardHeld && cardSaved && anythingPlaying) setCardHeld(false);
  }, [cardHeld, cardSaved, anythingPlaying]);
  const latestCard = useRef({ cardSaved, cardHeld });
  latestCard.current = { cardSaved, cardHeld };
  useEffect(() => {
    const id = setTimeout(() => {
      if (!latestCard.current.cardHeld) return;
      if (latestCard.current.cardSaved) void saveSettings({ card: { open: false } });
      setCardHeld(false);
    }, CARD_RESTORE_MS);
    return () => clearTimeout(id);
  }, []);
  const cardShown = settings.card.open && !cardHeld;

  // "Keep above all windows": the card lives in its own always-on-top window instead.
  const miniWanted = inTauri && cardShown && settings.card.onTop;
  const latest = useRef({ settings, workArea });
  latest.current = { settings, workArea };
  useEffect(() => {
    if (!inTauri) return;
    if (!miniWanted) {
      void call("mini_close").catch(() => {});
      return;
    }
    const spot = cardSpot(latest.current.settings, latest.current.workArea);
    const margin = (MINI_MARGIN * window.innerHeight) / 100;
    void call("mini_open", { width: spot.w + 2 * margin, height: spot.h + 2 * margin, x: spot.x - margin, y: spot.y - margin }).catch(() => {});
  }, [miniWanted]);

  // The card's own window asks for things only the control layer can show.
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    on<OverlayCmd>("overlay-cmd", (cmd) => {
      if (cmd.type === "artist") goToArtist(cmd.name);
      else openSettings(cmd.section);
    }).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, [goToArtist, openSettings]);

  /** Opens one of the player popovers next to something (a card button, the card, or the Now Playing tile). */
  const openPopoverAt = (name: PopoverName, at: Element | null) => {
    if (!at) return;
    setPopAnchor({ ...anchorOf(at), upright: true });
    setOpen(name);
  };

  /**
   * The Controls tile: the popover opens upward from the top of the tile, lined up
   * with its button. Pressing the button of the open one closes it.
   */
  const toggleTilePopover = (name: ControlsPopover, button: HTMLElement) => {
    if (open === name) {
      setOpen(null);
      return;
    }
    const b = button.getBoundingClientRect();
    const tile = (button.closest(".dk-tile") ?? button).getBoundingClientRect();
    setPopAnchor({ left: b.left, right: b.right, top: tile.top, bottom: tile.bottom, upright: false });
    setOpen(name);
  };

  const toggleOnTop = () => {
    const on = !settings.card.onTop;
    // Leave the desktop exactly where the card is now.
    const card = document.querySelector(".pc-anchor")?.getBoundingClientRect();
    const here = on && card ? { x: card.left / window.innerWidth, y: card.top / window.innerHeight } : {};
    void saveSettings({ card: { onTop: on, ...here } });
  };

  const playerEntries = (): MenuEntry[] =>
    playerMenu(settings, {
      // Next to the card if it's open, else next to the song in the Dock (or the bar).
      popover: (name) => openPopoverAt(name, document.querySelector(".pc-anchor .pc") ?? document.querySelector(".dk-nowPlaying, .now-art")),
      edit: () => openSettings("card"),
      toggleOnTop,
      // Anything you pick here is you using the card: it shows straight away.
    }).map((entry) => (entry === "divider" ? entry : { ...entry, onClick: () => (setCardHeld(false), entry.onClick()) }));

  // ---------- right-click menus ----------

  const showMenu = (kind: "dockMenu" | "pinMenu" | "playerMenu", x: number, y: number, pin?: Extract<DockItem, { type: "pin" }>) => {
    setMenuAt({ x, y, pin });
    setOpen(kind);
  };

  const menuEntries = (): MenuEntry[] => {
    if (open === "dockMenu") {
      return [
        { label: "Edit Dock", onClick: () => setEditing(true) },
        { label: "Dock settings…", onClick: () => openSettings("dock") },
      ];
    }
    if (open === "pinMenu" && menuAt?.pin) {
      const pin = menuAt.pin;
      return [
        { label: "Open", onClick: () => void call("shelf_open", { path: pin.path }).catch(() => {}) },
        { label: "Show in folder", onClick: () => void call("shelf_reveal", { path: pin.path }).catch(() => {}) },
        "divider",
        { label: "Unpin", onClick: () => saveDockItems(settings.dock.items.filter((i) => !(i.type === "pin" && i.path === pin.path))) },
      ];
    }
    return [];
  };

  // ---------- layout ----------

  const [wx, wy, ww, wh] = workArea;
  const vh = window.innerHeight / 100;
  // The Dock's bottom edge sits 1.2vh above the taskbar, wherever the work area ends.
  const dockBottom = Math.max(0, window.innerHeight - (wy + wh)) + 1.2 * vh;
  const dockPlace: DockPlace = { centerX: wx + ww / 2, bottom: dockBottom };
  // Centre cards stop 2vh above the icon row that sits on the Dock.
  const dockClear = dockBottom + Math.max(64, 8 * vh) + 0.6 * vh + 3.4 * vh + 2 * vh;

  const title =
    view?.kind === "search" ? (query.trim() ? `Results for "${query.trim()}"` : "Search") : view?.kind === "settings" ? "Settings" : (view?.name ?? "");

  const rowProps = {
    ws,
    open: popAnchor && isPopover(open) ? null : open,
    searchOpen,
    query,
    onQuery: setQuery,
    onSubmit: () => runSearch(query),
    onOpenSearch: () => (view?.kind === "search" ? close() : openSearch()),
    onOpenSettings: () => (view?.kind === "settings" ? close() : openSettings()),
    onCleanView: () => setCleanView(true),
    onShare: openShare,
    inputRef: input,
    collapsed,
    onCollapse: () => void saveSettings({ controls: { listCollapsed: !collapsed } }),
    suggestions,
    onPickSuggestion: (q: string) => {
      setQuery(q);
      runSearch(q);
    },
  };

  // The player bar layout works in the content area: the work area minus the shelf zone (106 px)
  // when the desktop shelf is on. The bar then sits 14 px above the shelf.
  const withShelf = barMode && shelfOn(settings);
  const content = { x: wx, y: wy, w: ww, h: Math.max(160, wh - (withShelf ? SHELF_ZONE : 0)) };
  const shelfTop = wy + wh - SHELF.gap - SHELF.height;

  const style = {
    "--c1": c1,
    "--c2": c2,
    "--c3": c3,
    "--dock-clear": `${dockClear}px`,
    "--X": `${content.x}px`,
    "--Y": `${content.y}px`,
    "--W": `${content.w}px`,
    "--H": `${content.h}px`,
    ...(withShelf ? { "--bar-bottom": `${shelfTop - SHELF.barGap}px` } : {}),
  } as CSSProperties;

  const faded = clean || !onStage;
  // Clean view fades at its own pace both ways; start-up and quitting at the curtain's.
  const fade = useRef({ clean, onStage, ms: STAGE_FADE_MS });
  if (fade.current.clean !== clean) fade.current = { clean, onStage, ms: CLEAN_FADE_MS };
  else if (fade.current.onStage !== onStage) fade.current = { clean, onStage, ms: STAGE_FADE_MS };
  const appMenu = { cleanView: clean, onCleanView: () => setCleanView(!clean), onQuit: quitWallsong };

  return (
    <>
      <div
        className={`overlay${view ? " busy" : ""}${dockMode ? " dock-mode" : " vu"}${paper ? " paper" : ""}${faded ? " ov-faded" : ""}`}
        style={{ ...style, "--ov-fade": `${fade.current.ms}ms` } as CSSProperties}
        // A click on another Wallsong piece closes an open menu, like any app's menus.
        onPointerDownCapture={(e) => {
          if (open && !(e.target as Element).closest(KEEPS_OPEN)) setOpen(null);
        }}
        // Wallsong has its own right-click menus; never the browser's.
        onContextMenu={(e) => {
          if (!(e.target as Element).closest("input")) e.preventDefault();
        }}
      >
        {/* While anything is open the whole screen belongs to Wallsong: one click outside closes it
            and doesn't fall through to the desktop. Nothing open, no scrim: clicks pass through again. */}
        {anythingOpen && (
          <div
            className="scrim"
            data-hit
            onPointerDown={() => {
              window.dispatchEvent(new Event("wallsong:outside-press"));
              closeAll();
            }}
          />
        )}

        {!collapsed &&
          (barMode ? (
            <SongList ws={ws} settings={settings} open={open} setOpen={setOpen} />
          ) : (
            <ContinuePlaying ws={ws} settings={settings} sessions={sessions} open={open} setOpen={setOpen} />
          ))}

        {!barMode && !view && <NowStarting ws={ws} />}

        {barMode && view?.kind === "search" && !collapsed && (
          <SearchCard results={results} searching={searching} error={searchError} leaving={leaving} onPick={pickResult} />
        )}
        {barMode && starting && !collapsed && <StartingCard key={starting.key} starting={starting} ws={ws} onDone={() => setStarting(null)} />}
        {flyer && <Flyer flyer={flyer} />}

        {view && !(barMode && view.kind === "search") && (
          <section className={`card card-${view.kind}`} data-hit key={view.kind === "artist" || view.kind === "album" ? view.browseId : view.kind}>
            <header className="card-head">
              {stack.length > 1 && (
                <button className="ib" onClick={back} title="Back (Esc)">
                  <Icon name="back" size={16} />
                </button>
              )}
              <span className="card-title">{title}</span>
              <button className="ib" onClick={close} title="Close">
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="card-body">
              {view.kind === "search" && <SearchView query={query} results={results} searching={searching} error={searchError} actions={{ open: openItem }} />}
              {view.kind === "artist" && <ArtistView page={artist.page} loading={artist.loading} error={artist.error} actions={{ open: openItem }} />}
              {view.kind === "album" && <AlbumView page={album.page} loading={album.loading} error={album.error} />}
              {view.kind === "settings" && (
                <SettingsPanel
                  settings={settings}
                  section={view.section}
                  ws={ws}
                  c1={c1}
                  updateState={updateState}
                  onEditDock={() => {
                    close();
                    if (dockMode) setEditing(true);
                  }}
                />
              )}
            </div>
          </section>
        )}

        {withShelf && <Shelf settings={settings} workArea={workArea} open={open} setOpen={setOpen} onToast={showToast} />}

        {(toast || ws?.notice) && <div className="toast">{toast ?? ws?.notice}</div>}

        {dockMode ? (
          <Dock
            ws={ws}
            settings={settings}
            sessions={sessions}
            place={dockPlace}
            open={open}
            setOpen={setOpen}
            editing={editing}
            setEditing={(on) => {
              setEditing(on);
              if (!on) setOpen((o) => (o === "addTile" ? null : o));
            }}
            iconRow={<IconRow {...rowProps} />}
            onOpenPlayer={openPlayer}
            onPlayerMenu={(x, y) => showMenu("playerMenu", x, y)}
            onDockMenu={(x, y) => showMenu("dockMenu", x, y)}
            onPinMenu={(pin, x, y) => showMenu("pinMenu", x, y, pin)}
            onOpenSearch={openSearch}
            onOpenSettings={(section) => openSettings(section)}
            onControlsPopover={toggleTilePopover}
          />
        ) : (
          <VideoBar
            ws={ws}
            settings={settings}
            sessions={sessions}
            open={open}
            setOpen={setOpen}
            collapsed={collapsed}
            onCollapse={rowProps.onCollapse}
            searchOpen={searchOpen}
            query={query}
            onQuery={setQuery}
            onSubmit={() => runSearch(query)}
            onOpenSearch={rowProps.onOpenSearch}
            onOpenSettings={rowProps.onOpenSettings}
            onCleanView={rowProps.onCleanView}
            onShare={openShare}
            inputRef={input}
            onPopover={(name, at) => openPopoverAt(name, at)}
            onOpenPlayer={openPlayer}
          />
        )}
        {barMode && open === "source" && <SourceMenu settings={settings} sessions={sessions} onPick={pickSource} />}

        {cardShown && !miniWanted && (
          <FloatingPlayer
            ws={ws}
            settings={settings}
            lyric={lyric}
            c1={c1}
            workArea={workArea}
            from={playerFrom}
            onMenu={(x, y) => showMenu("playerMenu", x, y)}
            onPopover={(name, at) => openPopoverAt(name, at)}
            onExpand={() => ws?.track?.artists[0] && goToArtist(ws.track.artists[0])}
            onSearch={openSearch}
          />
        )}

        {menuAt && (open === "dockMenu" || open === "pinMenu") && <ContextMenu x={menuAt.x} y={menuAt.y} entries={menuEntries()} onClose={() => setOpen(null)} />}
        {menuAt && open === "playerMenu" && <ContextMenu x={menuAt.x} y={menuAt.y} entries={playerEntries()} onClose={() => setOpen(null)} />}

        {popAnchor && isPopover(open) && (
          <Floating anchor={popAnchor}>
            {open === "source" && !barMode && <SourcePopover settings={settings} sessions={sessions} />}
            {open === "sleep" && <SleepPopover ws={ws} onDone={() => setOpen(null)} />}
            {open === "timing" && <TimingPopover ws={ws} />}
            {open === "volume" && <VolumePopover ws={ws} vertical={popAnchor.upright} />}
            {open === "more" && (
              <MorePopover
                track={ws?.track ?? null}
                item={ws?.item ?? null}
                app={appMenu}
                onGoToArtist={goToArtist}
                onGoToAlbum={goToAlbum}
                onSearch={(q) => {
                  setQuery(q);
                  openSearch();
                }}
                onDone={() => setOpen(null)}
                onTiming={() => setOpen("timing")}
                onShare={openShare}
              />
            )}
          </Floating>
        )}
      </div>
      {clean && onStage && <ShowControlsPill paper={paper} bottom={Math.max(0, window.innerHeight - (wy + wh))} onShow={() => setCleanView(false)} />}
      {/* Outside the layer clean view fades, so the tray's "Share Wallsong..." works there too. The
          cover only while that song is still the one playing. */}
      <ShareSheet
        open={share.open && onStage}
        song={share.song}
        art={share.song && ws?.track?.title === share.song.title ? trackArt : undefined}
        onClose={closeShare}
      />
    </>
  );
}

/** Clean view's way back: the pill shows when the mouse rests this long near the bottom centre... */
const PILL_REST_MS = 600;
/** ...and hides this long after it leaves. */
const PILL_LINGER_MS = 2000;
const PILL_POLL_MS = 250;

/**
 * "Show controls", at the bottom centre while clean view is on: it appears when the mouse rests
 * in the bottom 14% of the screen, in the middle 40% of its width. The layer doesn't see the mouse
 * there (it lets clicks through to the desktop), so the core reports where it is.
 */
function ShowControlsPill({ paper, bottom, onShow }: { paper: boolean; bottom: number; onShow: () => void }) {
  const [shown, setShown] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let mouse: [number, number] | null = null;
    const track = (e: PointerEvent) => (mouse = [e.clientX, e.clientY]);
    if (!inTauri) window.addEventListener("pointermove", track);
    let since: number | null = null;
    let left: number | null = null;
    let alive = true;
    const tick = async () => {
      const p = inTauri ? await call<[number, number] | null>("cursor_in_window").catch(() => null) : mouse;
      if (!alive) return;
      const [w, h] = [window.innerWidth, window.innerHeight];
      const r = pill.current?.getBoundingClientRect();
      const near = !!p && ((p[1] >= 0.86 * h && p[1] <= h && Math.abs(p[0] - w / 2) <= 0.2 * w) || (!!r && p[0] >= r.left && p[0] <= r.right && p[1] >= r.top && p[1] <= r.bottom));
      const now = performance.now();
      if (near) {
        left = null;
        since ??= now;
        if (now - since >= PILL_REST_MS) setShown(true);
      } else {
        since = null;
        left ??= now;
        if (now - left >= PILL_LINGER_MS) setShown(false);
      }
    };
    const id = window.setInterval(() => void tick(), PILL_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(id);
      window.removeEventListener("pointermove", track);
    };
  }, []);
  return (
    <div className={`clean-layer${paper ? " paper" : ""}`}>
      <button
        ref={pill}
        className={`clean-pill vu-glass${shown ? " on" : ""}`}
        style={{ bottom: bottom + 24 }}
        data-hit={shown ? true : undefined}
        tabIndex={shown ? 0 : -1}
        onClick={onShow}
      >
        Show controls
      </button>
    </div>
  );
}

/** The picked search result flying from its tile to the centre stage. */
function Flyer({ flyer }: { flyer: { src: string | null; from: DOMRect; to: { x: number; y: number; scale: number } | null } }) {
  const [go, setGo] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setGo(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const { from, to } = flyer;
  const style: CSSProperties = {
    left: from.left,
    top: from.top,
    width: from.width,
    height: from.height,
    transform: go && to ? `translate(${to.x}px, ${to.y}px) scale(${to.scale})` : "none",
  };
  return flyer.src ? <img className="vu-flyer" src={flyer.src} alt="" style={style} /> : <div className="vu-flyer" style={{ ...style, background: "rgba(255,255,255,0.15)" }} />;
}
