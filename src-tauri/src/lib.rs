//! Wallsong native core.
//!
//! Windows:
//! - `wallpaper` sits behind the desktop icons on the main screen. It shows the
//!   clock, lyrics, glow and video, and hosts Wallsong's own player (YouTube Music).
//! - `wall-1`, `wall-2`... do the same on your other screens, mirroring the main one,
//!   each set in Settings > Displays to everything, video, lyrics or off.
//! - `overlay` is the control layer: a see-through window as big as the screen,
//!   above the icons and below your apps. It only catches the mouse over its own
//!   pieces (player bar, list, cards); everywhere else clicks go to the desktop.
//!
//! Background workers:
//! - `media`   reads what other apps are playing (Windows media session).
//! - `audio`   captures what the speakers play and emits `beat`.
//! - `desktop` handles window layering behind and on the desktop.
//! - `shelf`   sends the battery every 10 s, and at once when the charger goes in or out.
//! - the icon guard, a second wallsong.exe started through Explorer, gives the
//!   desktop icons back however this process ends (see main.rs).

mod artist;
mod cover;
mod share;
mod diag;
mod lyrics;
mod meta;
mod settings;
mod updater;
mod weather;
mod ytmusic;

#[cfg(windows)]
mod audio;
/// The curtain's picture: your own Windows wallpaper (src/ui/Curtain.tsx).
#[cfg(windows)]
mod curtain;
/// Ctrl+Alt+H, Ctrl+Alt+Q and clean view's double-click on the desktop.
#[cfg(windows)]
mod hotkeys;
/// Public so main.rs can run the icon guard (`wallsong.exe --icon-guard <pid>`).
#[cfg(windows)]
pub mod desktop;
#[cfg(windows)]
mod desktop_watch;
#[cfg(windows)]
mod media;
/// Public so the icon guard (main.rs) can put the Windows wallpaper back too.
#[cfg(windows)]
pub mod wallpaper_backup;
/// Public so the icon guard (main.rs) can put the desktop icon layout back too.
#[cfg(windows)]
pub mod icon_layout;
#[cfg(windows)]
pub mod desktop_shelf;
#[cfg(windows)]
mod shelf;
/// Optional Spotify connection: like and seek for songs playing in Spotify.
#[cfg(windows)]
mod spotify;
/// The playing app's volume in Windows' mixer.
#[cfg(windows)]
mod volume;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};

use settings::Settings;

/// Every window must use the same browser arguments, or WebView2 refuses to open it (they
/// share one browser process). Setting them replaces wry's defaults, which are kept:
/// wry 0.57 uses `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection` plus
/// `--autoplay-policy=no-user-gesture-required`. Added so the wallpaper never stops painting:
/// Runs as each YouTube player frame starts. When YouTube sees dropped frames it saves a
/// quality ceiling for 30 days (yt-player-performance-cap) and applies it to every later video:
/// one bad minute (a busy PC, a driver hiccup) left every video at 240p for a month, whatever
/// the connection. Clearing it at start-up lets each player pick from the screen size and the
/// connection again; within a session YouTube still lowers the quality if frames really drop.
const YT_FRAME_SCRIPT: &str = r#"(() => {
  if (!/(^|.)youtube(-nocookie)?.com$/.test(location.hostname) || !location.pathname.startsWith("/embed")) return;
  try {
    localStorage.removeItem("yt-player-performance-cap");
    localStorage.removeItem("yt-player-performance-cap-active-set");
  } catch (_) {}
})();"#;

/// Chromium may decide a window behind the desktop icons is hidden or covered
/// (CalculateNativeWinOcclusion) and stop rendering or throttle it. One --disable-features only.
/// Keep tauri.conf.json's `additionalBrowserArgs` the same.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --autoplay-policy=no-user-gesture-required";

/// Parts of the control layer that catch the mouse, in physical screen pixels.
static HIT_REGIONS: Mutex<Vec<(f64, f64, f64, f64)>> = Mutex::new(Vec::new());
/// Bumped whenever HIT_REGIONS changes so hit-testing skips work when the cursor is idle.
static HIT_REGIONS_REV: AtomicU64 = AtomicU64::new(0);
/// Set while the shelf drags an item out: hit-testing leaves the control layer click-through,
/// then applies its own answer again afterwards.
static HIT_PAUSED: AtomicBool = AtomicBool::new(false);
/// Keep-awake is on in Settings, and music is playing.
static KEEP_AWAKE: AtomicBool = AtomicBool::new(false);
static PLAYING: AtomicBool = AtomicBool::new(false);
/// "Hide desktop icons while Wallsong runs" is on.
static HIDE_ICONS: AtomicBool = AtomicBool::new(false);
/// Serialises hiding and showing the icons, so quitting can't race the keeper thread.
static ICONS_LOCK: Mutex<()> = Mutex::new(());
/// How often the hidden icons are hidden again (Explorer re-shows them after F5 or a restart).
const ICONS_KEEPER_INTERVAL: Duration = Duration::from_secs(3);

/// The main wallpaper window's life. It starts hidden, in place behind the icons, while its page
/// paints the curtain (a picture of your own wallpaper); `frontend_ready` shows it, so the
/// hand-over from the plain desktop can't flash. Leaving: the page fades back to the curtain,
/// then Wallsong exits (`graceful_quit`). The desktop repairs only run while it's shown, so
/// nothing shows the window early or brings it back while Wallsong goes.
static STAGE: AtomicU8 = AtomicU8::new(STAGE_WAITING);
const STAGE_WAITING: u8 = 0;
const STAGE_SHOWN: u8 = 1;
const STAGE_LEAVING: u8 = 2;
/// Shows the wallpaper anyway if its page never says it's ready.
const REVEAL_TIMEOUT: Duration = Duration::from_secs(3);
/// Quitting or updating: how long the page gets to fade to the curtain before Wallsong goes on anyway.
const CURTAIN_TIMEOUT: Duration = Duration::from_millis(900);
/// Explorer paints the wallpaper a moment after it's set: the windows stay that long after.
const WALLPAPER_PAINT: Duration = Duration::from_millis(200);
/// A quit that takes longer than this ends anyway (Explorer not answering); the icon guard then
/// puts back whatever is left once Wallsong is gone.
const QUIT_DEADLINE: Duration = Duration::from_secs(4);
/// An exit that isn't a quit (rare) waits at most this long for the desktop to come back.
const EXIT_CLEANUP_WAIT: Duration = Duration::from_millis(1500);
/// A quit has started (every way out runs it once).
static QUITTING: AtomicBool = AtomicBool::new(false);
/// The quit has done its clean-up: the next exit request goes through.
static EXIT_READY: AtomicBool = AtomicBool::new(false);
/// The page's curtain has faded in (it calls `finish_exit`).
static CURTAIN_CLOSED: AtomicBool = AtomicBool::new(false);

/// The tray's "Clean view" item, ticked to match the controls (they own the setting).
struct CleanViewMenuItem(CheckMenuItem<Wry>);

/// The tray's "Desktop icons: ..." item, relabelled when the setting changes.
struct IconsMenuItem(MenuItem<Wry>);

/// Settings > Desktop > Desktop icons: "shelf" (Wallsong's desktop shelf, the default),
/// "desktop" (Windows' icons in your own layout) or "dock" (hidden; reachable from the Dock's Desktop tile).
fn icons_value(settings: &Value) -> &str {
    settings["general"]["desktopIcons"].as_str().unwrap_or("shelf")
}

/// The shelf and "Hidden" both hide Windows' icon list (the existing hide feature).
fn hide_icons_setting(settings: &Value) -> bool {
    matches!(icons_value(settings), "dock" | "shelf")
}

fn icons_menu_label(value: &str) -> &'static str {
    match value {
        "desktop" => "Desktop icons: my layout",
        "dock" => "Desktop icons: hidden",
        _ => "Desktop icons: shelf",
    }
}

/// The tray's "Lyric style: ..." item, relabelled when the style changes.
struct LyricStyleMenuItem(MenuItem<Wry>);

/// The tray's "Background" submenu: Blur and Shine, the one in use ticked.
struct BackgroundMenuItems {
    blur: CheckMenuItem<Wry>,
    shine: CheckMenuItem<Wry>,
}

/// Behind the lyrics when there's no music video: "blur" or "shine" (the default, as in src/lib/settings.ts).
fn background_value(settings: &Value) -> &'static str {
    match settings["background"].as_str() {
        Some("blur") => "blur",
        _ => "shine",
    }
}

/// Ticks the background in use (and unticks the other, which a click toggles by itself).
fn tick_background(app: &AppHandle, background: &str) {
    if let Some(items) = app.try_state::<BackgroundMenuItems>() {
        let _ = items.blur.set_checked(background == "blur");
        let _ = items.shine.set_checked(background == "shine");
    }
}

/// The tray's "Lyric emojis" checkbox.
struct LyricEmojisMenuItem(CheckMenuItem<Wry>);

/// Emojis next to sung words like love, home or fire, in every lyric style; on unless turned
/// off (as in src/lib/settings.ts).
fn lyric_emojis_value(settings: &Value) -> bool {
    settings["lyrics"]["emojis"].as_bool().unwrap_or(true)
}

/// The tray's "Connect Spotify..." / "Disconnect Spotify" item (relabelled by spotify.rs).
pub(crate) struct SpotifyMenuItem(pub(crate) MenuItem<Wry>);

/// Settings > Lyrics > Style; Globe unless one was picked (as in src/lib/settings.ts).
fn lyric_style_value(settings: &Value) -> &str {
    settings["lyrics"]["style"].as_str().unwrap_or("globe")
}

/// The current style by name: "Lyric style: Globe", "Lyric style: Stack"...
fn lyric_style_menu_label(style: &str) -> String {
    let mut name = style.chars();
    let name = name.next().map(|c| c.to_uppercase().chain(name).collect::<String>()).unwrap_or_default();
    format!("Lyric style: {name}")
}

/// A music service from the source menu: its app if it's installed, else its website.
/// With `query`, its search for that text ("<title> <artist>"). With `if_closed`, nothing
/// happens when it's already open. Returns "app", "web" or "running".
#[tauri::command]
fn open_service(service: String, query: Option<String>, if_closed: bool) -> Result<String, String> {
    #[cfg(windows)]
    {
        // (link scheme, Store package, exe names, site name in window titles, home, search)
        let (scheme, store, exes, site, home, search): (Option<&str>, Option<&str>, &[&str], &str, &str, &str) = match service.as_str() {
            "spotify" => (Some("spotify"), None, &["spotify"], "", "https://open.spotify.com/", "https://open.spotify.com/search/{q}"),
            "spotify-web" => (None, None, &[], "spotify", "https://open.spotify.com/", "https://open.spotify.com/search/{q}"),
            "apple" => (None, Some("AppleInc.AppleMusicWin"), &["applemusic"], "", "https://music.apple.com/", "https://music.apple.com/us/search?term={q}"),
            "apple-web" => (None, None, &[], "apple music", "https://music.apple.com/", "https://music.apple.com/us/search?term={q}"),
            "amazon" => (None, Some("AmazonMobileLLC.AmazonMusic"), &["amazon music"], "", "https://music.amazon.com/", "https://music.amazon.com/search/{q}"),
            "soundcloud" => (None, Some("SoundCloud"), &["soundcloud"], "soundcloud", "https://soundcloud.com/", "https://soundcloud.com/search?q={q}"),
            "ytmusic" => (None, None, &[], "youtube music", "https://music.youtube.com/", "https://music.youtube.com/search?q={q}"),
            _ => return Err(format!("unknown service {service}")),
        };
        if if_closed && query.is_none() && (desktop::app_running(exes) || (!site.is_empty() && !desktop::browsers_showing(site).is_empty())) {
            return Ok("running".into());
        }
        let app_link = scheme.filter(|s| desktop::protocol_registered(s));
        let target = match (&query, app_link) {
            (Some(q), Some(s)) => format!("{s}:search:{}", urlencoding::encode(q)),
            (None, Some(s)) => format!("{s}:"),
            (Some(q), None) => search.replace("{q}", &urlencoding::encode(q)),
            (None, None) => match store.and_then(desktop::store_app_id) {
                Some(app_id) => format!("shell:AppsFolder\\{app_id}"),
                None => home.to_string(),
            },
        };
        let how = if target.starts_with("http") { "web" } else { "app" };
        diag::log(format!("source: opening {service} ({how}): {target}"));
        desktop::shell_open(&target)?;
        Ok(how.into())
    }
    #[cfg(not(windows))]
    {
        let _ = (service, query, if_closed);
        Err("only on Windows".into())
    }
}

// ---------- the desktop shelf (src/desktop_shelf.rs) ----------

#[cfg(not(windows))]
const NOT_HERE: &str = "the desktop shelf is only on Windows";

/// Everything on the desktop (the shelf groups it).
#[tauri::command]
async fn desktop_items() -> Result<Value, String> {
    #[cfg(windows)]
    return Ok(json!(shelf::on_com_thread(desktop_shelf::items).await??));
    #[cfg(not(windows))]
    Err(NOT_HERE.into())
}

/// Opens a desktop item, as double-clicking it would.
#[tauri::command]
async fn desktop_open(id: String) -> Result<(), String> {
    #[cfg(windows)]
    return shelf::on_com_thread(move || desktop_shelf::open(&id)).await?;
    #[cfg(not(windows))]
    {
        let _ = id;
        Err(NOT_HERE.into())
    }
}

/// The item's real Windows context menu, at the pointer.
#[tauri::command]
async fn desktop_menu(app: AppHandle, id: String) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let _ = app;
        return Ok(json!(shelf::on_com_thread(move || desktop_shelf::context_menu(&id)).await??));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, id);
        Err(NOT_HERE.into())
    }
}

#[tauri::command]
async fn desktop_rename(id: String, name: String) -> Result<(), String> {
    #[cfg(windows)]
    return shelf::on_com_thread(move || desktop_shelf::rename(&id, &name)).await?;
    #[cfg(not(windows))]
    {
        let _ = (id, name);
        Err(NOT_HERE.into())
    }
}

/// A real Windows drag of the item; the mouse button is still down.
#[tauri::command]
async fn desktop_drag_out(app: AppHandle, id: String) -> Result<u32, String> {
    #[cfg(windows)]
    {
        let overlay = app.get_webview_window("overlay");
        return desktop_shelf::on_main_thread(&app, move || {
            // An open stack's scrim makes the whole control layer catch the mouse, so the drop would
            // land on Wallsong itself. Let the mouse through for the whole drag (immediate here, on
            // the main thread) and keep hit-testing from turning it back on until the drag ends.
            HIT_PAUSED.store(true, Ordering::Release);
            if let Some(o) = &overlay {
                let _ = o.set_ignore_cursor_events(true);
            }
            let result = desktop_shelf::drag_out(&id);
            HIT_PAUSED.store(false, Ordering::Release);
            result
        })
        .await?;
    }
    #[cfg(not(windows))]
    {
        let _ = (app, id);
        Err(NOT_HERE.into())
    }
}

/// Files dropped on the shelf are copied to your Desktop.
#[tauri::command]
async fn desktop_drop_in(paths: Vec<String>) -> Result<usize, String> {
    #[cfg(windows)]
    return shelf::on_com_thread(move || desktop_shelf::copy_in(&paths)).await?;
    #[cfg(not(windows))]
    {
        let _ = paths;
        Err(NOT_HERE.into())
    }
}

#[tauri::command]
async fn desktop_open_folder() -> Result<(), String> {
    #[cfg(windows)]
    return shelf::on_com_thread(desktop_shelf::open_desktop_folder).await?;
    #[cfg(not(windows))]
    Err(NOT_HERE.into())
}

/// The app, for workers that need to tell the windows something.
static APP: OnceLock<AppHandle> = OnceLock::new();

/// The icon guard has been started this run (at most one per run).
#[cfg(windows)]
static ICON_GUARD_STARTED: AtomicBool = AtomicBool::new(false);

/// Starts the icon guard: `wallsong.exe --icon-guard <our pid>`, hidden. It waits for
/// this process to end, however it ends (End task, a dev rebuild, a crash), then
/// shows the desktop icons again (see main.rs). At most one per run; it can stay
/// when the icons go back on the desktop.
///
/// Explorer starts it, so it isn't Wallsong's child: `cargo run` (under `tauri dev`)
/// keeps its children in a job object that dies with cargo on every rebuild, and
/// End task can take a whole process tree. If Explorer can't, it's started directly,
/// detached and without a window.
#[cfg(windows)]
fn start_icon_guard() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use windows::Win32::System::Threading::{CREATE_NO_WINDOW, DETACHED_PROCESS};

    if ICON_GUARD_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let pid = std::process::id().to_string();
    let started = std::env::current_exe().map_err(|e| e.to_string()).and_then(|exe| {
        desktop::launch_through_explorer(exe.to_string_lossy().into_owned(), format!("--icon-guard {pid}")).or_else(|e| {
            log::warn!("Explorer couldn't start the desktop icon guard ({e}); starting it directly");
            Command::new(&exe)
                .args(["--icon-guard", &pid])
                .creation_flags(CREATE_NO_WINDOW.0 | DETACHED_PROCESS.0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                // Dropping the Child releases our handle to the guard; it runs on by itself.
                .map(drop)
                .map_err(|e| e.to_string())
        })
    });
    if let Err(e) = started {
        // Try again the next time the icons are hidden.
        ICON_GUARD_STARTED.store(false, Ordering::SeqCst);
        log::warn!("couldn't start the desktop icon guard: {e}");
    }
}

/// Ctrl+C, Ctrl+Break, closing the terminal, logging off or shutting down:
/// show the desktop icons, then let Windows end Wallsong as usual.
#[cfg(windows)]
unsafe extern "system" fn on_console_event(event: u32) -> windows::core::BOOL {
    use windows::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_CLOSE_EVENT, CTRL_C_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT};
    if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT) {
        apply_icons(false);
        wallpaper_backup::restore("Ctrl+C, the terminal closing, logoff or shutdown");
        icon_layout::restore("Ctrl+C, the terminal closing, logoff or shutdown");
    }
    // Not handled here: the default handler still ends the process.
    windows::core::BOOL(0)
}

/// Records the setting and hides or shows the icons to match.
fn apply_icons(hide: bool) {
    // The guard is in place before anything is hidden.
    #[cfg(windows)]
    if hide {
        start_icon_guard();
    }
    let _guard = ICONS_LOCK.lock();
    HIDE_ICONS.store(hide, Ordering::SeqCst);
    #[cfg(windows)]
    if let Err(e) = desktop::set_desktop_icons_visible(!hide) {
        log::warn!("couldn't {} the desktop icons: {e}", if hide { "hide" } else { "show" });
    }
    // Showing or hiding the icon list doesn't rebuild the desktop, but check the layers anyway.
    #[cfg(windows)]
    request_relayer("desktop icons toggled");
}

/// Re-hides the icons every few seconds while the setting is on.
fn start_icon_keeper() {
    std::thread::spawn(|| loop {
        std::thread::sleep(ICONS_KEEPER_INTERVAL);
        let _guard = ICONS_LOCK.lock();
        if HIDE_ICONS.load(Ordering::SeqCst) {
            #[cfg(windows)]
            let _ = desktop::set_desktop_icons_visible(false);
        }
    });
}

// ---------- screens ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DisplayInfo {
    /// Stable name Windows gives the screen, e.g. \\.\DISPLAY2.
    key: String,
    label: String,
    width: u32,
    height: u32,
    primary: bool,
}

fn monitor_key(m: &Monitor) -> String {
    m.name().cloned().unwrap_or_else(|| format!("{}x{}@{},{}", m.size().width, m.size().height, m.position().x, m.position().y))
}

fn monitors(app: &AppHandle) -> (Option<Monitor>, Vec<Monitor>) {
    let primary = app.primary_monitor().ok().flatten();
    let all = app.available_monitors().unwrap_or_default();
    (primary, all)
}

fn display_list(app: &AppHandle) -> Vec<DisplayInfo> {
    let (primary, all) = monitors(app);
    let primary_key = primary.as_ref().map(monitor_key);
    all.iter()
        .enumerate()
        .map(|(i, m)| {
            let key = monitor_key(m);
            let is_primary = Some(&key) == primary_key.as_ref();
            DisplayInfo {
                label: format!("Display {} ({}×{}){}", i + 1, m.size().width, m.size().height, if is_primary { " · main" } else { "" }),
                width: m.size().width,
                height: m.size().height,
                primary: is_primary,
                key,
            }
        })
        .collect()
}

fn find_monitor(app: &AppHandle, key: &str) -> Option<Monitor> {
    monitors(app).1.into_iter().find(|m| monitor_key(m) == key)
}

#[cfg(windows)]
fn rect_of(m: &Monitor) -> desktop::Rect {
    desktop::Rect { x: m.position().x, y: m.position().y, width: m.size().width as i32, height: m.size().height as i32 }
}

/// Which screen a window belongs to: the main wallpaper is on the primary screen,
/// mirrors carry their screen in their label's lookup table.
static MIRROR_DISPLAYS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

pub fn mirror_labels() -> Vec<String> {
    MIRROR_DISPLAYS.lock().map(|t| t.iter().map(|(l, _)| l.clone()).collect()).unwrap_or_default()
}

fn display_of_window(app: &AppHandle, label: &str) -> Option<String> {
    match label {
        "wallpaper" => monitors(app).0.as_ref().map(monitor_key),
        "overlay" => app.state::<Settings>().get()["controlsDisplay"].as_str().map(str::to_string).or_else(|| monitors(app).0.as_ref().map(monitor_key)),
        _ => MIRROR_DISPLAYS.lock().ok()?.iter().find(|(l, _)| l == label).map(|(_, k)| k.clone()),
    }
}

/// Opens or closes a mirror wallpaper on each extra screen, as Settings > Displays says.
fn apply_displays(app: &AppHandle, settings: &Value) {
    let (primary, all) = monitors(app);
    let primary_key = primary.as_ref().map(monitor_key);
    let mut wanted: Vec<(String, Monitor)> = vec![];
    for m in all {
        let key = monitor_key(&m);
        if Some(&key) == primary_key.as_ref() {
            continue;
        }
        let role = settings["displays"][&key].as_str().unwrap_or("lyrics");
        if role != "off" {
            wanted.push((key, m));
        }
    }

    let mut table = MIRROR_DISPLAYS.lock().map(|t| t.clone()).unwrap_or_default();
    // Close mirrors whose screen is gone or switched off.
    table.retain(|(label, key)| {
        let keep = wanted.iter().any(|(k, _)| k == key);
        if !keep {
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.close();
            }
        }
        keep
    });
    for (key, m) in wanted {
        if table.iter().any(|(_, k)| *k == key) {
            continue;
        }
        let label = (1..)
            .map(|i| format!("wall-{i}"))
            .find(|l| !table.iter().any(|(t, _)| t == l) && app.get_webview_window(l).is_none())
            .unwrap_or_else(|| "wall-x".into());
        let url = format!("index.html?view=mirror&display={}", urlencoding::encode(&key));
        match WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
            .title("Wallsong")
            .decorations(false)
            .resizable(false)
            .skip_taskbar(true)
            .visible(false)
            .focused(false)
            // Never transparent behind the content, and no shadow frame around it.
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .shadow(false)
            .additional_browser_args(BROWSER_ARGS)
            .build()
        {
            Ok(window) => {
                #[cfg(windows)]
                if let Err(e) = desktop::attach_behind_icons(&window, rect_of(&m)) {
                    log::warn!("couldn't put the mirror behind the icons on {key}: {e}");
                }
                #[cfg(not(windows))]
                {
                    let _ = window.set_position(*m.position());
                    let _ = window.set_size(*m.size());
                    let _ = window.show();
                }
                table.push((label, key));
            }
            Err(e) => log::warn!("couldn't open a wallpaper on {key}: {e}"),
        }
    }
    if let Ok(mut t) = MIRROR_DISPLAYS.lock() {
        *t = table;
    }
    // Screens switched on or off: black Windows wallpaper exactly where Wallsong is.
    #[cfg(windows)]
    {
        let covers: Vec<desktop::Rect> = wallpaper_windows(app).into_iter().map(|(_, r)| r).collect();
        std::thread::spawn(move || wallpaper_backup::set_covered(&covers));
    }
}

/// Places the control layer over the screen chosen in Settings (the main one by default).
fn layout_overlay(app: &AppHandle, settings: &Value) -> tauri::Result<()> {
    let Some(overlay) = app.get_webview_window("overlay") else { return Ok(()) };
    let monitor = settings["controlsDisplay"]
        .as_str()
        .and_then(|key| find_monitor(app, key))
        .or_else(|| monitors(app).0)
        .or_else(|| monitors(app).1.into_iter().next());
    if let Some(m) = monitor {
        overlay.set_position(PhysicalPosition::new(m.position().x, m.position().y))?;
        // One pixel short of the screen, so Windows doesn't mistake it for a
        // full-screen app (that would hide the taskbar and mute notifications).
        overlay.set_size(PhysicalSize::new(m.size().width, m.size().height.saturating_sub(1)))?;
    }
    Ok(())
}

/// Native side of a settings change.
fn apply_settings(app: &AppHandle, old: Option<&Value>, value: &Value) {
    #[cfg(windows)]
    {
        let source_changed = old.map_or(true, |o| o["source"] != value["source"]);
        if source_changed {
            let source = value["source"].as_str().unwrap_or("auto");
            media::set_pinned(match source {
                "auto" => None,
                // Wallsong-only, and YouTube Music (searched and played inside Wallsong): follow nothing else.
                "wallsong" | "svc:ytmusic" => Some("\u{0}wallsong-only".into()),
                // "svc:spotify"... (matched by app id or browser) or a Windows app id.
                app_id => Some(app_id.to_string()),
            });
        }
    }
    // Settings > General > Desktop debug log.
    diag::set_enabled(value["general"]["desktopDebugLog"].as_bool().unwrap_or(false));

    let awake_changed = old.map_or(true, |o| o["keepAwake"] != value["keepAwake"]);
    if awake_changed {
        KEEP_AWAKE.store(value["keepAwake"].as_bool().unwrap_or(true), Ordering::Relaxed);
    }

    let icons_changed = old.map_or(true, |o| hide_icons_setting(o) != hide_icons_setting(value));
    if icons_changed {
        apply_icons(hide_icons_setting(value));
    }

    let icon_mode_changed = old.map_or(true, |o| icons_value(o) != icons_value(value));
    if icon_mode_changed {
        if let Some(item) = app.try_state::<IconsMenuItem>() {
            let _ = item.0.set_text(icons_menu_label(icons_value(value)));
        }
        // At startup the layout keeper starts in the saved mode (see setup).
        #[cfg(windows)]
        if old.is_some() {
            icon_layout::set_mode(icon_layout::Mode::from_setting(Some(icons_value(value))));
        }
    }

    let displays_changed = old.map_or(true, |o| o["displays"] != value["displays"]);
    if displays_changed {
        apply_displays(app, value);
    }

    let overlay_changed = old.map_or(true, |o| o["controlsDisplay"] != value["controlsDisplay"]);
    if overlay_changed {
        let _ = layout_overlay(app, value);
    }

    let lyric_style_changed = old.map_or(true, |o| lyric_style_value(o) != lyric_style_value(value));
    if lyric_style_changed {
        if let Some(item) = app.try_state::<LyricStyleMenuItem>() {
            let _ = item.0.set_text(lyric_style_menu_label(lyric_style_value(value)));
        }
    }

    let background_changed = old.map_or(true, |o| background_value(o) != background_value(value));
    if background_changed {
        tick_background(app, background_value(value));
    }

    let emojis_changed = old.map_or(true, |o| lyric_emojis_value(o) != lyric_emojis_value(value));
    if emojis_changed {
        if let Some(item) = app.try_state::<LyricEmojisMenuItem>() {
            let _ = item.0.set_checked(lyric_emojis_value(value));
        }
    }
}

/// Saves a partial settings change, tells every window, and applies the native parts.
fn change_settings(app: &AppHandle, patch: &Value) -> Result<Value, String> {
    let old_value = app.state::<Settings>().get();
    let value = app.state::<Settings>().update(patch)?;
    let _ = app.emit("settings", &value);
    apply_settings(app, Some(&old_value), &value);
    Ok(value)
}

// ---------- the control layer ----------

/// Keeps the control layer directly above the desktop icons (and below your apps).
fn settle_overlay(overlay: &WebviewWindow) {
    #[cfg(windows)]
    desktop::settle_above_icons(overlay);
    #[cfg(not(windows))]
    let _ = overlay;
}

fn show_overlay(app: &AppHandle, event: &str) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.show();
        let _ = overlay.set_focus();
        let _ = app.emit_to("overlay", event, ());
    }
}

/// Lets the mouse through everywhere except over the control layer's own pieces.
fn start_hit_testing(app: AppHandle) {
    std::thread::spawn(move || {
        let mut interactive: Option<bool> = None;
        let mut last_cursor: Option<(i32, i32)> = None;
        let mut last_rev = u64::MAX;
        loop {
            #[cfg(windows)]
            let cursor = desktop::cursor();
            #[cfg(not(windows))]
            let cursor: Option<(i32, i32)> = None;
            if HIT_PAUSED.load(Ordering::Acquire) {
                interactive = None;
                last_rev = u64::MAX;
                std::thread::sleep(Duration::from_millis(33));
                continue;
            }
            let rev = HIT_REGIONS_REV.load(Ordering::Acquire);
            let moved = cursor != last_cursor;
            if moved || rev != last_rev {
                last_cursor = cursor;
                last_rev = rev;
                if let Some(overlay) = app.get_webview_window("overlay") {
                    let inside = match cursor {
                        Some((x, y)) => {
                            let (x, y) = (x as f64, y as f64);
                            HIT_REGIONS.lock().map(|r| r.iter().any(|(l, t, w, h)| x >= *l && x < l + w && y >= *t && y < t + h)).unwrap_or(false)
                        }
                        // Without a cursor position (other OS), keep the layer clickable.
                        None => true,
                    };
                    if interactive != Some(inside) {
                        let _ = overlay.set_ignore_cursor_events(!inside);
                        interactive = Some(inside);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(if moved { 33 } else { 75 }));
        }
    });
}

/// Keeps the screen on while music plays, if Settings says so.
fn start_keep_awake() {
    std::thread::spawn(|| loop {
        if KEEP_AWAKE.load(Ordering::Relaxed) && PLAYING.load(Ordering::Relaxed) {
            #[cfg(windows)]
            desktop::keep_awake_tick();
        }
        std::thread::sleep(Duration::from_secs(20));
    });
}

/// Debug test command {"visibility": "auto" | "shown" | "covered"}: 0 follows the screen,
/// 1 acts as if the wallpaper were in view, 2 as if covered (for measuring both on a busy PC).
static VISIBILITY_OVERRIDE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Watches whether the wallpaper is covered by a fullscreen app or window, and pauses animations and beats.
#[cfg(windows)]
fn start_visibility_watch(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_covered: Option<bool> = None;
        let mut cached_rect: Option<desktop::Rect> = None;
        let mut ticks = 0u32;
        loop {
            std::thread::sleep(Duration::from_millis(500));
            if cached_rect.is_none() || ticks % 20 == 0 {
                cached_rect = monitors(&app).0.or_else(|| monitors(&app).1.into_iter().next()).map(|m| rect_of(&m));
            }
            ticks = ticks.wrapping_add(1);
            let covered = match VISIBILITY_OVERRIDE.load(Ordering::Relaxed) {
                1 => false,
                2 => true,
                _ => cached_rect.map(|r| desktop::is_monitor_covered(r)).unwrap_or(false),
            };

            if last_covered != Some(covered) {
                last_covered = Some(covered);
                audio::set_covered(covered);
                let payload = json!({ "covered": covered });
                let _ = app.emit_to("wallpaper", "visibility", payload.clone());
                let _ = app.emit_to("overlay", "visibility", payload.clone());
                for label in mirror_labels() {
                    let _ = app.emit_to(&label, "visibility", payload.clone());
                }
            }
        }
    });
}

/// The wallpaper windows (main and mirrors) with the screen each one covers.
#[cfg(windows)]
fn wallpaper_windows(app: &AppHandle) -> Vec<(WebviewWindow, desktop::Rect)> {
    let mut out = Vec::new();
    if let (Some(win), Some(main)) = (app.get_webview_window("wallpaper"), monitors(app).0.or_else(|| monitors(app).1.into_iter().next())) {
        out.push((win, rect_of(&main)));
    }
    let table = MIRROR_DISPLAYS.lock().map(|t| t.clone()).unwrap_or_default();
    for (label, key) in table {
        if let (Some(win), Some(m)) = (app.get_webview_window(&label), find_monitor(app, &key)) {
            out.push((win, rect_of(&m)));
        }
    }
    out
}

#[cfg(windows)]
fn describe_event(e: &desktop_watch::Event) -> String {
    use desktop_watch::Event::*;
    match e {
        SettingChange { spi, text } => {
            let name = match spi {
                0x0014 => " SPI_SETDESKWALLPAPER",
                0x002F => " SPI_SETWORKAREA",
                0x0071 => " SPI_SETDESKPATTERN",
                _ => "",
            };
            format!("WM_SETTINGCHANGE spi=0x{spi:X}{name} text={text:?}")
        }
        ExplorerRestarted => "TaskbarCreated (Explorer restarted)".into(),
        DisplayChange { width, height } => format!("WM_DISPLAYCHANGE {width}x{height}"),
        DpiChanged { dpi } => format!("WM_DPICHANGED dpi={dpi}"),
        Suspend => "power: suspend".into(),
        Resume => "power: resume".into(),
        Lock => "session: lock".into(),
        Unlock => "session: unlock".into(),
        EndSession => "WM_ENDSESSION (shutdown or logoff)".into(),
        DesktopWindow { what, class, hwnd } => format!("desktop window {what}: {class} 0x{hwnd:X}"),
        DesktopForeground { class } => format!("desktop is foreground ({class}): Win+D / Show desktop / desktop click"),
    }
}

/// Screens or scaling may have changed: the watchdog re-reads them.
#[cfg(windows)]
static SCREENS_CHANGED: AtomicBool = AtomicBool::new(true);
#[cfg(windows)]
static RELAYER: OnceLock<std::sync::mpsc::Sender<&'static str>> = OnceLock::new();

/// Something may have disturbed the desktop layers: check (and repair) them now, and again
/// shortly after, because Explorer sometimes re-orders its windows a moment later.
#[cfg(windows)]
fn request_relayer(reason: &'static str) {
    if let Some(tx) = RELAYER.get() {
        let _ = tx.send(reason);
    }
}

/// Checks every wallpaper window and repairs what drifted (does nothing when all is right).
#[cfg(windows)]
fn relayer_all(app: &AppHandle, reason: &str) {
    // Not before the wallpaper is shown (a repair would show it early), nor while Wallsong goes.
    if STAGE.load(Ordering::SeqCst) != STAGE_SHOWN {
        return;
    }
    for (win, rect) in wallpaper_windows(app) {
        match desktop::relayer(&win, rect) {
            Ok(Some(did)) => diag::log(format!("relayer {} ({reason}): {did}", win.label())),
            Ok(None) => {}
            Err(e) => diag::log(format!("relayer {} ({reason}) failed: {e}", win.label())),
        }
    }
}

/// Runs the checks a request asks for: at once, then 150 ms, 600 ms and 2 s later.
#[cfg(windows)]
fn start_relayer(app: AppHandle) {
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::Instant;
    let (tx, rx) = std::sync::mpsc::channel::<&'static str>();
    if RELAYER.set(tx).is_err() {
        return;
    }
    std::thread::spawn(move || {
        let mut due: Vec<Instant> = Vec::new();
        let mut reason = "";
        loop {
            let wait = due.iter().min().map_or(Duration::from_secs(3600), |t| t.saturating_duration_since(Instant::now()));
            match rx.recv_timeout(wait) {
                Ok(r) => {
                    reason = r;
                    let now = Instant::now();
                    due = [0u64, 150, 600, 2000].iter().map(|ms| now + Duration::from_millis(*ms)).collect();
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            let now = Instant::now();
            if due.iter().any(|t| *t <= now) {
                due.retain(|t| *t > now);
                relayer_all(&app, reason);
            }
        }
    });
}

/// Everything the desktop watch reports: logged, and the layers re-checked where it matters.
#[cfg(windows)]
fn on_desktop_event(e: desktop_watch::Event) {
    use desktop_watch::Event::*;
    diag::log(format!("event {}", describe_event(&e)));
    match e {
        EndSession => {
            // The page fades to your wallpaper; the clean-up below can't wait for it.
            if let Some(app) = APP.get() {
                let _ = app.emit("app-will-exit", ());
            }
            apply_icons(false);
            wallpaper_backup::restore("Windows is shutting down or logging off");
            icon_layout::restore("Windows is shutting down or logging off");
        }
        Suspend | Lock => {}
        DisplayChange { .. } | DpiChanged { .. } | Resume | ExplorerRestarted => {
            SCREENS_CHANGED.store(true, Ordering::SeqCst);
            let reason = match e {
                ExplorerRestarted => "Explorer restarted",
                Resume => "resume",
                _ => "display change",
            };
            request_relayer(reason);
        }
        SettingChange { .. } => request_relayer("settings change"),
        Unlock => request_relayer("unlock"),
        DesktopForeground { .. } => request_relayer("Win+D / Show desktop"),
        DesktopWindow { .. } => request_relayer("Explorer changed a desktop window"),
    }
}

/// Once a second: is every wallpaper window still where it belongs? Repairs what drifted
/// (a few cheap Win32 calls, nothing when all is right) and logs each change.
#[cfg(windows)]
fn start_desktop_watchdog(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        let mut windows: Vec<(WebviewWindow, desktop::Rect)> = Vec::new();
        let mut checked = 0u32;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            #[cfg(debug_assertions)]
            run_test_commands(&app);
            // Screens are re-read every 5 s, or at once after a display change.
            if SCREENS_CHANGED.swap(false, Ordering::SeqCst) || checked % 5 == 0 {
                windows = wallpaper_windows(&app);
            }
            checked = checked.wrapping_add(1);
            if STAGE.load(Ordering::SeqCst) != STAGE_SHOWN {
                continue;
            }
            for (win, rect) in &windows {
                let h = desktop::health(win, *rect);
                if diag::enabled() && last.get(win.label()) != Some(&h.summary) {
                    diag::log(format!("watchdog {}: {} {}", win.label(), if h.ok { "OK" } else { "PROBLEM" }, h.summary));
                    last.insert(win.label().to_string(), h.summary);
                }
                if !h.ok {
                    match desktop::relayer(win, *rect) {
                        Ok(Some(did)) => diag::log(format!("watchdog repaired {}: {did}", win.label())),
                        Ok(None) => {}
                        Err(e) => diag::log(format!("watchdog couldn't repair {}: {e}", win.label())),
                    }
                }
            }
        }
    });
}

/// Debug builds only, for the desktop flash test: lines of JSON in
/// %LOCALAPPDATA%\Wallsong\test-commands.jsonl are run once and the file removed.
/// {"settings": {...}} changes settings like the Settings page, {"ws": {...}} sends a
/// player command like the controls, {"searchPlay": "query"} plays the songs found,
/// {"wallpaper": "restore" | "takeover"} switches the black Windows wallpaper off or on,
/// {"visibility": "shown" | "covered" | "auto"} overrides the covered-screen check,
/// {"quit": true} quits like the tray menu.
#[cfg(all(windows, debug_assertions))]
fn run_test_commands(app: &AppHandle) {
    let Some(dir) = diag::data_dir() else { return };
    let path = dir.join("test-commands.jsonl");
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let _ = std::fs::remove_file(&path);
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let Ok(cmd) = serde_json::from_str::<Value>(line) else {
            diag::log(format!("test command: not JSON: {line}"));
            continue;
        };
        diag::log(format!("test command: {line}"));
        if let Some(patch) = cmd.get("settings") {
            if let Err(e) = change_settings(app, patch) {
                diag::log(format!("test command: settings failed: {e}"));
            }
        }
        if let Some(ws) = cmd.get("ws") {
            let _ = app.emit("ws-cmd", ws.clone());
        }
        if let Some(v) = cmd.get("visibility").and_then(Value::as_str) {
            let code = match v {
                "shown" => 1,
                "covered" => 2,
                _ => 0,
            };
            VISIBILITY_OVERRIDE.store(code, Ordering::Relaxed);
        }
        // {"wallpaper": "restore"} gives the Windows wallpaper back for the rest of the run (so a
        // flash test can see it), {"wallpaper": "takeover"} makes it black again.
        match cmd.get("wallpaper").and_then(Value::as_str) {
            Some("restore") => {
                wallpaper_backup::restore("test command");
            }
            Some("takeover") => {
                let covers: Vec<desktop::Rect> = wallpaper_windows(app).into_iter().map(|(_, r)| r).collect();
                wallpaper_backup::take_over(&covers);
            }
            _ => {}
        }
        if cmd.get("quit").and_then(Value::as_bool) == Some(true) {
            quit(app);
            return;
        }
        if let Some(query) = cmd.get("searchPlay").and_then(Value::as_str) {
            let (app, query) = (app.clone(), query.to_string());
            tauri::async_runtime::spawn(async move {
                match ytmusic::search(&query).await {
                    Ok(found) => {
                        let items: Vec<_> = found.top.into_iter().chain(found.songs).filter(|s| s.video_id.is_some()).collect();
                        diag::log(format!("test command: playing {} songs for {query:?}", items.len()));
                        let _ = app.emit("ws-cmd", json!({ "type": "playList", "items": items, "start": 0, "shuffle": false }));
                    }
                    Err(e) => diag::log(format!("test command: search failed: {e}")),
                }
            });
        }
    }
}

/// The page's side of the desktop debug log (visibility, frame gaps, the video player).
#[tauri::command]
fn desktop_log(window: WebviewWindow, line: String) {
    diag::log(format!("page {}: {}", window.label(), line));
}

// ---------- tray and hotkey ----------

/// Puts the desktop back as Wallsong found it: hotkeys off, the desktop icons shown, your
/// wallpaper and your own icon layout. Every step waits for Explorer, so this must never run on
/// the main thread: Explorer's desktop sends our wallpaper window (its child window) messages
/// while it works and only answers once the main thread has taken them. A main thread waiting
/// here deadlocks both Wallsong and the desktop (Quit froze them that way in 0.5.8).
fn put_desktop_back(reason: &str) {
    STAGE.store(STAGE_LEAVING, Ordering::SeqCst);
    #[cfg(windows)]
    {
        hotkeys::stop();
        // Your wallpaper first, while Wallsong still covers the screen, so it's painted underneath;
        // then your icon layout, while the icons are still hidden; then the icons.
        let wallpaper_back = wallpaper_backup::restore(reason);
        let wallpaper_done = std::time::Instant::now();
        icon_layout::restore(reason);
        if wallpaper_back {
            std::thread::sleep(WALLPAPER_PAINT.saturating_sub(wallpaper_done.elapsed()));
        }
    }
    apply_icons(false);
    let _ = reason;
}

/// The updater, just before the installer closes Wallsong (on the updater's own thread, never
/// the main one; see `put_desktop_back`).
pub(crate) fn prepare_for_exit(app: &AppHandle) {
    put_desktop_back("Wallsong is updating");
    for (_, window) in app.webview_windows() {
        let _ = window.hide();
    }
}

/// Every way out: the tray, the "…" menu, Settings, Ctrl+Alt+Q and closing the app. The page fades
/// to the curtain (a picture of your wallpaper) while a thread of its own puts your wallpaper back
/// underneath; once the curtain is up (or CURTAIN_TIMEOUT), the icons come back and Wallsong goes.
/// The main thread never waits for Explorer here (see `put_desktop_back`).
pub(crate) fn graceful_quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let started = std::time::Instant::now();
    STAGE.store(STAGE_LEAVING, Ordering::SeqCst);
    CURTAIN_CLOSED.store(false, Ordering::SeqCst);
    let _ = app.emit("app-will-exit", ());
    diag::log("quit: fading out");

    // Whatever happens below, Wallsong is gone by QUIT_DEADLINE.
    let backstop = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_DEADLINE);
        diag::log("quit: Explorer hasn't answered in time; leaving anyway (the icon guard finishes)");
        let handle = backstop.clone();
        let _ = backstop.run_on_main_thread(move || exit_now(&handle));
    });

    let app = app.clone();
    std::thread::spawn(move || {
        #[cfg(windows)]
        hotkeys::stop();
        // Your wallpaper goes back during the fade, underneath: Wallsong still covers the screen.
        #[cfg(windows)]
        let wallpaper_back = wallpaper_backup::restore("Wallsong is quitting");
        #[cfg(not(windows))]
        let wallpaper_back = false;
        let wallpaper_done = started.elapsed();
        diag::log(format!("quit: wallpaper back after {} ms", wallpaper_done.as_millis()));
        // Your icon layout alongside, starting while the icons are still hidden. Checking it is the
        // slow part (Explorer answers each icon in turn), so the icons don't wait for it.
        let (layout_done, layout_wait) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            #[cfg(windows)]
            icon_layout::restore("Wallsong is quitting");
            let _ = layout_done.send(());
        });
        while !CURTAIN_CLOSED.load(Ordering::SeqCst) && started.elapsed() < CURTAIN_TIMEOUT {
            std::thread::sleep(Duration::from_millis(10));
        }
        diag::log(format!("quit: curtain up after {} ms", started.elapsed().as_millis()));
        if wallpaper_back {
            std::thread::sleep((wallpaper_done + WALLPAPER_PAINT).saturating_sub(started.elapsed()));
        }
        // The icons come back over the curtain, then Wallsong's windows go.
        apply_icons(false);
        diag::log(format!("quit: icons shown after {} ms", started.elapsed().as_millis()));
        let _ = layout_wait.recv_timeout(QUIT_DEADLINE.saturating_sub(started.elapsed()));
        diag::log(format!("quit: desktop back after {} ms", started.elapsed().as_millis()));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || exit_now(&handle));
    });
}

/// The quit's last step, on the main thread (once): Wallsong's windows hidden, then out.
fn exit_now(app: &AppHandle) {
    if EXIT_READY.swap(true, Ordering::SeqCst) {
        return;
    }
    for (_, window) in app.webview_windows() {
        let _ = window.hide();
    }
    app.exit(0);
}

/// Updating: the page fades to the curtain first (or CURTAIN_TIMEOUT passes), then the installer runs.
pub(crate) async fn curtain_down(app: &AppHandle) {
    CURTAIN_CLOSED.store(false, Ordering::SeqCst);
    let _ = app.emit("app-will-exit", ());
    let started = std::time::Instant::now();
    while !CURTAIN_CLOSED.load(Ordering::SeqCst) && started.elapsed() < CURTAIN_TIMEOUT {
        let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(30))).await;
    }
}

/// The update didn't start after all: Wallsong fades back in.
pub(crate) fn curtain_up(app: &AppHandle) {
    let _ = app.emit("app-stays", ());
}

/// Shows the main wallpaper (once), behind the icons where start-up put it, then takes the
/// Windows wallpaper over. Runs on the main thread (showing goes through Tauri there).
fn reveal_wallpaper(app: &AppHandle) {
    if STAGE.compare_exchange(STAGE_WAITING, STAGE_SHOWN, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return;
    }
    let Some(window) = app.get_webview_window("wallpaper") else { return };
    #[cfg(windows)]
    {
        if let Some(main) = monitors(app).0.or_else(|| monitors(app).1.into_iter().next()) {
            if let Err(e) = desktop::reveal(&window, rect_of(&main)) {
                log::warn!("couldn't show the wallpaper: {e}");
            }
        }
        // Wallsong covers the screens now: save your Windows wallpaper and make it black where
        // Wallsong covers it. The icon guard puts it back if this process is ended.
        let covers: Vec<desktop::Rect> = wallpaper_windows(app).into_iter().map(|(_, r)| r).collect();
        std::thread::spawn(move || wallpaper_backup::take_over(&covers));
        request_relayer("wallpaper shown");
    }
    #[cfg(not(windows))]
    let _ = window.show();
}

fn quit(app: &AppHandle) {
    graceful_quit(app);
}

fn build_tray(app: &tauri::App, initial: &Value) -> tauri::Result<()> {
    let search = MenuItem::with_id(app, "search", "Search music (Ctrl+Alt+Space)", true, None::<&str>)?;
    let share = MenuItem::with_id(app, "share", "Share Wallsong...", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "controls", "Show or hide controls", true, None::<&str>)?;
    let icons = MenuItem::with_id(app, "icons", icons_menu_label(icons_value(initial)), true, None::<&str>)?;
    let restore_icons = MenuItem::with_id(app, "restoreIcons", "Restore my icon layout", true, None::<&str>)?;
    let devtools = MenuItem::with_id(app, "devtools", "Open devtools", true, None::<&str>)?;
    let lyric_style = MenuItem::with_id(app, "lyricStyle", lyric_style_menu_label(lyric_style_value(initial)), true, None::<&str>)?;
    let lyric_emojis = CheckMenuItem::with_id(app, "lyricEmojis", "Lyric emojis", true, lyric_emojis_value(initial), None::<&str>)?;
    let background_now = background_value(initial);
    let background_blur = CheckMenuItem::with_id(app, "background:blur", "Blur", true, background_now == "blur", None::<&str>)?;
    let background_shine = CheckMenuItem::with_id(app, "background:shine", "Shine", true, background_now == "shine", None::<&str>)?;
    let background = Submenu::with_items(app, "Background", true, &[&background_blur, &background_shine])?;
    #[cfg(windows)]
    let spotify_label = spotify::menu_label();
    #[cfg(not(windows))]
    let spotify_label = "Connect Spotify...";
    let spotify_item = MenuItem::with_id(app, "spotify", spotify_label, cfg!(windows), None::<&str>)?;
    // Ticked by the controls once they know (the setting lives with them).
    let clean_view = CheckMenuItem::with_id(app, "cleanView", "Clean view (Ctrl+Alt+H)", true, false, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Wallsong (Ctrl+Alt+Q)", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&search, &share, &settings, &updates, &toggle, &clean_view, &icons, &restore_icons, &devtools, &lyric_style, &lyric_emojis, &background, &spotify_item, &quit_item],
    )?;
    app.manage(CleanViewMenuItem(clean_view));
    app.manage(IconsMenuItem(icons));
    app.manage(LyricStyleMenuItem(lyric_style));
    app.manage(LyricEmojisMenuItem(lyric_emojis));
    app.manage(BackgroundMenuItems { blur: background_blur, shine: background_shine });
    app.manage(SpotifyMenuItem(spotify_item));
    let mut tray = TrayIconBuilder::with_id("wallsong")
        .tooltip("Wallsong")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "search" => show_overlay(app, "open-search"),
            // The share sheet (src/ui/ShareSheet.tsx) lives on the control layer.
            "share" => show_overlay(app, "wallsong-share"),
            "settings" => show_overlay(app, "open-settings"),
            // The check opens the update popup (src-tauri/src/updater.rs) to show how it goes.
            "updates" => updater::trigger_check(app.clone()),
            "devtools" => {
                #[cfg(feature = "devtools")]
                for label in ["wallpaper", "overlay"] {
                    if let Some(w) = app.get_webview_window(label) {
                        w.open_devtools();
                    }
                }
            }
            "icons" => {
                // Same path as a change made in Settings: save, tell every window, apply.
                // Off the UI thread, like the settings_set command (applying may open windows).
                // Shelf -> my layout -> hidden -> shelf.
                let next = match icons_value(&app.state::<Settings>().get()) {
                    "desktop" => "dock",
                    "dock" => "shelf",
                    _ => "desktop",
                };
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = change_settings(&app, &json!({ "general": { "desktopIcons": next } })) {
                        log::warn!("couldn't change the desktop icons setting: {e}");
                    }
                });
            }
            "restoreIcons" => {
                // Your saved layout comes back and stays: the setting becomes "my layout".
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    #[cfg(windows)]
                    icon_layout::restore("Restore my icon layout (tray)");
                    if let Err(e) = change_settings(&app, &json!({ "general": { "desktopIcons": "desktop" } })) {
                        log::warn!("couldn't change the desktop icons setting: {e}");
                    }
                });
            }
            "controls" => {
                if let Some(overlay) = app.get_webview_window("overlay") {
                    if overlay.is_visible().unwrap_or(false) {
                        let _ = overlay.hide();
                    } else {
                        let _ = overlay.show();
                        settle_overlay(&overlay);
                    }
                }
            }
            "lyricStyle" => {
                // Globe -> Book -> Depth -> the line style used before them -> Globe. The main screen's
                // wallpaper works out which and saves it (lyricStyleToggle in src/lib/settings.ts);
                // the label follows the saved setting.
                let _ = app.emit_to("wallpaper", "lyric-style-toggle", ());
            }
            "lyricEmojis" => {
                // Same path as a change made in Settings: save, tell every window, apply. The tick
                // follows the saved setting, whatever the click did to it.
                let next = !lyric_emojis_value(&app.state::<Settings>().get());
                if let Some(item) = app.try_state::<LyricEmojisMenuItem>() {
                    let _ = item.0.set_checked(next);
                }
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = change_settings(&app, &json!({ "lyrics": { "emojis": next } })) {
                        log::warn!("couldn't change the lyric emojis setting: {e}");
                    }
                });
            }
            id @ ("background:blur" | "background:shine") => {
                // Same path as a change made in Settings: save, tell every window, apply. The
                // ticks are set straight away, since clicking the ticked one would untick it.
                let next = if id == "background:blur" { "blur" } else { "shine" };
                tick_background(app, next);
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = change_settings(&app, &json!({ "background": next })) {
                        log::warn!("couldn't change the background setting: {e}");
                    }
                });
            }
            "spotify" => {
                #[cfg(windows)]
                if spotify::connected() {
                    spotify::disconnect(app);
                } else {
                    spotify::connect(app);
                }
            }
            // The controls switch it and tick the item to match (clean_view_changed).
            "cleanView" => {
                let _ = app.emit_to("overlay", "toggle-clean-view", ());
            }
            "quit" => graceful_quit(app),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Ctrl+Alt+H and Ctrl+Alt+Q (hotkeys.rs). One taken by another app is named in the tray's tooltip.
#[cfg(windows)]
fn start_hotkeys(app: &AppHandle) {
    let handle = app.clone();
    let taken = hotkeys::start(move |action| match action {
        hotkeys::Action::CleanView => {
            let _ = handle.emit_to("overlay", "toggle-clean-view", ());
        }
        hotkeys::Action::Quit => graceful_quit(&handle),
        hotkeys::Action::DoubleClick(x, y) => {
            // Off the hotkey thread: reading the icons takes a moment.
            let app = handle.clone();
            std::thread::spawn(move || {
                let on_control = HIT_REGIONS
                    .lock()
                    .map(|r| r.iter().any(|(l, t, w, h)| (x as f64) >= *l && (x as f64) < l + w && (y as f64) >= *t && (y as f64) < t + h))
                    .unwrap_or(true);
                let ours: Vec<WebviewWindow> = ["wallpaper", "overlay"].iter().filter_map(|l| app.get_webview_window(l)).collect();
                if !on_control && desktop::empty_desktop_at(x, y, &ours.iter().collect::<Vec<_>>()) {
                    let _ = app.emit_to("overlay", "show-controls", ());
                }
            });
        }
    });
    if !taken.is_empty() {
        let tip = format!("Wallsong ({} in use by another app)", taken.join(" and "));
        if let Some(tray) = app.tray_by_id("wallsong") {
            let _ = tray.set_tooltip(Some(tip));
        }
    }
}

fn register_hotkey(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
    let search = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space);
    app.handle().plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, shortcut, event| {
                if event.state() == ShortcutState::Pressed && shortcut == &search {
                    show_overlay(app, "open-search");
                }
            })
            .build(),
    )?;
    // Another app may already own the shortcut; Wallsong still works without it.
    if let Err(e) = app.global_shortcut().register(search) {
        log::warn!("Ctrl+Alt+Space is taken by another app: {e}");
    }
    Ok(())
}

// ---------- commands the windows call ----------

/// Play/pause/next/previous on whatever other app is playing.
#[tauri::command]
async fn media_control(action: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        media::control(&action)
    }
    #[cfg(not(windows))]
    {
        let _ = action;
        Err("Media control only works on Windows".into())
    }
}

/// Apps currently talking to Windows' media controls, for the source menu.
#[tauri::command]
fn media_sessions() -> Value {
    #[cfg(windows)]
    {
        json!(media::sessions())
    }
    #[cfg(not(windows))]
    {
        json!([])
    }
}

/// Moves the playing app to `seconds`: through Windows' media controls, or Spotify's own API when
/// the song is in Spotify and it's connected. Ok(false) when the app doesn't allow it.
#[tauri::command]
async fn seek_to(seconds: f64) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let smtc = tauri::async_runtime::spawn_blocking(move || media::seek_smtc(seconds)).await.map_err(|e| e.to_string())?;
        if let Ok(true) = smtc {
            return Ok(true);
        }
        if media::is_spotify(&media::current_source()) && spotify::connected() {
            spotify::seek((seconds.max(0.0) * 1000.0) as u64).await?;
            media::wake();
            return Ok(true);
        }
        smtc
    }
    #[cfg(not(windows))]
    {
        let _ = seconds;
        Ok(false)
    }
}

/// The playing app's volume (0..1) in Windows' mixer, or the system volume when it has none.
#[tauri::command]
async fn get_player_volume() -> Result<Value, String> {
    #[cfg(windows)]
    return volume::get().await.map(|v| json!(v));
    #[cfg(not(windows))]
    Err("only on Windows".into())
}

#[tauri::command]
async fn set_player_volume(value: f32) -> Result<Value, String> {
    #[cfg(windows)]
    return volume::set(value).await.map(|v| json!(v));
    #[cfg(not(windows))]
    {
        let _ = value;
        Err("only on Windows".into())
    }
}

#[tauri::command]
async fn set_player_mute(muted: bool) -> Result<Value, String> {
    #[cfg(windows)]
    return volume::set_muted(muted).await.map(|v| json!(v));
    #[cfg(not(windows))]
    {
        let _ = muted;
        Err("only on Windows".into())
    }
}

/// {connected, hasClientId, signingIn}
#[tauri::command]
fn spotify_status() -> Value {
    #[cfg(windows)]
    return spotify::status();
    #[cfg(not(windows))]
    json!({ "connected": false, "hasClientId": false, "signingIn": false })
}

#[tauri::command]
fn spotify_connect(app: AppHandle) {
    #[cfg(windows)]
    spotify::connect(&app);
    #[cfg(not(windows))]
    let _ = app;
}

/// {uri, liked} for the song Spotify is playing if it's the one Windows shows, else uri null.
#[tauri::command]
async fn spotify_liked(title: String, artist: String) -> Result<Value, String> {
    #[cfg(windows)]
    return spotify::liked_now(&title, &artist).await;
    #[cfg(not(windows))]
    {
        let _ = (title, artist);
        Err("only on Windows".into())
    }
}

#[tauri::command]
async fn spotify_set_liked(uri: String, liked: bool) -> Result<(), String> {
    #[cfg(windows)]
    return spotify::set_liked(&uri, liked).await;
    #[cfg(not(windows))]
    {
        let _ = (uri, liked);
        Err("only on Windows".into())
    }
}

/// Latest media track, position and lyrics snapshot so a freshly mounted window
/// picks up an already-playing song immediately without missing startup events.
#[tauri::command]
fn media_snapshot() -> Value {
    #[cfg(windows)]
    {
        json!(media::snapshot())
    }
    #[cfg(not(windows))]
    {
        json!({ "track": null, "position": null, "lyrics": null })
    }
}

#[tauri::command]
async fn yt_search(query: String) -> Result<ytmusic::SearchResults, String> {
    ytmusic::search(&query).await
}

#[tauri::command]
async fn yt_suggest(input: String) -> Result<Value, String> {
    let (queries, items) = ytmusic::suggestions(&input).await?;
    Ok(json!({ "queries": queries, "items": items }))
}

#[tauri::command]
async fn yt_up_next(video_id: String) -> Result<Vec<ytmusic::MusicItem>, String> {
    ytmusic::up_next(&video_id).await
}

#[tauri::command]
async fn yt_find_video(title: String, artist: String) -> Result<Option<ytmusic::MusicItem>, String> {
    ytmusic::find_music_video(&title, &artist).await
}

#[tauri::command]
async fn yt_videos(title: String, artist: String) -> Result<Vec<ytmusic::MusicItem>, String> {
    ytmusic::find_videos(&title, &artist).await
}

#[tauri::command]
async fn yt_artist(browse_id: String) -> Result<ytmusic::ArtistPage, String> {
    ytmusic::artist(&browse_id).await
}

#[tauri::command]
async fn yt_album(browse_id: String) -> Result<ytmusic::AlbumPage, String> {
    ytmusic::album(&browse_id).await
}

/// Lyrics for a song Wallsong itself is playing.
#[tauri::command]
async fn fetch_lyrics(key: String, title: String, artist: String, album: String, duration_ms: u64) -> Option<lyrics::Lyrics> {
    let (title, artist) = meta::clean(&title, &artist);
    lyrics::fetch(&key, &title, &artist, &album, duration_ms).await
}

/// Cover lookups under way, by song. Every window (wallpaper, mirrors, controls, mini player)
/// asks for the same song at the same moment; the first one looks it up and the others wait
/// for it, then get the answer from cover.rs's cache instead of asking the web again.
static COVER_LOOKUPS: Mutex<Option<HashMap<String, Arc<tauri::async_runtime::Mutex<()>>>>> = Mutex::new(None);

/// A photo of the artist (Deezer, exact name match) as a data URL, for the Poster lyric style.
#[tauri::command]
async fn lookup_artist_photo(artist: String) -> Option<String> {
    artist::find_artist_photo(&artist).await
}

/// The song's real cover, looked up by title and artist (iTunes, then Deezer), as a data URL.
/// For songs whose player hands over a browser's logo or nothing (src/lib/songArt.ts).
#[tauri::command]
async fn lookup_cover(title: String, artist: String, album: Option<String>) -> Option<String> {
    let key = format!("{}\n{}", title.trim().to_lowercase(), artist.trim().to_lowercase());
    let gate = {
        let mut guard = COVER_LOOKUPS.lock().unwrap_or_else(|e| e.into_inner());
        let lookups = guard.get_or_insert_with(HashMap::new);
        // Forget finished lookups (nobody else holds their gate).
        lookups.retain(|_, g| Arc::strong_count(g) > 1);
        lookups.entry(key).or_default().clone()
    };
    let _turn = gate.lock().await;
    cover::find_cover(&title, &artist, album.as_deref()).await
}

/// The song's song.link page (opens it on Apple Music, Deezer, Boomplay and more), for the
/// share sheet (src/lib/share.ts). None if the song can't be matched.
#[tauri::command]
async fn song_link(title: String, artist: String, album: Option<String>) -> Option<String> {
    cover::find_song_link(&title, &artist, album.as_deref()).await
}

static IMAGE_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static IMAGE_CACHE: Mutex<VecDeque<(String, String)>> = Mutex::new(VecDeque::new());

/// Downloads album art and returns it as a data URL, so the page can read its
/// colours (pages may not read pixels of images from other sites).
#[tauri::command]
async fn fetch_image(url: String) -> Result<String, String> {
    use base64::Engine;
    if !url.starts_with("https://") {
        return Err("only https images".into());
    }
    if let Ok(guard) = IMAGE_CACHE.lock() {
        if let Some((_, cached)) = guard.iter().find(|(k, _)| k == &url) {
            return Ok(cached.clone());
        }
    }
    let client = match IMAGE_CLIENT.get() {
        Some(c) => c,
        None => {
            let c = reqwest::Client::builder()
                .pool_max_idle_per_host(6)
                .tcp_keepalive(Duration::from_secs(30))
                .timeout(Duration::from_secs(8))
                .build()
                .map_err(|e| e.to_string())?;
            let _ = IMAGE_CLIENT.set(c);
            IMAGE_CLIENT.get().ok_or("image client init failed")?
        }
    };
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    let mime = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|m| m.starts_with("image/"))
        .unwrap_or("image/jpeg")
        .to_string();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > 8_000_000 {
        return Err("image too large".into());
    }
    let data_url = format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
    if let Ok(mut guard) = IMAGE_CACHE.lock() {
        if guard.len() >= 64 {
            guard.pop_front();
        }
        guard.push_back((url, data_url.clone()));
    }
    Ok(data_url)
}

#[tauri::command]
fn settings_get(settings: State<Settings>) -> Value {
    settings.get()
}

/// Saves a partial change, tells every window, and applies the native parts.
/// Async so it may open windows (mirror wallpapers) without blocking the UI thread.
#[tauri::command]
async fn settings_set(app: AppHandle, patch: Value) -> Result<Value, String> {
    change_settings(&app, &patch)
}

#[tauri::command]
fn displays(app: AppHandle) -> Vec<DisplayInfo> {
    display_list(&app)
}

/// Which screen the calling window is on, so it can read its own role.
#[tauri::command]
fn my_display(app: AppHandle, window: WebviewWindow) -> Option<String> {
    display_of_window(&app, window.label())
}

/// The control layer reports where its pieces are (CSS pixels, relative to the window).
#[tauri::command]
fn overlay_regions(window: WebviewWindow, rects: Vec<[f64; 4]>) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let origin = window.inner_position().map_err(|e| e.to_string())?;
    let physical = rects
        .into_iter()
        .map(|[x, y, w, h]| (origin.x as f64 + x * scale, origin.y as f64 + y * scale, w * scale, h * scale))
        .collect();
    *HIT_REGIONS.lock().map_err(|_| "regions locked")? = physical;
    HIT_REGIONS_REV.fetch_add(1, Ordering::Release);
    Ok(())
}

/// The player card's own window (Keep above all windows) has nowhere to search:
/// bring the control layer forward with search open, like Ctrl+Alt+Space.
#[tauri::command]
fn open_search(app: AppHandle) {
    show_overlay(&app, "open-search");
}

// ---------- start, quit, clean view ----------

/// The curtain's picture: your own Windows wallpaper on the main screen (curtain.rs).
#[cfg(windows)]
#[tauri::command]
async fn get_wallpaper(app: AppHandle) -> Result<curtain::WallpaperInfo, String> {
    let main = monitors(&app).0.or_else(|| monitors(&app).1.into_iter().next()).ok_or("no screen found")?;
    let rect = rect_of(&main);
    tauri::async_runtime::spawn_blocking(move || curtain::info(rect)).await.map_err(|e| e.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
fn get_wallpaper() -> Value {
    json!({ "image": null, "color": "#000000", "fit": "fill" })
}

/// The wallpaper page has painted its curtain: show the window (it looks exactly like the
/// desktop), and the page fades Wallsong in. Not async, so it runs on the main thread.
#[tauri::command]
fn frontend_ready(app: AppHandle) {
    reveal_wallpaper(&app);
}

/// The page's curtain has faded in: quitting, Wallsong exits now; updating, the installer starts.
#[tauri::command]
fn finish_exit() {
    // The quit's own thread (or the updater) takes it from here, off the main thread.
    CURTAIN_CLOSED.store(true, Ordering::SeqCst);
}

/// "Quit Wallsong" in the "…" menu and in Settings.
#[tauri::command]
fn quit_app(app: AppHandle) {
    graceful_quit(&app);
}

/// The controls turned clean view on or off: tick the tray item, and watch for the double-click
/// on the desktop that brings them back only while it's on.
#[tauri::command]
fn clean_view_changed(app: AppHandle, on: bool) {
    if let Some(item) = app.try_state::<CleanViewMenuItem>() {
        let _ = item.0.set_checked(on);
    }
    #[cfg(windows)]
    hotkeys::watch_double_clicks(on);
}

/// The mouse, in the calling window's CSS pixels (clean view's "Show controls" pill).
#[tauri::command]
fn cursor_in_window(window: WebviewWindow) -> Option<[f64; 2]> {
    #[cfg(windows)]
    let (x, y) = desktop::cursor()?;
    #[cfg(not(windows))]
    let (x, y): (i32, i32) = None?;
    let origin = window.inner_position().ok()?;
    let scale = window.scale_factor().ok()?;
    Some([(x - origin.x) as f64 / scale, (y - origin.y) as f64 / scale])
}

/// The player tells the core when music plays, for keep-awake.
#[tauri::command]
fn set_playing(playing: bool) {
    PLAYING.store(playing, Ordering::Relaxed);
}

// ---------- the Dock: desktop items, battery, Recycle Bin, work area ----------

#[cfg(not(windows))]
const ONLY_WINDOWS: &str = "This only works on Windows";

/// Your Desktop and the Public Desktop, merged, folders first, with their icons.
#[tauri::command]
async fn shelf_desktop() -> Result<Value, String> {
    #[cfg(windows)]
    {
        Ok(json!(shelf::on_com_thread(shelf::desktop).await?))
    }
    #[cfg(not(windows))]
    {
        Ok(json!([]))
    }
}

/// The path of your own Desktop folder (for "Open in File Explorer").
#[tauri::command]
async fn shelf_desktop_dir() -> Result<String, String> {
    #[cfg(windows)]
    {
        shelf::on_com_thread(shelf::desktop_dir).await?.ok_or_else(|| "couldn't find your Desktop folder".into())
    }
    #[cfg(not(windows))]
    {
        Err(ONLY_WINDOWS.into())
    }
}

/// One folder, for browsing inside the Desktop panel.
#[tauri::command]
async fn shelf_folder(path: String) -> Result<Value, String> {
    #[cfg(windows)]
    {
        Ok(json!(shelf::on_com_thread(move || shelf::folder(&path)).await??))
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(json!([]))
    }
}

/// Opens a file, folder, shortcut or app (or the Recycle Bin, or Calendar).
#[tauri::command]
async fn shelf_open(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        shelf::on_com_thread(move || shelf::open(&path)).await?
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err(ONLY_WINDOWS.into())
    }
}

/// Shows an item selected in File Explorer.
#[tauri::command]
async fn shelf_reveal(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        shelf::reveal(&path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err(ONLY_WINDOWS.into())
    }
}

/// The icon for one pinned path.
#[tauri::command]
async fn shelf_app_icon(path: String) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        shelf::on_com_thread(move || shelf::app_icon(&path)).await
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(None)
    }
}

#[tauri::command]
fn battery() -> Value {
    #[cfg(windows)]
    {
        json!(shelf::battery())
    }
    #[cfg(not(windows))]
    {
        json!({ "hasBattery": false, "percent": 0, "charging": false, "pluggedIn": false, "minutesLeft": null })
    }
}

#[tauri::command]
async fn recycle_bin() -> Result<Value, String> {
    #[cfg(windows)]
    {
        Ok(json!(shelf::on_com_thread(shelf::recycle_bin).await??))
    }
    #[cfg(not(windows))]
    {
        Err(ONLY_WINDOWS.into())
    }
}

// ---------- the always-on-top player card ("Keep above all windows") ----------

/// The control layer's position and scale: the mini window is placed in its coordinates
/// (CSS pixels from the overlay's top-left), so both windows agree where the card is.
fn overlay_frame(app: &AppHandle) -> Result<(PhysicalPosition<i32>, f64), String> {
    let overlay = app.get_webview_window("overlay").ok_or("the control layer isn't open")?;
    let origin = overlay.inner_position().map_err(|e| e.to_string())?;
    let scale = overlay.scale_factor().map_err(|e| e.to_string())?;
    Ok((origin, scale))
}

/// Opens (or moves and resizes) the card's own always-on-top window.
/// Sizes and position are CSS pixels relative to the control layer.
#[tauri::command]
async fn mini_open(app: AppHandle, width: f64, height: f64, x: f64, y: f64) -> Result<(), String> {
    let (origin, scale) = overlay_frame(&app)?;
    let position = PhysicalPosition::new(origin.x + (x * scale).round() as i32, origin.y + (y * scale).round() as i32);
    let size = PhysicalSize::new((width * scale).round().max(1.0) as u32, (height * scale).round().max(1.0) as u32);
    let window = match app.get_webview_window("mini") {
        Some(w) => w,
        None => WebviewWindowBuilder::new(&app, "mini", WebviewUrl::App("index.html?view=mini".into()))
            .title("Wallsong player")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .additional_browser_args(BROWSER_ARGS)
            .build()
            .map_err(|e| format!("couldn't open the player window: {e}"))?,
    };
    window.set_size(size).map_err(|e| e.to_string())?;
    window.set_position(position).map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    Ok(())
}

/// Resizes the card's window (layout changes), keeping its top-left corner.
#[tauri::command]
async fn mini_resize(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let (_, scale) = overlay_frame(&app)?;
    let window = app.get_webview_window("mini").ok_or("the player window isn't open")?;
    window
        .set_size(PhysicalSize::new((width * scale).round().max(1.0) as u32, (height * scale).round().max(1.0) as u32))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn mini_close(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("mini") {
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Where the card's window is, for saving its spot after a drag:
/// [x, y] of its top-left plus the control layer's [width, height], all in its CSS pixels.
#[tauri::command]
fn mini_place(app: AppHandle) -> Result<[f64; 4], String> {
    let (origin, scale) = overlay_frame(&app)?;
    let overlay_size = app.get_webview_window("overlay").ok_or("the control layer isn't open")?.inner_size().map_err(|e| e.to_string())?;
    let at = app.get_webview_window("mini").ok_or("the player window isn't open")?.outer_position().map_err(|e| e.to_string())?;
    Ok([
        (at.x - origin.x) as f64 / scale,
        (at.y - origin.y) as f64 / scale,
        overlay_size.width as f64 / scale,
        overlay_size.height as f64 / scale,
    ])
}

/// Weather now and today for a place (Open-Meteo).
#[tauri::command]
async fn weather(lat: f64, lon: f64) -> Result<weather::Weather, String> {
    weather::forecast(lat, lon).await
}

/// Cities matching what you typed (Open-Meteo geocoding).
#[tauri::command]
async fn weather_find(city: String) -> Result<Vec<weather::Place>, String> {
    weather::find(&city).await
}

/// The control layer's screen minus the taskbar, in CSS pixels relative to the
/// overlay window: [x, y, width, height]. The Dock sits just above the taskbar.
#[tauri::command]
fn work_area(app: AppHandle) -> Result<[f64; 4], String> {
    let overlay = app.get_webview_window("overlay").ok_or("the control layer isn't open")?;
    let scale = overlay.scale_factor().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let origin = overlay.inner_position().map_err(|e| e.to_string())?;
        let rect = shelf::work_area(desktop::hwnd_of(&overlay)?).ok_or("couldn't read the screen's work area")?;
        Ok([
            (rect.left - origin.x) as f64 / scale,
            (rect.top - origin.y) as f64 / scale,
            (rect.right - rect.left) as f64 / scale,
            (rect.bottom - rect.top) as f64 / scale,
        ])
    }
    #[cfg(not(windows))]
    {
        let size = overlay.inner_size().map_err(|e| e.to_string())?;
        Ok([0.0, 0.0, size.width as f64 / scale, size.height as f64 / scale])
    }
}

/// For the icon guard (a separate process without the app): turns the desktop debug log on
/// when Settings > General > Desktop debug log is on, so what it puts back is logged too.
pub fn guard_debug_log() {
    let Ok(base) = std::env::var("APPDATA") else { return };
    let path = std::path::Path::new(&base).join("app.wallsong.desktop").join("settings.json");
    let on = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["general"]["desktopDebugLog"].as_bool())
        .unwrap_or(false);
    if on {
        diag::set_enabled(true);
    }
}

pub fn run() {
    // If Wallsong crashes, give the desktop icons back before the usual panic report.
    #[cfg(windows)]
    {
        let default_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let _ = desktop::set_desktop_icons_visible(true);
            wallpaper_backup::restore("Wallsong crashed");
            icon_layout::restore("Wallsong crashed");
            default_hook(info);
        }));
        // Ctrl+C or closing the terminal (`npm run tauri dev`) gives them back too.
        if let Err(e) = unsafe { windows::Win32::System::Console::SetConsoleCtrlHandler(Some(on_console_event), true) } {
            log::warn!("couldn't watch for Ctrl+C: {e}");
        }
    }

    let builder = tauri::Builder::default().plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("video-quality")
            .js_init_script_on_all_frames(YT_FRAME_SCRIPT)
            .build(),
    );
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    // The shelf's icons: http://wallsong-icon.localhost/<id> in WebView2 (see desktop_shelf.rs).
    #[cfg(windows)]
    let builder = builder.register_asynchronous_uri_scheme_protocol("wallsong-icon", |_ctx, request, responder| {
        let path = request.uri().path().to_string();
        std::thread::spawn(move || {
            let (status, body, cacheable) = desktop_shelf::serve_icon(&path);
            let response = tauri::http::Response::builder()
                .status(status)
                .header("Content-Type", "image/png")
                .header("Access-Control-Allow-Origin", "*")
                .header("Cache-Control", if cacheable { "max-age=31536000, immutable" } else { "no-cache" })
                .body(body)
                .unwrap_or_default();
            responder.respond(response);
        });
    });

    let app = builder
        .invoke_handler(tauri::generate_handler![
            media_control,
            media_sessions,
            media_snapshot,
            seek_to,
            get_player_volume,
            set_player_volume,
            set_player_mute,
            spotify_status,
            spotify_connect,
            spotify_liked,
            spotify_set_liked,
            yt_search,
            yt_suggest,
            yt_up_next,
            yt_find_video,
            yt_videos,
            yt_artist,
            yt_album,
            fetch_lyrics,
            fetch_image,
            lookup_cover,
            lookup_artist_photo,
            song_link,
            share::share_has_app,
            share::share_open,
            share::share_copy_text,
            share::share_copy_picture,
            share::share_save_picture,
            settings_get,
            settings_set,
            displays,
            my_display,
            overlay_regions,
            open_search,
            set_playing,
            shelf_desktop,
            shelf_desktop_dir,
            shelf_folder,
            shelf_open,
            shelf_reveal,
            shelf_app_icon,
            battery,
            recycle_bin,
            work_area,
            weather,
            weather_find,
            mini_open,
            mini_resize,
            mini_close,
            mini_place,
            desktop_log,
            open_service,
            desktop_items,
            desktop_open,
            desktop_menu,
            desktop_rename,
            desktop_drag_out,
            desktop_drop_in,
            desktop_open_folder,
            updater::app_update_state,
            updater::app_update_check,
            updater::app_update_install,
            updater::app_update_popup_close,
            updater::app_update_popup_fit,
            get_wallpaper,
            frontend_ready,
            finish_exit,
            quit_app,
            clean_view_changed,
            cursor_in_window
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = APP.set(handle.clone());
            // Before the tray is built, so its Spotify item shows the saved sign-in.
            #[cfg(windows)]
            spotify::init(&handle);
            #[cfg(windows)]
            desktop_shelf::remember_main_thread();
            updater::init(&handle);
            let settings = Settings::load(&handle);
            let initial = settings.get();
            app.manage(settings);
            // Before anything touches the desktop, so the first embed is logged too.
            diag::set_enabled(initial["general"]["desktopDebugLog"].as_bool().unwrap_or(false));

            // Desktop icons on the desktop: show them now, in case an older build
            // (or one that was killed) left them hidden.
            if !hide_icons_setting(&initial) {
                apply_icons(false);
            }

            let wallpaper = app
                .get_webview_window("wallpaper")
                .ok_or("the wallpaper window is missing from tauri.conf.json")?;
            let overlay = app.get_webview_window("overlay").ok_or("the overlay window is missing from tauri.conf.json")?;
            build_tray(app, &initial)?;
            register_hotkey(app)?;
            #[cfg(windows)]
            start_hotkeys(&handle);

            layout_overlay(&handle, &initial)?;
            #[cfg(windows)]
            if let Err(e) = desktop::own_by_desktop(&overlay) {
                log::warn!("couldn't attach the controls to the desktop: {e}");
            }
            overlay.show()?;
            let _ = overlay.set_ignore_cursor_events(true);
            settle_overlay(&overlay);
            // When you click away from the controls, they drop back behind your apps.
            let overlay_for_events = overlay.clone();
            overlay.on_window_event(move |event| {
                if let WindowEvent::Focused(false) = event {
                    settle_overlay(&overlay_for_events);
                }
            });
            start_hit_testing(handle.clone());
            start_keep_awake();
            start_icon_keeper();

            #[cfg(windows)]
            {
                let main = monitors(&handle).0.or_else(|| monitors(&handle).1.into_iter().next()).ok_or("no screen found")?;
                // Your wallpaper, read before Wallsong makes the Windows one black (reveal_wallpaper).
                let main_rect = rect_of(&main);
                std::thread::spawn(move || curtain::snapshot(main_rect));
                // In place behind the icons, but hidden until the page has painted its curtain.
                desktop::attach_behind_icons_hidden(&wallpaper, main_rect)?;
                media::start(handle.clone());
                audio::start(handle.clone());
                shelf::start_battery_watch(handle.clone());
                desktop_shelf::start_watch();
                start_visibility_watch(handle.clone());
                start_relayer(handle.clone());
                desktop_watch::start(on_desktop_event);
                start_desktop_watchdog(handle.clone());
            }

            #[cfg(not(windows))]
            let _ = &wallpaper;

            // Shows the wallpaper even if its page never says it's ready (frontend_ready).
            let reveal_app = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(REVEAL_TIMEOUT);
                if STAGE.load(Ordering::SeqCst) == STAGE_WAITING {
                    diag::log("the wallpaper page didn't say it was ready: showing it anyway");
                    let app = reveal_app.clone();
                    let _ = reveal_app.run_on_main_thread(move || reveal_wallpaper(&app));
                }
            });

            apply_settings(&handle, None, &initial);

            // The icon guard puts the icons and wallpaper back if this process is ended. The Windows
            // wallpaper is taken over once the main wallpaper shows (reveal_wallpaper).
            #[cfg(windows)]
            {
                start_icon_guard();
                // Windows' desktop icon layout: saved (shelf, hidden) or put back (my layout).
                icon_layout::start(icon_layout::Mode::from_setting(Some(icons_value(&initial))));
            }

            updater::start(handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Wallsong failed to start");

    app.run(|app, event| {
        // Closing the app some other way (the last window closing) takes the same graceful path
        // as Quit: the first request waits for the fade, the one after the clean-up goes through.
        if let tauri::RunEvent::ExitRequested { api, .. } = &event {
            if !EXIT_READY.load(Ordering::SeqCst) {
                api.prevent_exit();
                graceful_quit(app);
                return;
            }
        }
        // A quit has already put the desktop back. Any other way out does it here, on a thread of
        // its own and waiting only so long: the main thread must not wait on Explorer (see
        // `put_desktop_back`); the icon guard finishes anything left once Wallsong is gone.
        if let tauri::RunEvent::Exit = event {
            if !QUITTING.load(Ordering::SeqCst) {
                let (done, wait) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    put_desktop_back("Wallsong is exiting");
                    let _ = done.send(());
                });
                let _ = wait.recv_timeout(EXIT_CLEANUP_WAIT);
            }
        }
    });
}
