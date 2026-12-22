import type { Settings } from "../lib/settings";
import type { SessionInfo, WsState } from "../lib/types";
import { Icon } from "./icons";

/**
 * The music services in the source menu. YouTube Music is searched and played inside
 * Wallsong; the others are followed through Windows media (SMTC): apps by their app id,
 * web players by the browser playing them (see media.rs). Picking one opens it if it
 * isn't running (open_service in lib.rs).
 */
export interface Service {
  id: ServiceId;
  name: string;
  /** settings.source for it. */
  source: string;
}

export type ServiceId = "apple" | "spotify" | "spotify-web" | "ytmusic" | "soundcloud" | "amazon" | "apple-web";

/** In the source menu's order. */
export const SERVICES: Service[] = [
  { id: "apple", name: "Apple Music", source: "svc:apple" },
  { id: "spotify", name: "Spotify", source: "svc:spotify" },
  { id: "spotify-web", name: "Spotify Web Player", source: "svc:spotify-web" },
  { id: "ytmusic", name: "YouTube Music", source: "svc:ytmusic" },
  { id: "soundcloud", name: "SoundCloud", source: "svc:soundcloud" },
  { id: "amazon", name: "Amazon Music", source: "svc:amazon" },
  { id: "apple-web", name: "Apple Music Web", source: "svc:apple-web" },
];

export const serviceById = (id: ServiceId) => SERVICES.find((s) => s.id === id)!;

/** Sources that play inside Wallsong (search results play here). */
export const playsInWallsong = (source: string) => source === "auto" || source === "wallsong" || source === "svc:ytmusic";

/** The service behind what's playing: Wallsong plays YouTube Music; other apps by their app id. */
export function activeService(settings: Settings, ws: WsState | null, sessions: SessionInfo[]): ServiceId | null {
  const picked = SERVICES.find((s) => s.source === settings.source);
  if (picked) return picked.id;
  if (ws?.mode === "wallsong" || settings.source === "wallsong") return "ytmusic";
  const id = (settings.source !== "auto" ? settings.source : (sessions.find((s) => s.playing)?.id ?? "")).toLowerCase();
  if (id.includes("spotify")) return "spotify";
  if (id.includes("applemusic") || id.includes("itunes")) return "apple";
  if (id.includes("amazon")) return "amazon";
  if (id.includes("soundcloud")) return "soundcloud";
  return null;
}

/** Where music comes from, in words. */
export function sourceName(settings: Settings, sessions: SessionInfo[]): string {
  const svc = SERVICES.find((s) => s.source === settings.source);
  if (svc) return svc.name;
  if (settings.source === "wallsong") return "Wallsong only";
  if (settings.source === "auto") return "Automatic";
  return sessions.find((s) => s.id === settings.source)?.name ?? settings.source;
}

const NOTE = "M16 3v10.6a3.4 3.4 0 1 1-2-3.1V6.4l-6 1.3v8.1a3.4 3.4 0 1 1-2-3.1V5.3z";
const GLOBE =
  "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm6.9 8h-3a14 14 0 0 0-1.2-5.2A7 7 0 0 1 18.9 11zM12 5c.8 1 1.7 3 1.9 6h-3.8c.2-3 1.1-5 1.9-6zm-2.7.8A14 14 0 0 0 8.1 11h-3a7 7 0 0 1 4.2-5.2zM5.1 13h3a14 14 0 0 0 1.2 5.2A7 7 0 0 1 5.1 13zM12 19c-.8-1-1.7-3-1.9-6h3.8c-.2 3-1.1 5-1.9 6zm2.7-.8a14 14 0 0 0 1.2-5.2h3a7 7 0 0 1-4.2 5.2z";

/** The service's app icon: its official colour in a rounded square, with a simple mark. */
export function ServiceIcon({ id, size }: { id: ServiceId | "auto"; size: number | string }) {
  if (id === "auto") {
    return (
      <span className="svc-icon svc-auto" style={{ width: size, height: size }}>
        <Icon name="wand" size={undefined} />
      </span>
    );
  }
  const web = id === "spotify-web" || id === "apple-web";
  const base = id === "spotify-web" ? "spotify" : id === "apple-web" ? "apple" : id;
  return (
    <span className={`svc-icon svc-${base}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 24 24">
        {base === "apple" && <path d={NOTE} fill="#fff" transform="translate(1 1) scale(0.9)" />}
        {base === "spotify" && (
          <g fill="none" stroke="#111" strokeLinecap="round">
            <path d="M6.5 9.2c3.8-1.2 8-.9 11.3 1" strokeWidth="2" />
            <path d="M7.2 12.5c3.1-.9 6.4-.6 9.2.9" strokeWidth="1.7" />
            <path d="M7.8 15.5c2.5-.6 5-.4 7.2.7" strokeWidth="1.4" />
          </g>
        )}
        {base === "ytmusic" && (
          <g>
            <circle cx="12" cy="12" r="6.6" fill="none" stroke="#fff" strokeWidth="1.5" />
            <path d="M10.2 9.2v5.6l4.6-2.8z" fill="#fff" />
          </g>
        )}
        {base === "soundcloud" && (
          <path
            d="M4 15.5h-.3a1.6 1.6 0 0 1 0-3.2H4zm1.3 0V11.8l1 .2v3.5zm2 0V10.6l1-.4v5.3zm2 0V9.8a4.7 4.7 0 0 1 9 1.6 2.1 2.1 0 1 1 .3 4.1z"
            fill="#fff"
          />
        )}
        {base === "amazon" && (
          <g fill="#fff">
            <path d={NOTE} transform="translate(2.5 0.5) scale(0.75)" />
            <path d="M5 17.2c3.9 2.3 10 2.4 14 0l.5.8c-4.3 2.7-10.7 2.6-15-.1z" />
          </g>
        )}
      </svg>
      {web && (
        <svg className="svc-web" viewBox="0 0 24 24">
          <path d={GLOBE} fill="currentColor" />
        </svg>
      )}
    </span>
  );
}
