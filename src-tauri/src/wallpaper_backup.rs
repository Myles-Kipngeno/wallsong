//! While Wallsong runs, the real Windows wallpaper is black on every screen Wallsong
//! covers. If Windows ever repaints its own wallpaper for a moment (a settings change,
//! Explorer restarting, a slideshow or Spotlight step), what shows is black, not your picture.
//!
//! Before anything changes, your wallpaper is saved to %LOCALAPPDATA%\Wallsong\wallpaper-backup.json:
//! each screen's picture, the fit (position), the background colour, the slideshow (pictures or
//! folders, shuffle, interval) and the background type (picture, colour, slideshow, Spotlight).
//! It's put back on a real quit (tray Quit, Ctrl+C or closing the terminal in dev, the app
//! exiting, Windows shutting down or logging off). If Wallsong crashed or was ended, the icon
//! guard puts it back as soon as Wallsong is gone, and the next launch does too, before it
//! takes over again. Nothing else touches the wallpaper: not hiding, Win+D, lyrics, settings,
//! song changes or the desktop icons. Screens set to "off" in Settings > Displays keep theirs.
//!
//! WALLSONG_KEEP_WALLPAPER=1 leaves the Windows wallpaper alone (for testing).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use windows::core::{w, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::COLORREF;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Registry::{RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD, RRF_RT_REG_DWORD};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    DesktopWallpaper, IDesktopWallpaper, IShellItem, IShellItemArray, SHCreateItemFromParsingName, SHCreateShellItemArrayFromIDLists,
    SHCreateShellItemArrayFromShellItem, SHParseDisplayName, DESKTOP_SLIDESHOW_OPTIONS, DESKTOP_WALLPAPER_POSITION, DSS_SLIDESHOW, SIGDN_FILESYSPATH,
};

use crate::desktop::Rect;
use crate::diag;

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Screen {
    id: String,
    /// Empty when the screen shows just the background colour.
    path: String,
    rect: [i32; 4],
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Slideshow {
    paths: Vec<String>,
    options: i32,
    tick_ms: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Backup {
    /// The Wallsong process that saved it (the icon guard only restores its own process's).
    pid: u32,
    screens: Vec<Screen>,
    position: i32,
    background: u32,
    slideshow: Option<Slideshow>,
    /// HKCU\...\Explorer\Wallpapers\BackgroundType: 0 picture, 1 solid colour, 2 slideshow, 3 Windows Spotlight.
    background_type: Option<u32>,
    /// Screens Wallsong made black.
    black: Vec<String>,
}

const WALLPAPERS_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Wallpapers");

/// Wallsong has the wallpaper (a backup exists and the covered screens are black).
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// One change at a time (startup, display changes, quitting can come from different threads).
static LOCK: Mutex<()> = Mutex::new(());

fn backup_file() -> Option<PathBuf> {
    diag::data_dir().map(|d| d.join("wallpaper-backup.json"))
}

fn read_backup() -> Option<Backup> {
    serde_json::from_str(&std::fs::read_to_string(backup_file()?).ok()?).ok()
}

fn write_backup(b: &Backup) -> Result<(), String> {
    let path = backup_file().ok_or("no %LOCALAPPDATA%")?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(b).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// A big black picture (1-bit PNG, a few KB): black whatever the fit.
fn black_picture() -> Result<PathBuf, String> {
    let path = diag::data_dir().ok_or("no %LOCALAPPDATA%")?.join("wallsong-black.png");
    if path.exists() {
        return Ok(path);
    }
    let (width, height) = (3840u32, 2160u32);
    let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut encoder = png::Encoder::new(std::io::BufWriter::new(file), width, height);
    encoder.set_color(png::ColorType::Grayscale);
    encoder.set_depth(png::BitDepth::One);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(&vec![0u8; (width as usize / 8) * height as usize]).map_err(|e| e.to_string())?;
    Ok(path)
}

unsafe fn take_string(p: PWSTR) -> String {
    let s = p.to_string().unwrap_or_default();
    CoTaskMemFree(Some(p.0 as *const _));
    s
}

/// Runs `f` with the desktop wallpaper object on a short-lived COM thread of its own.
fn with_wallpaper<T: Send + 'static>(f: impl FnOnce(&IDesktopWallpaper) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    std::thread::spawn(move || unsafe {
        let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = CoCreateInstance::<_, IDesktopWallpaper>(&DesktopWallpaper, None, CLSCTX_ALL)
            .map_err(|e| format!("no desktop wallpaper object: {e}"))
            .and_then(|w| f(&w));
        if com {
            CoUninitialize();
        }
        result
    })
    .join()
    .map_err(|_| "the wallpaper thread panicked".to_string())?
}

fn background_type() -> Option<u32> {
    let mut value = 0u32;
    let mut size = 4u32;
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, WALLPAPERS_KEY, w!("BackgroundType"), RRF_RT_REG_DWORD, None, Some(&mut value as *mut u32 as *mut _), Some(&mut size))
    };
    status.is_ok().then_some(value)
}

fn set_background_type(value: u32) {
    unsafe {
        let _ = RegSetKeyValueW(HKEY_CURRENT_USER, WALLPAPERS_KEY, w!("BackgroundType"), REG_DWORD.0, Some(&value as *const u32 as *const _), 4);
    }
}

unsafe fn read_state(w: &IDesktopWallpaper) -> Result<Backup, String> {
    let count = w.GetMonitorDevicePathCount().map_err(|e| e.to_string())?;
    let mut screens = Vec::new();
    for i in 0..count {
        let Ok(id) = w.GetMonitorDevicePathAt(i) else { continue };
        let id = take_string(id);
        let hid = HSTRING::from(&id);
        let path = w.GetWallpaper(&hid).map(|p| take_string(p)).unwrap_or_default();
        let r = w.GetMonitorRECT(&hid).unwrap_or_default();
        screens.push(Screen { id, path, rect: [r.left, r.top, r.right, r.bottom] });
    }
    let position = w.GetPosition().map(|p| p.0).unwrap_or(4);
    let background = w.GetBackgroundColor().map(|c| c.0).unwrap_or(0);
    let slideshow = match w.GetStatus() {
        Ok(state) if state.0 & DSS_SLIDESHOW.0 != 0 => {
            let mut options = DESKTOP_SLIDESHOW_OPTIONS(0);
            let mut tick_ms = 0u32;
            let _ = w.GetSlideshowOptions(&mut options, &mut tick_ms);
            let mut paths = Vec::new();
            if let Ok(items) = w.GetSlideshow() {
                for j in 0..items.GetCount().unwrap_or(0) {
                    if let Ok(item) = items.GetItemAt(j) {
                        if let Ok(p) = item.GetDisplayName(SIGDN_FILESYSPATH) {
                            paths.push(take_string(p));
                        }
                    }
                }
            }
            Some(Slideshow { paths, options: options.0, tick_ms })
        }
        _ => None,
    };
    Ok(Backup { pid: std::process::id(), screens, position, background, slideshow, background_type: background_type(), black: Vec::new() })
}

unsafe fn restore_slideshow(w: &IDesktopWallpaper, show: &Slideshow) -> Result<(), String> {
    let items: IShellItemArray = if show.paths.len() == 1 {
        let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(&show.paths[0]), None::<&IBindCtx>).map_err(|e| e.to_string())?;
        SHCreateShellItemArrayFromShellItem(&item).map_err(|e| e.to_string())?
    } else {
        let mut pidls: Vec<*mut ITEMIDLIST> = Vec::new();
        for p in &show.paths {
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            if SHParseDisplayName(&HSTRING::from(p), None::<&IBindCtx>, &mut pidl, 0, None).is_ok() && !pidl.is_null() {
                pidls.push(pidl);
            }
        }
        let list: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| *p as *const ITEMIDLIST).collect();
        let array = SHCreateShellItemArrayFromIDLists(&list);
        for p in pidls {
            CoTaskMemFree(Some(p as *const _));
        }
        array.map_err(|e| e.to_string())?
    };
    w.SetSlideshow(&items).map_err(|e| e.to_string())?;
    let _ = w.SetSlideshowOptions(DESKTOP_SLIDESHOW_OPTIONS(show.options), show.tick_ms);
    Ok(())
}

/// The screen is at least half covered by one of Wallsong's wallpaper windows.
fn covered(screen: &Screen, covers: &[Rect]) -> bool {
    let [l, t, r, b] = screen.rect;
    let area = ((r - l).max(0) as i64) * ((b - t).max(0) as i64);
    area > 0
        && covers.iter().any(|c| {
            let w = (r.min(c.x + c.width) - l.max(c.x)).max(0) as i64;
            let h = (b.min(c.y + c.height) - t.max(c.y)).max(0) as i64;
            w * h * 2 >= area
        })
}

/// Makes exactly the covered screens black; the others show their own wallpaper.
fn apply_cover(backup: &mut Backup, covers: &[Rect]) -> Result<(), String> {
    let black = black_picture()?;
    let screens = backup.screens.clone();
    let covers = covers.to_vec();
    let before = backup.black.clone();
    let now_black = with_wallpaper(move |w| unsafe {
        let black = HSTRING::from(black.as_os_str());
        let mut now_black = Vec::new();
        for s in &screens {
            let id = HSTRING::from(&s.id);
            if covered(s, &covers) {
                if !before.contains(&s.id) {
                    diag::log(format!("WALLPAPER CHANGE: {} -> black (Wallsong covers this screen)", s.id));
                    w.SetWallpaper(&id, &black).map_err(|e| format!("couldn't make {} black: {e}", s.id))?;
                }
                now_black.push(s.id.clone());
            } else if before.contains(&s.id) {
                diag::log(format!("WALLPAPER CHANGE: {} -> {:?} (Wallsong no longer covers this screen)", s.id, s.path));
                let _ = w.SetWallpaper(&id, &HSTRING::from(&s.path));
            }
        }
        if !now_black.is_empty() && before.is_empty() {
            let _ = w.SetBackgroundColor(COLORREF(0));
        }
        Ok(now_black)
    })?;
    backup.black = now_black;
    write_backup(backup)
}

/// At startup, once Wallsong covers the screens: saves your wallpaper, then makes the
/// covered screens black. A backup left by a run that didn't end cleanly is restored first.
pub fn take_over(covers: &[Rect]) {
    if std::env::var_os("WALLSONG_KEEP_WALLPAPER").is_some() {
        diag::log("wallpaper: left alone (WALLSONG_KEEP_WALLPAPER)");
        return;
    }
    let _guard = LOCK.lock();
    if read_backup().is_some() {
        restore_locked("a backup from an earlier run was still there");
    }
    let mut backup = match with_wallpaper(|w| unsafe { read_state(w) }) {
        Ok(b) => b,
        Err(e) => return diag::log(format!("wallpaper: couldn't read it, so it's left alone: {e}")),
    };
    // Saved before anything changes; without a backup the wallpaper isn't touched.
    if let Err(e) = write_backup(&backup) {
        return diag::log(format!("wallpaper: couldn't save a backup, so it's left alone: {e}"));
    }
    diag::log(format!(
        "wallpaper: saved {} screen(s) {:?}, position {}, background 0x{:06X}, slideshow {}, background type {:?}",
        backup.screens.len(),
        backup.screens.iter().map(|s| s.path.as_str()).collect::<Vec<_>>(),
        backup.position,
        backup.background,
        backup.slideshow.as_ref().map_or("off".to_string(), |s| format!("{} item(s)", s.paths.len())),
        backup.background_type
    ));
    match apply_cover(&mut backup, covers) {
        Ok(()) => ACTIVE.store(true, Ordering::SeqCst),
        Err(e) => diag::log(format!("wallpaper: {e}")),
    }
}

/// Screens were added, removed or switched on/off in Settings > Displays.
pub fn set_covered(covers: &[Rect]) {
    if !ACTIVE.load(Ordering::SeqCst) {
        return;
    }
    let _guard = LOCK.lock();
    let Some(mut backup) = read_backup() else { return };
    if let Err(e) = apply_cover(&mut backup, covers) {
        diag::log(format!("wallpaper: {e}"));
    }
}

fn restore_locked(reason: &str) -> bool {
    let Some(backup) = read_backup() else { return false };
    diag::log(format!("WALLPAPER CHANGE: putting your wallpaper back ({reason})"));
    let saved = backup.clone();
    let result = with_wallpaper(move |w| unsafe {
        let _ = w.SetBackgroundColor(COLORREF(saved.background));
        let _ = w.SetPosition(DESKTOP_WALLPAPER_POSITION(saved.position));
        let mut slideshow_back = false;
        if let Some(show) = saved.slideshow.as_ref().filter(|s| !s.paths.is_empty()) {
            match restore_slideshow(w, show) {
                Ok(()) => slideshow_back = true,
                Err(e) => diag::log(format!("wallpaper: couldn't restart the slideshow ({e}); restoring the pictures instead")),
            }
        }
        if !slideshow_back {
            for s in &saved.screens {
                if let Err(e) = w.SetWallpaper(&HSTRING::from(&s.id), &HSTRING::from(&s.path)) {
                    diag::log(format!("wallpaper: couldn't restore {}: {e}", s.id));
                }
            }
        }
        Ok(())
    });
    // Windows Spotlight has no API: its background type goes back, and Spotlight carries on from there.
    if backup.background_type == Some(3) {
        set_background_type(3);
    }
    ACTIVE.store(false, Ordering::SeqCst);
    match result {
        Ok(()) => {
            if let Some(path) = backup_file() {
                let _ = std::fs::remove_file(path);
            }
            true
        }
        Err(e) => {
            diag::log(format!("wallpaper: restore failed, the backup stays for next time: {e}"));
            false
        }
    }
}

/// Puts your wallpaper back (a real quit, shutdown, or recovery). Safe to call repeatedly.
pub fn restore(reason: &str) -> bool {
    let _guard = LOCK.lock();
    restore_locked(reason)
}

/// Your own wallpaper on the screen around `rect`, as Windows shows it without Wallsong: the
/// picture's path (empty for a plain colour), its position (DESKTOP_WALLPAPER_POSITION) and the
/// background colour (COLORREF). Read from the backup while one exists (the screen itself is
/// black then), else from Windows as it is now. For the curtain (curtain.rs).
pub fn original(rect: Rect) -> Option<(String, i32, u32)> {
    let saved = match read_backup() {
        Some(b) => b,
        None => with_wallpaper(|w| unsafe { read_state(w) }).ok()?,
    };
    let (cx, cy) = (rect.x + rect.width / 2, rect.y + rect.height / 2);
    let screen = saved
        .screens
        .iter()
        .find(|s| cx >= s.rect[0] && cx < s.rect[2] && cy >= s.rect[1] && cy < s.rect[3])
        .or_else(|| saved.screens.first());
    Some((screen.map(|s| s.path.clone()).unwrap_or_default(), saved.position, saved.background))
}

/// The icon guard, once Wallsong process `pid` is gone: restores the wallpaper it saved
/// (a newer Wallsong that already took over has its own backup, which is left alone).
pub fn restore_after_exit(pid: u32) {
    if read_backup().map_or(false, |b| b.pid == pid) {
        restore("Wallsong ended without putting it back");
    }
}
