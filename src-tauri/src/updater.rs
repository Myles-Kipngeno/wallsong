//! Self-updater backed by GitHub Releases (`latest.json`).
//!
//! Keeps one authoritative update status on the Rust core so the tray menu,
//! the update popup, and Settings > General all stay in sync. Before Windows
//! runs the NSIS installer, `prepare_for_exit` restores desktop icons and the
//! user's wallpaper cleanly.
//!
//! The popup is a small always-on-top window above the taskbar's right end
//! (?view=update, src/update/UpdatePopup.tsx). It opens when an update is ready,
//! and for a check you asked for (tray or Settings) so you see it run.
//!
//! Auto-install (the default) installs as soon as the download finishes: the popup
//! says so and Wallsong restarts on the new version. Notify and Manual ask first
//! (Update now / Later). A development build never installs by itself.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::settings::Settings;

/// Delay after launch before checking so boot audio/SMTC/UI settle first.
#[cfg(not(debug_assertions))]
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(6);
/// How often to look for a new release. Every push to main publishes one (see
/// .github/workflows/release.yml), so this decides how soon after the build it reaches
/// the desktop. A check is one small request for latest.json (about 2 KB).
#[cfg(not(debug_assertions))]
const PERIODIC_CHECK_INTERVAL: Duration = Duration::from_secs(30);
/// Auto-install shows "Updating to Wallsong …" this long before the installer starts.
const AUTO_INSTALL_NOTICE: Duration = Duration::from_secs(2);

/// The popup's window label, and its size and gap from the screen corner in CSS pixels.
/// The card inside is a little smaller, so its shadow fits (src/update/updatePopup.css);
/// the page asks for the height its card needs (`app_update_popup_fit`).
const POPUP: &str = "update";
const POPUP_W: f64 = 380.0;
const POPUP_H: f64 = 90.0;
const POPUP_GAP: f64 = 4.0;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub phase: String,
    pub version: Option<String>,
    pub current_version: String,
    pub body: Option<String>,
    pub date: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

struct PendingUpdate {
    update: Update,
    bytes: Option<Vec<u8>>,
}

pub struct UpdaterState {
    status: Mutex<UpdateStatus>,
    pending: Mutex<Option<PendingUpdate>>,
    checking: AtomicBool,
    /// The version "Later" was pressed for: background checks don't bring the popup
    /// back for it until Wallsong restarts. A check you ask for still does.
    dismissed: Mutex<Option<String>>,
    /// The version Auto-install failed to install: background checks don't retry it
    /// (every 30 s) until Wallsong restarts; the popup's Update now still can.
    auto_failed: Mutex<Option<String>>,
}

impl UpdaterState {
    fn new(current_version: String) -> Self {
        Self {
            status: Mutex::new(UpdateStatus {
                phase: "idle".into(),
                version: None,
                current_version,
                body: None,
                date: None,
                downloaded: 0,
                total: None,
                error: None,
            }),
            pending: Mutex::new(None),
            checking: AtomicBool::new(false),
            dismissed: Mutex::new(None),
            auto_failed: Mutex::new(None),
        }
    }
}

struct CheckGuard<'a>(&'a AtomicBool);
impl Drop for CheckGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub fn init(app: &AppHandle) {
    let version = app.package_info().version.to_string();
    app.manage(UpdaterState::new(version));
}

pub fn start(app: AppHandle) {
    #[cfg(not(debug_assertions))]
    std::thread::spawn(move || {
        std::thread::sleep(STARTUP_CHECK_DELAY);
        loop {
            if auto_update_mode(&app) != "off" {
                let _ = tauri::async_runtime::block_on(check_and_maybe_download(&app, true, false));
            }
            std::thread::sleep(PERIODIC_CHECK_INTERVAL);
        }
    });
    #[cfg(debug_assertions)]
    let _ = app;
}

/// Opens the update popup above the right end of the taskbar on the main screen, or
/// leaves it as it is if it's open. It never takes focus from what you're doing.
fn show_popup(app: &AppHandle) {
    let window = match app.get_webview_window(POPUP) {
        Some(w) => w,
        None => match WebviewWindowBuilder::new(app, POPUP, WebviewUrl::App("index.html?view=update".into()))
            .title("Wallsong update")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .additional_browser_args(crate::BROWSER_ARGS)
            .build()
        {
            Ok(w) => {
                place_popup(app, &w, POPUP_H);
                w
            }
            Err(_) => return,
        },
    };
    let _ = window.show();
}

/// Sizes the popup to `height` CSS px and pins its bottom-right corner above the taskbar.
fn place_popup(app: &AppHandle, window: &tauri::WebviewWindow, height: f64) {
    let Ok(Some(screen)) = app.primary_monitor() else { return };
    let scale = screen.scale_factor();
    let area = screen.work_area();
    let (w, h) = ((POPUP_W * scale).round() as i32, (height * scale).round() as i32);
    let gap = (POPUP_GAP * scale).round() as i32;
    let _ = window.set_size(PhysicalSize::new(w as u32, h as u32));
    let _ = window.set_position(PhysicalPosition::new(
        area.position.x + area.size.width as i32 - w - gap,
        area.position.y + area.size.height as i32 - h - gap,
    ));
}

/// The popup's page asks for the height its card needs: a transparent window still takes
/// clicks, so it's kept no bigger than what it shows.
#[tauri::command]
pub async fn app_update_popup_fit(app: AppHandle, height: f64) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(POPUP) {
        place_popup(&app, &w, height.clamp(40.0, 240.0));
    }
    Ok(())
}

fn dismissed(app: &AppHandle, version: &str) -> bool {
    let state = app.state::<UpdaterState>();
    let dismissed = state.dismissed.lock().map(|d| d.as_deref() == Some(version)).unwrap_or(false);
    dismissed
}

fn auto_failed(app: &AppHandle, version: &str) -> bool {
    let state = app.state::<UpdaterState>();
    let failed = state.auto_failed.lock().map(|d| d.as_deref() == Some(version)).unwrap_or(false);
    failed
}

/// An update has downloaded. Auto-install: install it now, unless that already failed for
/// this version (then ask, like Notify). Otherwise open the popup to ask.
async fn on_ready(app: &AppHandle, version: &str, manual: bool) {
    let auto = !cfg!(debug_assertions) && auto_update_mode(app) == "auto";
    if auto && !auto_failed(app, version) {
        publish_status(app, |s| {
            s.phase = "installing".into();
            s.error = None;
        });
        show_popup(app);
        let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(AUTO_INSTALL_NOTICE)).await;
        // On success the installer takes over and Wallsong exits, so this only returns on failure.
        if app_update_install(app.clone()).await.is_err() {
            if let Ok(mut f) = app.state::<UpdaterState>().auto_failed.lock() {
                *f = Some(version.to_string());
            }
        }
        return;
    }
    if manual || !dismissed(app, version) {
        show_popup(app);
    }
}

/// Closes the update popup. With `later`, the update it showed stays quiet until restart.
#[tauri::command]
pub async fn app_update_popup_close(app: AppHandle, later: bool) -> Result<(), String> {
    if later {
        let state = app.state::<UpdaterState>();
        let version = state.status.lock().ok().and_then(|s| s.version.clone());
        if let Some(v) = version {
            if let Ok(mut d) = state.dismissed.lock() {
                *d = Some(v);
            }
        }
    }
    if let Some(w) = app.get_webview_window(POPUP) {
        w.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn trigger_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let _ = check_and_maybe_download(&app, true, true).await;
    });
}

fn auto_update_mode(app: &AppHandle) -> String {
    app.state::<Settings>()
        .get()["general"]["autoUpdate"]
        .as_str()
        .unwrap_or("auto")
        .to_string()
}

fn publish_status(app: &AppHandle, mutator: impl FnOnce(&mut UpdateStatus)) -> UpdateStatus {
    let state = app.state::<UpdaterState>();
    let snapshot = match state.status.lock() {
        Ok(mut s) => {
            mutator(&mut s);
            s.clone()
        }
        Err(_) => UpdateStatus {
            phase: "error".into(),
            version: None,
            current_version: app.package_info().version.to_string(),
            body: None,
            date: None,
            downloaded: 0,
            total: None,
            error: Some("updater state locked".into()),
        },
    };
    let _ = app.emit("update-state", &snapshot);
    snapshot
}

fn build_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let app_exit = app.clone();
    app.updater_builder()
        .on_before_exit(move || {
            crate::prepare_for_exit(&app_exit);
            app_exit.cleanup_before_exit();
        })
        .build()
        .map_err(|e| e.to_string())
}

fn is_missing_manifest(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("404") || lower.contains("valid release json")
}

async fn download_into_state(app: &AppHandle, update: &Update) -> Result<Vec<u8>, String> {
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    publish_status(app, |s| {
        s.phase = "downloading".into();
        s.downloaded = 0;
        s.total = None;
        s.error = None;
    });

    let bytes = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                if last_emit.elapsed() >= Duration::from_millis(100) {
                    last_emit = Instant::now();
                    publish_status(app, |s| {
                        s.phase = "downloading".into();
                        s.downloaded = downloaded;
                        s.total = total;
                    });
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;

    let final_len = bytes.len() as u64;
    publish_status(app, |s| {
        s.phase = "ready".into();
        s.downloaded = final_len;
        s.total = s.total.or(Some(final_len));
        s.error = None;
    });
    Ok(bytes)
}

pub async fn check_and_maybe_download(app: &AppHandle, download: bool, manual: bool) -> Result<UpdateStatus, String> {
    if manual {
        show_popup(app);
    }
    let state = app.state::<UpdaterState>();
    if state.checking.swap(true, Ordering::SeqCst) {
        return Ok(state.status.lock().map(|s| s.clone()).unwrap_or_else(|_| UpdateStatus {
            phase: "checking".into(),
            version: None,
            current_version: app.package_info().version.to_string(),
            body: None,
            date: None,
            downloaded: 0,
            total: None,
            error: None,
        }));
    }
    let _guard = CheckGuard(&state.checking);

    // Background checks run every few minutes: only a manual check shows
    // "Checking…", so the UI doesn't flicker (or restart a ready update's notice).
    if manual {
        publish_status(app, |s| {
            s.phase = "checking".into();
            s.error = None;
        });
    }

    let updater = match build_updater(app) {
        Ok(u) => u,
        Err(e) => {
            publish_status(app, |s| {
                s.phase = "error".into();
                s.error = Some(e.clone());
            });
            return Err(e);
        }
    };

    let update = match updater.check().await {
        Ok(u) => u,
        Err(e) => {
            let msg = e.to_string();
            if is_missing_manifest(&msg) {
                let phase = if manual { "up-to-date" } else { "idle" };
                let snap = publish_status(app, |s| {
                    s.phase = phase.into();
                    s.version = None;
                    s.body = None;
                    s.date = None;
                    s.error = None;
                });
                return Ok(snap);
            }
            // A background check that fails (offline, GitHub busy) just tries
            // again next time instead of showing an error.
            if manual {
                publish_status(app, |s| {
                    s.phase = "error".into();
                    s.error = Some(msg.clone());
                });
            }
            return Err(msg);
        }
    };

    let Some(update) = update else {
        if let Ok(mut guard) = state.pending.lock() {
            *guard = None;
        }
        return Ok(publish_status(app, |s| {
            s.phase = "up-to-date".into();
            s.version = None;
            s.body = None;
            s.date = None;
            s.downloaded = 0;
            s.total = None;
            s.error = None;
        }));
    };

    let version = update.version.clone();
    let current = update.current_version.clone();
    let body = update.body.clone();
    let date = update.date.map(|d| d.to_string());

    // Skip re-downloading if we already cached this exact version's verified bytes.
    let cached_same = state
        .pending
        .lock()
        .map(|guard| matches!(&*guard, Some(p) if p.update.version == version && p.bytes.is_some()))
        .unwrap_or(false);
    if cached_same {
        let snap = publish_status(app, |s| {
            s.phase = "ready".into();
            s.version = Some(version.clone());
            s.current_version = current;
            s.body = body;
            s.date = date;
            s.error = None;
        });
        on_ready(app, &version, manual).await;
        return Ok(snap);
    }

    if let Ok(mut guard) = state.pending.lock() {
        *guard = Some(PendingUpdate { update: update.clone(), bytes: None });
    }
    let mut snap = publish_status(app, |s| {
        s.phase = "available".into();
        s.version = Some(version.clone());
        s.current_version = current;
        s.body = body;
        s.date = date;
        s.downloaded = 0;
        s.total = None;
        s.error = None;
    });

    if download {
        match download_into_state(app, &update).await {
            Ok(bytes) => {
                if let Ok(mut guard) = state.pending.lock() {
                    if let Some(p) = guard.as_mut() {
                        if p.update.version == version {
                            p.bytes = Some(bytes);
                        }
                    }
                }
                if let Ok(s) = state.status.lock() {
                    snap = s.clone();
                }
                on_ready(app, &version, manual).await;
            }
            Err(e) => {
                publish_status(app, |s| {
                    s.phase = "error".into();
                    s.error = Some(e.clone());
                });
                return Err(e);
            }
        }
    }

    Ok(snap)
}

#[tauri::command]
pub fn app_update_state(state: State<'_, UpdaterState>) -> UpdateStatus {
    state.status.lock().map(|s| s.clone()).unwrap_or_else(|_| UpdateStatus {
        phase: "idle".into(),
        version: None,
        current_version: env!("CARGO_PKG_VERSION").into(),
        body: None,
        date: None,
        downloaded: 0,
        total: None,
        error: None,
    })
}

#[tauri::command]
pub async fn app_update_check(app: AppHandle, manual: Option<bool>, download: Option<bool>) -> Result<UpdateStatus, String> {
    let manual = manual.unwrap_or(true);
    let download = download.unwrap_or_else(|| manual || auto_update_mode(&app) != "off");
    check_and_maybe_download(&app, download, manual).await
}

#[tauri::command]
pub async fn app_update_install(app: AppHandle) -> Result<(), String> {
    // From Settings too: the popup shows the download and "Updating…" until Wallsong restarts.
    show_popup(&app);
    let (update, cached_bytes) = {
        let state = app.state::<UpdaterState>();
        let guard = state.pending.lock().map_err(|_| "Updater state locked".to_string())?;
        let Some(p) = guard.as_ref() else {
            return Err("No pending update available".into());
        };
        (p.update.clone(), p.bytes.clone())
    };

    let bytes = match cached_bytes {
        Some(b) => b,
        None => {
            let b = match download_into_state(&app, &update).await {
                Ok(b) => b,
                Err(e) => {
                    publish_status(&app, |s| {
                        s.phase = "error".into();
                        s.error = Some(e.clone());
                    });
                    return Err(e);
                }
            };
            let state = app.state::<UpdaterState>();
            if let Ok(mut guard) = state.pending.lock() {
                if let Some(p) = guard.as_mut() {
                    if p.update.version == update.version {
                        p.bytes = Some(b.clone());
                    }
                }
            }
            b
        }
    };

    publish_status(&app, |s| {
        s.phase = "installing".into();
        s.error = None;
    });

    // Wallsong fades to your wallpaper before the installer closes it (on_before_exit then puts
    // the desktop back), and fades in again from it after the restart.
    crate::curtain_down(&app).await;
    if let Err(e) = update.install(bytes) {
        crate::curtain_up(&app);
        let msg = e.to_string();
        publish_status(&app, |s| {
            s.phase = "error".into();
            s.error = Some(msg.clone());
        });
        return Err(msg);
    }

    Ok(())
}
