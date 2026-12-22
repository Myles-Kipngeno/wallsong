import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LyricDepth } from "../components/LyricDepth";
import { LyricGlobe } from "../components/LyricGlobe";
import type { LyricLineIn } from "../lib/wordTiming";
import { MotionStage, TIMELINES, isMotionStyle, type MotionMode, type MotionOptions } from "../lyrics/transitions";
import { call } from "../lib/bus";
import { inTauri } from "../lib/native";
import { CLOCK_FONTS, LYRIC_FONTS } from "../lib/fonts";
import { GLOW_STYLE_HINTS } from "../components/GlowCanvas";
import { BACKGROUNDS, CARD_LAYOUTS, CANVAS_STYLES, LYRIC_STYLES, isSceneStyle, saveSettings, type DisplayRole, type LyricStyle, type Settings } from "../lib/settings";
import { checkForUpdates, installUpdate, type UpdateStatus } from "../lib/updater";
import { quitWallsong } from "../lib/lifecycle";
import type { Place, WsState } from "../lib/types";
import { resetDock } from "./Dock";
import { Icon, type IconName } from "./icons";
import { CardPreview } from "./PlayerCard";

type Section = "lyrics" | "clock" | "glow" | "colours" | "video" | "displays" | "controls" | "desktop" | "dock" | "card" | "general";

const SECTIONS: Array<{ id: Section; label: string; icon: IconName }> = [
  { id: "lyrics", label: "Lyrics", icon: "lyrics" },
  { id: "clock", label: "Clock", icon: "clock" },
  { id: "glow", label: "Glow", icon: "sparkle" },
  { id: "colours", label: "Colours", icon: "palette" },
  { id: "video", label: "Video", icon: "video" },
  { id: "displays", label: "Displays", icon: "monitor" },
  { id: "controls", label: "Controls", icon: "bottom" },
  { id: "desktop", label: "Desktop", icon: "grid" },
  { id: "dock", label: "Dock", icon: "dock" },
  { id: "card", label: "Player card", icon: "card" },
  { id: "general", label: "General", icon: "settings" },
];

/** How long to wait after typing before looking the city up. */
const CITY_DEBOUNCE_MS = 400;

/** Settings > Dock: type a city, pick the right one from what Open-Meteo knows. */
function CitySearch({ dock }: { dock: Settings["dock"] }) {
  const [text, setText] = useState("");
  const [places, setPlaces] = useState<Place[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    const q = text.trim();
    if (q.length < 2) {
      setPlaces([]);
      setStatus(null);
      return;
    }
    if (!inTauri) {
      setStatus("City search works in the Wallsong app.");
      return;
    }
    const id = setTimeout(() => {
      setStatus("Searching…");
      void call<Place[]>("weather_find", { city: q })
        .then((found) => {
          setPlaces(found);
          setStatus(found.length ? null : `No place called "${q}".`);
        })
        .catch((e) => setStatus(String(e)));
    }, CITY_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [text]);
  return (
    <div className="city">
      <div className="set-row">
        <span>City{dock.weatherCity ? `: ${dock.weatherCity}` : ""}</span>
        <input className="city-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={dock.weatherCity ? "Change city…" : "Type your city…"} spellCheck={false} />
      </div>
      {places.length > 0 && (
        <div className="city-results">
          {places.map((p) => (
            <button
              key={`${p.latitude},${p.longitude}`}
              className="pop-item"
              onClick={() => {
                void saveSettings({ dock: { weatherCity: p.name, weatherLat: p.latitude, weatherLon: p.longitude } });
                setText("");
                setPlaces([]);
              }}
            >
              <span>{p.name}</span>
              <small>{p.region}</small>
            </button>
          ))}
        </div>
      )}
      {status && <p className="set-hint">{status}</p>}
    </div>
  );
}

interface DisplayInfo {
  key: string;
  label: string;
  width: number;
  height: number;
  primary: boolean;
}

const ROLES: Array<{ id: DisplayRole; label: string }> = [
  { id: "all", label: "Everything" },
  { id: "video", label: "Video only" },
  { id: "lyrics", label: "Lyrics and clock" },
  { id: "off", label: "Off" },
];

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="set-row">
      <span>{label}</span>
      <button className={`switch${value ? " on" : ""}`} role="switch" aria-checked={value} onClick={() => onChange(!value)}>
        <i />
      </button>
    </label>
  );
}

function Slider({ label, value, min, max, step, onChange, format }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; format?: (v: number) => string }) {
  const [local, setLocal] = useState(value);
  const timer = useRef<number | null>(null);
  const pending = useRef<{ v: number; fn: (v: number) => void } | null>(null);

  useEffect(() => {
    if (timer.current === null) setLocal(value);
  }, [value]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
        if (pending.current) {
          pending.current.fn(pending.current.v);
          pending.current = null;
        }
      }
    };
  }, []);

  const handleChange = (v: number) => {
    setLocal(v);
    pending.current = { v, fn: onChange };
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const p = pending.current;
      pending.current = null;
      p?.fn(p.v);
    }, 250);
  };

  return (
    <label className="set-row">
      <span>{label}</span>
      <span className="slider">
        <input type="range" min={min} max={max} step={step} value={local} onChange={(e) => handleChange(Number(e.target.value))} />
        <output>{format ? format(local) : local.toFixed(2)}</output>
      </span>
    </label>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ id: T; label: string }>; onChange: (v: T) => void }) {
  return (
    <div className="set-row">
      <span>{label}</span>
      <span className="segmented">
        {options.map((o) => (
          <button key={o.id} className={o.id === value ? "on" : ""} onClick={() => onChange(o.id)}>
            {o.label}
          </button>
        ))}
      </span>
    </div>
  );
}

function ColourRow({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="set-row">
      <span>{label}</span>
      <span className="colour">
        <input type="color" value={value.slice(0, 7)} onChange={(e) => onChange(e.target.value)} />
        <code>{value.slice(0, 7)}</code>
      </span>
    </label>
  );
}

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** The style gallery: the newest (the canvas ones, Ribbon, Poster, Stars, Book, Globe, Depth, Cascade, Tape, Orbit, Slam, Mixed, Roll) first. */
const NEWEST = [...CANVAS_STYLES, "ribbon", "poster", "stars", "book", "globe", "depth", "cascade", "tape", "orbit", "slam", "mixed", "roll"];
const GALLERY = [...NEWEST.map((id) => LYRIC_STYLES.find((s) => s.id === id)!), ...LYRIC_STYLES.filter((s) => !NEWEST.includes(s.id))];

const isSection = (s: string | undefined): s is Section => SECTIONS.some((x) => x.id === s);

export function SettingsPanel({
  settings,
  section: initial,
  ws,
  c1,
  updateState,
  onEditDock,
}: {
  settings: Settings;
  section?: string;
  /** For the player card previews (they show the song playing). */
  ws: WsState | null;
  c1: string;
  updateState?: UpdateStatus | null;
  onEditDock: () => void;
}) {
  const [section, setSection] = useState<Section>(isSection(initial) ? initial : "lyrics");
  // Opened again at a particular page (e.g. the weather tile's "Set your city").
  useEffect(() => {
    if (isSection(initial)) setSection(initial);
  }, [initial]);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  useEffect(() => {
    if (inTauri) void call<DisplayInfo[]>("displays").then(setDisplays).catch(() => {});
    else setDisplays([{ key: "demo-1", label: "Display 1 (1920×1080) · main", width: 1920, height: 1080, primary: true }]);
  }, []);

  const ly = settings.lyrics;
  const cl = settings.clock;
  const gl = settings.glow;

  const pickStyle = (style: LyricStyle) => {
    // The big-word styles look best with the compact clock: switch it the first time only, so it can be switched back.
    const bigWords = style === "roll" || style === "globe" || isMotionStyle(style);
    // The tray's "Lyric style" item comes back from Globe, Book and Depth to the line style picked before them.
    const lyrics = isSceneStyle(style) && !isSceneStyle(ly.style) ? { style, previousStyle: ly.style } : { style };
    if (bigWords && !ly.rollClockApplied) void saveSettings({ lyrics: { ...lyrics, rollClockApplied: true }, clock: { layout: "compact" } });
    else void saveSettings({ lyrics });
  };

  return (
    <div className="settings">
      <nav className="settings-nav">
        {SECTIONS.map((s) => (
          <button key={s.id} className={s.id === section ? "on" : ""} onClick={() => setSection(s.id)}>
            <Icon name={s.icon} size={16} />
            {s.label}
          </button>
        ))}
      </nav>
      <div className="settings-body">
        {section === "lyrics" && (
          <>
            <h3>Style</h3>
            <div className="style-grid">
              {GALLERY.map((s) => (
                <button key={s.id} className={`style-tile${ly.style === s.id ? " on" : ""}`} onClick={() => pickStyle(s.id)} title={s.hint}>
                  <span className={`tp tp-${s.id}`}>
                    <StylePreview id={s.id} />
                  </span>
                  <span className="style-name">{s.label}</span>
                </button>
              ))}
            </div>
            <Segmented
              label="Background"
              value={settings.background}
              options={BACKGROUNDS.map((b) => ({ id: b.id, label: b.label }))}
              onChange={(background) => void saveSettings({ background })}
            />
            <p className="set-hint">Behind the lyrics when there's no music video. {BACKGROUNDS.find((b) => b.id === settings.background)?.hint}.</p>
            <h3>Font</h3>
            <div className="font-list">
              {LYRIC_FONTS.map((f) => (
                <button
                  key={f.id}
                  className={ly.font === f.id ? "on" : ""}
                  style={{ fontFamily: f.family, fontWeight: f.weight }}
                  onClick={() => void saveSettings({ lyrics: { font: f.id } })}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <p className="set-hint">Stack and Icons use this font; the other styles have their own lettering.</p>
            <Slider label="Text size" value={ly.size} min={0.6} max={1.8} step={0.05} format={pct} onChange={(size) => void saveSettings({ lyrics: { size } })} />
            {(ly.style === "orbit" || ly.style === "mixed") && (
              <Segmented
                label="Orbit look"
                value={ly.orbitLook}
                options={[
                  { id: "flat", label: "Flat" },
                  { id: "deep", label: "Deep" },
                ]}
                onChange={(orbitLook) => void saveSettings({ lyrics: { orbitLook } })}
              />
            )}
            {isMotionStyle(ly.style) && (
              <Toggle label="Use album colours" value={ly.albumColours} onChange={(albumColours) => void saveSettings({ lyrics: { albumColours } })} />
            )}
            <Toggle label="Show lyrics" value={ly.visible} onChange={(visible) => void saveSettings({ lyrics: { visible } })} />
          </>
        )}

        {section === "clock" && (
          <>
            <Segmented
              label="Layout"
              value={cl.layout}
              options={[
                { id: "tall", label: "Tall" },
                { id: "compact", label: "Compact" },
              ]}
              onChange={(layout) => void saveSettings({ clock: { layout } })}
            />
            {cl.layout === "compact" && <p className="set-hint">Compact is small and light, in its own font. The fonts below are for Tall.</p>}
            <h3>Font</h3>
            <div className="font-list clock-fonts">
              {CLOCK_FONTS.map((f) => (
                <button key={f.id} className={cl.font === f.id ? "on" : ""} onClick={() => void saveSettings({ clock: { font: f.id } })}>
                  <span style={{ fontFamily: f.family, fontWeight: f.weight }} className="clock-sample">
                    9:41
                  </span>
                  <small>{f.label}</small>
                </button>
              ))}
            </div>
            <Slider label="Size" value={cl.size} min={0.5} max={1.4} step={0.05} format={pct} onChange={(size) => void saveSettings({ clock: { size } })} />
            <Segmented label="Hours" value={cl.hours} options={[{ id: "12", label: "12-hour" }, { id: "24", label: "24-hour" }]} onChange={(hours) => void saveSettings({ clock: { hours } })} />
            <Toggle label="Show the date" value={cl.showDate} onChange={(showDate) => void saveSettings({ clock: { showDate } })} />
            <Toggle label="Show the clock" value={cl.visible} onChange={(visible) => void saveSettings({ clock: { visible } })} />
          </>
        )}

        {section === "glow" && (
          <>
            <Segmented
              label="Style"
              value={gl.style}
              options={[
                { id: "flame", label: "Flame" },
                { id: "smooth", label: "Smooth" },
                { id: "chase", label: "Chase" },
              ]}
              onChange={(style) => void saveSettings({ glow: { style } })}
            />
            <p className="set-hint">{GLOW_STYLE_HINTS[gl.style]}</p>
            {gl.style === "chase" && (
              <Slider label="Lights" value={gl.comets} min={1} max={3} step={1} format={(v) => String(Math.round(v))} onChange={(comets) => void saveSettings({ glow: { comets } })} />
            )}
            <Slider label="Thickness" value={gl.thickness} min={0.3} max={2.5} step={0.05} format={pct} onChange={(thickness) => void saveSettings({ glow: { thickness } })} />
            <Slider label="Brightness" value={gl.intensity} min={0.2} max={1.6} step={0.05} format={pct} onChange={(intensity) => void saveSettings({ glow: { intensity } })} />
            <Slider label="Movement" value={gl.motion} min={0} max={2} step={0.05} format={pct} onChange={(motion) => void saveSettings({ glow: { motion } })} />
            <Toggle label="Sparks" value={gl.sparks} onChange={(sparks) => void saveSettings({ glow: { sparks } })} />
            <Toggle label="Show the glow" value={gl.visible} onChange={(visible) => void saveSettings({ glow: { visible } })} />
          </>
        )}

        {section === "colours" && (
          <>
            <h3>Lyrics</h3>
            <Segmented label="Colours" value={ly.colorMode} options={[{ id: "auto", label: "From the album" }, { id: "custom", label: "My own" }]} onChange={(colorMode) => void saveSettings({ lyrics: { colorMode } })} />
            {ly.colorMode === "custom" && (
              <>
                <ColourRow label="Lyric text" value={ly.text} onChange={(text) => void saveSettings({ lyrics: { text } })} />
                <ColourRow label="Highlight" value={ly.highlight} onChange={(highlight) => void saveSettings({ lyrics: { highlight } })} />
                <ColourRow label="Secondary text" value={ly.secondary} onChange={(secondary) => void saveSettings({ lyrics: { secondary } })} />
              </>
            )}
            <h3>Glow</h3>
            <Segmented label="Colours" value={gl.colors} options={[{ id: "album", label: "From the album" }, { id: "custom", label: "My own" }]} onChange={(colors) => void saveSettings({ glow: { colors } })} />
            {gl.colors === "custom" && (
              <>
                <ColourRow label="Primary" value={gl.primary} onChange={(primary) => void saveSettings({ glow: { primary } })} />
                <ColourRow label="Secondary" value={gl.secondary} onChange={(secondary) => void saveSettings({ glow: { secondary } })} />
              </>
            )}
            <button
              className="pill-btn"
              onClick={() =>
                void saveSettings({
                  lyrics: { colorMode: "auto", text: "#ffffff", highlight: "#ff9a3d", secondary: "#c9c9d6" },
                  glow: { colors: "album", primary: "#ff3d8b", secondary: "#ff9a3d" },
                })
              }
            >
              Reset colours
            </button>
          </>
        )}

        {section === "video" && (
          <>
            <Toggle label="Music videos on the wallpaper" value={settings.video.enabled} onChange={(enabled) => void saveSettings({ video: { enabled } })} />
            <Slider label="Darken the video" value={settings.video.dim} min={0} max={0.7} step={0.05} format={pct} onChange={(dim) => void saveSettings({ video: { dim } })} />
            <p className="set-hint">With videos off, Wallsong shows the album art behind the lyrics instead. The dots above the player bar switch between versions of the video.</p>
          </>
        )}

        {section === "displays" && (
          <>
            {displays.map((d) => (
              <div className="set-row" key={d.key}>
                <span>{d.label}</span>
                <select
                  value={settings.displays[d.key] ?? "all"}
                  onChange={(e) => void saveSettings({ displays: { ...settings.displays, [d.key]: e.target.value as DisplayRole } })}
                >
                  {ROLES.filter((r) => !(d.primary && r.id === "off")).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>
            ))}
            {displays.length > 1 && (
              <div className="set-row">
                <span>Controls on</span>
                <select value={settings.controlsDisplay ?? displays.find((d) => d.primary)?.key ?? ""} onChange={(e) => void saveSettings({ controlsDisplay: e.target.value })}>
                  {displays.map((d) => (
                    <option key={d.key} value={d.key}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <p className="set-hint">Other screens mirror the main one. Their video plays silently, kept in step with the main screen.</p>
          </>
        )}

        {section === "controls" && (
          <>
            <Segmented
              label="Bottom layout"
              value={settings.controls.bottom}
              options={[
                { id: "bar", label: "Player bar (video)" },
                { id: "dock", label: "Dock" },
              ]}
              onChange={(bottom) => void saveSettings({ controls: { bottom } })}
            />
            <p className="set-hint">Player bar: the glass bar with the song list and search above it. Dock: the tiles (clock, weather, calendar, battery, desktop, recycle bin).</p>
            <Toggle label="Tilt the song list" value={settings.controls.tilt} onChange={(tilt) => void saveSettings({ controls: { tilt } })} />
          </>
        )}

        {section === "desktop" && (
          <>
            <Segmented
              label="Desktop icons"
              value={settings.general.desktopIcons}
              options={[
                { id: "shelf", label: "Shelf" },
                { id: "desktop", label: "Keep my layout" },
                { id: "dock", label: "Hidden" },
              ]}
              onChange={(desktopIcons) => void saveSettings({ general: { desktopIcons } })}
            />
            <p className="set-hint">
              Shelf: your desktop items in a slim glass shelf along the bottom, with pinned items and stacks. They're still the real items: open, right-click, rename, drag
              out to Explorer, or drop files on the shelf to copy them to your Desktop. Windows' own icons are hidden meanwhile, and their layout comes back exactly when you
              quit, pick Keep my layout, or use "Restore my icon layout" in the tray menu. Keep my layout: Windows' icons, untouched. Hidden: they open from the Dock's
              Desktop tile.
            </p>
          </>
        )}

        {section === "dock" && (
          <>
            <h3>Weather</h3>
            <CitySearch dock={settings.dock} />
            <Segmented
              label="Temperature"
              value={settings.dock.weatherUnit}
              options={[
                { id: "c", label: "°C" },
                { id: "f", label: "°F" },
              ]}
              onChange={(weatherUnit) => void saveSettings({ dock: { weatherUnit } })}
            />
            <h3>Clock</h3>
            <Segmented
              label="Clock style"
              value={settings.dock.clockStyle}
              options={[
                { id: "analog", label: "Analog" },
                { id: "digital", label: "Digital" },
              ]}
              onChange={(clockStyle) => void saveSettings({ dock: { clockStyle } })}
            />
            <h3>Tiles</h3>
            <div className="set-buttons">
              <button className="pill-btn" onClick={onEditDock}>
                Edit Dock
              </button>
              <button className="pill-btn" onClick={() => resetDock(settings)}>
                Reset Dock
              </button>
            </div>
            <p className="set-hint">Edit Dock: remove tiles with −, add them with +, drag to reorder. Reset puts every tile back in its first order; your pins stay. Right-click the Dock for these too.</p>
          </>
        )}

        {section === "card" && (
          <>
            <h3>Layout</h3>
            <div className="card-grid">
              {CARD_LAYOUTS.map((l) => (
                // A div, not a button: the preview inside is the real card, buttons and all.
                <div
                  key={l.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={settings.card.layout === l.id}
                  className={`card-tile${settings.card.layout === l.id ? " on" : ""}`}
                  onClick={() => void saveSettings({ card: { layout: l.id } })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") void saveSettings({ card: { layout: l.id } });
                  }}
                >
                  <CardPreview layout={l.id} ws={ws} settings={settings} c1={c1} />
                  <span className="style-name">{l.label}</span>
                </div>
              ))}
            </div>
            <Toggle label="Tilt the card" value={settings.card.tilt} onChange={(tilt) => void saveSettings({ card: { tilt } })} />
            <Toggle label="Keep above all windows" value={settings.card.onTop} onChange={(onTop) => void saveSettings({ card: { onTop } })} />
            <Toggle label="Lyrics in the card" value={settings.card.lyrics} onChange={(lyrics) => void saveSettings({ card: { lyrics } })} />
            <p className="set-hint">Click the song in the Dock to open the card. Right-click it (or its ··· button) for the player menu.</p>
          </>
        )}

        {section === "general" && (
          <>
            <Toggle label="Keep the screen awake while music plays" value={settings.keepAwake} onChange={(keepAwake) => void saveSettings({ keepAwake })} />
            {/* Back where v0.4 had them; Controls shows the same two settings. */}
            <Toggle label="Tilt the song list" value={settings.controls.tilt} onChange={(tilt) => void saveSettings({ controls: { tilt } })} />
            <h3>Updates</h3>
            <Segmented
              label="Auto-updates"
              value={settings.general.autoUpdate}
              options={[
                { id: "auto", label: "Auto-install" },
                { id: "notify", label: "Notify" },
                { id: "off", label: "Manual" },
              ]}
              onChange={(autoUpdate) => void saveSettings({ general: { autoUpdate } })}
            />
            <div className="set-row">
              <span>{updateSummary(updateState)}</span>
              {updateState?.phase === "ready" || updateState?.phase === "available" ? (
                <button className="pill-btn primary" onClick={() => void installUpdate().catch(() => {})}>
                  Install v{updateState.version}
                </button>
              ) : (
                <button
                  className="pill-btn"
                  disabled={!inTauri || updateState?.phase === "checking" || updateState?.phase === "downloading" || updateState?.phase === "installing"}
                  onClick={() => void checkForUpdates().catch(() => {})}
                >
                  {updateState?.phase === "checking" ? "Checking…" : "Check for updates"}
                </button>
              )}
            </div>
            <h3>Troubleshooting</h3>
            <Toggle
              label="Desktop debug log"
              value={settings.general.desktopDebugLog}
              onChange={(desktopDebugLog) => void saveSettings({ general: { desktopDebugLog } })}
            />
            {settings.general.desktopDebugLog && <p className="set-hint">Writing to %LOCALAPPDATA%\Wallsong\desktop.log. Turn it off when you're done.</p>}
            <p className="set-hint">From anywhere: Ctrl+Alt+Space opens search, Ctrl+Alt+H switches clean view (only the lyrics or the video), Ctrl+Alt+Q quits.</p>
            <p className="set-hint">Wallsong {updateState?.currentVersion ?? "0.5.4"}</p>
          </>
        )}
        <div className="set-buttons set-quit">
          <button className="pill-btn" onClick={quitWallsong}>
            Quit Wallsong
          </button>
        </div>
      </div>
    </div>
  );
}

function updateSummary(u?: UpdateStatus | null): string {
  if (!inTauri) return "Updates work in the installed Wallsong app.";
  if (!u) return "Ready to check for updates.";
  switch (u.phase) {
    case "checking":
      return "Checking GitHub Releases…";
    case "available":
      return `Wallsong v${u.version ?? ""} is available.`;
    case "downloading": {
      const pct = u.total ? ` (${Math.min(100, Math.round((u.downloaded / u.total) * 100))}%)` : "…";
      return `Downloading v${u.version ?? ""}${pct}`;
    }
    case "ready":
      return `Wallsong v${u.version ?? ""} is downloaded and ready to install.`;
    case "installing":
      return `Installing v${u.version ?? ""} and restarting…`;
    case "up-to-date":
      return `You're on the latest version (v${u.currentVersion}).`;
    case "error":
      return u.error ? `Update check failed: ${u.error}` : "Update check failed.";
    default:
      return `Installed version: v${u.currentVersion}`;
  }
}

const TILE_OPTIONS: MotionOptions = { size: 1, orbitLook: "flat", albumColours: false, accent: "#ff3d14", secondary: "#e6c02c" };

/** Gallery tiles for the motion styles: one still frame of the real style, from a test timeline. */
const TILE_FRAMES: Record<MotionMode, { timeline: string; timeMs: () => number }> = {
  cascade: { timeline: "cascade-fast", timeMs: () => 1090 },
  tape: { timeline: "tape", timeMs: () => 1580 },
  orbit: { timeline: "orbit", timeMs: () => 1600 },
  slam: { timeline: "slam", timeMs: () => 1170 },
  mixed: { timeline: "mixed", timeMs: () => 4500 },
};

/** One word every 0.9 s, looping. */
const DEPTH_SAMPLE: LyricLineIn[] = "your words fly up to the stars".split(" ").map((text, i) => ({ time: i * 0.9, text }));
const DEPTH_LOOP_S = DEPTH_SAMPLE.length * 0.9;

/**
 * Depth, live: the camera flies one word on every 0.9 s. Depth places its words by the
 * window's size, so it draws on a window-sized frame scaled down into the tile.
 */
function DepthPreview() {
  const frame = useRef<HTMLSpanElement>(null);
  const [getTime] = useState(() => {
    const start = performance.now();
    return () => ((performance.now() - start) / 1000) % DEPTH_LOOP_S;
  });
  useLayoutEffect(() => {
    const el = frame.current;
    const tile = el?.parentElement;
    if (!el || !tile) return;
    const fit = () => (el.style.transform = `scale(${tile.clientWidth / window.innerWidth}, ${tile.clientHeight / window.innerHeight})`);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(tile);
    return () => ro.disconnect();
  }, []);
  return (
    <span ref={frame} className="tp-depth-frame">
      <LyricDepth lines={DEPTH_SAMPLE} getTime={getTime} />
    </span>
  );
}

const GLOBE_SAMPLE: LyricLineIn[] = [
  { time: 0, text: "your words wrap round the world" },
  { time: 2.8, text: "and roll up a band" },
  { time: 4.6, text: "when the line is full" },
];
/** The sample loops after this long (s). */
const GLOBE_LOOP_S = 7.5;
/** The globe is drawn at this size and scaled into the tile, so its words keep their shapes. */
const GLOBE_FRAME = { w: 400, h: 250 };

/** Globe, live: the real ball turning through a short sample, looping. */
function GlobePreview() {
  const frame = useRef<HTMLSpanElement>(null);
  const [getTime] = useState(() => {
    const start = performance.now();
    return () => ((performance.now() - start) / 1000) % GLOBE_LOOP_S;
  });
  useLayoutEffect(() => {
    const el = frame.current;
    const tile = el?.parentElement;
    if (!el || !tile) return;
    const fit = () => (el.style.transform = `scale(${tile.clientWidth / GLOBE_FRAME.w})`);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(tile);
    return () => ro.disconnect();
  }, []);
  return (
    <span ref={frame} className="tp-globe-frame" style={{ width: GLOBE_FRAME.w, height: GLOBE_FRAME.h }}>
      {/* Close up, so the words read at tile size: the ball fills the tile, top and bottom just cut off. */}
      <LyricGlobe lines={GLOBE_SAMPLE} getTime={getTime} radius={Math.round(GLOBE_FRAME.h * 0.68)} label="Wallsong" />
    </span>
  );
}

/** The Stars tile's constellation (in its 100 x 56 drawing); the last word is the one being sung. */
const STARS_TILE = [
  { word: "your", x: 12, y: 30 },
  { word: "words", x: 28, y: 15 },
  { word: "draw", x: 43, y: 31 },
  { word: "the", x: 58, y: 17 },
  { word: "stars", x: 79, y: 24 },
];

/** A four-point star: thin rays `rx` across and `ry` up, `w` wide at the middle. */
function starPath(x: number, y: number, rx: number, ry: number, w: number): string {
  return `M${x - rx},${y}L${x},${y - w}L${x + rx},${y}L${x},${y + w}Z M${x},${y - ry}L${x + w},${y}L${x},${y + ry}L${x - w},${y}Z`;
}

/** Tiny static sample of each lyric style for the gallery (Globe, Depth and the motion styles move). */
function StylePreview({ id }: { id: string }) {
  if (id === "globe") return <GlobePreview />;
  if (id === "book")
    return (
      <span className="tp-book-page">
        <span>the lamps along the harbour came on one by one, and </span>
        <b>
          <mark>your</mark> <mark className="now">words</mark> read
        </b>
        <span> as the water broke them into pieces</span>
      </span>
    );
  if (id === "depth") return <DepthPreview />;
  if (isMotionStyle(id)) {
    const f = TILE_FRAMES[id];
    return <MotionStage still lines={TIMELINES[f.timeline].lines} mode={id} timeMs={f.timeMs} options={TILE_OPTIONS} />;
  }
  switch (id) {
    case "roll":
      return (
        <>
          <b className="rp">your</b>
          <b className="rc">words</b>
          <b className="rn">roll</b>
        </>
      );
    case "drop":
      return (
        <>
          <b>your</b>
          <b>words</b>
          <b>fall</b>
        </>
      );
    case "stars":
      // A small constellation like the wallpaper's: four-point stars with their names, joined
      // in order (and one extra link), the word being sung ringed with long rays, its name big.
      return (
        <svg viewBox="0 0 100 56">
          <polyline points={STARS_TILE.map((s) => `${s.x},${s.y}`).join(" ")} />
          <line x1={STARS_TILE[0].x} y1={STARS_TILE[0].y} x2={STARS_TILE[2].x} y2={STARS_TILE[2].y} className="extra" />
          {STARS_TILE.map((s, i) => {
            const now = i === STARS_TILE.length - 1;
            return (
              <g key={s.word}>
                <path d={starPath(s.x, s.y, now ? 11 : 2.6, now ? 8 : 2.2, now ? 0.55 : 0.4)} />
                {now && <circle cx={s.x} cy={s.y} r="5.2" className="ring" />}
                <text x={s.x} y={s.y + (now ? 13.5 : 5.6)} className={now ? "now" : undefined}>
                  {s.word}
                </text>
              </g>
            );
          })}
        </svg>
      );
    case "chat":
      return (
        <>
          <i className="b1">your words</i>
          <i className="b2">land here</i>
        </>
      );
    case "icons":
      return (
        <>
          <b>night 🌙</b>
          <b className="u">ride 🚗</b>
        </>
      );
    case "lens":
      return (
        <b>
          {"words".split("").map((c, i) => (
            <span key={i} style={{ transform: `scale(${[1, 1.35, 1.6, 1.35, 1][i]})` }}>
              {c}
            </span>
          ))}
        </b>
      );
    case "woofer":
      return (
        <svg viewBox="0 0 100 56">
          {[27, 22, 17, 12].map((r, i) => (
            <circle key={r} cx="50" cy="28" r={r} className={i % 2 ? "cone" : "ring"} />
          ))}
          <text x="50" y="35">BASS</text>
        </svg>
      );
    case "shatter":
      return (
        <svg viewBox="0 0 100 56">
          <text x="50" y="41">BREAK</text>
          <path d="M44 -2 L48 17 L41 28 L52 38 L47 58 M48 17 L66 9 L82 -2 M52 38 L74 44 L104 40 M41 28 L20 33 L-4 27" />
        </svg>
      );
    case "skyline":
      return (
        <svg viewBox="0 0 100 56">
          {[..."STREET"].map((c, i) => {
            const top = [34, 27, 37, 30, 25, 35][i];
            return (
              <g key={i} className={i < 4 ? "on" : undefined}>
                <rect x={11 + i * 13} y={top} width="12" height={56 - top} />
                <path d={`M${14 + i * 13} ${top + 5}v20M${18 + i * 13} ${top + 5}v20`} />
                <text x={17 + i * 13} y={top - 1}>{c}</text>
              </g>
            );
          })}
        </svg>
      );
    case "vinyl":
      return (
        <svg viewBox="0 0 100 56">
          {[46, 41, 27, 22].map((r) => (
            <circle key={r} cx="50" cy="58" r={r} />
          ))}
          <circle cx="50" cy="58" r="16" className="label" />
          <path id="tp-vinyl-line" className="line" d="M18 58 A32 32 0 0 1 82 58" />
          <text>
            <textPath href="#tp-vinyl-line" startOffset="50%">
              spin <tspan>THE</tspan> track
            </textPath>
          </text>
        </svg>
      );
    case "swarm":
      return (
        <svg viewBox="0 0 100 56">
          <text x="50" y="38">SPARK</text>
          {Array.from({ length: 46 }, (_, i) => (
            <rect key={i} x={(i * 37) % 99} y={(i * 23) % 55} width={1 + (i % 3) * 0.5} height={1 + (i % 3) * 0.5} className={i % 2 ? "c1" : undefined} />
          ))}
        </svg>
      );
    case "arena":
      return (
        <svg viewBox="0 0 100 56">
          <path className="beam" d="M20 38L2 0M20 38L14 0M20 38L-6 14M80 38L98 0M80 38L86 0M80 38L106 14" />
          <rect x="17" y="8" width="66" height="30" />
          <text x="50" y="30">HANDS UP</text>
          <path className="crowd" d="M2 60v-8a3 3 0 1 1 6 0v8ZM9 60l1 -15h1.6l1 15ZM14 60v-5a3 3 0 1 1 6 0v5ZM21 60l1 -12h1.6l1 12ZM26 60v-9a3 3 0 1 1 6 0v9ZM33 60l1 -16h1.6l1 16ZM39 60v-6a3 3 0 1 1 6 0v6ZM46 60l1 -13h1.6l1 13ZM51 60v-8a3 3 0 1 1 6 0v8ZM58 60l1 -15h1.6l1 15ZM63 60v-5a3 3 0 1 1 6 0v5ZM70 60l1 -12h1.6l1 12ZM75 60v-9a3 3 0 1 1 6 0v9ZM82 60l1 -16h1.6l1 16ZM87 60v-7a3 3 0 1 1 6 0v7ZM94 60l1 -14h1.6l1 14Z" />
        </svg>
      );
    case "thunder":
      return (
        <svg viewBox="0 0 100 56">
          <path className="cloud" d="M14 12a8 8 0 0 1 10-9a12 12 0 0 1 22-2a11 11 0 0 1 20 2a9 9 0 0 1 18 9Z" />
          <path className="bolt" d="M56 10L49 18L55 21L46 31" />
          <text x="50" y="47">STORM</text>
        </svg>
      );
    case "neon":
      return (
        <svg viewBox="0 0 100 56">
          <path d="M28 0v9M72 0v9" />
          <rect x="14" y="9" width="72" height="38" rx="6" />
          <text x="50" y="34">tonight</text>
        </svg>
      );
    case "ribbon":
      // The ribbon, turned over at both ends, with its words along the curve.
      return (
        <svg viewBox="0 0 100 56">
          <path className="back" d="M-4 14 Q6 10 16 27 L14 36 Q4 24 -4 25Z M104 38 Q94 44 84 27 L86 19 Q96 30 104 28Z" />
          <path className="front" d="M13 24 Q34 12 52 21 T87 16 L87 33 Q70 45 50 38 T13 40Z" />
          <path id="tp-ribbon-line" fill="none" d="M17 35 Q35 23 52 32 T85 27" />
          <text>
            <textPath href="#tp-ribbon-line" startOffset="50%">
              your <tspan>words</tspan> flow
            </textPath>
          </text>
        </svg>
      );
    case "poster":
      return (
        <b>
          <small>YOUR WORDS</small>
          LAND
        </b>
      );
    default:
      return <b>{id === "sweep" ? "WORDS" : id === "stretch" ? "HERE" : id === "tube" ? "BEAT" : id === "scrawl" ? "your words" : "your words land"}</b>;
  }
}
