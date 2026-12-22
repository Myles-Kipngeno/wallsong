import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import "./share.css";
import { Icon } from "../overlay/icons";
import {
  buildMessage,
  canUseShareMenu,
  copyPicture,
  copyText,
  findSongLink,
  linkFor,
  openLink,
  pictureFile,
  readableArt,
  savePicture,
  searchLink,
  TARGET_NAMES,
  WALLSONG_LINK,
  type ShareSong,
  type ShareTarget,
} from "../lib/share";
import { renderShareCard } from "../lib/shareCard";

// The share sheet, iPhone style. Left: the picture that goes with the share.
// Right: a switch between sharing the song playing and sharing Wallsong
// itself, the message as it will be sent (in a chat bubble, with a copy
// button), a row of apps (WhatsApp, Telegram, X, Facebook, Email, and More for
// Windows' own share menu when the web view offers it), the "add the picture"
// switch, and Copy picture / Save picture. Picking an app opens it with the
// message (the desktop app when it's installed, the website otherwise) and,
// when the switch is on, puts the picture on the clipboard so Ctrl+V in the
// chat adds it.
//
// It lives on the control layer (src/overlay/Overlay.tsx), outside the part
// clean view fades. While it's open the dark backdrop and the sheet are marked
// data-hit, so the layer catches every click (a click on the backdrop closes
// the sheet); once it closes, clicks reach the desktop again.

export interface ShareSheetProps {
  open: boolean;
  onClose: () => void;
  /** The song playing (with the line being sung when the sheet opened), or null. */
  song: ShareSong | null;
  /** The song's picture (useTrackArt), if any. */
  art?: string;
  /** Where friends get Wallsong. */
  appLink?: string;
}

type Mode = "song" | "app";
type Done = "message" | "picture" | "save" | null;

const TARGETS: ShareTarget[] = ["whatsapp", "telegram", "x", "facebook", "email"];
/** How long the closing animation runs (ms). */
const CLOSE_MS = 280;
/** How long a note stays up, and how long a "Copied" tick stays (ms). */
const TOAST_MS = 4200;
const DONE_MS = 1600;
const COPY_PIC_KEY = "wallsong.share.copyPicture";

export function ShareSheet({ open, onClose, song, art, appLink = WALLSONG_LINK }: ShareSheetProps) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  const [mode, setMode] = useState<Mode>("song");
  const [copyPic, setCopyPic] = useState(() => {
    try {
      return localStorage.getItem(COPY_PIC_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const [png, setPng] = useState<string | null>(null);
  const [found, setFound] = useState<{ key: string; link: string | null } | null>(null);
  const [toast, setToast] = useState<{ id: number; text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Open and close with a short animation. Every opening starts on the song.
  useEffect(() => {
    if (open) {
      setMounted(true);
      setMode("song");
      setPng(null);
      setDone(null);
      setBusy(false);
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    const t = window.setTimeout(() => setMounted(false), CLOSE_MS);
    return () => window.clearTimeout(t);
  }, [open]);

  // Esc closes it (when the control layer has the keyboard).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(null), DONE_MS);
    return () => window.clearTimeout(t);
  }, [done]);

  const shared = song && mode === "song" ? song : null;
  const songKey = song ? `${song.title}\n${song.artist}\n${song.album ?? ""}` : "";

  // The song.link page, looked up once per song while the sheet is open.
  useEffect(() => {
    if (!open || !song) return;
    if (found?.key === songKey) return;
    let alive = true;
    findSongLink(song).then((link) => alive && setFound({ key: songKey, link }));
    return () => {
      alive = false;
    };
    // song is read through songKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, songKey]);

  // The picture, drawn again when what it shows changes. The old one stays up
  // until the new one is ready, then the new one fades in.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    readableArt(shared ? art : undefined)
      .then((picture) => renderShareCard({ song: shared ? { title: shared.title, artist: shared.artist, line: shared.line } : null, art: picture, appLink }))
      .then((url) => alive && setPng(url))
      .catch(() => alive && setPng(null));
    return () => {
      alive = false;
    };
  }, [open, shared?.title, shared?.artist, shared?.line, art, appLink]); // eslint-disable-line react-hooks/exhaustive-deps

  const message = useMemo(() => {
    if (!shared) return buildMessage(null, null, appLink);
    const link = found?.key === songKey && found.link ? found.link : searchLink(shared);
    return buildMessage(shared, link, appLink);
  }, [shared, found, songKey, appLink]);

  const note = (text: string, ok = true) => setToast({ id: Date.now(), text, ok });

  const share = async (target: ShareTarget) => {
    if (busy) return;
    setBusy(true);
    const name = TARGET_NAMES[target];
    try {
      let pasted = false;
      if (copyPic && png) {
        try {
          await copyPicture(png);
          pasted = true;
        } catch {
          // The message still goes; only the picture is missing.
        }
      }
      await openLink(await linkFor(target, message, appLink));
      note(pasted ? `Opening ${name}. The picture is copied too, press Ctrl+V to add it.` : `Opening ${name}.`);
      onClose();
    } catch {
      note(`Couldn't open ${name}.`, false);
    } finally {
      setBusy(false);
    }
  };

  // Windows' own share menu (other apps, Nearby sharing, Phone Link...), with
  // the picture attached. Called straight from the click, before any await,
  // because the web view only allows it right after a click. It doesn't hold
  // the sheet busy: when the menu doesn't come up the call can stay unanswered,
  // and the other buttons must keep working (a second press then says so).
  const shareMenu = () => {
    if (busy) return;
    const data: ShareData = { title: message.subject, text: message.full };
    const file = png ? pictureFile(png, shared ? `Wallsong ${shared.title}` : "Wallsong") : null;
    if (file && navigator.canShare?.({ files: [file] })) data.files = [file];
    navigator.share(data).then(onClose, (e: unknown) => {
      if ((e as { name?: string } | null)?.name !== "AbortError") note("The Windows share menu didn't open. Copy picture works instead.", false);
    });
  };

  /** Runs a copy or save, ticks its button, and shows `after` (if any) as a note. */
  const run = async (key: Exclude<Done, null>, work: () => Promise<string | null>, fail: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const after = await work();
      setDone(key);
      if (after) note(after);
    } catch {
      note(fail, false);
    } finally {
      setBusy(false);
    }
  };

  const toggleCopyPic = () => {
    setCopyPic((v) => {
      try {
        localStorage.setItem(COPY_PIC_KEY, v ? "0" : "1");
      } catch {
        // Not saved; it still works for now.
      }
      return !v;
    });
  };

  if (!mounted && !toast) return null;

  const fileName = shared ? `Wallsong ${shared.title}` : "Wallsong";
  const hit = open ? true : undefined;

  return (
    <div className={`share-layer${shown ? " is-open" : ""}`}>
      {mounted ? (
        <>
          <div className="share-backdrop" data-hit={hit} onClick={onClose} />
          <div className="share-sheet" data-hit={hit} role="dialog" aria-modal="true" aria-label="Share Wallsong">
            <header className="share-head">
              <WallsongMark />
              <div className="share-heading">
                <div className="share-title">Share</div>
                <div className="share-sub">{shared ? `${shared.title}${shared.artist ? ` · ${shared.artist}` : ""}` : "Invite friends to Wallsong"}</div>
              </div>
              <button type="button" className="share-close" aria-label="Close" title="Close" onClick={onClose}>
                <Icon name="close" size={15} />
              </button>
            </header>

            <div className="share-body">
              <div className="share-left">
                <div className="share-preview">
                  {png ? (
                    <img key={png.slice(-32)} src={png} alt="The picture that goes with the share" draggable={false} />
                  ) : (
                    <div className="share-preview-wait">
                      <span className="share-spinner" />
                    </div>
                  )}
                </div>
                <div className="share-caption">Goes with your message</div>
              </div>

              <div className="share-side">
                {song ? <Segmented value={mode} onChange={setMode} /> : null}

                <div className="share-bubble">
                  <div className="share-bubble-text">{linkify(message.full)}</div>
                  <button
                    type="button"
                    className={`share-bubble-copy${done === "message" ? " is-done" : ""}`}
                    aria-label="Copy message"
                    title="Copy message"
                    disabled={busy}
                    onClick={() => run("message", () => copyText(message.full).then(() => null), "Couldn't copy the message")}
                  >
                    <svg width={16} height={16} viewBox="0 0 24 24" aria-hidden="true">
                      {done === "message" ? <CheckGlyph /> : <CopyGlyph />}
                    </svg>
                  </button>
                </div>

                <div className="share-apps">
                  {TARGETS.map((t, i) => (
                    <button key={t} type="button" className="share-app" style={{ "--i": i } as CSSProperties} disabled={busy} onClick={() => share(t)}>
                      <span className={`share-app-icon is-${t}`}>
                        <AppGlyph target={t} />
                      </span>
                      <span className="share-app-name">{TARGET_NAMES[t]}</span>
                    </button>
                  ))}
                  {canUseShareMenu() ? (
                    <button type="button" className="share-app" style={{ "--i": TARGETS.length } as CSSProperties} disabled={busy} onClick={shareMenu}>
                      <span className="share-app-icon is-more">
                        <MoreGlyph />
                      </span>
                      <span className="share-app-name">More</span>
                    </button>
                  ) : null}
                </div>

                <SwitchRow label="Add the picture when sending" hint="Ctrl+V pastes it in the chat" on={copyPic} onToggle={toggleCopyPic} />

                <div className="share-actions">
                  <ActionTile
                    label="Copy picture"
                    doneLabel="Copied"
                    glyph={<PhotoGlyph />}
                    done={done === "picture"}
                    disabled={busy || !png}
                    onClick={() => png && run("picture", () => copyPicture(png).then(() => null), "Couldn't copy the picture")}
                  />
                  <ActionTile
                    label="Save picture"
                    doneLabel="Saved"
                    glyph={<SaveGlyph />}
                    done={done === "save"}
                    disabled={busy || !png}
                    onClick={() =>
                      png &&
                      run(
                        "save",
                        async () => {
                          const where = await savePicture(png, fileName);
                          return /[\\/]Pictures[\\/]Wallsong[\\/]/i.test(where) ? "Saved in Pictures\\Wallsong" : `Saved: ${where}`;
                        },
                        "Couldn't save the picture",
                      )
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        </>
      ) : null}
      {toast ? (
        <div key={toast.id} className="share-toast" role="status">
          <span className={`share-toast-icon${toast.ok ? "" : " is-bad"}`} aria-hidden="true">
            <svg width={12} height={12} viewBox="0 0 24 24">
              {toast.ok ? <CheckGlyph width={3.2} /> : <path d="M12 6v7.5M12 17.6v.4" fill="none" stroke="currentColor" strokeWidth={3.2} strokeLinecap="round" />}
            </svg>
          </span>
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}

/** Links in the message, shown without "https://" so the preview stays short. */
function linkify(text: string): ReactNode[] {
  return text.split(/(https?:\/\/\S+)/g).map((part, i) =>
    i % 2 ? (
      <span key={i} className="share-bubble-link">
        {part.replace(/^https?:\/\/(www\.)?/i, "")}
      </span>
    ) : (
      part
    ),
  );
}

function Segmented({ value, onChange }: { value: Mode; onChange: (m: Mode) => void }) {
  return (
    <div className="share-seg" role="tablist" aria-label="What to share" data-value={value}>
      <span className="share-seg-thumb" aria-hidden="true" />
      <button type="button" role="tab" aria-selected={value === "song"} onClick={() => onChange("song")}>
        <svg width={14} height={14} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 17.5V6.2l10-2.2v11.3" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          <path d="M9 17.5a2.8 2.3 0 1 1-5.6 0 2.8 2.3 0 0 1 5.6 0zM19 15.3a2.8 2.3 0 1 1-5.6 0 2.8 2.3 0 0 1 5.6 0z" fill="currentColor" />
        </svg>
        This song
      </button>
      <button type="button" role="tab" aria-selected={value === "app"} onClick={() => onChange("app")}>
        <MarkBars />
        Wallsong
      </button>
    </div>
  );
}

function SwitchRow({ label, hint, on, onToggle }: { label: string; hint?: string; on: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="share-row" role="switch" aria-checked={on} onClick={onToggle}>
      <span className="share-row-text">
        <span className="share-row-label">{label}</span>
        {hint ? <span className="share-row-hint">{hint}</span> : null}
      </span>
      <span className={`share-switch${on ? " is-on" : ""}`} aria-hidden="true">
        <span className="share-knob" />
      </span>
    </button>
  );
}

function ActionTile(props: { label: string; doneLabel: string; glyph: ReactNode; done: boolean; disabled?: boolean; onClick: () => void }) {
  const { label, doneLabel, glyph, done, disabled, onClick } = props;
  return (
    <button type="button" className={`share-tile${done ? " is-done" : ""}`} disabled={disabled} onClick={onClick}>
      <svg width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
        {done ? <CheckGlyph /> : glyph}
      </svg>
      <span>{done ? doneLabel : label}</span>
    </button>
  );
}

/** Wallsong's mark: equalizer bars on a pink to purple tile. */
function WallsongMark() {
  return (
    <svg className="share-mark" width={34} height={34} viewBox="0 0 34 34" aria-hidden="true">
      <defs>
        <linearGradient id="share-mark-fill" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff2d87" />
          <stop offset="1" stopColor="#7b2cff" />
        </linearGradient>
      </defs>
      <rect width="34" height="34" rx="10" fill="url(#share-mark-fill)" />
      <g stroke="#fff" strokeWidth={3.4} strokeLinecap="round">
        <path d="M9.5 20.2v-6.4M14.2 23.2V10.8M18.9 21.3v-8.6M23.6 24.3V9.7" />
      </g>
    </svg>
  );
}

const MarkBars = () => (
  <svg width={14} height={14} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M5 14.5v-5M9.7 18V6M14.3 15.8V8.2M19 19.5V4.5" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" />
  </svg>
);

const line = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

const CheckGlyph = ({ width = 2.2 }: { width?: number }) => <path d="m5 12.6 4.4 4.3L19 7.4" {...line} strokeWidth={width} />;
const CopyGlyph = () => (
  <g {...line}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2.6" />
    <path d="M15.5 8.5V6.6a2.1 2.1 0 0 0-2.1-2.1H6.6a2.1 2.1 0 0 0-2.1 2.1v6.8a2.1 2.1 0 0 0 2.1 2.1h1.9" />
  </g>
);
const PhotoGlyph = () => (
  <g {...line}>
    <rect x="4" y="5" width="16" height="14" rx="3" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m4.6 17 4.6-4.4 3.3 3 2.6-2.4 4.4 4" />
  </g>
);
const SaveGlyph = () => (
  <g {...line}>
    <path d="M12 4v10.5M8 10.6l4 4 4-4" />
    <path d="M5 15.5v1.8A2.7 2.7 0 0 0 7.7 20h8.6a2.7 2.7 0 0 0 2.7-2.7v-1.8" />
  </g>
);

/** Windows' share menu: an arrow leaving a box. */
const MoreGlyph = () => (
  <svg width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
    <g {...line} stroke="#fff" strokeWidth={2}>
      <path d="M12 14.5V3.8M8.2 7.4 12 3.6l3.8 3.8" />
      <path d="M8.6 10.2H7.4a2.4 2.4 0 0 0-2.4 2.4v5.6a2.4 2.4 0 0 0 2.4 2.4h9.2a2.4 2.4 0 0 0 2.4-2.4v-5.6a2.4 2.4 0 0 0-2.4-2.4h-1.2" />
    </g>
  </svg>
);

/** Plain white symbols on each app's colour; the name underneath says which app. */
function AppGlyph({ target }: { target: ShareTarget }) {
  switch (target) {
    case "whatsapp":
      return (
        <svg width={28} height={28} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 4.4c-4.5 0-8.1 3.1-8.1 6.9 0 2 1 3.8 2.6 5.1l-.8 3.3 3.7-1.8c.8.3 1.7.4 2.6.4 4.5 0 8.1-3.1 8.1-7s-3.6-6.9-8.1-6.9z" fill="#fff" />
          <g fill="currentColor">
            <circle cx="8.4" cy="11.3" r="1.15" />
            <circle cx="12" cy="11.3" r="1.15" />
            <circle cx="15.6" cy="11.3" r="1.15" />
          </g>
        </svg>
      );
    case "telegram":
      return (
        <svg width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4.6 19.4 20.2 12 4.6 4.6l-.1 5.7L15 12 4.5 13.7z" fill="#fff" />
        </svg>
      );
    case "x":
      // A plain "write a post" pencil; the name underneath says which app.
      return (
        <svg width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
          <g {...line} stroke="#fff" strokeWidth={2}>
            <path d="M12 5.5H7.2A2.7 2.7 0 0 0 4.5 8.2v8.6a2.7 2.7 0 0 0 2.7 2.7h8.6a2.7 2.7 0 0 0 2.7-2.7V12" />
            <path d="M17.6 4.3a1.7 1.7 0 0 1 2.4 2.4l-6.7 6.7-3.2.8.8-3.2z" />
          </g>
        </svg>
      );
    case "facebook":
      return (
        <svg width={28} height={28} viewBox="0 0 24 24" aria-hidden="true">
          <g {...line} stroke="#fff" strokeWidth={2}>
            <circle cx="9" cy="9" r="3" />
            <path d="M3.6 19c.6-3.1 2.7-4.8 5.4-4.8s4.8 1.7 5.4 4.8" />
            <circle cx="16.6" cy="9.6" r="2.4" />
            <path d="M16 14.3c2.3 0 4 1.3 4.6 3.9" />
          </g>
        </svg>
      );
    case "email":
      return (
        <svg width={28} height={28} viewBox="0 0 24 24" aria-hidden="true">
          <g {...line} stroke="#fff" strokeWidth={2}>
            <rect x="3.5" y="5.5" width="17" height="13" rx="2.6" />
            <path d="m4.5 7.5 7.5 5.6 7.5-5.6" />
          </g>
        </svg>
      );
  }
}
