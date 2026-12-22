//! Desktop debug log (Settings > General > Desktop debug log, off by default).
//!
//! Timestamped lines in %LOCALAPPDATA%\Wallsong\desktop.log about how the wallpaper
//! window sits on the desktop, what Windows tells us (settings changes, Explorer
//! restarts, display changes, resume, lock/unlock), what the page reports (visibility,
//! frame gaps, the video player) and every change to the Windows wallpaper.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

static ENABLED: AtomicBool = AtomicBool::new(false);
static FILE: Mutex<Option<File>> = Mutex::new(None);
static START: OnceLock<Instant> = OnceLock::new();

/// Rotated to desktop.log.1 past this size.
const MAX_BYTES: u64 = 8 * 1024 * 1024;

/// %LOCALAPPDATA%\Wallsong (created on first use).
pub fn data_dir() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    let dir = PathBuf::from(base).join("Wallsong");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub fn set_enabled(on: bool) {
    START.get_or_init(Instant::now);
    let was = ENABLED.swap(on, Ordering::SeqCst);
    if on && !was {
        log(format!("--- desktop debug log on (wallsong {}, pid {}) ---", env!("CARGO_PKG_VERSION"), std::process::id()));
    } else if !on && was {
        write_line("--- desktop debug log off ---");
        if let Ok(mut f) = FILE.lock() {
            *f = None;
        }
    }
}

#[cfg(windows)]
fn local_time() -> String {
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds)
}

#[cfg(not(windows))]
fn local_time() -> String {
    String::new()
}

fn write_line(line: &str) {
    let Ok(mut guard) = FILE.lock() else { return };
    if guard.is_none() {
        let Some(dir) = data_dir() else { return };
        let path = dir.join("desktop.log");
        if std::fs::metadata(&path).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
            let _ = std::fs::rename(&path, dir.join("desktop.log.1"));
        }
        *guard = OpenOptions::new().create(true).append(true).open(path).ok();
    }
    if let Some(f) = guard.as_mut() {
        let ms = START.get_or_init(Instant::now).elapsed().as_millis();
        let _ = writeln!(f, "{} [{:>9}] {}", local_time(), ms, line);
    }
}

/// Writes one line when the log is on.
pub fn log(line: impl AsRef<str>) {
    if enabled() {
        write_line(line.as_ref());
    }
}
