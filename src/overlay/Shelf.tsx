import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { call, on } from "../lib/bus";
import { inTauri } from "../lib/native";
import { saveSettings, type Settings, type SettingsPatch } from "../lib/settings";
import { SHELF } from "../lib/shelfLayout";
import type { Open } from "./Overlay";
import type { WorkArea } from "./shared";
import "./shelf.css";

/**
 * The desktop shelf ("A · Shelf with Stacks"): one slim glass shelf along the bottom of the work
 * area with up to 8 pinned items, then stacks (Folders, Apps, name stacks such as "Jarvis",
 * System, Files). Every item is the real desktop item (src-tauri/src/desktop_shelf.rs): click
 * or Enter opens it, right-click shows the real Windows menu (with our own row above it), it can
 * be renamed, dragged out to Explorer, and files dropped on the shelf are copied to the Desktop.
 */

export interface DeskItem {
  id: string;
  /** Parsing name: a full path, or ::{CLSID}. */
  key: string;
  name: string;
  editName: string;
  kind: "folder" | "app" | "file" | "system";
  version: number;
  renamable: boolean;
}

interface Stack {
  name: string;
  items: DeskItem[];
}

interface MenuResult {
  verb: string | null;
  rename: boolean;
  x: number;
  y: number;
}

const MAX_PINNED = 8;
const PINNED = "Pinned";
const FOLDERS = "Folders";
const APPS = "Apps";
const SYSTEM = "System";
const FILES = "Files";
const FIXED = [FOLDERS, APPS, SYSTEM, FILES];
/** Words that never make a name stack. */
const STOP_WORDS = new Set(["a", "the", "and", "of", "to", "my", "new", "shortcut"]);
/** The popover: 4 columns of 76 px cells, 6 px apart, 16 px padding, 1 px border. */
const POP_WIDTH = 4 * 76 + 3 * 6 + 2 * 16 + 2;
/** Pointer travel (px) before a press becomes a drag. */
const DRAG_START = 6;

/** Set while the Windows context menu is up: it takes the focus, and the overlay must not fold away. */
let menuUp = false;
export const shelfHoldsFocus = () => menuUp;

/** The item's real icon (served by the core; the version changes when the file does). */
const iconUrl = (it: DeskItem) => `http://wallsong-icon.localhost/${it.id}?v=${it.version}`;

const byName = (a: DeskItem, b: DeskItem) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

function wordsOf(name: string, kind: DeskItem["kind"]): string[] {
  // With "File name extensions" on, a shown ".pdf" must not make a "Pdf" stack.
  const base = kind === "file" ? name.replace(/\.[a-z0-9]{1,5}$/i, "") : name;
  const words = base
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

const titleCase = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

/**
 * Pinned items and stacks, in order: Folders, Apps, name stacks (a word in 3 or more names),
 * System, Files; each only when it has items. Your own moves (settings.shelf.stacks) win.
 */
export function groupItems(items: DeskItem[], shelf: Settings["shelf"]): { pinned: DeskItem[]; stacks: Stack[] } {
  const byKey = new Map(items.map((i) => [i.key, i]));
  let pinned: DeskItem[];
  if (shelf.pinned) {
    pinned = shelf.pinned.map((k) => byKey.get(k)).filter((i): i is DeskItem => !!i);
  } else {
    // The most opened first, then apps A–Z.
    const opens = shelf.opens ?? {};
    const opened = items.filter((i) => (opens[i.key] ?? 0) > 0 && !shelf.stacks?.[i.key]).sort((a, b) => opens[b.key] - opens[a.key] || byName(a, b));
    const apps = items.filter((i) => i.kind === "app" && !shelf.stacks?.[i.key]).sort(byName);
    pinned = [...new Set([...opened, ...apps])];
  }
  pinned = pinned.slice(0, MAX_PINNED);
  const pinnedKeys = new Set(pinned.map((i) => i.key));
  const rest = items.filter((i) => !pinnedKeys.has(i.key));

  const counts = new Map<string, number>();
  for (const i of items) if (i.kind !== "system") for (const w of wordsOf(i.name, i.kind)) counts.set(w, (counts.get(w) ?? 0) + 1);

  const stacks = new Map<string, DeskItem[]>();
  const put = (name: string, item: DeskItem) => (stacks.get(name) ?? stacks.set(name, []).get(name)!).push(item);
  for (const item of rest) {
    const moved = shelf.stacks?.[item.key];
    if (moved && moved !== PINNED) {
      put(moved, item);
      continue;
    }
    if (item.kind === "system") {
      put(SYSTEM, item);
      continue;
    }
    const word = wordsOf(item.name, item.kind)
      .filter((w) => (counts.get(w) ?? 0) >= 3)
      .sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b))[0];
    if (word) put(titleCase(word), item);
    else put(item.kind === "folder" ? FOLDERS : item.kind === "app" ? APPS : FILES, item);
  }
  const named = [...stacks.keys()].filter((n) => !FIXED.includes(n)).sort((a, b) => a.localeCompare(b));
  const order = [FOLDERS, APPS, ...named, SYSTEM, FILES];
  return { pinned, stacks: order.filter((n) => stacks.get(n)?.length).map((n) => ({ name: n, items: stacks.get(n)!.sort(byName) })) };
}

function useDesktopItems(): DeskItem[] {
  const [items, setItems] = useState<DeskItem[]>([]);
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    let disposed = false;
    void call<DeskItem[]>("desktop_items").then(setItems).catch(() => {});
    on<DeskItem[]>("desktop-items", setItems).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return items;
}

/** Screen pixels (physical) to this window's CSS px. */
const toCss = (x: number, y: number) => {
  const dpr = window.devicePixelRatio || 1;
  return { x: x / dpr - window.screenX, y: y / dpr - window.screenY };
};

const inside = (r: DOMRect | undefined | null, x: number, y: number) => !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

const save = (patch: unknown) => void saveSettings(patch as SettingsPatch);

interface Props {
  settings: Settings;
  workArea: WorkArea;
  open: Open;
  setOpen: React.Dispatch<React.SetStateAction<Open>>;
  onToast: (text: string) => void;
}

export function Shelf({ settings, workArea, open, setOpen, onToast }: Props) {
  const items = useDesktopItems();
  const shelf = settings.shelf;
  const { pinned, stacks } = useMemo(() => groupItems(items, shelf), [items, shelf]);
  const [wx, wy, ww, wh] = workArea;
  const shelfTop = wy + wh - SHELF.gap - SHELF.height;

  const shelfRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const stackButtons = useRef(new Map<string, HTMLButtonElement>());
  const pinButtons = useRef(new Map<string, HTMLButtonElement>());

  // ---------- the open stack ----------
  const [stackName, setStackName] = useState<string | null>(null);
  const [focusFirst, setFocusFirst] = useState(false);
  const shown = open === "shelf" ? (stacks.find((s) => s.name === stackName) ?? null) : null;
  const [popAt, setPopAt] = useState<{ left: number; origin: number } | null>(null);
  useLayoutEffect(() => {
    if (!shown) return setPopAt(null);
    const b = stackButtons.current.get(shown.name)?.getBoundingClientRect();
    if (!b) return;
    const cx = b.left + b.width / 2;
    const left = Math.min(Math.max(cx - POP_WIDTH / 2, wx + 8), wx + ww - POP_WIDTH - 8);
    setPopAt({ left, origin: cx - left });
  }, [shown?.name, wx, ww, shown]);
  useEffect(() => {
    if (shown && focusFirst) {
      popRef.current?.querySelector<HTMLButtonElement>(".sh-cell")?.focus();
      setFocusFirst(false);
    }
  }, [shown, focusFirst]);

  const toggleStack = (name: string, byKeyboard: boolean) => {
    if (shown?.name === name) {
      setOpen(null);
      return;
    }
    setStackName(name);
    setFocusFirst(byKeyboard);
    setOpen("shelf");
  };

  // ---------- opening ----------
  const openItem = (it: DeskItem) => {
    void call("desktop_open", { id: it.id }).catch((e) => onToast(String(e)));
    save({ shelf: { opens: { [it.key]: (shelf.opens?.[it.key] ?? 0) + 1 } } });
    if (open === "shelf") setOpen(null);
  };

  // ---------- pin, unpin, move ----------
  const pinnedKeys = pinned.map((i) => i.key);
  const isPinned = (it: DeskItem) => pinnedKeys.includes(it.key);
  const moveTo = (it: DeskItem, target: string) => {
    if (target === PINNED) {
      if (isPinned(it)) return;
      if (pinnedKeys.length >= MAX_PINNED) {
        onToast(`The shelf holds ${MAX_PINNED} pinned items. Unpin one first.`);
        return;
      }
      save({ shelf: { pinned: [...pinnedKeys, it.key], stacks: { [it.key]: null } } });
    } else {
      save({ shelf: { pinned: pinnedKeys.filter((k) => k !== it.key), stacks: { [it.key]: target } } });
    }
  };
  const togglePin = (it: DeskItem) => (isPinned(it) ? save({ shelf: { pinned: pinnedKeys.filter((k) => k !== it.key) } }) : moveTo(it, PINNED));

  // ---------- the Windows context menu, with our row above it ----------
  // Our row sits 6 px above the Windows menu, or 6 px below it when the menu starts too near the
  // top of the screen for the row to fit above.
  const [menu, setMenu] = useState<{ item: DeskItem; left: number; bottom?: number; top?: number } | null>(null);
  const [moveFor, setMoveFor] = useState<{ item: DeskItem; left: number; bottom: number } | null>(null);
  const moveRef = useRef<HTMLDivElement>(null);
  const session = useRef({ done: true });
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    let disposed = false;
    on<{ left: number; top: number; right: number; bottom: number }>("desktop-menu-rect", (r) => {
      const p = toCss(r.left, r.top);
      const end = toCss(r.right, r.bottom);
      const rowH = document.querySelector<HTMLElement>(".sh-row")?.offsetHeight ?? 36;
      setMenu((m) =>
        m && (p.y - 6 - rowH >= 4 ? { item: m.item, left: p.x, bottom: window.innerHeight - (p.y - 6) } : { item: m.item, left: p.x, top: end.y + 6 }),
      );
    }).then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  const runRow = (action: string | undefined, it: DeskItem) => {
    if (action === "pin") togglePin(it);
    else if (action === "move") {
      // The Move menu grows up from where our row was (and is kept on screen once it's drawn).
      const box = document.querySelector<HTMLElement>(".sh-row")?.getBoundingClientRect();
      setMoveFor({ item: it, left: box?.left ?? window.innerWidth / 2, bottom: window.innerHeight - (box?.top ?? window.innerHeight / 2) + 6 });
      setOpen("shelf");
    }
  };

  // Keep the Move menu on screen: when there's no room above the row, it hangs from the top edge.
  useLayoutEffect(() => {
    const el = moveRef.current;
    if (!el || !moveFor) return;
    el.style.top = "";
    el.style.bottom = `${moveFor.bottom}px`;
    el.style.left = `${moveFor.left}px`;
    // Layout box (offset*), not the opening scale animation.
    if (el.offsetTop < 8) {
      el.style.bottom = "";
      el.style.top = "8px";
    }
    const maxLeft = window.innerWidth - el.offsetWidth - 8;
    if (el.offsetLeft > maxLeft) el.style.left = `${Math.max(8, maxLeft)}px`;
  }, [moveFor, stacks]);

  const showMenu = async (it: DeskItem, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setTip(null);
    setMoveFor(null);
    // Placed for real once the core says where Windows put its menu.
    setMenu({ item: it, left: -9999, bottom: 0 });
    const s = { done: false };
    session.current = s;
    menuUp = true;
    let r: MenuResult | null = null;
    try {
      r = await call<MenuResult>("desktop_menu", { id: it.id });
    } catch (err) {
      onToast(String(err));
    }
    menuUp = false;
    // A click that closed the Windows menu on our row counts as a click on that row.
    if (r && !r.verb && !s.done) {
      const p = toCss(r.x, r.y);
      const row = document.elementFromPoint(p.x, p.y)?.closest<HTMLElement>("[data-row]");
      if (row) {
        s.done = true;
        runRow(row.dataset.row, it);
      }
    }
    setMenu(null);
    if (r?.rename) startRename(it);
  };

  // ---------- renaming ----------
  const [renaming, setRenaming] = useState<DeskItem | null>(null);
  const startRename = (it: DeskItem) => {
    if (!it.renamable) {
      onToast(`${it.name} can't be renamed here.`);
      return;
    }
    // Typing needs this window focused (the Windows menu had the focus).
    void getCurrentWindow().setFocus().catch(() => {});
    setRenaming(it);
    if (!isPinned(it)) {
      const stack = stacks.find((st) => st.items.some((i) => i.key === it.key));
      if (stack) {
        setStackName(stack.name);
        setOpen("shelf");
      }
    }
  };
  const finishRename = (it: DeskItem, value: string | null) => {
    setRenaming(null);
    const name = value?.trim();
    if (!name || name === it.editName) return;
    void call("desktop_rename", { id: it.id, name }).catch((e) => onToast(String(e)));
  };

  // ---------- tooltips ----------
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const showTip = (it: DeskItem, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setTip({ text: it.name, x: r.left + r.width / 2, y: r.top });
  };

  // ---------- dragging: between stacks, onto the pins, or out to Windows ----------
  const drag = useRef<{ item: DeskItem; x: number; y: number; active: boolean; out: boolean; over: string | null } | null>(null);
  const [ghost, setGhost] = useState<{ item: DeskItem; x: number; y: number; over: string | null } | null>(null);
  const suppressClick = useRef(false);

  const onPointerDown = (it: DeskItem, e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || renaming) return;
    drag.current = { item: it, x: e.clientX, y: e.clientY, active: false, out: false, over: null };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic or inactive pointer */
    }
  };
  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.out) return;
    if (!d.active && Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START) return;
    d.active = true;
    setTip(null);
    const sRect = shelfRef.current?.getBoundingClientRect();
    const pRect = popRef.current?.getBoundingClientRect();
    const inCorridor =
      !!sRect &&
      !!pRect &&
      e.clientY >= pRect.bottom &&
      e.clientY <= sRect.top &&
      e.clientX >= Math.min(sRect.left, pRect.left) &&
      e.clientX <= Math.max(sRect.right, pRect.right);
    const overShelf = inside(sRect, e.clientX, e.clientY) || inside(pRect, e.clientX, e.clientY) || inCorridor;
    if (!overShelf) {
      // Out of the shelf: from here on it's a real Windows drag (the button is still down).
      d.out = true;
      d.over = null;
      setGhost(null);
      if (open === "shelf") setOpen(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      suppressClick.current = true;
      void call("desktop_drag_out", { id: d.item.id }).catch((err) => onToast(String(err)));
      return;
    }
    const target = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el instanceof HTMLElement && el.dataset.drop) as HTMLElement | undefined;
    const over = target?.dataset.drop ?? null;
    d.over = over;
    setGhost({ item: d.item, x: e.clientX, y: e.clientY, over });
  };
  const endDrag = (e: React.PointerEvent<HTMLElement>, drop: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.active) suppressClick.current = true;
    const target = d.over ?? ghost?.over ?? null;
    if (d.active && !d.out && drop && target) {
      const from = isPinned(d.item) ? PINNED : (stacks.find((s) => s.items.some((i) => i.key === d.item.key))?.name ?? null);
      if (target !== from) moveTo(d.item, target);
    }
    setGhost(null);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
  };
  const onClick = (it: DeskItem) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    openItem(it);
  };

  // ---------- files dropped on the shelf go to the Desktop ----------
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    let disposed = false;
    const over = (pos: { x: number; y: number }) => {
      const dpr = window.devicePixelRatio || 1;
      const x = pos.x / dpr;
      const y = pos.y / dpr;
      return inside(shelfRef.current?.getBoundingClientRect(), x, y) || inside(popRef.current?.getBoundingClientRect(), x, y);
    };
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") setDropping(over(p.position));
        else if (p.type === "drop") {
          setDropping(false);
          if (!over(p.position)) return;
          void call<number>("desktop_drop_in", { paths: p.paths })
            .then((n) => n > 0 && onToast(n === 1 ? "Copied to your Desktop" : `Copied ${n} items to your Desktop`))
            .catch((e) => onToast(String(e)));
        } else setDropping(false);
      })
      .then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, [onToast]);

  // ---------- keyboard: arrows inside an open stack ----------
  const onGridKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 4, ArrowUp: -4 }[e.key];
    if (!step) return;
    const cells = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".sh-cell")];
    const at = cells.indexOf(document.activeElement as HTMLButtonElement);
    const next = cells[Math.min(cells.length - 1, Math.max(0, (at < 0 ? 0 : at) + step))];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  // Close our own pieces when the overlay closes what's open (outside click, Esc).
  useEffect(() => {
    if (open !== "shelf") {
      setMoveFor(null);
      setRenaming((r) => (r && !isPinned(r) ? null : r));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The open stack can vanish under us (its last item deleted from the Windows menu, renamed
  // out of a name stack, moved away). Nothing on screen must not stay "open": the overlay's
  // invisible scrim would swallow the next click on the desktop.
  useEffect(() => {
    if (open === "shelf" && !shown && !moveFor && !renaming) setOpen(null);
  }, [open, shown, moveFor, renaming, setOpen]);

  const itemProps = (it: DeskItem) => ({
    onClick: () => onClick(it),
    onContextMenu: (e: React.MouseEvent) => void showMenu(it, e),
    // F2 renames, as on the desktop.
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "F2" && !renaming) {
        e.preventDefault();
        startRename(it);
      }
    },
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => onPointerDown(it, e),
    onPointerMove,
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => endDrag(e, true),
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => endDrag(e, false),
  });

  const renameField = (it: DeskItem) => (
    <input
      className="sh-rename"
      defaultValue={it.editName}
      autoFocus
      spellCheck={false}
      onFocus={(e) => {
        // Select the name without its extension, as Explorer does.
        const v = e.currentTarget.value;
        const dot = it.kind === "folder" ? -1 : v.lastIndexOf(".");
        e.currentTarget.setSelectionRange(0, dot > 0 ? dot : v.length);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finishRename(it, e.currentTarget.value);
        else if (e.key === "Escape") finishRename(it, null);
      }}
      onBlur={(e) => finishRename(it, e.currentTarget.value)}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    />
  );

  const renamingPinned = renaming && isPinned(renaming) ? renaming : null;
  const pinRect = renamingPinned ? pinButtons.current.get(renamingPinned.key)?.getBoundingClientRect() : null;

  // ---------- our floating pieces over the player bar and the open stack ----------
  // The overlay window is transparent, so backdrop-filter there only sees empty pixels: glass
  // over the player bar (or over the open stack) can't frost it, and what's under would show
  // through sharp. Instead the layer under each open piece is cut out in the piece's rounded
  // shape; the wallpaper's blur patch under the piece then shows through, as frosted glass would.
  useLayoutEffect(() => {
    const host = shelfRef.current?.parentElement;
    if (!host) return;
    const pieces = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)].filter((el) => el.style.visibility !== "hidden");
    /** The piece's rounded box as a path, in the coordinates of a layer at (ox, oy). */
    const hole = (el: HTMLElement, ox: number, oy: number) => {
      // Layout boxes (offset*) ignore the opening scale animation; the pills are centred with translateX(-50%).
      const centred = el.classList.contains("sh-tip") || el.classList.contains("sh-rename-pin");
      const x = el.offsetLeft - (centred ? el.offsetWidth / 2 : 0) - ox;
      const y = el.offsetTop - oy;
      const [w, h] = [el.offsetWidth, el.offsetHeight];
      const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
      return `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
    };
    /** Sets `prop` on `el` to a mask that keeps everything but the holes (or clears it). */
    const cut = (el: HTMLElement, prop: string, holes: string[]) => {
      if (!holes.length) return el.style.removeProperty(prop);
      const [W, H] = [el.offsetWidth, el.offsetHeight];
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${W}' height='${H}'><path fill-rule='evenodd' d='M0 0H${W}V${H}H0Z${holes.join("")}'/></svg>`;
      el.style.setProperty(prop, `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
    };
    // The bar layer covers the whole overlay: cut under every piece of ours.
    cut(host, "--sh-cut", pieces(".sh-pop, .sh-move, .sh-row, .sh-tip, .sh-rename-pin").map((el) => hole(el, 0, 0)));
    // The open stack: its contents (header, grid) are cut under our menus that float over it.
    // Not the popover itself: a mask would clip its shadow.
    const pop = popRef.current;
    if (pop) {
      const over = pieces(".sh-move, .sh-row");
      for (const part of pop.children as HTMLCollectionOf<HTMLElement>) {
        cut(part, "--sh-cut-pop", over.map((el) => hole(el, pop.offsetLeft + pop.clientLeft + part.offsetLeft, pop.offsetTop + pop.clientTop + part.offsetTop)));
      }
    }
  });
  useEffect(() => {
    // Captured now: by unmount the ref is already cleared.
    const host = shelfRef.current?.parentElement;
    return () => {
      host?.style.removeProperty("--sh-cut");
    };
  }, []);
  // The player bar lines up with the shelf: the shelf is at least the bar's width (shelf.css), and
  // if its items need more, the bar takes the shelf's width (--shelf-w, videoUi.css).
  useLayoutEffect(() => {
    const el = shelfRef.current;
    const host = el?.parentElement;
    if (!el || !host) return;
    const measure = () => host.style.setProperty("--shelf-w", `${el.getBoundingClientRect().width}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      host.style.removeProperty("--shelf-w");
    };
  }, []);

  return (
    <>
      <div
        ref={shelfRef}
        className={`sh-shelf sh-glass sh-keep${dropping ? " sh-dropping" : ""}`}
        style={{ left: wx + ww / 2, top: shelfTop }}
        data-hit
        role="toolbar"
        aria-label="Desktop"
      >
        <div className={`sh-pins${ghost?.over === PINNED ? " sh-over" : ""}`} data-drop={PINNED}>
          {pinned.map((it) => (
            <button
              key={it.id}
              ref={(el) => {
                if (el) pinButtons.current.set(it.key, el);
                else pinButtons.current.delete(it.key);
              }}
              className="sh-item"
              aria-label={it.name}
              onPointerEnter={(e) => showTip(it, e.currentTarget)}
              onPointerLeave={() => setTip(null)}
              onFocus={(e) => showTip(it, e.currentTarget)}
              onBlur={() => setTip(null)}
              {...itemProps(it)}
            >
              <img src={iconUrl(it)} alt="" draggable={false} />
            </button>
          ))}
          {pinned.length === 0 && <span className="sh-empty">Pin items here</span>}
        </div>
        {stacks.length > 0 && <i className="sh-divider" aria-hidden="true" />}
        {stacks.map((st) => (
          <button
            key={st.name}
            ref={(el) => {
              if (el) stackButtons.current.set(st.name, el);
              else stackButtons.current.delete(st.name);
            }}
            className={`sh-stack${shown?.name === st.name ? " on" : ""}${ghost?.over === st.name ? " sh-over" : ""}`}
            data-drop={st.name}
            aria-expanded={shown?.name === st.name}
            aria-label={`${st.name}, ${st.items.length} item${st.items.length === 1 ? "" : "s"}`}
            onClick={(e) => toggleStack(st.name, e.detail === 0)}
          >
            <span className="sh-stack-art" aria-hidden="true">
              <i className="sh-back" />
              <span className="sh-front">
                <img src={iconUrl(st.items[0])} alt="" draggable={false} />
              </span>
              <b className="sh-badge">{st.items.length}</b>
            </span>
            <span className="sh-stack-name">{st.name}</span>
          </button>
        ))}
      </div>

      {shown && popAt && (
        <div
          ref={popRef}
          className="sh-pop sh-glass sh-keep"
          data-hit
          style={{ left: popAt.left, bottom: window.innerHeight - (shelfTop - SHELF.clear), transformOrigin: `${popAt.origin}px 100%` } as CSSProperties}
          role="dialog"
          aria-label={shown.name}
        >
          <div className="sh-pop-head">
            <h4>{shown.name}</h4>
            <button className="sh-link" onClick={() => void call("desktop_open_folder").catch((e) => onToast(String(e)))}>
              Open in Explorer
            </button>
          </div>
          <div className="sh-grid" onKeyDown={onGridKey}>
            {shown.items.map((it) => (
              <button key={it.id} className="sh-cell" title={it.name} {...itemProps(it)}>
                <img src={iconUrl(it)} alt="" draggable={false} />
                {renaming?.key === it.key ? renameField(it) : <span className="sh-cell-name">{it.name}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {renamingPinned && pinRect && (
        <div className="sh-rename-pin sh-glass sh-keep" data-hit style={{ left: pinRect.left + pinRect.width / 2, bottom: window.innerHeight - pinRect.top + 10 }}>
          {renameField(renamingPinned)}
        </div>
      )}

      {tip && !menu && !ghost && (
        <div className="sh-tip sh-glass sh-keep" data-hit style={{ left: tip.x, bottom: window.innerHeight - tip.y + 8 }}>
          {tip.text}
        </div>
      )}

      {menu && (
        <div className="sh-row sh-glass sh-keep" data-hit style={{ left: menu.left, bottom: menu.bottom, top: menu.top, visibility: menu.left < -1000 ? "hidden" : "visible" }}>
          {(["pin", "move"] as const).map((action) => (
            <button
              key={action}
              data-row={action}
              onClick={() => {
                if (session.current.done) return;
                session.current.done = true;
                runRow(action, menu.item);
                setMenu(null);
              }}
            >
              {action === "pin" ? (isPinned(menu.item) ? "Unpin" : "Pin to shelf") : "Move to stack…"}
            </button>
          ))}
        </div>
      )}

      {moveFor && open === "shelf" && (
        <div ref={moveRef} className="sh-move sh-glass sh-keep" data-hit style={{ left: moveFor.left, bottom: moveFor.bottom }} role="menu">
          <p>Move {moveFor.item.name} to</p>
          {[PINNED, ...stacks.map((s) => s.name), ...FIXED.filter((n) => !stacks.some((s) => s.name === n) && n !== SYSTEM)].map((name) => (
            <button
              key={name}
              role="menuitem"
              disabled={name === PINNED ? isPinned(moveFor.item) : stacks.find((s) => s.name === name)?.items.some((i) => i.key === moveFor.item.key)}
              onClick={() => {
                moveTo(moveFor.item, name);
                setMoveFor(null);
                setOpen(null);
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}

      {ghost && <img className="sh-ghost" src={iconUrl(ghost.item)} alt="" style={{ left: ghost.x, top: ghost.y }} />}
    </>
  );
}
