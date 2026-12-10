import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { inTauri } from "../lib/native";
import { useSettings } from "../lib/settings";
import { checkForUpdates, closeUpdatePopup, fitUpdatePopup, installUpdate, useUpdateState, type UpdateStatus } from "../lib/updater";
import "./updatePopup.css";

/**
 * The update popup: a small always-on-top window above the right end of the taskbar
 * (opened by src-tauri/src/updater.rs). It shows up when a new version has downloaded, so
 * you can update from wherever you are, and when you ask for a check (tray or Settings).
 *
 * - Ready: "Update now" or "Later". With Auto-install on, it updates by itself after a
 *   short countdown unless you press Later.
 * - Up to date: says so and closes itself.
 * - A failed check or install: says what went wrong, with Try again.
 */

const ICON = new URL("../../src-tauri/icons/128x128.png", import.meta.url).href;
/** Seconds before Auto-install updates by itself. */
const COUNTDOWN = 10;
/** How long "up to date" stays up. */
const UP_TO_DATE_MS = 4000;
/** A check that never reports back (it raced a background one that failed) gives up quietly. */
const STUCK_MS = 45000;
/** Transparent room round the card for its shadow, in CSS px (.up-root's padding). */
const MARGIN = 12;

export function UpdatePopup() {
  const live = useUpdateState();
  const status = inTauri ? live : DEMO;
  const settings = useSettings();
  const auto = settings.general.autoUpdate === "auto";
  const phase = status?.phase ?? "checking";
  const version = status?.version ?? "";

  // Auto-install: count down once per ready version; Later closes the popup and stops it.
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (phase !== "ready" || !auto || !version) {
      setLeft(null);
      return;
    }
    let n = COUNTDOWN;
    setLeft(n);
    const id = window.setInterval(() => {
      n -= 1;
      setLeft(n);
      if (n <= 0) {
        window.clearInterval(id);
        void install();
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [phase, auto, version]);

  // Nothing to do: close on our own.
  useEffect(() => {
    const ms = phase === "up-to-date" ? UP_TO_DATE_MS : phase === "checking" || phase === "idle" ? STUCK_MS : 0;
    if (!ms) return;
    const id = window.setTimeout(() => close(false), ms);
    return () => window.clearTimeout(id);
  }, [phase]);

  // The window is only as tall as the card (a transparent window still takes clicks).
  const card = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !inTauri) return;
    let last = 0;
    const fit = () => {
      const h = Math.ceil(el.offsetHeight) + 2 * MARGIN;
      if (h !== last) void fitUpdatePopup((last = h)).catch(() => {});
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const percent = status?.total ? Math.min(100, Math.round((status.downloaded / status.total) * 100)) : null;
  let title: string;
  let sub: string;
  let actions: "update" | "retry" | "close" | null = "close";
  switch (phase) {
    case "ready":
    case "available":
      title = `Wallsong ${version} is ready`;
      sub = left !== null ? `Updating in ${left}s` : "Wallsong restarts to finish";
      actions = "update";
      break;
    case "downloading":
      title = `Downloading Wallsong ${version}`;
      sub = percent !== null ? `${percent}%` : "Starting…";
      break;
    case "installing":
      title = `Updating to Wallsong ${version}`;
      sub = "Wallsong restarts in a moment";
      actions = null;
      break;
    case "up-to-date":
      title = "Wallsong is up to date";
      sub = `You have version ${status?.currentVersion ?? ""}`;
      break;
    case "error":
      title = "Couldn't update Wallsong";
      sub = firstLine(status?.error) || "Something went wrong";
      actions = "retry";
      break;
    default:
      title = "Checking for updates…";
      sub = `You have version ${status?.currentVersion ?? ""}`;
  }

  return (
    <div className="up-root">
      <div ref={card} className="up-card" role="status" aria-live="polite">
        <img className="up-icon" src={ICON} alt="" draggable={false} />
        <div className="up-text">
          <span className="up-title">{title}</span>
          <span className={phase === "error" ? "up-sub wrap" : "up-sub"} title={phase === "error" ? status?.error ?? undefined : undefined}>
            {sub}
          </span>
        </div>
        {actions === "update" && (
          <div className="up-actions">
            <button className="up-btn primary" onClick={() => void install()}>
              Update now
            </button>
            <button className="up-btn" onClick={() => close(true)}>
              Later
            </button>
          </div>
        )}
        {actions === "retry" && (
          <div className="up-actions">
            <button className="up-btn primary" onClick={() => void checkForUpdates().catch(() => {})}>
              Try again
            </button>
            <button className="up-btn" onClick={() => close(false)}>
              Close
            </button>
          </div>
        )}
        {actions === "close" && (
          <button className="up-x" title="Close" aria-label="Close" onClick={() => close(false)}>
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
            </svg>
          </button>
        )}
        {/* Download progress, or the time left before Auto-install. */}
        {phase === "downloading" && percent !== null && <i className="up-bar" style={{ transform: `scaleX(${percent / 100})` }} />}
        {phase === "ready" && left !== null && <i key={version} className="up-bar countdown" style={{ animationDuration: `${COUNTDOWN}s` }} />}
      </div>
    </div>
  );
}

function install() {
  return installUpdate().catch(() => {});
}

function close(later: boolean) {
  if (inTauri) void closeUpdatePopup(later).catch(() => {});
}

function firstLine(text: string | null | undefined): string {
  return (text ?? "").split("\n")[0].trim();
}

/** Browser demo: /?view=update&phase=ready (or downloading, installing, up-to-date, error, checking). */
const DEMO: UpdateStatus | null = (() => {
  if (inTauri || typeof location === "undefined") return null;
  const phase = (new URLSearchParams(location.search).get("phase") ?? "ready") as UpdateStatus["phase"];
  return {
    phase,
    version: "0.5.7",
    currentVersion: "0.5.6",
    body: null,
    date: null,
    downloaded: 6_200_000,
    total: 9_400_000,
    error: phase === "error" ? "error sending request for url (https://github.com/…/latest.json)" : null,
  };
})();
