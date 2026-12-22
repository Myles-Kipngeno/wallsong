//! The curtain's picture: your own Windows wallpaper, for src/ui/Curtain.tsx.
//!
//! Wallsong fades in from it at start-up and out to it on quit and update, so the hand-over
//! between Wallsong and the plain desktop never flashes. While Wallsong runs, the Windows
//! wallpaper itself is black (wallpaper_backup.rs), so the picture comes from the backup when
//! there is one, else from Windows as it is now. It's read once, at start-up, and kept.

use std::sync::OnceLock;

use base64::Engine;
use serde::Serialize;
use windows::core::{w, PCWSTR};
use windows::Win32::Graphics::Gdi::{GetSysColor, COLOR_DESKTOP};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
use windows::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETDESKWALLPAPER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS};

use crate::desktop::Rect;
use crate::diag;

#[derive(Serialize, Clone, Debug)]
pub struct WallpaperInfo {
    /// Data URL of the picture; None for a plain colour, or a picture that can't be read.
    image: Option<String>,
    /// "#rrggbb": the desktop's background colour (plain-colour desktops and margins).
    color: String,
    /// How Windows fits the picture: "fill" | "fit" | "stretch" | "tile" | "center" | "span".
    fit: &'static str,
}

static INFO: OnceLock<WallpaperInfo> = OnceLock::new();

/// Pictures bigger than this aren't sent to the page (it shows the background colour instead).
const MAX_BYTES: u64 = 48 * 1024 * 1024;

/// Reads it now (once): at start-up, before Wallsong makes the Windows wallpaper black.
pub fn snapshot(rect: Rect) {
    info(rect);
}

/// The wallpaper of the screen around `rect` (physical pixels), read on first use.
pub fn info(rect: Rect) -> WallpaperInfo {
    INFO.get_or_init(|| read(rect)).clone()
}

fn read(rect: Rect) -> WallpaperInfo {
    let (path, fit, colorref) = match crate::wallpaper_backup::original(rect) {
        Some((path, position, background)) => (path, fit_of_position(position), background),
        // Without the desktop wallpaper object: what SystemParametersInfo and the registry say.
        None => (system_wallpaper_path(), fit_from_registry(), unsafe { GetSysColor(COLOR_DESKTOP) }),
    };
    let image = picture(&path);
    let color = format!("#{:02x}{:02x}{:02x}", colorref & 0xFF, (colorref >> 8) & 0xFF, (colorref >> 16) & 0xFF);
    diag::log(format!(
        "curtain: {:?} ({}), fit {fit}, background {color}",
        path,
        image.as_ref().map_or("no picture".to_string(), |i| format!("{} KB", i.len() / 1024))
    ));
    WallpaperInfo { image, color, fit }
}

/// DESKTOP_WALLPAPER_POSITION: 0 centre, 1 tile, 2 stretch, 3 fit, 4 fill, 5 span.
fn fit_of_position(position: i32) -> &'static str {
    match position {
        0 => "center",
        1 => "tile",
        2 => "stretch",
        3 => "fit",
        5 => "span",
        _ => "fill",
    }
}

fn system_wallpaper_path() -> String {
    let mut buf = [0u16; 520];
    let ok = unsafe { SystemParametersInfoW(SPI_GETDESKWALLPAPER, buf.len() as u32, Some(buf.as_mut_ptr().cast()), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    if ok.is_err() {
        return String::new();
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

fn desktop_setting(name: PCWSTR) -> Option<String> {
    let mut buf = [0u16; 32];
    let mut size = (buf.len() * 2) as u32;
    let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, w!("Control Panel\\Desktop"), name, RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr().cast()), Some(&mut size)) };
    if status.is_err() {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]).trim().to_string())
}

/// HKCU\Control Panel\Desktop: TileWallpaper=1 tiles; WallpaperStyle 0 centre, 2 stretch, 6 fit, 10 fill, 22 span.
fn fit_from_registry() -> &'static str {
    if desktop_setting(w!("TileWallpaper")).as_deref() == Some("1") {
        return "tile";
    }
    match desktop_setting(w!("WallpaperStyle")).as_deref() {
        Some("0") => "center",
        Some("2") => "stretch",
        Some("6") => "fit",
        Some("22") => "span",
        _ => "fill",
    }
}

/// The picture as a data URL: the wallpaper's file, or Windows' own copy of it
/// (Themes\TranscodedWallpaper) when the file is gone.
fn picture(path: &str) -> Option<String> {
    let file = Some(std::path::PathBuf::from(path))
        .filter(|p| !path.is_empty() && p.is_file())
        .or_else(|| {
            let copy = std::path::PathBuf::from(std::env::var_os("APPDATA")?).join("Microsoft\\Windows\\Themes\\TranscodedWallpaper");
            copy.is_file().then_some(copy)
        })?;
    if std::fs::metadata(&file).ok()?.len() > MAX_BYTES {
        return None;
    }
    let bytes = std::fs::read(&file).ok()?;
    let mime = mime_of(&bytes)?;
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

/// JPEG, PNG, BMP or WebP, from the first bytes.
fn mime_of(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}
