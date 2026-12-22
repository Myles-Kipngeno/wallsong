//! The desktop shelf: your desktop items, read from the Shell namespace and drawn by Wallsong
//! in a slim glass shelf (src/overlay/Shelf.tsx), each still behaving like the real item.
//!
//! - Items: SHGetDesktopFolder -> IShellFolder::EnumObjects (folders and non-folders): your
//!   Desktop, the Public Desktop, and the virtual items (This PC, Recycle Bin, Control Panel...)
//!   your desktop-icon settings show.
//! - Icons: IShellItemImageFactory::GetImage at 48 px (96 px at 150% scaling or more), as PNG,
//!   cached on disk by path + modified time, served at wallsong-icon://<id>
//!   (http://wallsong-icon.localhost/<id> in WebView2).
//! - Changes: both Desktop folders are watched; the shelf gets the new list within a second.
//! - Opening: ShellExecuteEx on the item's PIDL with SEE_MASK_INVOKEIDLIST.
//! - Right-click: the real Windows context menu (IContextMenu: QueryContextMenu, TrackPopupMenuEx
//!   on a hidden helper window, InvokeCommand), with IContextMenu3 handling the submenus.
//! - Rename: IFileOperation::RenameItem. Drop in: IFileOperation::CopyItems to your Desktop.
//! - Drag out: SHCreateDataObject + SHDoDragDrop, a real Windows drag.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use windows::core::{Interface, HSTRING, PCSTR, PCWSTR, PSTR, PWSTR};
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, S_OK, WAIT_OBJECT_0, WPARAM};
use windows::Win32::Graphics::Gdi::{DeleteObject, GetObjectW, BITMAP};
use windows::Win32::Storage::FileSystem::{
    FindFirstChangeNotificationW, FindNextChangeNotification, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
    FILE_NOTIFY_CHANGE_LAST_WRITE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx, IDataObject, IPersistFile, CLSCTX_ALL, COINIT_APARTMENTTHREADED, STGM_READ};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Ole::{IDropSource, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId, WaitForMultipleObjects, WaitForSingleObject};
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::Shell::Common::{ITEMIDLIST, STRRET};
use windows::Win32::UI::Shell::{
    IContextMenu, IContextMenu2, IContextMenu3, IEnumIDList, IFileOperation, IFileOperationProgressSink, IShellFolder, IShellItem, IShellItemArray,
    IShellItemImageFactory, IShellLinkW, ILClone, ILFindLastID, ILFree, ILRemoveLastID, SHBindToParent, SHCreateDataObject, SHCreateItemFromParsingName,
    SHCreateShellItemArrayFromIDLists, SHDoDragDrop, SHGetDesktopFolder, SHGetKnownFolderItem, SHGetKnownFolderPath, SHParseDisplayName,
    SHQueryRecycleBinW, ShellExecuteExW, ShellExecuteW, ShellLink, StrRetToStrW, CMF_CANRENAME, CMF_NORMAL, CMIC_MASK_PTINVOKE, CMINVOKECOMMANDINFO,
    CMINVOKECOMMANDINFOEX, FOF_ALLOWUNDO, FOLDERID_Desktop, FOLDERID_Profile, FOLDERID_PublicDesktop, FileOperation, GCS_VERBW, KF_FLAG_DEFAULT,
    SEE_MASK_INVOKEIDLIST, SHCONTF_FOLDERS, SHCONTF_NONFOLDERS, SHELLEXECUTEINFOW, SHGDNF, SHGDN_FOREDITING, SHGDN_FORPARSING, SHGDN_INFOLDER,
    SHGDN_NORMAL, SHQUERYRBINFO, SIIGBF_ICONONLY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow, GetCursorPos, GetWindowRect, PostMessageW, RegisterClassW,
    SetForegroundWindow, TrackPopupMenuEx, SW_SHOWNORMAL, WM_DRAWITEM, WM_ENTERIDLE, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR,
    WM_NULL, WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
};

use crate::diag;

// SFGAO_* and CMIC_MASK_UNICODE live in crate modules this app doesn't enable.
const SFGAO_FILESYSTEM: u32 = 0x4000_0000;
const CMIC_MASK_UNICODE: u32 = 0x0000_4000;
/// SEE_MASK_NOASYNC: the worker thread may end right after ShellExecuteEx returns.
const SEE_MASK_NOASYNC: u32 = 0x0000_0100;
const TPM_RIGHTBUTTON: u32 = 0x0002;
const TPM_BOTTOMALIGN: u32 = 0x0020;
const TPM_RETURNCMD: u32 = 0x0100;
const MSGF_MENU: usize = 2;
/// The shell's commands get ids 1..=ID_LAST in the context menu.
const ID_LAST: u32 = 0x7FFF;

/// Re-read the desktop this often even without a change in the Desktop folders (virtual
/// items switched on or off, the Recycle Bin filling or emptying).
const REFRESH: Duration = Duration::from_secs(10);
/// Changes come in bursts (a copy writes, renames, sets attributes): wait this long, then read.
const SETTLE: Duration = Duration::from_millis(150);

/// One thing on the desktop.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeskItem {
    /// Stable id (a hash of `key`), used in icon URLs and commands.
    pub id: String,
    /// The parsing name: a full path, or ::{CLSID} for a virtual item.
    pub key: String,
    /// What the desktop shows under the icon.
    pub name: String,
    /// The name as it's edited when renaming (no hidden extension).
    pub edit_name: String,
    /// "folder", "app", "file" or "system".
    pub kind: &'static str,
    /// Modified time (ms) for files; for the Recycle Bin, 1 when it has something in it.
    /// Part of the icon URL, so a changed item gets a fresh icon.
    pub version: u64,
    /// Can be renamed (files and folders).
    pub renamable: bool,
}

/// The items last listed, by id: what commands and icon requests act on.
static ITEMS: Mutex<Option<HashMap<String, DeskItem>>> = Mutex::new(None);

fn lookup(id: &str) -> Result<DeskItem, String> {
    ITEMS
        .lock()
        .ok()
        .and_then(|m| m.as_ref().and_then(|m| m.get(id).cloned()))
        .ok_or_else(|| "that desktop item isn't there any more".to_string())
}

fn id_of(key: &str) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    key.to_lowercase().hash(&mut h);
    format!("{:016x}", h.finish())
}

/// COM (single-threaded apartment) for as long as it lives.
struct Com(bool);
impl Com {
    fn init() -> Self {
        Com(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok())
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

/// An absolute PIDL, freed when dropped.
struct Pidl(*mut ITEMIDLIST);
impl Drop for Pidl {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { ILFree(Some(self.0)) };
        }
    }
}

unsafe fn parse(key: &str) -> Result<Pidl, String> {
    let mut p: *mut ITEMIDLIST = std::ptr::null_mut();
    SHParseDisplayName(&HSTRING::from(key), None::<&IBindCtx>, &mut p, 0, None).map_err(|e| format!("couldn't find {key}: {e}"))?;
    Ok(Pidl(p))
}

unsafe fn display_name(folder: &IShellFolder, pidl: *const ITEMIDLIST, flags: SHGDNF) -> String {
    let mut s = STRRET::default();
    if folder.GetDisplayNameOf(pidl, flags, &mut s).is_err() {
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

unsafe fn known_folder(id: &windows::core::GUID) -> Option<String> {
    let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
    let s = p.to_string().ok();
    CoTaskMemFree(Some(p.0 as *const _));
    s
}

/// Your Desktop and the Public Desktop.
fn desktop_dirs() -> Vec<String> {
    unsafe { [known_folder(&FOLDERID_Desktop), known_folder(&FOLDERID_PublicDesktop)] }.into_iter().flatten().collect()
}

// ---------- listing ----------

/// The virtual items a desktop can show, with whether each shows when the setting has never
/// been changed (Settings > Personalisation > Themes > Desktop icon settings).
const DESKTOP_CLSIDS: [(&str, bool); 5] = [
    ("{20D04FE0-3AEA-1069-A2D8-08002B30309D}", false), // This PC
    ("{645FF040-5081-101B-9F08-00AA002F954E}", true),  // Recycle Bin
    ("{5399E694-6CE5-4D6C-8FCE-1D8870FDCBA0}", false), // Control Panel
    ("{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}", false), // Network
    ("{59031A47-3F72-44A7-89C5-5595FE6B30EE}", false), // Your user folder
];

/// Whether a virtual item shows on the desktop, per HideDesktopIcons\NewStartPanel (0 = shown).
fn virtual_shown(key: &str) -> bool {
    let clsid = key.trim_start_matches("::").to_uppercase();
    let Some((_, default)) = DESKTOP_CLSIDS.iter().find(|(c, _)| *c == clsid) else { return false };
    let mut value = 0u32;
    let mut size = 4u32;
    let found = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(r"Software\Microsoft\Windows\CurrentVersion\Explorer\HideDesktopIcons\NewStartPanel"),
            &HSTRING::from(clsid.as_str()),
            RRF_RT_REG_DWORD,
            None,
            Some(&mut value as *mut u32 as *mut c_void),
            Some(&mut size),
        )
    }
    .is_ok();
    if found {
        value == 0
    } else {
        *default
    }
}

const PROGRAM_EXTS: [&str; 10] = ["exe", "bat", "cmd", "com", "msc", "ps1", "vbs", "cpl", "scr", "appref-ms"];

fn ext_of(path: &str) -> String {
    Path::new(path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// A shortcut's target path ("" for targets that aren't files, like Store apps).
unsafe fn shortcut_target(path: &str) -> Option<String> {
    let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_ALL).ok()?;
    link.cast::<IPersistFile>().ok()?.Load(&HSTRING::from(path), STGM_READ).ok()?;
    let mut buf = [0u16; 1024];
    let _ = link.GetPath(&mut buf, std::ptr::null_mut(), 0);
    let end = buf.iter().position(|c| *c == 0).unwrap_or(0);
    Some(String::from_utf16_lossy(&buf[..end]))
}

/// "folder" (a folder, or a shortcut to one), "app" (a program, or a shortcut or web link to
/// one), or "file".
unsafe fn kind_of(path: &str) -> &'static str {
    if Path::new(path).is_dir() {
        return "folder";
    }
    let ext = ext_of(path);
    match ext.as_str() {
        "lnk" => match shortcut_target(path) {
            Some(t) if !t.is_empty() => {
                if Path::new(&t).is_dir() {
                    "folder"
                } else {
                    let te = ext_of(&t);
                    if te.is_empty() || PROGRAM_EXTS.contains(&te.as_str()) {
                        "app"
                    } else {
                        "file"
                    }
                }
            }
            // Store apps and other targets without a file path.
            _ => "app",
        },
        "url" => "app",
        e if PROGRAM_EXTS.contains(&e) => "app",
        _ => "file",
    }
}

fn modified_ms(path: &str) -> u64 {
    std::fs::metadata(path).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn recycle_bin_full() -> bool {
    let mut info = SHQUERYRBINFO { cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32, ..Default::default() };
    unsafe { SHQueryRecycleBinW(PCWSTR::null(), &mut info) }.is_ok() && info.i64NumItems > 0
}

/// Everything on the desktop, as the desktop shows it. Call on a COM thread.
pub fn items() -> Result<Vec<DeskItem>, String> {
    let list = unsafe { enumerate() }?;
    if let Ok(mut m) = ITEMS.lock() {
        *m = Some(list.iter().map(|i| (i.id.clone(), i.clone())).collect());
    }
    Ok(list)
}

unsafe fn enumerate() -> Result<Vec<DeskItem>, String> {
    let desktop = SHGetDesktopFolder().map_err(|e| e.to_string())?;
    let desktop_roots: Vec<PathBuf> = desktop_dirs().into_iter().map(PathBuf::from).collect();
    let profile_dir = known_folder(&FOLDERID_Profile).map(PathBuf::from);
    let mut seen = HashSet::new();
    let mut found: Option<IEnumIDList> = None;
    let hr = desktop.EnumObjects(HWND::default(), (SHCONTF_FOLDERS.0 | SHCONTF_NONFOLDERS.0) as u32, &mut found);
    hr.ok().map_err(|e| format!("couldn't list the desktop: {e}"))?;
    let Some(list) = found else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    loop {
        let mut one = [std::ptr::null_mut::<ITEMIDLIST>(); 1];
        let mut fetched = 0u32;
        if list.Next(&mut one, Some(&mut fetched)) != S_OK || fetched == 0 {
            break;
        }
        let pidl = Pidl(one[0]);
        let key = display_name(&desktop, pidl.0, SHGDN_FORPARSING);
        if key.is_empty() || !seen.insert(key.to_lowercase()) {
            continue;
        }
        let mut attrs = SFGAO_FILESYSTEM;
        let _ = desktop.GetAttributesOf(&[pidl.0 as *const ITEMIDLIST], &mut attrs);
        let filesystem = attrs & SFGAO_FILESYSTEM != 0 && !key.starts_with("::");
        let is_user_files = filesystem
            && profile_dir
                .as_ref()
                .is_some_and(|prof| prof.as_os_str().eq_ignore_ascii_case(Path::new(&key).as_os_str()));
        if filesystem {
            let in_desktop = Path::new(&key)
                .parent()
                .is_some_and(|p| desktop_roots.iter().any(|r| r.as_os_str().eq_ignore_ascii_case(p.as_os_str())));
            if !in_desktop && !(is_user_files && virtual_shown("{59031A47-3F72-44A7-89C5-5595FE6B30EE}")) {
                continue;
            }
        } else if !virtual_shown(&key) {
            continue;
        }
        let name = display_name(&desktop, pidl.0, SHGDN_NORMAL);
        let edit_name = display_name(&desktop, pidl.0, SHGDNF(SHGDN_INFOLDER.0 | SHGDN_FOREDITING.0));
        let (kind, version) = if filesystem && !is_user_files {
            (kind_of(&key), modified_ms(&key))
        } else {
            let is_bin = key.to_uppercase().contains("645FF040-5081-101B-9F08-00AA002F954E");
            ("system", u64::from(is_bin && recycle_bin_full()))
        };
        out.push(DeskItem {
            id: id_of(&key),
            name: if name.is_empty() { key.clone() } else { name },
            edit_name,
            kind,
            version,
            renamable: filesystem && !is_user_files,
            key,
        });
    }
    Ok(out)
}

// ---------- icons ----------

fn icon_px() -> i32 {
    // 150% scaling is 144 dpi.
    if unsafe { GetDpiForSystem() } >= 144 {
        96
    } else {
        48
    }
}

static ICON_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

fn icon_cache_file(key: &str, version: u64, px: i32) -> Option<PathBuf> {
    let dir = ICON_DIR
        .get_or_init(|| {
            let dir = diag::data_dir()?.join("shelf-icons");
            std::fs::create_dir_all(&dir).ok()?;
            Some(dir)
        })
        .as_ref()?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (key.to_lowercase(), version, px).hash(&mut h);
    Some(dir.join(format!("{:016x}.png", h.finish())))
}

/// The item's icon from IShellItemImageFactory, as PNG bytes. Call on a COM thread.
unsafe fn icon_png(key: &str, px: i32) -> Option<Vec<u8>> {
    let factory: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(key), None::<&IBindCtx>).ok()?;
    let bitmap = factory.GetImage(SIZE { cx: px, cy: px }, SIIGBF_ICONONLY).ok()?;
    let mut bm = BITMAP::default();
    let ok = GetObjectW(bitmap.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut BITMAP as *mut c_void)) != 0;
    let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
    let pixels = if ok && w > 0 && h > 0 { crate::shelf::read_bitmap(bitmap, w, h) } else { None };
    let _ = DeleteObject(bitmap.into());
    let mut px_bgra = pixels?;
    // Opaque bitmaps come back with alpha 0 everywhere.
    if px_bgra.chunks_exact(4).all(|p| p[3] == 0) {
        px_bgra.chunks_exact_mut(4).for_each(|p| p[3] = 255);
    }
    // The image factory hands back premultiplied alpha; undo it unless a pixel says otherwise.
    let premultiplied = px_bgra.chunks_exact(4).all(|p| p[0] <= p[3] && p[1] <= p[3] && p[2] <= p[3]);
    for p in px_bgra.chunks_exact_mut(4) {
        p.swap(0, 2); // BGRA -> RGBA
        if premultiplied && p[3] > 0 && p[3] < 255 {
            let a = p[3] as u32;
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, w as u32, h as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&px_bgra).ok()?;
        writer.finish().ok()?;
    }
    Some(bytes)
}

/// Answers wallsong-icon://<id>: the item's icon as PNG (cached on disk for files).
pub fn serve_icon(path: &str) -> (u16, Vec<u8>, bool) {
    let id = path.trim_start_matches('/').split(['?', '/']).next().unwrap_or("");
    let Ok(item) = lookup(id) else { return (404, Vec::new(), false) };
    let px = icon_px();
    let cacheable = item.kind != "system";
    let file = if cacheable { icon_cache_file(&item.key, item.version, px) } else { None };
    if let Some(bytes) = file.as_ref().and_then(|f| std::fs::read(f).ok()) {
        return (200, bytes, true);
    }
    let _com = Com::init();
    match unsafe { icon_png(&item.key, px) } {
        Some(bytes) => {
            if let Some(f) = file {
                let _ = std::fs::write(f, &bytes);
            }
            (200, bytes, cacheable)
        }
        None => (404, Vec::new(), false),
    }
}

// ---------- watching ----------

fn emit<T: Serialize + Clone>(event: &str, payload: T) {
    if let Some(app) = crate::APP.get() {
        let _ = app.emit(event, payload);
    }
}

/// Watches your Desktop and the Public Desktop and sends the new list ("desktop-items")
/// within a second of something being added, removed or renamed.
pub fn start_watch() {
    std::thread::spawn(|| unsafe {
        let _com = Com::init();
        let filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_ATTRIBUTES;
        let handles: Vec<HANDLE> = desktop_dirs().iter().filter_map(|d| FindFirstChangeNotificationW(&HSTRING::from(d.as_str()), false, filter).ok()).collect();
        let mut last = items().unwrap_or_default();
        loop {
            if handles.is_empty() {
                std::thread::sleep(REFRESH);
            } else {
                let r = WaitForMultipleObjects(&handles, false, REFRESH.as_millis() as u32);
                let i = r.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
                if i < handles.len() {
                    std::thread::sleep(SETTLE);
                    // Take every signal that came in meanwhile, on both folders.
                    for h in &handles {
                        while WaitForSingleObject(*h, 0) == WAIT_OBJECT_0 {
                            let _ = FindNextChangeNotification(*h);
                        }
                        let _ = FindNextChangeNotification(*h);
                    }
                }
            }
            match items() {
                Ok(now) if now != last => {
                    last = now.clone();
                    emit("desktop-items", now);
                }
                Ok(_) => {}
                Err(e) => diag::log(format!("shelf: {e}")),
            }
        }
    });
}

// ---------- opening, renaming, copying in ----------

/// Opens an item the way double-clicking it on the desktop would. Call on a COM thread.
pub fn open(id: &str) -> Result<(), String> {
    let item = lookup(id)?;
    unsafe {
        let pidl = parse(&item.key)?;
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_INVOKEIDLIST | SEE_MASK_NOASYNC,
            lpIDList: pidl.0 as *mut c_void,
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        ShellExecuteExW(&mut info).map_err(|e| format!("couldn't open {}: {e}", item.name))
    }
}

/// Opens your Desktop folder in File Explorer.
pub fn open_desktop_folder() -> Result<(), String> {
    let dir = desktop_dirs().into_iter().next().ok_or("couldn't find your Desktop folder")?;
    let r = unsafe { ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(dir.as_str()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    if r.0 as isize > 32 {
        Ok(())
    } else {
        Err("couldn't open File Explorer".into())
    }
}

/// Renames an item, as Explorer would (the hidden extension stays). Call on a COM thread.
/// The rename field shows the name as Explorer edits it: without the extension when extensions are
/// hidden, and always without ".lnk" for a shortcut. RenameItem takes the new name literally, so the
/// hidden extension goes back on, as Explorer's own rename does ("Notes" -> "Ideas" keeps ".txt").
fn with_hidden_extension(path: &str, edit_name: &str, new_name: &str) -> String {
    let Some(ext) = std::path::Path::new(path).extension().and_then(|e| e.to_str()) else {
        return new_name.to_string();
    };
    let shown = edit_name.to_lowercase().ends_with(&format!(".{}", ext.to_lowercase()));
    if shown {
        new_name.to_string()
    } else {
        format!("{new_name}.{ext}")
    }
}

pub fn rename(id: &str, new_name: &str) -> Result<(), String> {
    let item = lookup(id)?;
    if !item.renamable {
        return Err(format!("{} can't be renamed here", item.name));
    }
    unsafe {
        let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        op.SetOperationFlags(FOF_ALLOWUNDO).map_err(|e| e.to_string())?;
        let shell_item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(item.key.as_str()), None::<&IBindCtx>).map_err(|e| e.to_string())?;
        let new_name = with_hidden_extension(&item.key, &item.edit_name, new_name);
        op.RenameItem(&shell_item, &HSTRING::from(new_name.as_str()), None::<&IFileOperationProgressSink>).map_err(|e| e.to_string())?;
        op.PerformOperations().map_err(|e| format!("couldn't rename {}: {e}", item.name))?;
        if op.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false) {
            return Err("the rename was cancelled".into());
        }
    }
    Ok(())
}

/// Copies files dropped on the shelf to your Desktop. Things already on the desktop are left
/// alone (a drag from the shelf that comes back). Returns how many were copied. Call on a COM thread.
pub fn copy_in(paths: &[String]) -> Result<usize, String> {
    let dirs: Vec<PathBuf> = desktop_dirs().into_iter().map(PathBuf::from).collect();
    let outside: Vec<&String> = paths.iter().filter(|p| Path::new(p).parent().is_none_or(|parent| !dirs.iter().any(|d| d == parent))).collect();
    if outside.is_empty() {
        return Ok(0);
    }
    unsafe {
        let pidls: Vec<Pidl> = outside.iter().filter_map(|p| parse(p).ok()).collect();
        let raw: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| p.0 as *const ITEMIDLIST).collect();
        let array: IShellItemArray = SHCreateShellItemArrayFromIDLists(&raw).map_err(|e| e.to_string())?;
        let desktop: IShellItem = SHGetKnownFolderItem(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).map_err(|e| e.to_string())?;
        let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(|e| e.to_string())?;
        op.SetOperationFlags(FOF_ALLOWUNDO).map_err(|e| e.to_string())?;
        op.CopyItems(&array, &desktop).map_err(|e| e.to_string())?;
        op.PerformOperations().map_err(|e| format!("couldn't copy to your Desktop: {e}"))?;
    }
    Ok(outside.len())
}

// ---------- the Windows context menu ----------

/// The app's main thread: it owns the windows (and shares the input state of the webviews)
/// the pointer was clicked in.
static MAIN_THREAD: AtomicU32 = AtomicU32::new(0);

/// Call from the main thread at startup.
pub fn remember_main_thread() {
    MAIN_THREAD.store(unsafe { GetCurrentThreadId() }, Ordering::Relaxed);
}

thread_local! {
    /// The context menu being shown, for the helper window's submenu messages.
    static MENU: RefCell<Option<(Option<IContextMenu3>, Option<IContextMenu2>)>> = const { RefCell::new(None) };
    static MENU_RECT_SENT: Cell<bool> = const { Cell::new(false) };
}

/// Where the open Windows menu is (physical px): the shelf puts its own row above it.
#[derive(Clone, Serialize)]
pub struct MenuRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

unsafe extern "system" fn menu_window(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR => {
            let handled = MENU.with(|m| {
                let m = m.borrow();
                let (cm3, cm2) = m.as_ref()?;
                if let Some(cm3) = cm3 {
                    let mut result = LRESULT(0);
                    if cm3.HandleMenuMsg2(msg, wparam, lparam, Some(&mut result)).is_ok() {
                        return Some(result);
                    }
                } else if let Some(cm2) = cm2 {
                    if cm2.HandleMenuMsg(msg, wparam, lparam).is_ok() {
                        return Some(LRESULT(0));
                    }
                }
                None
            });
            if let Some(r) = handled {
                return r;
            }
        }
        // The menu is up and idle: say where it is, once.
        WM_ENTERIDLE if wparam.0 == MSGF_MENU && !MENU_RECT_SENT.get() => {
            MENU_RECT_SENT.set(true);
            let mut r = RECT::default();
            if GetWindowRect(HWND(lparam.0 as *mut c_void), &mut r).is_ok() {
                emit("desktop-menu-rect", MenuRect { left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            }
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn helper_class() -> PCWSTR {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    let name = windows::core::w!("WallsongShelfMenu");
    REGISTERED.get_or_init(|| unsafe {
        let class = WNDCLASSW {
            lpfnWndProc: Some(menu_window),
            hInstance: GetModuleHandleW(None).map(|m| m.into()).unwrap_or_default(),
            lpszClassName: name,
            ..Default::default()
        };
        RegisterClassW(&class) != 0
    });
    name
}

/// What happened with the context menu.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuResult {
    /// The verb picked ("open", "delete", "properties"...), or None when it was closed.
    pub verb: Option<String>,
    /// "rename" is left to the shelf's own rename field.
    pub rename: bool,
    /// Where the pointer was when the menu closed (physical px): a click that closed it on
    /// the shelf's own row counts as a click on that row.
    pub x: i32,
    pub y: i32,
}

/// Shows the item's real Windows context menu at the pointer and runs what's picked.
/// Call on a COM thread of its own, not the main thread: while the menu is open the app keeps
/// delivering events (the shelf places its own row above the menu). This thread shares the
/// main thread's input state for that time, so the menu can take the foreground and closes
/// on a click outside it.
pub fn context_menu(id: &str) -> Result<MenuResult, String> {
    let item = lookup(id)?;
    unsafe {
        let _com = Com::init();
        let pidl = parse(&item.key)?;
        let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
        let parent: IShellFolder = SHBindToParent(pidl.0, Some(&mut child)).map_err(|e| e.to_string())?;
        let cm: IContextMenu = parent.GetUIObjectOf(HWND::default(), &[child as *const ITEMIDLIST], None).map_err(|e| e.to_string())?;
        let menu = CreatePopupMenu().map_err(|e| e.to_string())?;
        // Windows leaves "Rename" out unless the caller can rename in place: the shelf's own field does.
        let flags = if item.renamable { CMF_NORMAL | CMF_CANRENAME } else { CMF_NORMAL };
        let hr = cm.QueryContextMenu(menu, 0, 1, ID_LAST, flags);
        if hr.is_err() {
            let _ = DestroyMenu(menu);
            return Err(format!("no menu for {}", item.name));
        }
        let window = CreateWindowExW(WS_EX_TOOLWINDOW, helper_class(), PCWSTR::null(), WS_POPUP, 0, 0, 0, 0, None, None, None, None)
            .map_err(|e| e.to_string())?;
        MENU.with(|m| *m.borrow_mut() = Some((cm.cast::<IContextMenu3>().ok(), cm.cast::<IContextMenu2>().ok())));
        MENU_RECT_SENT.set(false);
        let mut at = POINT::default();
        let _ = GetCursorPos(&mut at);
        let main = MAIN_THREAD.load(Ordering::Relaxed);
        let me = GetCurrentThreadId();
        let attached = main != 0 && main != me && AttachThreadInput(me, main, true).as_bool();
        let _ = SetForegroundWindow(window);
        // Opens upward from the pointer: the shelf is at the bottom of the screen.
        let picked = TrackPopupMenuEx(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, at.x, at.y, window, None).0 as u32;
        let _ = PostMessageW(Some(window), WM_NULL, WPARAM(0), LPARAM(0));
        if attached {
            let _ = AttachThreadInput(me, main, false);
        }
        let mut end = POINT::default();
        let _ = GetCursorPos(&mut end);
        let mut result = MenuResult { verb: None, rename: false, x: end.x, y: end.y };
        if picked >= 1 && picked <= ID_LAST {
            let offset = (picked - 1) as usize;
            let mut buf = [0u16; 128];
            let verb = cm
                .GetCommandString(offset, GCS_VERBW, None, PSTR(buf.as_mut_ptr() as *mut u8), buf.len() as u32)
                .ok()
                .map(|_| String::from_utf16_lossy(&buf[..buf.iter().position(|c| *c == 0).unwrap_or(0)]))
                .unwrap_or_default();
            if verb.eq_ignore_ascii_case("rename") {
                result.rename = true;
            } else {
                // No owner window: dialogs (Properties, delete confirmation) stand on their own.
                let info = CMINVOKECOMMANDINFOEX {
                    cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                    fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                    lpVerb: PCSTR(offset as *const u8),
                    lpVerbW: PCWSTR(offset as *const u16),
                    nShow: SW_SHOWNORMAL.0,
                    ptInvoke: at,
                    ..Default::default()
                };
                if let Err(e) = cm.InvokeCommand(&info as *const CMINVOKECOMMANDINFOEX as *const CMINVOKECOMMANDINFO) {
                    diag::log(format!("shelf: {verb} on {} didn't run: {e}", item.name));
                }
            }
            result.verb = Some(verb);
        }
        MENU.with(|m| *m.borrow_mut() = None);
        let _ = DestroyMenu(menu);
        let _ = DestroyWindow(window);
        Ok(result)
    }
}

// ---------- dragging out ----------

/// Starts a real Windows drag of the item (it can be dropped in Explorer, a browser upload
/// box...). The mouse button must still be down. Call on the app's main thread.
pub fn drag_out(id: &str) -> Result<u32, String> {
    let item = lookup(id)?;
    unsafe {
        let _com = Com::init();
        let pidl = parse(&item.key)?;
        let parent = Pidl(ILClone(pidl.0));
        let _ = ILRemoveLastID(Some(parent.0));
        let child = ILFindLastID(pidl.0) as *const ITEMIDLIST;
        let data: IDataObject = SHCreateDataObject(Some(parent.0 as *const ITEMIDLIST), Some(&[child]), None::<&IDataObject>).map_err(|e| e.to_string())?;
        let effect = SHDoDragDrop(None, &data, None::<&IDropSource>, DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK).map_err(|e| e.to_string())?;
        Ok(effect.0)
    }
}

/// Runs `work` on the app's main thread and waits for its result.
pub async fn on_main_thread<T: Send + 'static>(app: &AppHandle, work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(work());
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|_| "the main thread didn't answer".to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_keeps_a_hidden_extension() {
        // Extensions hidden: the field showed "Notes", the file stays a .txt.
        assert_eq!(with_hidden_extension(r"C:\D\Notes.txt", "Notes", "Ideas"), "Ideas.txt");
        // A shortcut never shows ".lnk"; losing it would break the shortcut.
        assert_eq!(with_hidden_extension(r"C:\D\CapCut.lnk", "CapCut", "Editor"), "Editor.lnk");
        // Extensions shown: the name is taken as typed, a changed extension included.
        assert_eq!(with_hidden_extension(r"C:\D\Notes.txt", "Notes.txt", "Ideas.md"), "Ideas.md");
        // Folders (and anything without an extension) are left alone.
        assert_eq!(with_hidden_extension(r"C:\D\Projects", "Projects", "Work"), "Work");
        assert_eq!(with_hidden_extension(r"C:\D\my.folder", "my.folder", "your.folder"), "your.folder");
    }

    #[test]
    #[ignore = "reads this PC's own desktop (expects its Control Panel, folders and shortcuts); run with --ignored"]
    fn enumerates_real_desktop_and_serves_png_icons() {
        let list = tauri::async_runtime::block_on(crate::shelf::on_com_thread(items))
            .expect("COM thread")
            .expect("desktop_shelf::items");
        assert!(!list.is_empty(), "expected desktop items on this PC");
        for it in &list {
            eprintln!("  item: kind={:<6} name={:<28} key={}", it.kind, it.name, it.key);
        }
        assert_eq!(list.iter().filter(|i| i.name == "Control Panel").count(), 1, "Control Panel must not be duplicated");
        assert!(!list.iter().any(|i| i.key.eq_ignore_ascii_case("C:\\Users\\HomePC\\Downloads")), "non-desktop Downloads namespace must be excluded");

        // Verify kinds cover folders, apps, files, and shown virtual items.
        assert!(list.iter().any(|i| i.kind == "app"), "expected at least one app shortcut");
        assert!(list.iter().any(|i| i.kind == "folder"), "expected at least one folder");
        assert!(list.iter().any(|i| i.kind == "system"), "expected at least one shown virtual item");

        // Verify serve_icon produces valid 48px or 96px PNGs on disk/memory for every item.
        let mut checked = 0usize;
        for it in &list {
            let (status, bytes, cacheable) = serve_icon(&format!("/{}", it.id));
            assert_eq!(status, 200, "icon HTTP status for {} ({})", it.name, it.id);
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "PNG magic missing for {}", it.name);
            let dec = png::Decoder::new(std::io::Cursor::new(&bytes));
            let reader = dec.read_info().expect("valid PNG header");
            let info = reader.info();
            assert!(info.width == 48 || info.width == 96, "unexpected icon width {} for {}", info.width, it.name);
            assert_eq!(info.width, info.height, "icon should be square for {}", it.name);
            if it.kind != "system" {
                assert!(cacheable);
            }
            checked += 1;
        }
        assert_eq!(checked, list.len());
    }
}
