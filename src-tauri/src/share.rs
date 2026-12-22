//! Sharing Wallsong with friends: opening a share link in WhatsApp, Telegram,
//! the browser or the mail app, putting the message or the share picture on
//! the clipboard, and saving the picture to Pictures\Wallsong.
//!
//! The wallpaper window never has keyboard focus (the desktop keeps it), so the
//! page can't use the browser clipboard; these commands do it from Rust.

use base64::Engine;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Link types the share sheet may open. Anything else is refused.
const SCHEMES: [&str; 4] = ["https", "mailto", "whatsapp", "tg"];
/// Apps the share sheet may ask about.
const APPS: [&str; 2] = ["whatsapp", "tg"];
/// Longest link accepted.
const MAX_LINK: usize = 8000;
/// Largest picture accepted from the page (bytes, after decoding).
const MAX_PICTURE: usize = 12 * 1024 * 1024;
const PNG_PREFIX: &str = "data:image/png;base64,";
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Whether an installed app opens `scheme:` links (WhatsApp Desktop registers
/// whatsapp:, Telegram Desktop registers tg:). Without the app the share sheet
/// uses the web link instead, so Windows never shows its "get an app to open
/// this link" box.
#[tauri::command]
pub fn share_has_app(scheme: String) -> bool {
    let scheme = scheme.to_ascii_lowercase();
    APPS.contains(&scheme.as_str()) && has_handler(&scheme)
}

/// Opens a share link with whatever Windows uses for it (the app, the default
/// browser or the mail app).
#[tauri::command]
pub fn share_open(url: String) -> Result<(), String> {
    check_link(&url)?;
    open_link(&url)
}

/// Puts the share message on the clipboard.
#[tauri::command]
pub async fn share_copy_text(text: String) -> Result<(), String> {
    arboard::Clipboard::new().and_then(|mut c| c.set_text(text)).map_err(|e| e.to_string())
}

/// Puts the share picture (a PNG data URL from the page) on the clipboard, so
/// Ctrl+V in a WhatsApp or Telegram chat adds it.
#[tauri::command]
pub async fn share_copy_picture(png: String) -> Result<(), String> {
    let bytes = png_bytes(&png)?;
    let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?
        .to_rgba8();
    let (width, height) = img.dimensions();
    let data = arboard::ImageData { width: width as usize, height: height as usize, bytes: img.into_raw().into() };
    arboard::Clipboard::new().and_then(|mut c| c.set_image(data)).map_err(|e| e.to_string())
}

/// Saves the share picture in Pictures\Wallsong, shows it in File Explorer and
/// returns where it went.
#[tauri::command]
pub async fn share_save_picture(app: tauri::AppHandle, png: String, name: String) -> Result<String, String> {
    let bytes = png_bytes(&png)?;
    let base = app
        .path()
        .picture_dir()
        .or_else(|_| app.path().download_dir())
        .or_else(|_| app.path().home_dir())
        .map_err(|e| e.to_string())?;
    let dir = base.join("Wallsong");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = free_path(&dir, &file_stem(&name));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    reveal(&path);
    Ok(path.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------- checks

fn scheme_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once(':')?;
    let ok = !scheme.is_empty()
        && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    (ok && !rest.is_empty()).then(|| scheme.to_ascii_lowercase())
}

fn check_link(url: &str) -> Result<(), String> {
    if url.len() > MAX_LINK {
        return Err("link too long".into());
    }
    if url.chars().any(|c| c.is_control()) {
        return Err("link has control characters".into());
    }
    let scheme = scheme_of(url).ok_or("not a link")?;
    if !SCHEMES.contains(&scheme.as_str()) {
        return Err(format!("{scheme}: links are not opened"));
    }
    Ok(())
}

fn png_bytes(data_url: &str) -> Result<Vec<u8>, String> {
    let b64 = data_url.strip_prefix(PNG_PREFIX).ok_or("not a PNG picture")?;
    if b64.len() > MAX_PICTURE / 3 * 4 + 4 {
        return Err("picture too big".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
    if !bytes.starts_with(&PNG_MAGIC) {
        return Err("not a PNG picture".into());
    }
    Ok(bytes)
}

/// A safe file name: letters (any language), digits, spaces and . _ - only.
fn file_stem(name: &str) -> String {
    let kept: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { ' ' })
        .collect();
    let joined = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = joined.chars().take(80).collect();
    let trimmed = short.trim_matches(|c: char| c == '.' || c == ' ');
    // Always starts with "Wallsong", which also keeps clear of names Windows
    // reserves (CON, NUL, COM1...).
    if trimmed.is_empty() {
        "Wallsong".into()
    } else if trimmed.starts_with("Wallsong") {
        trimmed.into()
    } else {
        format!("Wallsong {trimmed}")
    }
}

/// `dir\stem.png`, or `dir\stem 2.png` and so on if that's taken.
fn free_path(dir: &Path, stem: &str) -> PathBuf {
    let first = dir.join(format!("{stem}.png"));
    if !first.exists() {
        return first;
    }
    (2..1000)
        .map(|n| dir.join(format!("{stem} {n}.png")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

// ---------------------------------------------------------------- Windows

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn has_handler(scheme: &str) -> bool {
    #[link(name = "shlwapi")]
    unsafe extern "system" {
        fn AssocQueryStringW(flags: u32, what: i32, assoc: *const u16, extra: *const u16, out: *mut u16, out_len: *mut u32) -> i32;
    }
    const ASSOCF_IS_PROTOCOL: u32 = 0x1000;
    const ASSOCSTR_COMMAND: i32 = 1;
    const ASSOCSTR_DELEGATEEXECUTE: i32 = 18;
    const ASSOCSTR_APPID: i32 = 21;
    let assoc = wide(scheme);
    // Desktop apps answer with a command line, Store apps (the current
    // WhatsApp) with an app id or a COM handler.
    [ASSOCSTR_COMMAND, ASSOCSTR_APPID, ASSOCSTR_DELEGATEEXECUTE].into_iter().any(|what| {
        let mut out = [0u16; 1024];
        let mut len = out.len() as u32;
        let hr = unsafe { AssocQueryStringW(ASSOCF_IS_PROTOCOL, what, assoc.as_ptr(), std::ptr::null(), out.as_mut_ptr(), &mut len) };
        hr >= 0 && len > 1 && out[0] != 0
    })
}

#[cfg(windows)]
fn open_link(url: &str) -> Result<(), String> {
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(hwnd: *mut core::ffi::c_void, op: *const u16, file: *const u16, params: *const u16, dir: *const u16, show: i32) -> *mut core::ffi::c_void;
    }
    const SW_SHOWNORMAL: i32 = 1;
    let op = wide("open");
    let file = wide(url);
    let done = unsafe { ShellExecuteW(std::ptr::null_mut(), op.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) } as isize;
    if done > 32 {
        Ok(())
    } else {
        Err(format!("Windows couldn't open the link (code {done})"))
    }
}

#[cfg(windows)]
fn reveal(path: &Path) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.display())).spawn();
}

// ---------------------------------------------------------------- elsewhere (npm run tauri dev on a Mac or Linux)

#[cfg(not(windows))]
fn has_handler(_scheme: &str) -> bool {
    false
}

#[cfg(not(windows))]
fn open_link(url: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener).arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn reveal(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_share_links_open() {
        assert!(check_link("https://wa.me/?text=hi%20there").is_ok());
        assert!(check_link("whatsapp://send?text=hi").is_ok());
        assert!(check_link("tg://msg_url?url=https%3A%2F%2Fx&text=hi").is_ok());
        assert!(check_link("mailto:?subject=a&body=b").is_ok());
        assert!(check_link("HTTPS://x.com/intent/tweet?text=a").is_ok());
        assert!(check_link("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(check_link("C:\\Windows\\notepad.exe").is_err());
        assert!(check_link("ms-settings:").is_err());
        assert!(check_link("https://x\n.com").is_err());
        assert!(check_link("notalink").is_err());
        assert!(check_link(&format!("https://x.com/{}", "a".repeat(9000))).is_err());
    }

    #[test]
    fn safe_file_names() {
        assert_eq!(file_stem("Wallsong FourFiveSeconds"), "Wallsong FourFiveSeconds");
        assert_eq!(file_stem("Wallsong Sweet Child O' Mine / Live?"), "Wallsong Sweet Child O Mine Live");
        assert_eq!(file_stem("Wallsong Nakupenda Sana"), "Wallsong Nakupenda Sana");
        assert_eq!(file_stem("..\\..\\evil"), "Wallsong evil");
        assert_eq!(file_stem("Café Déjà Vu"), "Wallsong Café Déjà Vu");
        assert_eq!(file_stem("CON"), "Wallsong CON");
        assert_eq!(file_stem("  :*?  "), "Wallsong");
        assert_eq!(file_stem(&format!("Wallsong {}", "x".repeat(200))).len(), 80);
    }

    #[test]
    fn pictures_must_be_png() {
        let png = format!("{PNG_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(PNG_MAGIC));
        assert!(png_bytes(&png).is_ok());
        assert!(png_bytes("data:image/jpeg;base64,AAAA").is_err());
        assert!(png_bytes(&format!("{PNG_PREFIX}AAAA")).is_err());
        assert!(png_bytes(&format!("{PNG_PREFIX}!!!")).is_err());

        // A real picture goes through the same decoding share_copy_picture uses.
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(4, 5, image::Rgba([255, 45, 135, 255])).write_to(&mut out, image::ImageFormat::Png).unwrap();
        let url = format!("{PNG_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(out.get_ref()));
        let img = image::load_from_memory_with_format(&png_bytes(&url).unwrap(), image::ImageFormat::Png).unwrap().to_rgba8();
        assert_eq!((img.width(), img.height(), img.get_pixel(1, 1).0), (4, 5, [255, 45, 135, 255]));
    }

    #[test]
    fn names_taken_get_a_number() {
        let dir = std::env::temp_dir().join(format!("wallsong-share-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = free_path(&dir, "Wallsong Song");
        std::fs::write(&a, b"x").unwrap();
        let b = free_path(&dir, "Wallsong Song");
        assert_eq!(b.file_name().unwrap(), "Wallsong Song 2.png");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
