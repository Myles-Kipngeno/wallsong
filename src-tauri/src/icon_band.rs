//! Your desktop icons in neat rows along the bottom of the screen (Settings > Desktop >
//! Desktop icons: Bottom band), under the player bar, so they never collide with the song list.
//!
//! They stay real Windows icons in Explorer's own desktop view: double-click, drag, rename
//! and right-click all work as usual. Wallsong only moves them, through the Shell's public
//! API: IShellWindows::FindWindowSW(SWC_DESKTOP) -> IShellBrowser -> QueryActiveShellView ->
//! IFolderView2 (GetItemPosition, SelectAndPositionItems, SetCurrentFolderFlags,
//! SetViewModeAndIconSize). Nothing reads or writes Explorer's memory.
//!
//! Before the first icon moves, your layout is saved to %LOCALAPPDATA%\Wallsong\icon-layout-backup.json:
//! every icon's position, the icon size and view mode, and auto-arrange / align-to-grid. There is
//! only ever one backup and it's never overwritten while it exists. It's put back exactly on quit,
//! by the icon guard if Wallsong is ended, at the next launch after a crash, from the tray's
//! "Restore my icon layout", and when you pick "Keep my layout" or "Hidden".
//!
//! The band: small icons (32 px), cells of 84 x 84 px at 100% (scaled with the screen's DPI),
//! side margins of 2% of the work area's width, rows centred (the last one too), at the bottom
//! of the work area (never over the taskbar). Icons keep your order (read column by column, the
//! way Windows lays them out); new ones go at the end. It's laid out again when icons are added,
//! removed or renamed (checked every 2 s), and when the resolution, scaling or taskbar changes.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows::core::{Interface, PWSTR};
use windows::Win32::Foundation::{POINT, RECT};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IDispatch, IServiceProvider, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::Shell::Common::{ITEMIDLIST, STRRET};
use windows::Win32::UI::Shell::{
    IFolderView2, IShellBrowser, IShellFolder, IShellView, IShellWindows, SHGetDesktopFolder, ShellWindows, StrRetToStrW, CSIDL_DESKTOP, FOLDERVIEWMODE,
    FVM_ICON, FWF_AUTOARRANGE, FWF_SNAPTOGRID, SHGDN_FORPARSING, SID_STopLevelBrowser, SVGIO_ALLVIEW, SVSI_POSITIONITEM, SWC_DESKTOP, SWFO_NEEDDISPATCH,
};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SystemParametersInfoW, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SPI_GETWORKAREA, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS};

use crate::diag;

/// Small icons (Explorer's own "Small icons": 32 px).
const ICON_SIZE: i32 = 32;
/// A cell at 100% scaling; scaled with the DPI.
const CELL_PX: f64 = 84.0;
/// Added to the rows' height (split above and below).
const BAND_PAD_PX: f64 = 12.0;
const SIDE_MARGIN: f64 = 0.02;
const COUNT_CHECK: Duration = Duration::from_secs(2);
const NAME_CHECK: Duration = Duration::from_secs(6);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// Rows along the bottom.
    Band,
    /// Your own layout, left alone.
    Keep,
    /// Hidden by the existing hide feature (your layout is put back first).
    Hidden,
}

impl Mode {
    pub fn from_setting(value: Option<&str>) -> Mode {
        match value {
            Some("desktop") => Mode::Keep,
            Some("dock") => Mode::Hidden,
            _ => Mode::Band,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct SavedIcon {
    /// The item's parsing name (its full path, or a ::{CLSID} for Recycle Bin, This PC...).
    key: String,
    x: i32,
    y: i32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct LayoutBackup {
    /// The Wallsong process that saved it (the icon guard only restores its own process's).
    pid: u32,
    view_mode: i32,
    icon_size: i32,
    folder_flags: u32,
    icons: Vec<SavedIcon>,
}

/// Where the band is, in physical screen pixels (height 0 when there's no band).
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Band {
    pub top: i32,
    pub height: i32,
    pub rows: i32,
    pub per_row: i32,
}

enum Cmd {
    SetMode(Mode),
    Relayout(&'static str),
}

static TX: OnceLock<Mutex<Sender<Cmd>>> = OnceLock::new();
/// One desktop operation at a time (the worker, quitting and the tray can overlap).
static OP: Mutex<()> = Mutex::new(());
static BAND: Mutex<Band> = Mutex::new(Band { top: 0, height: 0, rows: 0, per_row: 0 });

fn backup_file() -> Option<PathBuf> {
    diag::data_dir().map(|d| d.join("icon-layout-backup.json"))
}

fn read_backup() -> Option<LayoutBackup> {
    serde_json::from_str(&std::fs::read_to_string(backup_file()?).ok()?).ok()
}

pub fn current_band() -> Band {
    BAND.lock().map(|b| *b).unwrap_or_default()
}

// ---------- the desktop's folder view ----------

unsafe fn desktop_view() -> windows::core::Result<IFolderView2> {
    let shell_windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_ALL)?;
    let mut hwnd = 0i32;
    let desktop: IDispatch = shell_windows.FindWindowSW(&VARIANT::from(CSIDL_DESKTOP as i32), &VARIANT::default(), SWC_DESKTOP, &mut hwnd, SWFO_NEEDDISPATCH)?;
    let browser: IShellBrowser = desktop.cast::<IServiceProvider>()?.QueryService(&SID_STopLevelBrowser)?;
    let view: IShellView = browser.QueryActiveShellView()?;
    view.cast::<IFolderView2>()
}

struct Item {
    pidl: *mut ITEMIDLIST,
    key: String,
    pos: POINT,
}

struct Items(Vec<Item>);

impl Drop for Items {
    fn drop(&mut self) {
        for i in &self.0 {
            unsafe { CoTaskMemFree(Some(i.pidl as *const _)) };
        }
    }
}

unsafe fn parsing_name(folder: &IShellFolder, pidl: *const ITEMIDLIST) -> String {
    let mut s = STRRET::default();
    if folder.GetDisplayNameOf(pidl, SHGDN_FORPARSING, &mut s).is_err() {
        return String::new();
    }
    let mut out = PWSTR::null();
    if StrRetToStrW(&mut s, Some(pidl), &mut out).is_err() {
        return String::new();
    }
    let name = out.to_string().unwrap_or_default();
    CoTaskMemFree(Some(out.0 as *const _));
    name
}

unsafe fn read_items(view: &IFolderView2) -> windows::core::Result<Items> {
    let folder = SHGetDesktopFolder()?;
    let count = view.ItemCount(SVGIO_ALLVIEW)?;
    let mut items = Items(Vec::new());
    for i in 0..count {
        let Ok(pidl) = view.Item(i) else { continue };
        let key = parsing_name(&folder, pidl);
        let pos = view.GetItemPosition(pidl).unwrap_or_default();
        items.0.push(Item { pidl, key, pos });
    }
    Ok(items)
}

unsafe fn view_mode(view: &IFolderView2) -> (i32, i32) {
    let mut mode = FOLDERVIEWMODE(0);
    let mut size = 0i32;
    let _ = view.GetViewModeAndIconSize(&mut mode, &mut size);
    (mode.0, size)
}

/// Runs `f` with the desktop's folder view on a short-lived COM thread of its own.
fn with_view<T: Send + 'static>(f: impl FnOnce(&IFolderView2) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    std::thread::spawn(move || unsafe {
        let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = desktop_view().map_err(|e| format!("couldn't reach the desktop view: {e}")).and_then(|v| f(&v));
        if com {
            CoUninitialize();
        }
        result
    })
    .join()
    .map_err(|_| "the desktop thread panicked".to_string())?
}

// ---------- backup and restore ----------

/// Saves your layout, unless a backup already exists (it's never overwritten).
unsafe fn save_backup(view: &IFolderView2, items: &Items) -> Result<(), String> {
    let path = backup_file().ok_or("no %LOCALAPPDATA%")?;
    if path.exists() {
        return Ok(());
    }
    let (view_mode, icon_size) = view_mode(view);
    let backup = LayoutBackup {
        pid: std::process::id(),
        view_mode,
        icon_size,
        folder_flags: view.GetCurrentFolderFlags().unwrap_or(0),
        icons: items.0.iter().filter(|i| !i.key.is_empty()).map(|i| SavedIcon { key: i.key.clone(), x: i.pos.x, y: i.pos.y }).collect(),
    };
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&backup).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    diag::log(format!(
        "icons: saved your layout ({} icons, view mode {view_mode}, icon size {icon_size}, folder flags 0x{:X})",
        backup.icons.len(),
        backup.folder_flags
    ));
    Ok(())
}

/// Puts the saved layout back, then reads it again and says how much of it is exactly as saved.
unsafe fn restore_into(view: &IFolderView2, backup: &LayoutBackup) -> Result<String, String> {
    let items = read_items(view).map_err(|e| e.to_string())?;
    let saved: HashMap<&str, &SavedIcon> = backup.icons.iter().map(|s| (s.key.as_str(), s)).collect();
    let _ = view.SetRedraw(false);
    // Free placement while the icons go back, then your own flags (auto-arrange, grid) last.
    let _ = view.SetCurrentFolderFlags((FWF_AUTOARRANGE.0 | FWF_SNAPTOGRID.0) as u32, 0);
    let _ = view.SetViewModeAndIconSize(FOLDERVIEWMODE(backup.view_mode), backup.icon_size);
    let mut pidls: Vec<*const ITEMIDLIST> = Vec::new();
    let mut points: Vec<POINT> = Vec::new();
    for item in &items.0 {
        if let Some(s) = saved.get(item.key.as_str()) {
            pidls.push(item.pidl);
            points.push(POINT { x: s.x, y: s.y });
        }
    }
    let moved = if pidls.is_empty() {
        Ok(())
    } else {
        view.SelectAndPositionItems(pidls.len() as u32, pidls.as_ptr(), Some(points.as_ptr()), SVSI_POSITIONITEM.0 as u32)
    };
    let mask = (FWF_AUTOARRANGE.0 | FWF_SNAPTOGRID.0) as u32;
    let _ = view.SetCurrentFolderFlags(mask, backup.folder_flags & mask);
    let _ = view.SetRedraw(true);
    moved.map_err(|e| e.to_string())?;

    // Read back what the desktop shows now (positions are read, not taken from what was sent).
    let after = read_items(view).map_err(|e| e.to_string())?;
    let mut exact = 0usize;
    let mut off: Vec<String> = Vec::new();
    for item in &after.0 {
        let Some(s) = saved.get(item.key.as_str()) else { continue };
        if item.pos.x == s.x && item.pos.y == s.y {
            exact += 1;
        } else if off.len() < 4 {
            let name = item.key.rsplit('\\').next().unwrap_or(&item.key);
            off.push(format!("{name} at {},{} not {},{}", item.pos.x, item.pos.y, s.x, s.y));
        }
    }
    let (mode, size) = view_mode(view);
    let flags = view.GetCurrentFolderFlags().unwrap_or(0);
    let same_look = mode == backup.view_mode && size == backup.icon_size && flags & mask == backup.folder_flags & mask;
    Ok(format!(
        "{} icons moved; read back: {exact} of {} exactly where they were{}; view mode {mode}, icon size {size}, arrange flags: {}",
        pidls.len(),
        backup.icons.len(),
        if off.is_empty() { String::new() } else { format!(" (off: {})", off.join("; ")) },
        if same_look { "view as saved" } else { "view DIFFERENT from saved" },
    ))
}

/// Puts your saved layout back and removes the backup. Returns false when there was nothing to restore.
pub fn restore(reason: &str) -> bool {
    let _guard = OP.lock();
    let Some(backup) = read_backup() else { return false };
    if let Ok(mut b) = BAND.lock() {
        *b = Band::default();
    }
    match with_view(move |v| unsafe { restore_into(v, &backup) }) {
        Ok(report) => {
            diag::log(format!("icons: put your layout back ({reason}): {report}"));
            if let Some(path) = backup_file() {
                let _ = std::fs::remove_file(path);
            }
            true
        }
        Err(e) => {
            diag::log(format!("icons: couldn't put your layout back ({reason}), the backup stays: {e}"));
            false
        }
    }
}

/// The icon guard, once Wallsong process `pid` is gone: restores the layout it saved.
pub fn restore_after_exit(pid: u32) {
    if read_backup().map_or(false, |b| b.pid == pid) {
        restore("Wallsong ended without putting it back");
    }
}

// ---------- the band ----------

fn work_area() -> RECT {
    let mut r = RECT::default();
    unsafe {
        let _ = SystemParametersInfoW(SPI_GETWORKAREA, 0, Some(&mut r as *mut RECT as *mut _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0));
    }
    r
}

/// Where each icon goes (list-view coordinates) and the band's geometry.
fn band_layout(count: usize, item_width: i32) -> (Vec<POINT>, Band) {
    let work = work_area();
    let scale = unsafe { GetDpiForSystem() } as f64 / 96.0;
    let (vx, vy) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN)) };
    let cell = (CELL_PX * scale).round() as i32;
    let pad = (BAND_PAD_PX * scale).round() as i32;
    let work_w = work.right - work.left;
    let margin = (SIDE_MARGIN * work_w as f64).round() as i32;
    let per_row = ((work_w - 2 * margin) / cell).max(1);
    let rows = ((count as i32 + per_row - 1) / per_row).max(if count > 0 { 1 } else { 0 });
    let height = if rows > 0 { rows * cell + pad } else { 0 };
    let top = work.bottom - height;
    // The icon and its label are centred in the cell.
    let inset = ((cell - item_width.min(cell)) / 2).max(0);
    let mut points = Vec::with_capacity(count);
    for i in 0..count as i32 {
        let row = i / per_row;
        let in_row = (count as i32 - row * per_row).min(per_row);
        let row_left = work.left + (work_w - in_row * cell) / 2;
        let x = row_left + (i % per_row) * cell + inset;
        let y = top + pad / 2 + row * cell;
        points.push(POINT { x: x - vx, y: y - vy });
    }
    (points, Band { top, height, rows, per_row })
}

/// Your order: column by column, top to bottom (the way Windows lays the desktop out).
fn reading_order(items: &Items, cell: i32) -> Vec<String> {
    let mut list: Vec<(i32, i32, String)> = items.0.iter().map(|i| ((i.pos.x + cell / 2) / cell.max(1), i.pos.y, i.key.clone())).collect();
    list.sort();
    list.into_iter().map(|(_, _, k)| k).collect()
}

struct Worker {
    view: Option<IFolderView2>,
    order: Vec<String>,
    last_count: i32,
    last_keys: Vec<String>,
    last_geometry: (RECT, u32),
}

impl Worker {
    fn view(&mut self) -> Result<IFolderView2, String> {
        if let Some(v) = &self.view {
            // Still alive? (Explorer may have restarted.)
            if unsafe { v.ItemCount(SVGIO_ALLVIEW) }.is_ok() {
                return Ok(v.clone());
            }
        }
        let v = unsafe { desktop_view() }.map_err(|e| format!("couldn't reach the desktop view: {e}"))?;
        self.view = Some(v.clone());
        Ok(v)
    }

    fn arrange(&mut self, reason: &str) -> Result<(), String> {
        let _guard = OP.lock();
        let view = self.view()?;
        unsafe {
            let items = read_items(&view).map_err(|e| e.to_string())?;
            save_backup(&view, &items)?;
            let scale = GetDpiForSystem() as f64 / 96.0;
            let cell = (CELL_PX * scale).round() as i32;
            // Your order first time; afterwards known icons keep their place and new ones go last.
            let keys: Vec<String> = items.0.iter().map(|i| i.key.clone()).collect();
            if self.order.is_empty() {
                self.order = reading_order(&items, cell);
            } else {
                self.order.retain(|k| keys.contains(k));
                let mut new: Vec<&String> = keys.iter().filter(|k| !self.order.contains(k)).collect();
                new.sort();
                self.order.extend(new.into_iter().cloned());
            }
            let _ = view.SetRedraw(false);
            let _ = view.SetCurrentFolderFlags((FWF_AUTOARRANGE.0 | FWF_SNAPTOGRID.0) as u32, 0);
            let (mode, size) = view_mode(&view);
            if mode != FVM_ICON.0 || size != ICON_SIZE {
                let _ = view.SetViewModeAndIconSize(FVM_ICON, ICON_SIZE);
            }
            let mut spacing = POINT::default();
            let _ = view.GetSpacing(&mut spacing);
            let (points, band) = band_layout(self.order.len(), spacing.x);
            let by_key: HashMap<&str, *mut ITEMIDLIST> = items.0.iter().map(|i| (i.key.as_str(), i.pidl)).collect();
            let mut pidls: Vec<*const ITEMIDLIST> = Vec::new();
            let mut pts: Vec<POINT> = Vec::new();
            for (k, p) in self.order.iter().zip(points.iter()) {
                if let Some(pidl) = by_key.get(k.as_str()) {
                    pidls.push(*pidl);
                    pts.push(*p);
                }
            }
            let moved = view.SelectAndPositionItems(pidls.len() as u32, pidls.as_ptr(), Some(pts.as_ptr()), SVSI_POSITIONITEM.0 as u32);
            let _ = view.SetRedraw(true);
            moved.map_err(|e| e.to_string())?;
            self.last_count = items.0.len() as i32;
            self.last_keys = keys;
            self.last_geometry = (work_area(), GetDpiForSystem());
            let changed = BAND.lock().map(|mut b| std::mem::replace(&mut *b, band) != band).unwrap_or(false);
            diag::log(format!(
                "icons: {} icons in a band of {} row(s) x {} ({reason}); band top {} height {} px, item spacing {}x{}",
                pidls.len(),
                band.rows,
                band.per_row,
                band.top,
                band.height,
                spacing.x,
                spacing.y
            ));
            if changed {
                crate::icon_band_changed(band);
            }
        }
        Ok(())
    }

    /// Cheap check: has anything changed that needs a new layout?
    fn needs_layout(&mut self, check_names: bool) -> Option<&'static str> {
        let geometry = (work_area(), unsafe { GetDpiForSystem() });
        if geometry != self.last_geometry {
            return Some("screen, scaling or taskbar changed");
        }
        let view = self.view().ok()?;
        let count = unsafe { view.ItemCount(SVGIO_ALLVIEW) }.ok()?;
        if count != self.last_count {
            return Some("icons added or removed");
        }
        if check_names {
            let items = unsafe { read_items(&view) }.ok()?;
            let keys: Vec<String> = items.0.iter().map(|i| i.key.clone()).collect();
            if keys != self.last_keys {
                return Some("icons renamed");
            }
        }
        None
    }
}

/// Starts the worker (once) in the given mode.
pub fn start(mode: Mode) {
    let (tx, rx) = channel::<Cmd>();
    if TX.set(Mutex::new(tx)).is_err() {
        set_mode(mode);
        return;
    }
    std::thread::spawn(move || unsafe {
        let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let mut w = Worker { view: None, order: Vec::new(), last_count: -1, last_keys: Vec::new(), last_geometry: (RECT::default(), 0) };
        // A backup left by a run that didn't end cleanly: put that layout back first.
        if read_backup().is_some() {
            restore("a backup from an earlier run was still there");
        }
        let mut mode = mode;
        if mode == Mode::Band {
            if let Err(e) = w.arrange("Wallsong started") {
                diag::log(format!("icons: {e}"));
            }
        }
        let mut last_names = Instant::now();
        loop {
            match rx.recv_timeout(COUNT_CHECK) {
                Ok(Cmd::SetMode(m)) => {
                    if m == mode {
                        continue;
                    }
                    mode = m;
                    if m == Mode::Band {
                        w.order.clear();
                        if let Err(e) = w.arrange("Bottom band picked") {
                            diag::log(format!("icons: {e}"));
                        }
                    } else {
                        restore(if m == Mode::Keep { "Keep my layout picked" } else { "Hidden picked" });
                        crate::icon_band_changed(Band::default());
                    }
                }
                Ok(Cmd::Relayout(reason)) => {
                    if mode == Mode::Band {
                        if let Err(e) = w.arrange(reason) {
                            diag::log(format!("icons: {e}"));
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if mode != Mode::Band {
                        continue;
                    }
                    let check_names = last_names.elapsed() >= NAME_CHECK;
                    if check_names {
                        last_names = Instant::now();
                    }
                    if let Some(reason) = w.needs_layout(check_names) {
                        if let Err(e) = w.arrange(reason) {
                            diag::log(format!("icons: {e}"));
                        }
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        drop(w);
        if com {
            CoUninitialize();
        }
    });
}

pub fn set_mode(mode: Mode) {
    if let Some(tx) = TX.get().and_then(|t| t.lock().ok()) {
        let _ = tx.send(Cmd::SetMode(mode));
    }
}

/// Screens, scaling, the taskbar or Explorer changed: lay the band out again (if it's on).
pub fn relayout(reason: &'static str) {
    if let Some(tx) = TX.get().and_then(|t| t.lock().ok()) {
        let _ = tx.send(Cmd::Relayout(reason));
    }
}
