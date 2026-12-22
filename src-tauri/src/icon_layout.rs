//! Your Windows desktop icon layout: saved, and put back exactly.
//!
//! The desktop shelf (src/desktop_shelf.rs) shows your desktop items itself, and the real
//! Windows icons are hidden with the existing hide feature while it's on. Their layout is still
//! saved first to %LOCALAPPDATA%Wallsongicon-layout-backup.json (every icon's position, the
//! icon size and view mode, and auto-arrange / align-to-grid) through the Shell's public API:
//! IShellWindows::FindWindowSW(SWC_DESKTOP) -> IShellBrowser -> QueryActiveShellView ->
//! IFolderView2. There is only ever one backup and it's never overwritten while it exists.
//! It's put back exactly on quit, by the icon guard if Wallsong is ended, at the next launch
//! after a crash, from the tray's "Restore my icon layout", and when you pick "Keep my layout".
//! Each restore reads the positions back and logs how many are exactly as saved.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use windows::core::{Interface, PWSTR};
use windows::Win32::Foundation::POINT;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IDispatch, IServiceProvider, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Shell::Common::{ITEMIDLIST, STRRET};
use windows::Win32::UI::Shell::{
    IFolderView2, IShellBrowser, IShellFolder, IShellView, IShellWindows, SHGetDesktopFolder, ShellWindows, StrRetToStrW, CSIDL_DESKTOP, FOLDERVIEWMODE,
    FWF_AUTOARRANGE, FWF_SNAPTOGRID, SHGDN_FORPARSING, SID_STopLevelBrowser, SVGIO_ALLVIEW, SVSI_POSITIONITEM, SWC_DESKTOP, SWFO_NEEDDISPATCH,
};

use crate::diag;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// The desktop shelf; Windows' own icons hidden.
    Shelf,
    /// Windows' own icons, untouched.
    Keep,
    /// Hidden by the existing hide feature (no shelf).
    Hidden,
}

impl Mode {
    pub fn from_setting(value: Option<&str>) -> Mode {
        match value {
            Some("desktop") => Mode::Keep,
            Some("dock") => Mode::Hidden,
            _ => Mode::Shelf,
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

/// One desktop operation at a time (starting, quitting and the tray can overlap).
static OP: Mutex<()> = Mutex::new(());

fn backup_file() -> Option<PathBuf> {
    diag::data_dir().map(|d| d.join("icon-layout-backup.json"))
}

fn read_backup() -> Option<LayoutBackup> {
    serde_json::from_str(&std::fs::read_to_string(backup_file()?).ok()?).ok()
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

/// Whether a desktop icon's cell covers (x, y), in the icon list's client coordinates.
/// For clean view's double-click: one on an icon opens it and does nothing else.
pub fn icon_at(x: i32, y: i32) -> Result<bool, String> {
    with_view(move |view| unsafe {
        let mut cell = POINT::default();
        view.GetSpacing(&mut cell).map_err(|e| format!("no icon spacing: {e}"))?;
        let count = view.ItemCount(SVGIO_ALLVIEW).map_err(|e| e.to_string())?;
        for i in 0..count {
            let Ok(pidl) = view.Item(i) else { continue };
            let pos = view.GetItemPosition(pidl);
            CoTaskMemFree(Some(pidl as *const _));
            if let Ok(p) = pos {
                if x >= p.x && x < p.x + cell.x && y >= p.y && y < p.y + cell.y {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    })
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
/// Icons already where they were (the usual case: Wallsong only hid them) are left alone, which
/// spares Explorer a re-layout of the whole desktop (over a second, on a quit).
unsafe fn restore_into(view: &IFolderView2, backup: &LayoutBackup) -> Result<String, String> {
    let started = std::time::Instant::now();
    let items = read_items(view).map_err(|e| e.to_string())?;
    let saved: HashMap<&str, &SavedIcon> = backup.icons.iter().map(|s| (s.key.as_str(), s)).collect();
    let mask = (FWF_AUTOARRANGE.0 | FWF_SNAPTOGRID.0) as u32;
    let (mode, size) = view_mode(view);
    let flags = view.GetCurrentFolderFlags().unwrap_or(0);
    let same_look = mode == backup.view_mode && size == backup.icon_size && flags & mask == backup.folder_flags & mask;
    let mut found = 0usize;
    let mut in_place = true;
    for item in &items.0 {
        if let Some(s) = saved.get(item.key.as_str()) {
            found += 1;
            in_place &= item.pos.x == s.x && item.pos.y == s.y;
        }
    }
    let read_ms = started.elapsed().as_millis();
    if same_look && in_place {
        return Ok(format!(
            "already in place: {found} of {} icons where they were, view as saved; nothing moved (checked in {read_ms} ms)",
            backup.icons.len()
        ));
    }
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
    let _ = view.SetCurrentFolderFlags(mask, backup.folder_flags & mask);
    let _ = view.SetRedraw(true);
    moved.map_err(|e| e.to_string())?;
    let moved_ms = started.elapsed().as_millis();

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
        "{} icons moved; read back: {exact} of {} exactly where they were{}; view mode {mode}, icon size {size}, arrange flags: {} (read {read_ms} ms, moved by {moved_ms} ms, checked by {} ms)",
        pidls.len(),
        backup.icons.len(),
        if off.is_empty() { String::new() } else { format!(" (off: {})", off.join("; ")) },
        if same_look { "view as saved" } else { "view DIFFERENT from saved" },
        started.elapsed().as_millis(),
    ))
}

/// Puts your saved layout back and removes the backup. Returns false when there was nothing to restore.
pub fn restore(reason: &str) -> bool {
    let _guard = OP.lock();
    let Some(backup) = read_backup() else { return false };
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

// ---------- modes ----------

/// Saves your layout (if no backup exists yet).
fn save_now(reason: &str) {
    let _guard = OP.lock();
    match with_view(|v| unsafe {
        let items = read_items(v).map_err(|e| e.to_string())?;
        save_backup(v, &items)
    }) {
        Ok(()) => {}
        Err(e) => diag::log(format!("icons: couldn't save your layout ({reason}): {e}")),
    }
}

fn apply(mode: Mode, reason: &str) {
    match mode {
        Mode::Keep => {
            restore(reason);
        }
        Mode::Shelf | Mode::Hidden => save_now(reason),
    }
}

/// At launch: a backup an earlier run left behind (it didn't end cleanly) goes back first;
/// then, unless you keep your own layout, your layout is saved so it can come back exactly.
pub fn start(mode: Mode) {
    std::thread::spawn(move || {
        if read_backup().is_some_and(|b| b.pid != std::process::id()) {
            restore("a backup from an earlier run was still there");
        }
        apply(mode, "Wallsong started");
    });
}

pub fn set_mode(mode: Mode) {
    std::thread::spawn(move || {
        let reason = match mode {
            Mode::Keep => "Keep my layout picked",
            Mode::Shelf => "Shelf picked",
            Mode::Hidden => "Hidden picked",
        };
        apply(mode, reason);
    });
}
